import { callGateway, GatewayError, gatewayHealthy, type GatewayEnv } from './gateway';
import { verifyTurnstile, type TurnstileEnv } from './turnstile';
import { openLiveSocket, publishHints, type Hint, type LiveEnv } from './live';
import {
  PowerError,
  powerConfigured,
  powerState,
  startVm,
  stopVm,
  vmStatus,
  type PowerEnv,
  type PowerState,
} from './power';
import {
  clearedCookie,
  COOKIE_NAMES,
  createSessionToken,
  hmacKey,
  readCookie,
  readSessionToken,
  SESSION_SECONDS,
  sessionCookie,
  type Role,
  type StudentSession,
} from './session';

export { LiveHub } from './live';

export interface Env extends GatewayEnv, PowerEnv, TurnstileEnv, LiveEnv {
  /** Exact origin of the console front end, e.g. https://sql.example.com */
  ALLOWED_ORIGIN: string;
  /** At least 32 random characters; signs session cookies. */
  SESSION_SECRET: string;
  /**
   * The teacher password, 10+ characters. Checked here rather than on the VM
   * so the teacher can log in (and power the VM on) while the VM is off.
   */
  TEACHER_PASSWORD: string;
  /** Rate limit binding for teacher login attempts (wrangler.toml). */
  LOGIN_LIMITER?: RateLimit;
}

const MAX_BODY_BYTES = 512 * 1024;
const MIN_SECRET_LENGTH = 32;
const MIN_TEACHER_PASSWORD_LENGTH = 10;
const encoder = new TextEncoder();

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

function checkConfig(env: Env): void {
  const missing: string[] = [];
  if (!env.ALLOWED_ORIGIN) missing.push('ALLOWED_ORIGIN');
  if (!env.GATEWAY_URL) missing.push('GATEWAY_URL');
  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < MIN_SECRET_LENGTH) missing.push('SESSION_SECRET (32+ chars)');
  if (!env.GATEWAY_SHARED_SECRET || env.GATEWAY_SHARED_SECRET.length < MIN_SECRET_LENGTH) {
    missing.push('GATEWAY_SHARED_SECRET (32+ chars)');
  }
  if (!env.TEACHER_PASSWORD || env.TEACHER_PASSWORD.length < MIN_TEACHER_PASSWORD_LENGTH) {
    missing.push(`TEACHER_PASSWORD (${MIN_TEACHER_PASSWORD_LENGTH}+ chars)`);
  }
  if (Boolean(env.CF_ACCESS_CLIENT_ID) !== Boolean(env.CF_ACCESS_CLIENT_SECRET)) {
    missing.push('both CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET');
  }
  if (missing.length > 0) {
    console.error(`Worker is missing configuration: ${missing.join(', ')}`);
    throw new HttpError(500, 'The console is not configured yet. Tell your teacher.');
  }
}

function corsHeaders(env: Env): Record<string, string> {
  if (!env.ALLOWED_ORIGIN) return {};
  return {
    'access-control-allow-origin': env.ALLOWED_ORIGIN,
    'access-control-allow-credentials': 'true',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'content-type',
    'access-control-max-age': '600',
    vary: 'Origin',
  };
}

function json(env: Env, status: number, payload: unknown, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...corsHeaders(env),
      ...extraHeaders,
    },
  });
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  const contentType = request.headers.get('content-type') ?? '';
  if (!contentType.toLowerCase().startsWith('application/json')) {
    throw new HttpError(415, 'Requests must be JSON');
  }
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (declared > MAX_BODY_BYTES) throw new HttpError(413, 'Request is too large');
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) throw new HttpError(413, 'Request is too large');
  try {
    const parsed: unknown = text === '' ? {} : JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object');
    return parsed as Record<string, unknown>;
  } catch {
    throw new HttpError(400, 'Request body must be a JSON object');
  }
}

// The database picked in the console: absent, or a string the gateway
// validates further.
function databaseChoice(body: Record<string, unknown>): string | undefined {
  if (body.database === undefined || body.database === null) return undefined;
  if (typeof body.database !== 'string') throw new HttpError(400, 'database must be text');
  return body.database;
}

function clientIp(request: Request): string {
  return request.headers.get('cf-connecting-ip') ?? '';
}

// What the gateway needs to know who a student request is from: their key,
// their credentials version (so a changed password ends the session) and
// their IP for the network policy.
function studentCaller(request: Request, session: StudentSession): Record<string, unknown> {
  return { studentId: session.studentId, version: session.version ?? 0, ip: clientIp(request) };
}

/** A student's current details, as the gateway returns them. */
interface StudentProfile {
  studentId: string;
  username: string;
  name: string | null;
  className: string | null;
  database: string;
  version: number;
}

// What the student page is told about the logged-in student.
function profileForPage(profile: StudentProfile): Record<string, unknown> {
  return {
    roll: profile.username,
    username: profile.username,
    name: profile.name,
    className: profile.className,
    database: profile.database,
  };
}

async function requireSession<R extends Role>(request: Request, env: Env, role: R) {
  const token = readCookie(request, COOKIE_NAMES[role]);
  const session = token ? await readSessionToken(env.SESSION_SECRET, token, role) : null;
  if (!session) {
    throw new HttpError(401, role === 'teacher' ? 'Please log in as the teacher.' : 'Please log in again.');
  }
  return session as R extends 'student' ? StudentSession : Extract<typeof session, { role: 'teacher' }>;
}

function expiry(role: Role): number {
  return Math.floor(Date.now() / 1000) + SESSION_SECONDS[role];
}

type Handler = (request: Request, env: Env, ctx: ExecutionContext) => Promise<Response>;

interface PowerStatus {
  configured: boolean;
  state?: PowerState;
  vm?: string;
}

async function powerStatus(env: Env, { fresh = false } = {}): Promise<PowerStatus> {
  if (!powerConfigured(env)) return { configured: false };
  const vm = await vmStatus(env, { fresh });
  const healthy = vm === 'RUNNING' ? await gatewayHealthy(env) : false;
  return { configured: true, state: powerState(vm, healthy), vm };
}

// crypto.subtle.verify compares in constant time, so the password cannot be
// guessed one character at a time from response times.
async function samePassword(env: Env, given: string, expected: string): Promise<boolean> {
  const key = await hmacKey(env.SESSION_SECRET);
  const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(expected));
  return crypto.subtle.verify('HMAC', key, mac, encoder.encode(given));
}

// The teacher password is a Worker secret (write-only: nobody can read it
// back), so it needs no slow hash; guessing is limited by LOGIN_LIMITER.
// Without the binding, teacher login is refused rather than left unlimited.
async function checkTeacherPassword(request: Request, env: Env, body: Record<string, unknown>): Promise<void> {
  if (!env.TURNSTILE_SECRET_KEY) {
    console.error('TURNSTILE_SECRET_KEY is not set; refusing teacher login');
    throw new HttpError(503, 'Teacher login is not available: the human check (Turnstile) is not configured.');
  }
  if (!env.LOGIN_LIMITER) {
    console.error('The LOGIN_LIMITER rate limit binding is missing; refusing teacher login');
    throw new HttpError(503, 'Teacher login is not available: the console has no login rate limit configured.');
  }
  const { success } = await env.LOGIN_LIMITER.limit({ key: `teacher-login:${clientIp(request)}` });
  if (!success) throw new HttpError(429, 'Too many attempts. Wait a minute and try again.');
  // Turnstile tokens are single use; the page gets a new one after every try.
  const human = await verifyTurnstile(env, body.turnstileToken, {
    ip: clientIp(request),
    expectedHostname: new URL(env.ALLOWED_ORIGIN).hostname,
  });
  if (!human.ok) {
    if (human.reason === 'unavailable') {
      throw new HttpError(503, 'Could not reach the human check service. Try again in a moment.');
    }
    throw new HttpError(
      403,
      human.reason === 'missing' ? 'Complete the "verify you are human" check first.' : 'The human check failed or expired. Try again.',
      'turnstile',
    );
  }
  const password = body.password;
  if (typeof password !== 'string' || !(await samePassword(env, password, env.TEACHER_PASSWORD))) {
    console.warn(`Failed teacher login from ${clientIp(request) || 'unknown IP'}`);
    throw new HttpError(401, 'Wrong teacher password');
  }
}

// When the gateway cannot be reached, says whether that is because the VM is
// off or still starting, so students and the teacher see why. Returns null
// when the VM is running (then the gateway's own error stands) or power
// control is not set up.
async function labDownReason(env: Env, teacher: boolean): Promise<{ code: string; message: string } | null> {
  if (!powerConfigured(env)) return null;
  let vm: string;
  try {
    vm = await vmStatus(env);
  } catch (error) {
    console.error('Could not read the VM status while the gateway was down', error);
    return null;
  }
  const state = powerState(vm, false);
  if (state === 'off' || state === 'stopping') {
    return {
      code: 'lab_off',
      message: teacher
        ? 'The lab server is switched off. Press Power on to start it.'
        : 'The lab server is switched off. Ask your teacher to turn it on.',
    };
  }
  if (state === 'starting') {
    return { code: 'lab_starting', message: 'The lab server is starting. Try again in a minute.' };
  }
  return null;
}

// A teacher route that passes the named body fields to a gateway route.
// Only listed fields are forwarded; the gateway validates their values.
function teacherRoute(gatewayPath: string, fields: string[] = []): Handler {
  return async (request, env) => {
    await requireSession(request, env, 'teacher');
    const body = request.method === 'POST' ? await readJson(request) : {};
    const payload: Record<string, unknown> = {};
    for (const field of fields) if (field in body) payload[field] = body[field];
    return json(env, 200, await callGateway(env, gatewayPath, payload));
  };
}

const routes: Record<string, Handler> = {
  // The live-update socket (live.ts). Browsers always send Origin with a
  // WebSocket and CORS does not cover sockets, so the origin must match
  // exactly; the cookie says who is connecting. A page holding both cookies
  // (one browser used as teacher and student) asks for the role it wants.
  'GET /api/live': async (request, env) => {
    if (request.headers.get('origin') !== env.ALLOWED_ORIGIN) {
      throw new HttpError(403, 'Live updates must come from the console page');
    }
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      throw new HttpError(426, 'Live updates need a WebSocket');
    }
    const role = new URL(request.url).searchParams.get('role');
    if (role !== 'teacher' && role !== 'student') throw new HttpError(400, 'role must be teacher or student');
    const session = role === 'teacher'
      ? await requireSession(request, env, 'teacher')
      : await requireSession(request, env, 'student');
    const identity = session.role === 'teacher'
      ? { role: 'teacher' as const, exp: session.exp }
      : { role: 'student' as const, studentId: session.studentId, exp: session.exp };
    const response = await openLiveSocket(env, request, identity);
    if (!response) throw new HttpError(503, 'Live updates are not set up on this console.');
    return response;
  },

  // Public: shows the VM's state on the login pages. Reveals nothing else.
  'GET /api/power/status': async (_request, env) => json(env, 200, await powerStatus(env)),

  'POST /api/teacher/power/start': async (request, env) => {
    await requireSession(request, env, 'teacher');
    if (!powerConfigured(env)) throw new HttpError(501, 'Power control is not set up for this console.');
    const vm = await vmStatus(env, { fresh: true });
    if (vm === 'STOPPING' || vm === 'SUSPENDING') {
      throw new HttpError(409, 'The lab server is still shutting down. Try again in a minute.');
    }
    if (vm === 'SUSPENDED') {
      throw new HttpError(409, 'The lab server is suspended. Resume it in the Google Cloud console.');
    }
    if (vm === 'TERMINATED' || vm === 'STOPPED') {
      console.log('Powering on the VM');
      await startVm(env);
    }
    return json(env, 200, await powerStatus(env, { fresh: true }));
  },

  'POST /api/teacher/power/stop': async (request, env) => {
    await requireSession(request, env, 'teacher');
    if (!powerConfigured(env)) throw new HttpError(501, 'Power control is not set up for this console.');
    const body = await readJson(request);
    if (body.force !== true) {
      let running: unknown = null;
      try {
        ({ running } = await callGateway<{ running: unknown }>(env, '/v1/teacher/session/list', {}));
      } catch (error) {
        // A gateway that does not answer cannot be running a practical.
        if (!(error instanceof GatewayError)) throw error;
      }
      // The gateway lists every running practical (one per class); older
      // gateways return the one running practical or null. A stopped
      // practical does not keep the VM on: its work is saved in MySQL.
      const live = (Array.isArray(running) ? running : [running]).filter(Boolean);
      if (live.length > 0) {
        throw new HttpError(409, 'A practical is running. Stop it first, or confirm to power off anyway.', 'practical_running');
      }
    }
    const vm = await vmStatus(env, { fresh: true });
    if (vm === 'RUNNING' || vm === 'STAGING' || vm === 'PROVISIONING') {
      console.log('Powering off the VM');
      await stopVm(env);
    }
    return json(env, 200, await powerStatus(env, { fresh: true }));
  },

  'POST /api/login': async (request, env) => {
    const body = await readJson(request);
    const result = await callGateway<StudentProfile>(env, '/v1/student/login', {
      username: body.username ?? body.roll,
      password: body.password,
      ip: clientIp(request),
    });
    const session: StudentSession = {
      role: 'student',
      studentId: result.studentId,
      roll: result.username,
      name: result.name,
      database: result.database,
      version: result.version,
      exp: expiry('student'),
    };
    const token = await createSessionToken(env.SESSION_SECRET, session);
    return json(env, 200, profileForPage(result), { 'set-cookie': sessionCookie('student', token) });
  },

  'POST /api/logout': async (_request, env) =>
    json(env, 200, { ok: true }, { 'set-cookie': clearedCookie('student') }),

  // The gateway's answer is fresh, so a name or class the teacher changed
  // shows after a reload.
  'GET /api/me': async (request, env) => {
    const session = await requireSession(request, env, 'student');
    const profile = await callGateway<StudentProfile>(env, '/v1/student/session', studentCaller(request, session));
    return json(env, 200, profileForPage(profile));
  },

  // The student's own name, typed once at their first login.
  'POST /api/name': async (request, env) => {
    const session = await requireSession(request, env, 'student');
    const body = await readJson(request);
    if (typeof body.name !== 'string') throw new HttpError(400, 'name is required');
    const profile = await callGateway<StudentProfile>(env, '/v1/student/name', {
      ...studentCaller(request, session),
      name: body.name,
    });
    return json(env, 200, profileForPage(profile));
  },

  'POST /api/query': async (request, env) => {
    const session = await requireSession(request, env, 'student');
    const body = await readJson(request);
    if (typeof body.sql !== 'string') throw new HttpError(400, 'sql is required');
    const result = await callGateway(env, '/v1/student/query', {
      ...studentCaller(request, session),
      sql: body.sql,
      database: databaseChoice(body),
    });
    return json(env, 200, result);
  },

  // Java free practice: the program and what it reads from System.in.
  'POST /api/java/run': async (request, env) => {
    const session = await requireSession(request, env, 'student');
    const body = await readJson(request);
    if (typeof body.source !== 'string') throw new HttpError(400, 'source is required');
    if (body.input !== undefined && typeof body.input !== 'string') throw new HttpError(400, 'input must be text');
    const result = await callGateway(env, '/v1/student/java/run', {
      ...studentCaller(request, session),
      source: body.source,
      input: body.input ?? '',
    });
    return json(env, 200, result);
  },

  // Python free practice: the program and what it reads with input().
  'POST /api/python/run': async (request, env) => {
    const session = await requireSession(request, env, 'student');
    const body = await readJson(request);
    if (typeof body.source !== 'string') throw new HttpError(400, 'source is required');
    if (body.input !== undefined && typeof body.input !== 'string') throw new HttpError(400, 'input must be text');
    const result = await callGateway(env, '/v1/student/python/run', {
      ...studentCaller(request, session),
      source: body.source,
      input: body.input ?? '',
    });
    return json(env, 200, result);
  },

  'GET /api/databases': async (request, env) => {
    const session = await requireSession(request, env, 'student');
    return json(
      env,
      200,
      await callGateway(env, '/v1/student/databases', studentCaller(request, session)),
    );
  },

  'GET /api/worksheet': async (request, env) => {
    const session = await requireSession(request, env, 'student');
    return json(env, 200, await callGateway(env, '/v1/student/worksheet', studentCaller(request, session)));
  },

  'POST /api/check': async (request, env) => {
    const session = await requireSession(request, env, 'student');
    const body = await readJson(request);
    if (typeof body.sql !== 'string') throw new HttpError(400, 'sql is required');
    return json(env, 200, await callGateway(env, '/v1/student/check', {
      ...studentCaller(request, session),
      questionId: body.questionId,
      sql: body.sql,
    }));
  },
  'POST /api/submit': async (request, env) => {
    const session = await requireSession(request, env, 'student');
    const body = await readJson(request);
    if (typeof body.sql !== 'string') throw new HttpError(400, 'sql is required');
    return json(env, 200, await callGateway(env, '/v1/student/submit', {
      ...studentCaller(request, session),
      questionId: body.questionId,
      sql: body.sql,
    }));
  },

  'POST /api/workspace/reset': async (request, env) => {
    const session = await requireSession(request, env, 'student');
    const body = await readJson(request);
    return json(env, 200, await callGateway(env, '/v1/student/workspace/reset', {
      ...studentCaller(request, session),
      questionId: body.questionId,
    }));
  },

  'POST /api/teacher/login': async (request, env) => {
    const body = await readJson(request);
    await checkTeacherPassword(request, env, body);
    const token = await createSessionToken(env.SESSION_SECRET, { role: 'teacher', exp: expiry('teacher') });
    return json(env, 200, { ok: true }, { 'set-cookie': sessionCookie('teacher', token) });
  },

  'POST /api/teacher/logout': async (_request, env) =>
    json(env, 200, { ok: true }, { 'set-cookie': clearedCookie('teacher') }),

  'GET /api/teacher/me': async (request, env) => {
    await requireSession(request, env, 'teacher');
    return json(env, 200, { ok: true, ip: clientIp(request) });
  },

  'GET /api/teacher/students': async (request, env) => {
    await requireSession(request, env, 'teacher');
    return json(env, 200, await callGateway(env, '/v1/teacher/students', {}));
  },

  'POST /api/teacher/import': async (request, env) => {
    await requireSession(request, env, 'teacher');
    const body = await readJson(request);
    return json(env, 200, await callGateway(env, '/v1/teacher/import', { csv: body.csv }));
  },

  'POST /api/teacher/reset': teacherRoute('/v1/teacher/reset', ['all', 'classId', 'studentId', 'roll']),
  'POST /api/teacher/season/reset': teacherRoute('/v1/teacher/season/reset', ['studentIds']),
  'POST /api/teacher/delete': teacherRoute('/v1/teacher/delete', ['studentId', 'roll']),
  'POST /api/teacher/student/update': teacherRoute('/v1/teacher/student/update', ['studentId', 'changes']),
  'GET /api/teacher/classes': teacherRoute('/v1/teacher/classes'),
  'POST /api/teacher/class/save': teacherRoute('/v1/teacher/class/save', ['id', 'name']),
  'POST /api/teacher/class/delete': teacherRoute('/v1/teacher/class/delete', ['id']),

  'POST /api/teacher/query': async (request, env) => {
    await requireSession(request, env, 'teacher');
    const body = await readJson(request);
    if (typeof body.sql !== 'string') throw new HttpError(400, 'sql is required');
    return json(env, 200, await callGateway(env, '/v1/teacher/query', { sql: body.sql, database: databaseChoice(body) }));
  },

  'GET /api/teacher/practicals': async (request, env) => {
    await requireSession(request, env, 'teacher');
    return json(env, 200, await callGateway(env, '/v1/teacher/practicals', {}));
  },

  'GET /api/teacher/settings': async (request, env) => {
    await requireSession(request, env, 'teacher');
    return json(env, 200, await callGateway(env, '/v1/teacher/settings/get', {}));
  },

  'POST /api/teacher/settings': async (request, env) => {
    await requireSession(request, env, 'teacher');
    const body = await readJson(request);
    return json(env, 200, await callGateway(env, '/v1/teacher/settings/set', { policy: body.policy }));
  },

  'GET /api/teacher/worksheets': teacherRoute('/v1/teacher/worksheets'),
  'POST /api/teacher/worksheet/get': teacherRoute('/v1/teacher/worksheet/get', ['id']),
  'POST /api/teacher/worksheet/save': teacherRoute('/v1/teacher/worksheet/save', ['id', 'worksheet']),
  'POST /api/teacher/worksheet/delete': teacherRoute('/v1/teacher/worksheet/delete', ['id']),
  'GET /api/teacher/sessions': teacherRoute('/v1/teacher/session/list'),
  'POST /api/teacher/session/start': teacherRoute('/v1/teacher/session/start', ['title', 'worksheetId', 'classId']),
  'POST /api/teacher/session/end': teacherRoute('/v1/teacher/session/end', ['sessionId']),
  'POST /api/teacher/session/resume': teacherRoute('/v1/teacher/session/resume', ['sessionId']),
  'POST /api/teacher/session/delete': teacherRoute('/v1/teacher/session/delete', ['sessionId']),
  'POST /api/teacher/session/overview': teacherRoute('/v1/teacher/session/overview', ['sessionId']),
  'POST /api/teacher/session/recheck': teacherRoute('/v1/teacher/session/recheck', ['sessionId']),
  'POST /api/teacher/session/export': teacherRoute('/v1/teacher/session/export', ['sessionId']),
  'POST /api/teacher/student-activity': teacherRoute('/v1/teacher/student-activity', ['sessionId', 'studentId', 'roll']),
  'GET /api/teacher/history/stats': teacherRoute('/v1/teacher/history/stats'),
  'POST /api/teacher/history/retention': teacherRoute('/v1/teacher/history/retention', ['days']),
  'POST /api/teacher/history/clear': teacherRoute('/v1/teacher/history/clear', ['confirm']),
};

// What changed after a successful call, and who should hear about it
// (live.ts). Topics name the part of a page to reload:
//   student page: worksheet, databases, profile (name, class, login), power
//   teacher page: students, practicals, worksheets, sessions, progress,
//                 history, power
// Every student gets practical hints, not only the practical's class: the
// Worker does not know classes, and a reload that finds nothing new is cheap.
interface HintSource {
  body: Record<string, unknown>;
  /** The student making the call, for student routes. */
  studentId: string | null;
}

const STUDENT_PROGRESS: Hint[] = [{ to: 'teacher', topics: ['progress'] }];
const PRACTICAL_CHANGED: Hint[] = [
  { to: 'students', topics: ['worksheet', 'databases'] },
  { to: 'teacher', topics: ['sessions'] },
];
// CREATE or DROP DATABASE changes the list students pick from; other
// teacher SQL only changes the teacher's own list of tables.
const CHANGES_DATABASE_LIST = /\b(create|drop)\s+(database|schema)\b/i;

function aboutStudent(body: Record<string, unknown>, topics: string[]): Hint[] {
  // Teacher routes name a student by studentId, or by roll on older pages.
  if (typeof body.studentId === 'string' && body.studentId !== '') return [{ to: { student: body.studentId }, topics }];
  return [{ to: 'students', topics }];
}

const routeHints: Record<string, (source: HintSource) => Hint[]> = {
  'POST /api/login': () => [{ to: 'teacher', topics: ['students'] }],
  'POST /api/name': () => [{ to: 'teacher', topics: ['students', 'progress'] }],
  'POST /api/query': () => STUDENT_PROGRESS,
  'POST /api/java/run': () => STUDENT_PROGRESS,
  'POST /api/python/run': () => STUDENT_PROGRESS,
  'POST /api/check': () => STUDENT_PROGRESS,
  'POST /api/submit': () => STUDENT_PROGRESS,
  'POST /api/workspace/reset': ({ studentId }) => [
    ...STUDENT_PROGRESS,
    // The student's other tabs.
    ...(studentId ? [{ to: { student: studentId }, topics: ['databases'] }] : []),
  ],
  'POST /api/teacher/power/start': () => [{ to: 'everyone', topics: ['power'] }],
  'POST /api/teacher/power/stop': () => [{ to: 'everyone', topics: ['power'] }],
  'POST /api/teacher/import': () => [
    { to: 'teacher', topics: ['students'] },
    { to: 'students', topics: ['profile'] },
  ],
  'POST /api/teacher/reset': ({ body }) => [
    ...(body.all === true
      ? [{ to: 'students' as const, topics: ['databases', 'worksheet'] }]
      : aboutStudent(body, ['databases', 'worksheet'])),
    { to: 'teacher', topics: ['students', 'progress'] },
  ],
  'POST /api/teacher/season/reset': ({ body }) => [
    ...(Array.isArray(body.studentIds) ? body.studentIds : [])
      .filter((id): id is string => typeof id === 'string')
      .map((id) => ({ to: { student: id }, topics: ['profile'] })),
    { to: 'teacher', topics: ['students', 'progress', 'history'] },
  ],
  'POST /api/teacher/delete': ({ body }) => [
    ...aboutStudent(body, ['profile']),
    { to: 'teacher', topics: ['students', 'progress'] },
  ],
  'POST /api/teacher/student/update': ({ body }) => [
    ...aboutStudent(body, ['profile', 'worksheet', 'databases']),
    { to: 'teacher', topics: ['students', 'progress'] },
  ],
  'POST /api/teacher/class/save': () => [
    { to: 'teacher', topics: ['students'] },
    { to: 'students', topics: ['profile'] },
  ],
  'POST /api/teacher/class/delete': () => [
    { to: 'teacher', topics: ['students'] },
    { to: 'students', topics: ['profile'] },
  ],
  'POST /api/teacher/query': ({ body }) => [
    { to: 'teacher', topics: ['practicals'] },
    ...(typeof body.sql === 'string' && CHANGES_DATABASE_LIST.test(body.sql)
      ? [{ to: 'students' as const, topics: ['databases'] }]
      : []),
  ],
  // A running practical picks up an edited worksheet straight away.
  'POST /api/teacher/worksheet/save': () => [
    { to: 'teacher', topics: ['worksheets', 'sessions'] },
    { to: 'students', topics: ['worksheet'] },
  ],
  'POST /api/teacher/worksheet/delete': () => [{ to: 'teacher', topics: ['worksheets'] }],
  'POST /api/teacher/session/start': () => PRACTICAL_CHANGED,
  'POST /api/teacher/session/end': () => PRACTICAL_CHANGED,
  'POST /api/teacher/session/resume': () => PRACTICAL_CHANGED,
  'POST /api/teacher/session/delete': () => PRACTICAL_CHANGED,
  'POST /api/teacher/session/recheck': () => [
    { to: 'students', topics: ['worksheet'] },
    { to: 'teacher', topics: ['progress'] },
  ],
  'POST /api/teacher/history/retention': () => [{ to: 'teacher', topics: ['history'] }],
  'POST /api/teacher/history/clear': () => [{ to: 'teacher', topics: ['history', 'progress'] }],
};

// Reads the call's body and caller again after it succeeded, to work out its
// hints. The body was already validated by the route, so a parse failure
// here only means no hints.
async function hintsAfter(key: string, copy: Request, env: Env): Promise<Hint[]> {
  const make = routeHints[key];
  if (!make) return [];
  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(await copy.text());
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
  } catch {
    // Not JSON: hints that need the body fall back to their broad form.
  }
  let studentId: string | null = null;
  if (!key.startsWith('POST /api/teacher/')) {
    const token = readCookie(copy, COOKIE_NAMES.student);
    const session = token ? await readSessionToken(env.SESSION_SECRET, token, 'student') : null;
    if (session?.role === 'student') studentId = session.studentId;
  }
  return make({ body, studentId });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    try {
      checkConfig(env);
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: corsHeaders(env) });
      }
      // Browsers always send Origin on cross-origin requests. Refusing any
      // other origin stops other sites from using a student's cookie (CSRF).
      const origin = request.headers.get('origin');
      if (request.method === 'POST' && origin !== env.ALLOWED_ORIGIN) {
        throw new HttpError(403, 'Requests must come from the console page');
      }
      if (origin !== null && origin !== env.ALLOWED_ORIGIN) {
        throw new HttpError(403, 'Requests must come from the console page');
      }
      const key = `${request.method} ${url.pathname}`;
      const handler = routes[key];
      if (!handler) throw new HttpError(404, 'Not found');
      // The handler reads the body, so keep a copy for the hints.
      const copy = key in routeHints ? request.clone() : null;
      const response = await handler(request, env, ctx);
      if (copy && response.ok) {
        ctx.waitUntil(
          hintsAfter(key, copy, env).then(
            (hints) => publishHints(env, hints),
            (error: unknown) => console.error(`Could not work out live hints for ${key}`, error),
          ),
        );
      }
      return response;
    } catch (error) {
      if (error instanceof GatewayError) {
        const payload: Record<string, unknown> = { error: error.message };
        if (error.details) payload.details = error.details;
        if (error.status === 502 || error.status === 503) {
          const reason = await labDownReason(env, url.pathname.startsWith('/api/teacher/'));
          if (reason) {
            payload.error = reason.message;
            payload.code = reason.code;
          }
        }
        const headers: Record<string, string> = error.retryAfter ? { 'retry-after': error.retryAfter } : {};
        // A gateway 401 for a logged-in student means their account was
        // removed or their username or password changed: the cookie is spent.
        if (error.status === 401 && !url.pathname.startsWith('/api/teacher/') && url.pathname !== '/api/login') {
          headers['set-cookie'] = clearedCookie('student');
        }
        return json(env, error.status, payload, headers);
      }
      if (error instanceof HttpError) {
        const headers: Record<string, string> = {};
        if (error.status === 401) {
          const teacher = url.pathname.startsWith('/api/teacher/') ||
            (url.pathname === '/api/live' && url.searchParams.get('role') === 'teacher');
          headers['set-cookie'] = clearedCookie(teacher ? 'teacher' : 'student');
        }
        const payload: Record<string, unknown> = { error: error.message };
        if (error.code) payload.code = error.code;
        return json(env, error.status, payload, headers);
      }
      if (error instanceof PowerError) {
        return json(env, error.status, { error: error.message });
      }
      console.error(`Unhandled error for ${request.method} ${url.pathname}`, error);
      return json(env, 500, { error: 'Something went wrong in the console server.' });
    }
  },
} satisfies ExportedHandler<Env>;
