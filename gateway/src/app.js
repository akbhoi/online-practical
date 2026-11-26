import { createServer } from 'node:http';
import { AccessPolicy } from './access-policy.js';
import { createActivityRecorder } from './activity.js';
import { createAdminPool, ensureAdminSchema } from './admin-db.js';
import { AnswerRunner } from './answer-runner.js';
import { parseStudentCsv } from './csv.js';
import { databaseName, normalizeDatabaseChoice, normalizeRoll, ValidationError } from './identity.js';
import { dummyHash, verifyPassword } from './passwords.js';
import { ProgressStore } from './progress.js';
import { progressRoutes } from './progress-routes.js';
import { QueryRunner } from './query-runner.js';
import { RateLimiter, TooManyRequestsError } from './rate-limit.js';
import { SIGNATURE_HEADER, SignatureVerifier, TIMESTAMP_HEADER } from './signing.js';
import { StudentStore } from './students.js';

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

function requireString(body, field) {
  const value = body[field];
  if (typeof value !== 'string') throw new ValidationError(`${field} is required`);
  return value;
}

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
  const progress = new ProgressStore({
    pool,
    config,
    answers: new AnswerRunner({ config, adminPool: pool }),
    logger,
  });
  await progress.ensureSchema();
  progress.startPurgeSchedule();
  const verifier = new SignatureVerifier(config.sharedSecret);
  const activity = createActivityRecorder({ file: config.activityFile, logger });

  const loginFailuresByStudent = new RateLimiter({ limit: 10, windowMs: TEN_MINUTES });
  // Every student in a lab shares the school's public IP, so the per-IP
  // limit is generous; it only stops someone guessing across many rolls.
  const loginFailuresByIp = new RateLimiter({ limit: 200, windowMs: TEN_MINUTES });
  const teacherLoginFailures = new RateLimiter({ limit: 10, windowMs: TEN_MINUTES });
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

  async function requireStudent(body) {
    await assertNetworkAllowed(typeof body.ip === 'string' ? body.ip : '');
    const studentId = normalizeRoll(body.studentId);
    if (!(await store.exists(studentId))) {
      throw new HttpError(401, 'Your account no longer exists. Ask your teacher.');
    }
    return studentId;
  }

  const routes = {
    async 'student/login'(body) {
      const ip = typeof body.ip === 'string' ? body.ip : '';
      await assertNetworkAllowed(ip);
      const password = requireString(body, 'password');
      let studentId;
      try {
        studentId = normalizeRoll(body.roll);
      } catch {
        throw new HttpError(401, 'Wrong roll number or password');
      }
      const retry = loginFailuresByStudent.blocked(studentId) || loginFailuresByIp.blocked(ip);
      if (retry) {
        throw new TooManyRequestsError(`Too many wrong attempts. Try again in ${Math.ceil(retry / 60)} minute(s).`, retry);
      }
      const student = await store.findForLogin(studentId);
      const ok = await verifyPassword(password, student?.password_hash ?? (await dummyHash()));
      if (!student || !ok) {
        loginFailuresByStudent.hit(studentId);
        loginFailuresByIp.hit(ip);
        throw new HttpError(401, 'Wrong roll number or password');
      }
      loginFailuresByStudent.reset(studentId);
      await store.recordLogin(studentId);
      return { studentId, roll: student.roll, name: student.name, database: databaseName(studentId) };
    },

    async 'student/query'(body) {
      await assertNetworkAllowed(typeof body.ip === 'string' ? body.ip : '');
      const studentId = normalizeRoll(body.studentId);
      if (!(await store.exists(studentId))) {
        throw new HttpError(401, 'Your account no longer exists. Ask your teacher.');
      }
      limitStudent(studentId);
      const sql = requireString(body, 'sql');
      const response = await runner.run(studentId, sql, { database: normalizeDatabaseChoice(body.database) });
      await progress.logRun({ studentId, sql, database: response.database, response });
      return response;
    },

    async 'student/databases'(body) {
      await assertNetworkAllowed(typeof body.ip === 'string' ? body.ip : '');
      const studentId = normalizeRoll(body.studentId);
      if (!(await store.exists(studentId))) throw new HttpError(401, 'Your account no longer exists.');
      return store.databasesFor(studentId);
    },

    // Checks a saved login is still valid (page reload). Not 'student/check',
    // which is the answer check in progress-routes.js.
    async 'student/session'(body) {
      await assertNetworkAllowed(typeof body.ip === 'string' ? body.ip : '');
      const studentId = normalizeRoll(body.studentId);
      if (!(await store.exists(studentId))) throw new HttpError(401, 'Your account no longer exists.');
      return { ok: true };
    },

    async 'teacher/login'(body) {
      const ip = typeof body.ip === 'string' ? body.ip : '';
      const retry = teacherLoginFailures.blocked('teacher');
      if (retry) {
        throw new TooManyRequestsError(`Too many wrong attempts. Try again in ${Math.ceil(retry / 60)} minute(s).`, retry);
      }
      const ok = await verifyPassword(requireString(body, 'password'), config.teacherPasswordHash);
      if (!ok) {
        teacherLoginFailures.hit('teacher');
        logger.warn(`Failed teacher login from ${ip || 'unknown IP'}`);
        throw new HttpError(401, 'Wrong teacher password');
      }
      return { ok: true };
    },

    async 'teacher/students'() {
      return { students: await store.list(), quotaBytes: config.limits.dbQuotaBytes };
    },

    async 'teacher/import'(body) {
      const records = parseStudentCsv(requireString(body, 'csv'), { maxStudents: config.limits.maxStudents });
      return store.importStudents(records);
    },

    async 'teacher/reset'(body) {
      if (body.all === true) return { reset: await store.resetAll() };
      await store.reset(normalizeRoll(body.roll));
      return { reset: 1 };
    },

    async 'teacher/delete'(body) {
      await store.remove(normalizeRoll(body.roll));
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

    ...progressRoutes({ progress, requireStudent, limitStudent }),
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
    for (const limiter of [loginFailuresByStudent, loginFailuresByIp, teacherLoginFailures, queriesByStudent]) {
      limiter.close();
    }
    verifier.close();
    await pool.end();
  }

  return { server, store, runner, policy, progress, close };
}
