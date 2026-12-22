// Integration tests for progress tracking (worksheets, practical sessions,
// query history, overview and CSV) against a real MySQL 8 server. Same
// configuration as integration.test.js.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import mysql from 'mysql2/promise';
import { createGateway } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { migrateAdminDatabase } from '../src/migrations.js';
import { sign } from '../src/signing.js';

const SECRET = 'test-shared-secret-0123456789abcdef';
const ROLL_A = '9911';
const ROLL_B = '9912';
const ROLLS = [ROLL_A, ROLL_B];
const PRACTICAL = 'prac_progress';
const ADMIN_DB = 'console_admin_test';
const IP = '198.51.100.10';

if (!process.env.TEST_MYSQL_ADMIN_PASSWORD) {
  throw new Error('Set TEST_MYSQL_ADMIN_PASSWORD to the console_gateway MySQL password to run integration tests');
}

let gateway;
let baseUrl;
let pool;

async function call(path, body) {
  const raw = JSON.stringify(body);
  const timestamp = String(Date.now());
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-gateway-timestamp': timestamp,
      'x-gateway-signature': sign(SECRET, timestamp, 'POST', path, raw),
    },
    body: raw,
  });
  return { status: response.status, body: await response.json() };
}

async function ok(path, body) {
  const result = await call(path, body);
  assert.equal(result.status, 200, `${path}: ${JSON.stringify(result.body)}`);
  return result.body;
}

const query = (roll, sql, database) => ok('/v1/student/query', { studentId: roll, sql, ip: IP, database });
const submit = (roll, questionId, sql) => call('/v1/student/submit', { studentId: roll, questionId, sql, ip: IP });
const check = (roll, questionId, sql) => call('/v1/student/check', { studentId: roll, questionId, sql, ip: IP });

async function cleanAdminTables() {
  await pool.query(`DELETE FROM ${mysql.escapeId(ADMIN_DB)}.practical_sessions`);
  await pool.query(`DELETE FROM ${mysql.escapeId(ADMIN_DB)}.worksheets`);
  await pool.query(`DELETE FROM ${mysql.escapeId(ADMIN_DB)}.settings WHERE name = 'history_retention'`);
}

before(async () => {
  const config = loadConfig({
    GATEWAY_SHARED_SECRET: SECRET,
    STUDENT_DB_PASSWORD_KEY: 'test-student-db-key-0123456789abcdef',
    MYSQL_SOCKET: process.env.TEST_MYSQL_SOCKET,
    MYSQL_ADMIN_USER: process.env.TEST_MYSQL_ADMIN_USER || 'console_gateway',
    MYSQL_ADMIN_PASSWORD: process.env.TEST_MYSQL_ADMIN_PASSWORD,
    MYSQL_ADMIN_DATABASE: ADMIN_DB,
    QUERY_TIMEOUT_MS: '1500',
    MAX_ROWS: '20',
    QUERIES_PER_MINUTE: '1000',
  });
  gateway = await createGateway(config, { logger: { warn() {}, error: console.error, log() {} } });
  pool = gateway.store.pool;
  await new Promise((resolve) => gateway.server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${gateway.server.address().port}`;
  for (const roll of ROLLS) {
    if (await gateway.store.exists(roll)) await gateway.store.remove(roll);
  }
  await pool.query(`DROP DATABASE IF EXISTS ${PRACTICAL}`);
  await cleanAdminTables();
  await gateway.policy.set({ restrictToAllowedNetworks: false, allowedRanges: [] });
});

after(async () => {
  for (const roll of ROLLS) {
    if (await gateway.store.exists(roll)) await gateway.store.remove(roll);
  }
  await pool.query(`DROP DATABASE IF EXISTS ${PRACTICAL}`);
  await cleanAdminTables();
  await gateway.close();
});

describe('progress tracking', () => {
  let worksheet;
  let session;
  const q = {};

  it('sets up students and a practical database', async () => {
    await ok('/v1/teacher/import', { csv: `${ROLL_A},alpha-pass,Asha\n${ROLL_B},beta-pass,Bhavin` });
    const { results } = await ok('/v1/teacher/query', {
      sql: `CREATE DATABASE ${PRACTICAL}; USE ${PRACTICAL};
        CREATE TABLE EMP (EMPNO INT PRIMARY KEY, ENAME VARCHAR(20), SAL DECIMAL(9,2), DEPTNO INT);
        INSERT INTO EMP VALUES (1, 'ANIL', 80000, 10), (2, 'MEENA', 85000, 30), (3, 'PRIYA', 25000, 20),
          (4, 'ROHAN', 38000, 30), (5, 'NEHA', NULL, 20);`,
    });
    assert.ok(results.every((r) => r.kind === 'ok'), JSON.stringify(results));
  });

  it('records console queries in the history, outside a practical too', async () => {
    await query(ROLL_A, 'SELECT COUNT(*) FROM EMP', PRACTICAL);
    await query(ROLL_A, 'SELECT * FROM NOPE', PRACTICAL);
    const detail = await ok('/v1/teacher/student-activity', { roll: ROLL_A });
    assert.equal(detail.roll, ROLL_A);
    assert.deepEqual(detail.answers, []);
    assert.deepEqual(
      detail.history.map((h) => [h.sql, h.outcome, h.database]),
      [
        ['SELECT * FROM NOPE', 'error', PRACTICAL],
        ['SELECT COUNT(*) FROM EMP', 'ok', PRACTICAL],
      ],
    );
    assert.match(detail.history[0].error, /doesn't exist/);
    const [[row]] = await pool.query(`SELECT COUNT(*) AS n FROM ${ADMIN_DB}.query_log WHERE session_id IS NOT NULL`);
    assert.equal(Number(row.n), 0);
  });

  it('cuts very long queries in the history', async () => {
    const long = `SELECT ${'1 + '.repeat(800)}1`;
    await query(ROLL_B, long);
    const { history } = await ok('/v1/teacher/student-activity', { roll: ROLL_B });
    assert.equal(history[0].sql.length, 2000);
  });

  it('refuses a worksheet whose answer query does not run', async () => {
    const result = await call('/v1/teacher/worksheet/save', {
      worksheet: {
        title: 'Broken',
        questions: [
          { prompt: 'All', database: PRACTICAL, referenceSql: 'SELECT * FROM EMP' },
          { prompt: 'Bad', database: PRACTICAL, referenceSql: 'SELECT * FROM MISSING' },
          { prompt: 'Write', database: PRACTICAL, referenceSql: 'DELETE FROM EMP' },
          { prompt: 'Gone', database: 'prac_nothere', referenceSql: 'SELECT 1' },
        ],
      },
    });
    assert.equal(result.status, 400);
    assert.equal(result.body.details.length, 3);
    assert.match(result.body.details[0], /^Question 2: .*doesn't exist/);
    assert.match(result.body.details[1], /^Question 3: .*must be a SELECT/);
    assert.match(result.body.details[2], /^Question 4: .*prac_nothere does not exist/);
    assert.deepEqual((await ok('/v1/teacher/worksheets', {})).worksheets, []);
  });

  it('saves a worksheet and runs reference queries read-only', async () => {
    worksheet = await ok('/v1/teacher/worksheet/save', {
      worksheet: {
        title: 'Practical 3',
        questions: [
          { prompt: 'Names of employees earning over 50000', database: PRACTICAL, referenceSql: 'SELECT ENAME FROM EMP WHERE SAL > 50000' },
          {
            prompt: 'Names and salaries, highest first',
            database: PRACTICAL,
            referenceSql: 'SELECT ENAME, SAL FROM EMP WHERE SAL IS NOT NULL ORDER BY SAL DESC',
            orderMatters: true,
          },
          { prompt: 'Employees per department', database: PRACTICAL, referenceSql: 'SELECT DEPTNO, COUNT(*) FROM EMP GROUP BY DEPTNO' },
        ],
      },
    });
    assert.equal(worksheet.title, 'Practical 3');
    assert.deepEqual(worksheet.questions.map((x) => x.referenceRows), [2, 4, 3]);
    [q.over, q.ordered, q.grouped] = worksheet.questions.map((x) => x.id);
    const { worksheets } = await ok('/v1/teacher/worksheets', {});
    assert.deepEqual(worksheets.map((w) => [w.title, w.questions]), [['Practical 3', 3]]);
  });

  it('shows no worksheet and accepts no answers before the practical starts', async () => {
    assert.deepEqual(await ok('/v1/student/worksheet', { studentId: ROLL_A, ip: IP }), { practical: null, questions: [] });
    const early = await submit(ROLL_A, q.over, 'SELECT ENAME FROM EMP WHERE SAL > 50000');
    assert.equal(early.status, 409);
  });

  it('starts one practical at a time', async () => {
    session = await ok('/v1/teacher/session/start', { title: 'XII-A Practical 3', worksheetId: worksheet.id });
    assert.equal(session.running, true);
    const second = await call('/v1/teacher/session/start', { title: 'Again', worksheetId: worksheet.id });
    assert.equal(second.status, 409);
    const list = await ok('/v1/teacher/session/list', {});
    assert.deepEqual(list.running.map((r) => r.id), [session.id]);
  });

  it('shows students the questions but never the answer queries', async () => {
    const view = await ok('/v1/student/worksheet', { studentId: ROLL_A, ip: IP });
    assert.equal(view.practical.title, 'XII-A Practical 3');
    assert.deepEqual(
      view.questions.map((x) => Object.keys(x).sort()),
      [
        ['answer', 'database', 'id', 'kind', 'lastRun', 'locked', 'number', 'prompt', 'status', 'submittedAt'],
        ...Array(2).fill(['answer', 'database', 'id', 'kind', 'locked', 'number', 'prompt', 'status', 'submittedAt']),
      ],
    );
    assert.ok(!JSON.stringify(view).includes('SAL > 50000'));
  });

  it('checks a run without saving it as the answer', async () => {
    const wrong = await check(ROLL_A, q.over, 'SELECT ENAME, SAL FROM EMP WHERE SAL > 50000');
    assert.equal(wrong.status, 200, JSON.stringify(wrong.body));
    assert.deepEqual(wrong.body.verdict, { status: 'wrong', reason: '2 column(s) instead of 1' });
    const right = await check(ROLL_A, q.over, 'SELECT ENAME FROM EMP WHERE SAL > 50000');
    assert.deepEqual(right.body.verdict, { status: 'correct', reason: null });
    assert.equal(right.body.results.length, 1);
    assert.equal(right.body.results[0].rowCount, 2);
    const view = await ok('/v1/student/worksheet', { studentId: ROLL_A, ip: IP });
    assert.deepEqual([view.questions[0].status, view.questions[0].answer], [null, null]);
    assert.deepEqual(view.questions.map((x) => x.locked), [false, true, true]);
    const ahead = await check(ROLL_A, q.ordered, 'SELECT ENAME, SAL FROM EMP');
    assert.equal(ahead.status, 409);
    const { history } = await ok('/v1/teacher/student-activity', { sessionId: session.id, roll: ROLL_A });
    assert.ok(history.some((h) => h.sql === 'SELECT ENAME FROM EMP WHERE SAL > 50000'));
  });

  it('marks any query with the right result as correct and tells the student', async () => {
    const response = await submit(ROLL_A, q.over, "select ename as name from emp where sal >= 80000 and ename <> 'x';");
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(response.body.results[0].kind, 'rows');
    assert.equal(response.body.results[0].rowCount, 2);
    assert.match(response.body.results[1].message, /Saved as your answer to question 1/);
    assert.deepEqual(response.body.verdict, { status: 'correct', reason: null });
    assert.ok(!JSON.stringify(response.body).includes('SAL > 50000'));
    const again = await ok('/v1/student/worksheet', { studentId: ROLL_A, ip: IP });
    assert.ok(again.questions[0].submittedAt);
    assert.equal(again.questions[0].status, 'correct');
    assert.equal(again.questions[0].answer, "select ename as name from emp where sal >= 80000 and ename <> 'x';");
    assert.deepEqual([again.questions[1].submittedAt, again.questions[1].status], [null, null]);
  });

  it('opens questions one at a time, each after the previous one is correct', async () => {
    const view = await ok('/v1/student/worksheet', { studentId: ROLL_B, ip: IP });
    assert.deepEqual(view.questions.map((x) => x.locked), [false, true, true]);
    assert.deepEqual([view.questions[1].prompt, view.questions[1].database], [null, null]);
    const wrong = await submit(ROLL_B, q.over, 'SELECT ENAME, SAL FROM EMP WHERE SAL > 50000');
    assert.equal(wrong.status, 200);
    assert.deepEqual(wrong.body.verdict, { status: 'wrong', reason: '2 column(s) instead of 1' });
    const ahead = await submit(ROLL_B, q.ordered, 'SELECT ENAME, SAL FROM EMP WHERE SAL IS NOT NULL ORDER BY SAL DESC');
    assert.equal(ahead.status, 409);
    assert.match(ahead.body.error, /Answer question 1 correctly first/);
    const skip = await submit(ROLL_B, q.grouped, 'SELECT DEPTNO, COUNT(*) FROM EMP GROUP BY DEPTNO');
    assert.equal(skip.status, 409);
    const right = await submit(ROLL_B, q.over, 'SELECT ENAME FROM EMP WHERE SAL > 50000');
    assert.equal(right.body.verdict.status, 'correct');
    const opened = await ok('/v1/student/worksheet', { studentId: ROLL_B, ip: IP });
    assert.deepEqual(opened.questions.map((x) => x.locked), [false, false, true]);
    assert.ok(opened.questions[1].prompt);
  });

  it('marks wrong order, errors and non-SELECT answers', async () => {
    const order = await submit(ROLL_B, q.ordered, 'SELECT ENAME, SAL FROM EMP WHERE SAL IS NOT NULL ORDER BY SAL');
    assert.deepEqual(order.body.verdict, { status: 'wrong', reason: 'Right rows in the wrong order' });
    assert.equal((await submit(ROLL_B, q.ordered, 'SELECT ENAME, SAL FROM EMP WHERE SAL > 0 ORDER BY 2 DESC')).body.verdict.status, 'correct');
    assert.equal((await submit(ROLL_A, q.ordered, 'SELECT ENAME, SAL FROM EMP WHERE SAL > 0 ORDER BY 2 DESC')).status, 200);
    const broken = await submit(ROLL_B, q.grouped, 'SELECT DEPTNO, COUNT(*) FROM EMP GROUP DEPTNO');
    assert.equal(broken.status, 200);
    assert.equal(broken.body.results[0].kind, 'error');
    assert.equal(broken.body.results[0].code, 1064);
    assert.equal(broken.body.verdict.status, 'error');
    const viewB = await ok('/v1/student/worksheet', { studentId: ROLL_B, ip: IP });
    assert.deepEqual(viewB.questions.map((x) => x.status), ['correct', 'correct', 'error']);
    const write = await submit(ROLL_A, q.grouped, 'DELETE FROM EMP');
    assert.equal(write.body.results[0].kind, 'error');
    assert.match(write.body.results[0].message, /must be a SELECT/);
    const sneaky = await submit(ROLL_A, q.grouped, 'SELECT 1; DROP TABLE EMP');
    assert.match(sneaky.body.results[0].message, /exactly one SELECT/);
    const [[count]] = await pool.query(`SELECT COUNT(*) AS n FROM ${PRACTICAL}.EMP`);
    assert.equal(Number(count.n), 5);

    const detailB = await ok('/v1/teacher/student-activity', { sessionId: session.id, roll: ROLL_B });
    assert.deepEqual(
      detailB.answers.map((a) => [a.number, a.status, a.attempts]),
      [
        [1, 'correct', 2],
        [2, 'correct', 2],
        [3, 'error', 1],
      ],
    );
    assert.equal(detailB.answers[0].sql, 'SELECT ENAME FROM EMP WHERE SAL > 50000');
    assert.match(detailB.answers[2].reason, /SQL syntax/);
    assert.ok(detailB.history.every((h) => h.questionId !== null));
  });

  it('gives the teacher a live overview of the class', async () => {
    await query(ROLL_B, 'SELECT * FROM X1', PRACTICAL);
    await query(ROLL_B, 'SELECT * FROM X2', PRACTICAL);
    await query(ROLL_B, 'SELECT * FROM X3', PRACTICAL);
    const overview = await ok('/v1/teacher/session/overview', { sessionId: session.id });
    assert.equal(overview.session.title, 'XII-A Practical 3');
    assert.deepEqual(overview.questions.map((x) => x.number), [1, 2, 3]);
    const byRoll = Object.fromEntries(overview.students.map((s) => [s.roll, s]));
    const a = byRoll[ROLL_A];
    const b = byRoll[ROLL_B];
    assert.equal(a.correct, 2);
    assert.equal(a.answers[q.over].status, 'correct');
    assert.equal(a.answers[q.ordered].status, 'correct');
    assert.equal(a.answers[q.grouped].status, 'error');
    assert.equal(a.answers[q.grouped].attempts, 2);
    assert.equal(b.correct, 2);
    assert.equal(b.errorStreak, 4);
    assert.equal(b.lastOutcome, 'error');
    assert.equal(b.lastSql, 'SELECT * FROM X3');
    assert.equal(b.queries, 8);
    assert.equal(b.errors, 4);
    assert.ok(!JSON.stringify(overview).includes('SAL > 50000'));
  });

  it('checks answers again after the practical data changes', async () => {
    await ok('/v1/teacher/query', { sql: `UPDATE ${PRACTICAL}.EMP SET SAL = 90000 WHERE ENAME = 'PRIYA'` });
    const { rechecked } = await ok('/v1/teacher/session/recheck', { sessionId: session.id });
    assert.equal(rechecked, 6);
    const { answers } = await ok('/v1/teacher/student-activity', { sessionId: session.id, roll: ROLL_A });
    // ROLL_A's "SAL >= 80000" still matches (PRIYA now earns 90000), and the
    // ordered answer is still right.
    assert.deepEqual(answers.map((x) => x.status), ['correct', 'correct', 'error']);
    await ok('/v1/teacher/query', { sql: `UPDATE ${PRACTICAL}.EMP SET SAL = 25000 WHERE ENAME = 'PRIYA'` });
    await ok('/v1/teacher/session/recheck', { sessionId: session.id });
  });

  it('re-checks answers when the teacher edits the running worksheet', async () => {
    const edited = await ok('/v1/teacher/worksheet/save', {
      id: worksheet.id,
      worksheet: {
        title: 'Practical 3',
        questions: [
          { ...worksheet.questions[0], referenceSql: 'SELECT ENAME, SAL FROM EMP WHERE SAL > 50000' },
          worksheet.questions[1],
          worksheet.questions[2],
        ],
      },
    });
    assert.deepEqual(edited.questions.map((x) => x.id), [q.over, q.ordered, q.grouped]);
    const { answers } = await ok('/v1/teacher/student-activity', { sessionId: session.id, roll: ROLL_A });
    assert.equal(answers[0].status, 'wrong');
    await ok('/v1/teacher/worksheet/save', { id: worksheet.id, worksheet });
    const restored = await ok('/v1/teacher/student-activity', { sessionId: session.id, roll: ROLL_A });
    assert.equal(restored.answers[0].status, 'correct');
  });

  it('stops slow answers even when a hint raises the time limit', async () => {
    const started = Date.now();
    const slow = await submit(ROLL_A, q.grouped, 'SELECT /*+ MAX_EXECUTION_TIME(100000) */ SLEEP(5), 1');
    assert.equal(slow.status, 200);
    assert.ok(Date.now() - started < 4500, `took ${Date.now() - started} ms`);
    assert.equal(slow.body.results[0].kind, 'error');
    assert.match(slow.body.results[0].message, /ran longer than 1.5 seconds/);
  });

  it('refuses to delete the worksheet of the running practical', async () => {
    const result = await call('/v1/teacher/worksheet/delete', { id: worksheet.id });
    assert.equal(result.status, 409);
  });

  it('exports the class results as CSV', async () => {
    const { filename, csv } = await ok('/v1/teacher/session/export', { sessionId: session.id });
    assert.match(filename, /^\d{4}-\d{2}-\d{2}-xii-a-practical-3\.csv$/);
    const lines = csv.trimEnd().split('\r\n').map((line) => line.split(','));
    assert.deepEqual(lines[0], ['Username', 'Name', 'Class', 'Queries run', 'Errors', 'First query at', 'Last query at', 'Q1', 'Q2', 'Q3', 'Correct', 'Out of']);
    const a = lines.find((l) => l[0] === ROLL_A);
    const b = lines.find((l) => l[0] === ROLL_B);
    assert.deepEqual([a[1], ...a.slice(7)], ['Asha', '1', '1', '0', '2', '3']);
    assert.deepEqual([b[1], ...b.slice(7)], ['Bhavin', '1', '1', '0', '2', '3']);
  });

  const grouped = 'SELECT DEPTNO, COUNT(*) FROM EMP GROUP BY DEPTNO';

  it('stops the practical and stops accepting answers', async () => {
    assert.deepEqual(await ok('/v1/teacher/session/end', {}), { ended: 1 });
    const late = await submit(ROLL_B, q.grouped, grouped);
    assert.equal(late.status, 409);
    assert.equal((await check(ROLL_B, q.grouped, grouped)).status, 409);
    assert.deepEqual(await ok('/v1/student/worksheet', { studentId: ROLL_B, ip: IP }), { practical: null, questions: [] });
    await query(ROLL_B, 'SELECT 2 AS while_stopped');
    const { history } = await ok('/v1/teacher/student-activity', { sessionId: session.id, roll: ROLL_B });
    assert.ok(!history.some((h) => h.sql === 'SELECT 2 AS while_stopped'), 'queries while stopped are not part of the practical');
    const overview = await ok('/v1/teacher/session/overview', { sessionId: session.id });
    assert.equal(overview.session.running, false);
    assert.ok(overview.session.endedAt);
  });

  it('resumes a stopped practical with every answer kept', async () => {
    const other = await ok('/v1/teacher/session/start', { title: 'Other' });
    const blocked = await call('/v1/teacher/session/resume', { sessionId: session.id });
    assert.equal(blocked.status, 409, 'another practical runs in its place');
    assert.match(blocked.body.error, /"Other" is running/);
    assert.equal((await call('/v1/teacher/session/delete', { sessionId: other.id })).status, 409, 'a running practical is not deleted');
    await ok('/v1/teacher/session/end', { sessionId: other.id });
    assert.deepEqual(await ok('/v1/teacher/session/delete', { sessionId: other.id }), { deleted: 1 });

    const resumed = await ok('/v1/teacher/session/resume', { sessionId: session.id });
    assert.deepEqual([resumed.id, resumed.running, resumed.endedAt], [session.id, true, null]);
    assert.equal((await ok('/v1/teacher/session/resume', { sessionId: session.id })).running, true, 'resuming twice is harmless');
    const view = await ok('/v1/student/worksheet', { studentId: ROLL_B, ip: IP });
    assert.deepEqual(view.questions.map((x) => x.status), ['correct', 'correct', 'error']);
    assert.equal(view.questions[2].lastRun, 'SELECT DEPTNO, COUNT(*) FROM EMP GROUP DEPTNO', 'the last query comes back after closing the tab');
    assert.deepEqual((await check(ROLL_B, q.grouped, grouped)).body.verdict, { status: 'correct', reason: null });
    const detail = await ok('/v1/teacher/student-activity', { sessionId: session.id, roll: ROLL_B });
    assert.equal(detail.answers.length, 3, 'answers from before the stop are kept');
  });

  it('checks answers again on resuming when the worksheet was edited while stopped', async () => {
    await ok('/v1/teacher/session/end', { sessionId: session.id });
    const original = await ok('/v1/teacher/worksheet/get', { id: worksheet.id });
    const save = (questions) => ok('/v1/teacher/worksheet/save', { id: worksheet.id, worksheet: { title: original.title, questions } });
    const statuses = async () => (await ok('/v1/student/worksheet', { studentId: ROLL_B, ip: IP })).questions.map((x) => x.status);
    await save(original.questions.map((x, i) => (i === 0 ? { ...x, referenceSql: 'SELECT 12345' } : x)));
    await ok('/v1/teacher/session/resume', { sessionId: session.id });
    assert.deepEqual((await statuses())[0], 'wrong');
    await save(original.questions);
    assert.deepEqual(await statuses(), ['correct', 'correct', 'error']);
    await ok('/v1/teacher/session/end', { sessionId: session.id });
  });

  it('turns practicals paused before the update into stopped ones', async () => {
    const table = `${mysql.escapeId(ADMIN_DB)}.practical_sessions`;
    const paused = await ok('/v1/teacher/session/start', { title: 'Paused before' });
    await pool.query(`ALTER TABLE ${table} ADD COLUMN paused_at TIMESTAMP NULL`);
    await pool.query(`UPDATE ${table} SET paused_at = '2026-12-01 10:00:00' WHERE session_id = ?`, [paused.id]);
    await migrateAdminDatabase(pool, ADMIN_DB, { logger: { log() {} } });
    await migrateAdminDatabase(pool, ADMIN_DB, { logger: { log() {} } });
    const { sessions } = await ok('/v1/teacher/session/list', {});
    const row = sessions.find((s) => s.id === paused.id);
    assert.deepEqual([row.running, String(row.endedAt).slice(0, 19)], [false, '2026-12-01 10:00:00']);
    assert.equal((await ok('/v1/teacher/session/resume', { sessionId: paused.id })).running, true);
    await ok('/v1/teacher/session/end', { sessionId: paused.id });
    await ok('/v1/teacher/session/delete', { sessionId: paused.id });
  });

  it('deletes a stopped practical and its answers, keeping the students\' queries', async () => {
    const extra = await ok('/v1/teacher/session/start', { title: 'To delete', worksheetId: worksheet.id });
    assert.equal((await submit(ROLL_A, q.over, 'SELECT 1')).status, 200);
    await query(ROLL_A, 'SELECT 3 AS in_deleted');
    await ok('/v1/teacher/session/end', { sessionId: extra.id });
    await ok('/v1/teacher/session/delete', { sessionId: extra.id });
    assert.equal((await call('/v1/teacher/session/delete', { sessionId: extra.id })).status, 404);
    assert.equal((await call('/v1/teacher/session/resume', { sessionId: extra.id })).status, 404);
    const [[left]] = await pool.query(`SELECT COUNT(*) AS n FROM ${ADMIN_DB}.worksheet_answers WHERE session_id = ?`, [extra.id]);
    assert.equal(Number(left.n), 0);
    const [rows] = await pool.query(`SELECT session_id FROM ${ADMIN_DB}.query_log WHERE sql_text = 'SELECT 3 AS in_deleted'`);
    assert.deepEqual(rows.map((r) => r.session_id), [null]);
    assert.equal((await ok('/v1/teacher/student-activity', { sessionId: session.id, roll: ROLL_B })).answers.length, 3, 'other practicals keep theirs');
  });

  it('purges history past the retention period and can clear it all', async () => {
    await pool.query(`UPDATE ${ADMIN_DB}.query_log SET ran_at = NOW() - INTERVAL 40 DAY WHERE student_id = ?`, [ROLL_B]);
    const bad = await call('/v1/teacher/history/retention', { days: 0 });
    assert.equal(bad.status, 400);
    const saved = await ok('/v1/teacher/history/retention', { days: 30 });
    assert.equal(saved.days, 30);
    assert.equal(saved.purged, 11);
    const stats = await ok('/v1/teacher/history/stats', {});
    assert.equal(stats.retentionDays, 30);
    assert.ok(stats.rows > 0);
    assert.equal((await ok('/v1/teacher/student-activity', { roll: ROLL_B })).history.length, 0);
    // Answers and marks are kept when history goes.
    assert.equal((await ok('/v1/teacher/student-activity', { sessionId: session.id, roll: ROLL_B })).answers.length, 3);
    assert.equal((await call('/v1/teacher/history/clear', {})).status, 400);
    const cleared = await ok('/v1/teacher/history/clear', { confirm: true });
    assert.ok(cleared.deleted > 0);
    assert.equal((await ok('/v1/teacher/history/stats', {})).rows, 0);
  });

  it('removes a deleted student\'s history and answers', async () => {
    await query(ROLL_B, 'SELECT 1');
    await ok('/v1/teacher/delete', { roll: ROLL_B });
    const [[log]] = await pool.query(`SELECT COUNT(*) AS n FROM ${ADMIN_DB}.query_log WHERE student_id = ?`, [ROLL_B]);
    const [[answers]] = await pool.query(`SELECT COUNT(*) AS n FROM ${ADMIN_DB}.worksheet_answers WHERE student_id = ?`, [ROLL_B]);
    assert.deepEqual([Number(log.n), Number(answers.n)], [0, 0]);
  });

  it('deletes a worksheet once no practical uses it', async () => {
    assert.deepEqual(await ok('/v1/teacher/worksheet/delete', { id: worksheet.id }), { deleted: 1 });
    const [[left]] = await pool.query(`SELECT COUNT(*) AS n FROM ${ADMIN_DB}.worksheet_answers`);
    assert.equal(Number(left.n), 0);
    const { sessions } = await ok('/v1/teacher/session/list', {});
    assert.equal(sessions[0].worksheetId, null);
  });
});
