// Java free practice through the gateway, against a real MySQL 8 server and a
// stand-in for the Java runner on a Unix socket (the runner itself is tested
// in java-runner/). Same configuration as integration.test.js.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import mysql from 'mysql2/promise';
import { createGateway } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { javaRunProblem } from '../src/java-client.js';
import { migrateAdminDatabase } from '../src/migrations.js';
import { sign } from '../src/signing.js';

const SECRET = 'test-shared-secret-0123456789abcdef';
const ROLL = '9931';
const ADMIN_DB = 'console_admin_test';
const IP = '198.51.100.10';

if (!process.env.TEST_MYSQL_ADMIN_PASSWORD) {
  throw new Error('Set TEST_MYSQL_ADMIN_PASSWORD to the console_gateway MySQL password to run integration tests');
}

let gateway;
let baseUrl;
let pool;
let dir;
let fakeRunner;
// What the stand-in runner received last, and what it answers next.
let received = null;
let reply = null;

function startFakeRunner(socketPath) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      received = { path: req.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
      res.writeHead(reply.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply.body));
    });
  });
  return new Promise((resolve) => server.listen(socketPath, () => resolve(server)));
}

async function call(urlPath, body) {
  const raw = JSON.stringify(body);
  const timestamp = String(Date.now());
  const response = await fetch(`${baseUrl}${urlPath}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-gateway-timestamp': timestamp,
      'x-gateway-signature': sign(SECRET, timestamp, 'POST', urlPath, raw),
    },
    body: raw,
  });
  return { status: response.status, body: await response.json() };
}

const runJava = (source, input) => call('/v1/student/java/run', { studentId: ROLL, source, input, ip: IP });

const okRun = (stdout, extra = {}) => ({
  status: 200,
  body: {
    compile: { ok: true, errors: '', mainClass: 'Main' },
    runs: [{ stdout, stderr: '', exitCode: 0, outcome: 'ok', timeMs: 80, ...extra }],
  },
});

before(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'gateway-java-test-'));
  const socketPath = path.join(dir, 'runner.sock');
  fakeRunner = await startFakeRunner(socketPath);
  const config = loadConfig({
    GATEWAY_SHARED_SECRET: SECRET,
    STUDENT_DB_PASSWORD_KEY: 'test-student-db-key-0123456789abcdef',
    MYSQL_SOCKET: process.env.TEST_MYSQL_SOCKET,
    MYSQL_ADMIN_USER: process.env.TEST_MYSQL_ADMIN_USER || 'console_gateway',
    MYSQL_ADMIN_PASSWORD: process.env.TEST_MYSQL_ADMIN_PASSWORD,
    MYSQL_ADMIN_DATABASE: ADMIN_DB,
    QUERIES_PER_MINUTE: '1000',
    JAVA_RUNNER_SOCKET: socketPath,
  });
  gateway = await createGateway(config, { logger: { warn() {}, error() {}, log() {} } });
  pool = gateway.store.pool;
  await new Promise((resolve) => gateway.server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${gateway.server.address().port}`;
  if (await gateway.store.exists(ROLL)) await gateway.store.remove(ROLL);
  await gateway.policy.set({ restrictToAllowedNetworks: false, allowedRanges: [] });
  const imported = await call('/v1/teacher/import', { csv: `${ROLL},java-pass,Jaya` });
  assert.equal(imported.status, 200, JSON.stringify(imported.body));
});

after(async () => {
  if (gateway) {
    if (await gateway.store.exists(ROLL)) await gateway.store.remove(ROLL);
    await gateway.close();
  }
  await new Promise((resolve) => (fakeRunner ? fakeRunner.close(resolve) : resolve()));
  rmSync(dir, { recursive: true, force: true });
});

describe('Java free practice', () => {
  it('passes the program and input to the runner and returns the run', async () => {
    reply = okRun('Factorial = 120\n');
    const result = await runJava('class Main { public static void main(String[] a) {} }', '5\n');
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.deepEqual(received, {
      path: '/run',
      body: { source: 'class Main { public static void main(String[] a) {} }', inputs: ['5\n'], stopAfterFailure: false },
    });
    assert.equal(result.body.compile.ok, true);
    assert.equal(result.body.run.stdout, 'Factorial = 120\n');
  });

  it('returns compile errors without a run', async () => {
    reply = { status: 200, body: { compile: { ok: false, errors: "Main.java:1: error: ';' expected\n" } } };
    const result = await runJava('class Main {');
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, { compile: { ok: false, errors: "Main.java:1: error: ';' expected\n" } });
    assert.deepEqual(received.body.inputs, ['']);
  });

  it('records runs in the history as Java, with why they failed', async () => {
    reply = okRun('', { stderr: 'Exception in thread "main" java.lang.ArithmeticException: / by zero\n', exitCode: 1, outcome: 'error' });
    await runJava('class Main { /* divides */ }');
    const { body } = await call('/v1/teacher/student-activity', { roll: ROLL });
    assert.deepEqual(
      body.history.slice(0, 3).map((h) => [h.language, h.outcome, h.database, h.error]),
      [
        ['java', 'error', null, 'Exception in thread "main" java.lang.ArithmeticException: / by zero'],
        ['java', 'error', null, "Compile error: Main.java:1: error: ';' expected"],
        ['java', 'ok', null, null],
      ],
    );
    assert.equal(body.history[0].sql, 'class Main { /* divides */ }');
  });

  it('refuses an empty program and passes the runner\'s own refusals on', async () => {
    const empty = await runJava('   ');
    assert.equal(empty.status, 400);
    reply = { status: 400, body: { error: 'The program is longer than 64 KB' } };
    const tooLong = await runJava('class Main {}');
    assert.deepEqual([tooLong.status, tooLong.body.error], [400, 'The program is longer than 64 KB']);
    reply = { status: 503, body: { error: 'busy' } };
    const busy = await runJava('class Main {}');
    assert.deepEqual([busy.status, busy.body.error], [429, 'Too many programs are running. Try again in a few seconds.']);
  });

  it('treats a malformed runner answer as a failure', async () => {
    reply = { status: 200, body: { compile: { ok: true, errors: '' } } };
    const result = await runJava('class Main {}');
    assert.equal(result.status, 502);
    reply = { status: 200, body: { compile: { ok: true, errors: '', mainClass: 'Main' }, runs: [] } };
    assert.equal((await runJava('class Main {}')).status, 502);
  });

  it('closes Java practice while a practical runs, and opens it while paused', async () => {
    const started = await call('/v1/teacher/session/start', { title: 'Java closed test' });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const sessionId = started.body.id;
    try {
      reply = okRun('hi\n');
      const closed = await runJava('class Main {}');
      assert.equal(closed.status, 409);
      assert.match(closed.body.error, /A practical is running/);
      assert.equal((await call('/v1/teacher/session/pause', { sessionId })).status, 200);
      const open = await runJava('class Main {}');
      assert.equal(open.status, 200, JSON.stringify(open.body));
    } finally {
      await call('/v1/teacher/session/end', { sessionId });
      await pool.query(`DELETE FROM ${mysql.escapeId(ADMIN_DB)}.practical_sessions WHERE session_id = ?`, [sessionId]);
    }
  });

  it('says Java is unavailable when the runner is down', async () => {
    await new Promise((resolve) => fakeRunner.close(resolve));
    fakeRunner = null;
    const result = await runJava('class Main {}');
    assert.equal(result.status, 424);
    assert.match(result.body.error, /Java is not available/);
  });
});

describe('javaRunProblem', () => {
  const run = (fields) => ({ compile: { ok: true, errors: '' }, runs: [{ stdout: '', stderr: '', exitCode: 0, outcome: 'ok', timeMs: 1, ...fields }] });
  it('describes each outcome in one line', () => {
    assert.equal(javaRunProblem(run({})), null);
    assert.equal(javaRunProblem(run({ outcome: 'timeout', exitCode: null })), 'Stopped: ran too long');
    assert.equal(javaRunProblem(run({ outcome: 'error', exitCode: 3 })), 'Exited with code 3');
    assert.equal(javaRunProblem({ compile: { ok: false, errors: '\nA.java:2: error: x\n  y\n' } }), 'Compile error: A.java:2: error: x');
  });
});

describe('query history migration', () => {
  it('adds the language column to a history table made before Java', async () => {
    const table = `${mysql.escapeId(ADMIN_DB)}.query_log`;
    await pool.query(`ALTER TABLE ${table} DROP COLUMN language`);
    await migrateAdminDatabase(pool, ADMIN_DB, { logger: { log() {} } });
    await migrateAdminDatabase(pool, ADMIN_DB, { logger: { log() {} } });
    const [rows] = await pool.query(
      `SELECT COLUMN_DEFAULT AS d FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'query_log' AND COLUMN_NAME = 'language'`,
      [ADMIN_DB],
    );
    assert.equal(rows[0].d, 'sql');
  });
});
