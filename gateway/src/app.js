import { createServer } from 'node:http';
import { AccessPolicy } from './access-policy.js';
import { createActivityRecorder } from './activity.js';
import { createAdminPool, ensureAdminSchema } from './admin-db.js';
import { AnswerRunner } from './answer-runner.js';
import { parseStudentCsv } from './csv.js';
import { createJavaClient, javaRunProblem, pythonRunProblem } from './java-client.js';
import { normalizeDatabaseChoice, normalizeRoll, normalizeUsername, ValidationError } from './identity.js';
import { migrateAdminDatabase } from './migrations.js';
import { dummyHash, verifyPassword } from './passwords.js';
import { ProgressStore } from './progress.js';
import { progressRoutes } from './progress-routes.js';
import { QueryRunner } from './query-runner.js';
import { SandboxManager } from './sandbox.js';
import { RateLimiter, TooManyRequestsError } from './rate-limit.js';
import { SIGNATURE_HEADER, SignatureVerifier, TIMESTAMP_HEADER } from './signing.js';
import { classIdOrNull, StudentStore } from './students.js';

const MAX_BODY_BYTES = 512 * 1024;
const TEN_MINUTES = 10 * 60 * 1000;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new HttpError(413, 'Request body is too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, status, payload, headers = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(body);
}

// The credentials version in a student's session. Sessions made before
// versions existed carry none and count as version 0.
function sessionVersion(body) {
  if (body.version === undefined || body.version === null) return 0;
  if (!Number.isSafeInteger(body.version) || body.version < 0) throw new ValidationError('version must be a whole number');
  return body.version;
}

// What the Worker keeps in a student's session cookie and shows the page.
function sessionPayload(profile) {
  return {
    studentId: profile.studentId,
    // roll is kept for Workers deployed before usernames; it is the username.
    roll: profile.username,
    username: profile.username,
    name: profile.name,
    className: profile.className,
    database: profile.database,
    version: profile.credentialsVersion,
  };
}

function optionalClassId(body) {
  return 'classId' in body ? classIdOrNull(body.classId) : undefined;
}

function requireString(body, field) {
  const value = body[field];
  if (typeof value !== 'string') throw new ValidationError(`${field} is required`);
  return value;
}

// Students one new season request may reset.
const MAX_SEASON_RESET = 10;

export async function createGateway(config, { logger = console } = {}) {
  await ensureAdminSchema(config.mysql);
  const pool = createAdminPool(config.mysql);

  let runner;
  const store = new StudentStore({
    pool,
    config,
    onStudentDisconnect: (studentId) => runner.closeSession(studentId),
  });
  runner = new QueryRunner({ config, adminPool: pool, store });
  try {
    await store.ensurePracticalAccess({ logger });
  } catch (error) {
    await runner.closeAll();
    await pool.end();
    throw error;
  }
  const policy = new AccessPolicy(store);
  const answers = new AnswerRunner({ config, adminPool: pool });
  const sandboxes = new SandboxManager({ config, adminPool: pool, answers, logger });
  const java = createJavaClient({ socketPath: config.javaRunnerSocket, logger });
  const progress = new ProgressStore({ pool, config, answers, sandboxes, queries: runner, java, logger });
  try {
    await progress.ensureSchema();
    await migrateAdminDatabase(pool, config.mysql.adminDatabase, { logger });
    await sandboxes.ensureAccount();
    // A template half made when the gateway stopped would look complete;
    // they are all rebuilt when needed.
    await sandboxes.dropTemplates();
  } catch (error) {
    await runner.closeAll();
    await pool.end();
    throw error;
  }
  progress.startPurgeSchedule();
  const verifier = new SignatureVerifier(config.sharedSecret);
  const activity = createActivityRecorder({ file: config.activityFile, logger });

  const loginFailuresByStudent = new RateLimiter({ limit: 10, windowMs: TEN_MINUTES });
  // Every student in a lab shares the school's public IP, so the per-IP
  // limit is generous; it only stops someone guessing across many rolls.
  const loginFailuresByIp = new RateLimiter({ limit: 200, windowMs: TEN_MINUTES });
  const queriesByStudent = new RateLimiter({ limit: config.limits.queriesPerMinute, windowMs: 60000 });

  async function assertNetworkAllowed(ip) {
    if (!(await policy.allows(ip))) {
      throw new HttpError(403, 'The console is open only on the school network right now. Ask your teacher.');
    }
  }

  function limitStudent(studentId) {
    const retry = queriesByStudent.hit(studentId);
    if (retry) throw new TooManyRequestsError(`Slow down: wait ${retry} second(s) before the next query.`, retry);
  }

  // Checks the network policy, that the student still exists and that their
  // username and password have not changed since they logged in. Returns
  // their profile.
  async function requireStudent(body) {
    await assertNetworkAllowed(typeof body.ip === 'string' ? body.ip : '');
    const studentId = normalizeRoll(body.studentId);
    const profile = await store.profile(studentId);
    if (!profile) throw new HttpError(401, 'Your account no longer exists. Ask your teacher.');
    if (profile.credentialsVersion !== sessionVersion(body)) {
      throw new HttpError(401, 'Your teacher changed your username or password. Log in again.');
    }
    return profile;
  }

  // The student a teacher request is about: by internal id, or by username
  // from pages made before usernames could change.
  async function teacherStudentId(body) {
    if (body.studentId !== undefined) return normalizeRoll(body.studentId);
    return store.idForUsername(normalizeUsername(body.roll).username);
  }

  const routes = {
    async 'student/login'(body) {
      const ip = typeof body.ip === 'string' ? body.ip : '';
      await assertNetworkAllowed(ip);
      const password = requireString(body, 'password');
      let username;
      try {
        ({ username } = normalizeUsername(body.username ?? body.roll));
      } catch {
        throw new HttpError(401, 'Wrong username or password');
      }
      const retry = loginFailuresByStudent.blocked(username) || loginFailuresByIp.blocked(ip);
      if (retry) {
        throw new TooManyRequestsError(`Too many wrong attempts. Try again in ${Math.ceil(retry / 60)} minute(s).`, retry);
      }
      const student = await store.findForLogin(username);
      const ok = await verifyPassword(password, student?.password_hash ?? (await dummyHash()));
      if (!student || !ok) {
        loginFailuresByStudent.hit(username);
        loginFailuresByIp.hit(ip);
        throw new HttpError(401, 'Wrong username or password');
      }
      loginFailuresByStudent.reset(username);
      await store.recordLogin(student.student_id);
      return sessionPayload(await store.profile(student.student_id));
    },

    async 'student/query'(body) {
      const student = await requireStudent(body);
      limitStudent(student.studentId);
      const sql = requireString(body, 'sql');
      const response = await runner.run(student.studentId, sql, { database: normalizeDatabaseChoice(body.database) });
      await progress.logRun({ student, sql, database: response.database, response });
      return response;
    },

    // Free practice in Java: compiles and runs the student's program on the
    // input they typed. Counts against the same per-minute limit as queries.
    async 'student/java/run'(body) {
      const student = await requireStudent(body);
      limitStudent(student.studentId);
      const source = requireString(body, 'source');
      if (source.trim() === '') throw new ValidationError('Type a program first');
      const input = body.input === undefined ? '' : requireString(body, 'input');
      // During an SQL practical students work on its questions, not free
      // Java. In a Java practical they try their program on their own input.
      const practical = await progress.runningSessionFor(student.classId);
      if (practical && practical.language !== 'java') {
        throw new HttpError(409, 'A practical is running, so Java practice is closed until your teacher stops it.');
      }
      const response = await java.run(source, [input]);
      const problem = javaRunProblem(response);
      await progress.logRun({ student, sql: source, language: 'java', problem });
      return response.compile.ok ? { compile: response.compile, run: response.runs[0] } : { compile: response.compile };
    },

    // Free practice in Python, like Java above: the program runs on the
    // input the student typed. There are no Python practicals, so a running
    // practical closes it.
    async 'student/python/run'(body) {
      const student = await requireStudent(body);
      limitStudent(student.studentId);
      const source = requireString(body, 'source');
      if (source.trim() === '') throw new ValidationError('Type a program first');
      const input = body.input === undefined ? '' : requireString(body, 'input');
      const practical = await progress.runningSessionFor(student.classId);
      if (practical) {
        throw new HttpError(409, 'A practical is running, so Python practice is closed until your teacher stops it.');
      }
      const response = await java.runPython(source, [input]);
      const run = response.runs[0];
      await progress.logRun({ student, sql: source, language: 'python', problem: pythonRunProblem(run) });
      return { run };
    },

    async 'student/databases'(body) {
      const student = await requireStudent(body);
      return store.databasesFor(student.studentId);
    },

    // Checks a saved login is still valid (page reload) and returns the
    // student's current name and class. Not 'student/check', which is the
    // answer check in progress-routes.js.
    async 'student/session'(body) {
      return sessionPayload(await requireStudent(body));
    },

    // The student's own name, asked once at their first login.
    async 'student/name'(body) {
      const student = await requireStudent(body);
      await store.setOwnName(student.studentId, body.name);
      return sessionPayload(await store.profile(student.studentId));
    },

    async 'teacher/students'() {
      return {
        students: await store.list(),
        ...(await store.listClasses()),
        quotaBytes: config.limits.dbQuotaBytes,
      };
    },

    async 'teacher/import'(body) {
      const records = parseStudentCsv(requireString(body, 'csv'), { maxStudents: config.limits.maxStudents });
      return store.importStudents(records);
    },

    async 'teacher/student/update'(body) {
      return { student: await store.updateStudent(await teacherStudentId(body), body.changes) };
    },

    async 'teacher/reset'(body) {
      if (body.all === true) return { reset: await store.resetAll({ classId: optionalClassId(body) }) };
      await store.reset(await teacherStudentId(body));
      return { reset: 1 };
    },

    // New season: deletes all data of these students but keeps their
    // username, password and class. The page sends a few students at a time,
    // since each can have a year of workspaces to drop.
    async 'teacher/season/reset'(body) {
      const { studentIds } = body;
      if (!Array.isArray(studentIds) || studentIds.length === 0 || studentIds.length > MAX_SEASON_RESET) {
        throw new ValidationError(`studentIds must list 1 to ${MAX_SEASON_RESET} students`);
      }
      const ids = [...new Set(studentIds.map(normalizeRoll))];
      await progress.requireNoPracticalFor(ids);
      let reset = 0;
      for (const id of ids) {
        if (!(await store.exists(id))) continue; // deleted in the meantime
        await store.startAfresh(id);
        await progress.clearStudent(id);
        reset += 1;
      }
      return { reset };
    },

    async 'teacher/delete'(body) {
      await store.remove(await teacherStudentId(body));
      return { deleted: 1 };
    },

    async 'teacher/classes'() {
      return store.listClasses();
    },

    async 'teacher/class/save'(body) {
      const id = body.id === undefined || body.id === null ? null : classIdOrNull(body.id, 'id');
      return { class: await store.saveClass(id, body.name) };
    },

    async 'teacher/class/delete'(body) {
      const id = classIdOrNull(body.id ?? null, 'id');
      if (id === null) throw new ValidationError('id is required');
      await store.deleteClass(id);
      return { deleted: 1 };
    },

    async 'teacher/query'(body) {
      return runner.runTeacher(requireString(body, 'sql'), { database: normalizeDatabaseChoice(body.database) });
    },

    async 'teacher/practicals'() {
      return { databases: await store.listPracticals() };
    },

    async 'teacher/settings/get'() {
      return policy.get();
    },

    async 'teacher/settings/set'(body) {
      return policy.set(body.policy);
    },

    ...progressRoutes({ progress, requireStudent, limitStudent, teacherStudentId }),
  };

  async function handle(req, res) {
    const url = new URL(req.url, 'http://gateway.invalid');
    if (req.method === 'GET' && url.pathname === '/v1/health') {
      await pool.query('SELECT 1');
      sendJson(res, 200, { ok: true });
      return;
    }
    const route = url.pathname.startsWith('/v1/') ? routes[url.pathname.slice(4)] : undefined;
    if (!route) throw new HttpError(404, 'Not found');
    if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed');

    const raw = await readBody(req);
    const problem = verifier.verify({
      timestamp: req.headers[TIMESTAMP_HEADER],
      signature: req.headers[SIGNATURE_HEADER],
      method: req.method,
      path: url.pathname,
      body: raw,
    });
    if (problem) {
      logger.warn(`Rejected request to ${url.pathname}: ${problem}`);
      throw new HttpError(401, 'Unauthorized');
    }

    let body;
    try {
      body = raw === '' ? {} : JSON.parse(raw);
    } catch {
      throw new HttpError(400, 'Body must be JSON');
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      throw new HttpError(400, 'Body must be a JSON object');
    }
    activity.record(url.pathname.slice(4));
    sendJson(res, 200, await route(body));
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((error) => {
      if (res.headersSent) {
        res.destroy(error);
        return;
      }
      const status = Number.isInteger(error.status) ? error.status : 500;
      if (status >= 500) logger.error(`Error handling ${req.method} ${req.url}`, error);
      const payload = { error: status >= 500 ? 'Internal error in the query gateway' : error.message };
      if (error.details) payload.details = error.details;
      const headers = error.retryAfterSeconds ? { 'retry-after': String(error.retryAfterSeconds) } : {};
      sendJson(res, status, payload, headers);
    });
  });
  server.requestTimeout = config.limits.queryTimeoutMs * config.limits.maxStatements + 30000;

  async function close() {
    await new Promise((resolve) => server.close(() => resolve()));
    await runner.closeAll();
    progress.close();
    for (const limiter of [loginFailuresByStudent, loginFailuresByIp, queriesByStudent]) {
      limiter.close();
    }
    verifier.close();
    await pool.end();
  }

  return { server, store, runner, policy, progress, close };
}
