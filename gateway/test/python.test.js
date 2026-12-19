// Python free practice through the gateway, against a real MySQL 8 server and
// a stand-in for the runner on a Unix socket (the runner itself is tested in
// java-runner/). Same configuration as integration.test.js.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import mysql from 'mysql2/promise';
import { createGateway } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { pythonRunProblem } from '../src/java-client.js';
import { migrateAdminDatabase } from '../src/migrations.js';
import { sign } from '../src/signing.js';

const SECRET = 'test-shared-secret-0123456789abcdef';
const ROLL = '9932';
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

const runPython = (source, input) => call('/v1/student/python/run', { studentId: ROLL, source, input, ip: IP });

const pyRun = (stdout, extra = {}) => ({
  status: 200,
  body: { runs: [{ stdout, stderr: '', exitCode: 0, outcome: 'ok', timeMs: 30, ...extra }] },
});

before(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'gateway-python-test-'));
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
  const imported = await call('/v1/teacher/import', { csv: `${ROLL},python-pass,Priya` });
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

describe('Python free practice', () => {
  it('passes the program and input to the runner and returns the run', async () => {
    reply = pyRun('Factorial = 120\n');
    const result = await runPython('n = int(input())\nprint("Factorial =", n)', '5\n');
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.deepEqual(received, {
      path: '/python/run',
      body: { source: 'n = int(input())\nprint("Factorial =", n)', inputs: ['5\n'], stopAfterFailure: false },
    });
    assert.deepEqual(result.body, { run: { stdout: 'Factorial = 120\n', stderr: '', exitCode: 0, outcome: 'ok', timeMs: 30 } });
  });

  it('records runs in the history as Python, with why they failed', async () => {
    reply = pyRun('', {
      stderr: '  File "/app/main.py", line 2\n    if x > 3\n            ^\nSyntaxError: expected \':\'\n',
      exitCode: 1,
      outcome: 'error',
    });
    await runPython('x = 5\nif x > 3\n    print(x)');
    reply = pyRun('', { stderr: 'Traceback (most recent call last):\nZeroDivisionError: division by zero\n', exitCode: 1, outcome: 'error' });
    await runPython('print(1 / 0)');
    const { body } = await call('/v1/teacher/student-activity', { roll: ROLL });
    assert.deepEqual(
      body.history.slice(0, 3).map((h) => [h.language, h.outcome, h.database, h.error]),
      [
        ['python', 'error', null, 'ZeroDivisionError: division by zero'],
        ['python', 'error', null, "SyntaxError: expected ':'"],
        ['python', 'ok', null, null],
      ],
    );
    assert.equal(body.history[1].sql, 'x = 5\nif x > 3\n    print(x)');
  });

  it('refuses an empty program and passes the runner\'s own refusals on', async () => {
    assert.equal((await runPython('   ')).status, 400);
    reply = { status: 400, body: { error: 'The program is longer than 64 KB' } };
    const tooLong = await runPython('print(1)');
    assert.deepEqual([tooLong.status, tooLong.body.error], [400, 'The program is longer than 64 KB']);
    reply = { status: 503, body: { error: 'busy' } };
    const busy = await runPython('print(1)');
    assert.deepEqual([busy.status, busy.body.error], [429, 'Too many programs are running. Try again in a few seconds.']);
  });

  it('says Python is unavailable when the lab server has no Python', async () => {
    reply = { status: 501, body: { error: 'Python is not installed on this server' } };
    const result = await runPython('print(1)');
    assert.equal(result.status, 424);
    assert.match(result.body.error, /Python is not available/);
  });

  it('treats a malformed runner answer as a failure', async () => {
    reply = { status: 200, body: { runs: [] } };
    assert.equal((await runPython('print(1)')).status, 502);
    reply = { status: 200, body: { compile: { ok: true, errors: '', mainClass: 'Main' } } };
    assert.equal((await runPython('print(1)')).status, 502);
  });

  it('closes Python practice while a practical runs, and opens it while paused', async () => {
    const started = await call('/v1/teacher/session/start', { title: 'Python closed test' });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const sessionId = started.body.id;
    try {
      reply = pyRun('hi\n');
      const closed = await runPython('print("hi")');
      assert.equal(closed.status, 409);
      assert.match(closed.body.error, /A practical is running, so Python practice is closed/);
      assert.equal((await call('/v1/teacher/session/pause', { sessionId })).status, 200);
      const open = await runPython('print("hi")');
      assert.equal(open.status, 200, JSON.stringify(open.body));
    } finally {
      await call('/v1/teacher/session/end', { sessionId });
      await pool.query(`DELETE FROM ${mysql.escapeId(ADMIN_DB)}.practical_sessions WHERE session_id = ?`, [sessionId]);
    }
  });

  it('says Python is unavailable when the runner is down', async () => {
    await new Promise((resolve) => fakeRunner.close(resolve));
    fakeRunner = null;
    const result = await runPython('print(1)');
    assert.equal(result.status, 424);
    assert.match(result.body.error, /Python is not available/);
  });
});

describe('pythonRunProblem', () => {
  const run = (fields) => ({ stdout: '', stderr: '', exitCode: 0, outcome: 'ok', timeMs: 1, ...fields });
  it('describes each outcome in one line', () => {
    assert.equal(pythonRunProblem(run({})), null);
    assert.equal(pythonRunProblem(run({ outcome: 'error', exitCode: 1, stderr: 'Traceback\n  x\nValueError: bad\n\n' })), 'ValueError: bad');
    assert.equal(pythonRunProblem(run({ outcome: 'error', exitCode: 2 })), 'Exited with code 2');
    assert.equal(pythonRunProblem(run({ outcome: 'stack-overflow', exitCode: 1 })), 'Stopped: RecursionError');
    assert.equal(pythonRunProblem(run({ outcome: 'timeout', exitCode: null })), 'Stopped: ran too long');
  });
});

describe('query history migration', () => {
  it('adds Python to a history table made before Python', async () => {
    const table = `${mysql.escapeId(ADMIN_DB)}.query_log`;
    await pool.query(`DELETE FROM ${table} WHERE language = 'python'`);
    await pool.query(`ALTER TABLE ${table} MODIFY language ENUM('sql', 'java') NOT NULL DEFAULT 'sql'`);
    await migrateAdminDatabase(pool, ADMIN_DB, { logger: { log() {} } });
    await migrateAdminDatabase(pool, ADMIN_DB, { logger: { log() {} } });
    const [rows] = await pool.query(
      `SELECT COLUMN_TYPE AS t, COLUMN_DEFAULT AS d FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'query_log' AND COLUMN_NAME = 'language'`,
      [ADMIN_DB],
    );
    assert.deepEqual([rows[0].t, rows[0].d], ["enum('sql','java','python')", 'sql']);
  });
});
