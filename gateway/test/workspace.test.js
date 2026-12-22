// Integration tests for worksheet questions where students change tables
// (DDL and DML): workspaces, checking tables against the teacher's answer
// statements, reset, isolation and clean-up. Same MySQL setup as
// integration.test.js.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import mysql from 'mysql2/promise';
import { createGateway } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { sign } from '../src/signing.js';

const SECRET = 'test-shared-secret-0123456789abcdef';
const ROLL_A = '9921';
const ROLL_B = '9922';
const ROLLS = [ROLL_A, ROLL_B];
const PRACTICAL = 'prac_ddl';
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

const worksheetOf = (roll) => ok('/v1/student/worksheet', { studentId: roll, ip: IP });
const query = (roll, sql, database) => ok('/v1/student/query', { studentId: roll, sql, ip: IP, database });
const check = (roll, questionId, sql) => call('/v1/student/check', { studentId: roll, questionId, sql, ip: IP });
const submit = (roll, questionId, sql) => call('/v1/student/submit', { studentId: roll, questionId, sql, ip: IP });
const reset = (roll, questionId) => call('/v1/student/workspace/reset', { studentId: roll, questionId, ip: IP });

async function databases(pattern) {
  const [rows] = await pool.query('SELECT SCHEMA_NAME AS db FROM information_schema.SCHEMATA WHERE SCHEMA_NAME LIKE ?', [
    pattern,
  ]);
  return rows.map((r) => r.db).sort();
}

async function cleanAdminTables() {
  await pool.query(`DELETE FROM ${mysql.escapeId(ADMIN_DB)}.practical_sessions`);
  await pool.query(`DELETE FROM ${mysql.escapeId(ADMIN_DB)}.worksheets`);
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
  await gateway.sandboxes?.dropTemplates?.();
  await gateway.close();
});

describe('questions where students change tables', () => {
  let worksheet;
  let session;
  const q = {};
  let workspace;

  it('sets up students and a practical database with a foreign key', async () => {
    await ok('/v1/teacher/import', { csv: `${ROLL_A},alpha-pass,Asha\n${ROLL_B},beta-pass,Bhavin` });
    const { results } = await ok('/v1/teacher/query', {
      sql: `CREATE DATABASE ${PRACTICAL}; USE ${PRACTICAL};
        CREATE TABLE DEPT (DEPTNO INT PRIMARY KEY, DNAME VARCHAR(20) NOT NULL);
        CREATE TABLE EMP (EMPNO INT PRIMARY KEY, ENAME VARCHAR(20), DEPTNO INT, FOREIGN KEY (DEPTNO) REFERENCES DEPT (DEPTNO));
        INSERT INTO DEPT VALUES (10, 'SALES'), (20, 'ACCOUNTS');
        INSERT INTO EMP VALUES (1, 'ANIL', 10), (2, 'MEENA', 20);`,
    });
    assert.ok(results.every((r) => r.kind === 'ok'), JSON.stringify(results));
  });

  it('refuses answer statements that leave the copy or do not run, naming the question', async () => {
    const result = await call('/v1/teacher/worksheet/save', {
      worksheet: {
        title: 'Broken',
        questions: [
          { kind: 'change', prompt: 'Add a column', database: PRACTICAL, referenceSql: 'ALTER TABLE DEPT ADD CITY VARCHAR(20)' },
          { kind: 'change', prompt: 'Bad', database: PRACTICAL, referenceSql: 'UPDATE DEPT SET TOWN = 1' },
        ],
      },
    });
    assert.equal(result.status, 400);
    assert.equal(result.body.details.length, 1);
    assert.match(result.body.details[0], /^Question 2: the answer statements failed \(run after the answers to question 1\): .*Unknown column 'TOWN'/);
    const use = await call('/v1/teacher/worksheet/save', {
      worksheet: {
        title: 'Use',
        questions: [{ kind: 'change', prompt: 'x', database: PRACTICAL, referenceSql: `USE ${PRACTICAL}; DELETE FROM EMP` }],
      },
    });
    assert.equal(use.status, 400);
    assert.match(use.body.error, /Question 1: leave out "USE/);
    const cross = await call('/v1/teacher/worksheet/save', {
      worksheet: {
        title: 'Cross',
        questions: [{ kind: 'change', prompt: 'x', database: PRACTICAL, referenceSql: `DELETE FROM ${PRACTICAL}.EMP` }],
      },
    });
    assert.equal(cross.status, 400);
    assert.match(cross.body.details[0], /DELETE command denied/);
    const [[{ n }]] = await pool.query(`SELECT COUNT(*) AS n FROM ${PRACTICAL}.EMP`);
    assert.equal(Number(n), 2, 'answer statements must never change the practical database');
    assert.deepEqual((await ok('/v1/teacher/worksheets', {})).worksheets, []);
  });

  it('saves a worksheet that mixes SELECT questions and questions that change tables', async () => {
    worksheet = await ok('/v1/teacher/worksheet/save', {
      worksheet: {
        title: 'DDL and DML',
        questions: [
          { prompt: 'Show every department', database: PRACTICAL, referenceSql: 'SELECT * FROM DEPT' },
          { kind: 'change', prompt: 'Add a column CITY VARCHAR(20) to DEPT', database: PRACTICAL, referenceSql: 'ALTER TABLE DEPT ADD CITY VARCHAR(20)' },
          { kind: 'change', prompt: 'Set the city of department 10 to DELHI', database: PRACTICAL, referenceSql: "UPDATE DEPT SET CITY = 'DELHI' WHERE DEPTNO = 10" },
          {
            kind: 'change',
            prompt: 'Create BOOK (ID INT primary key, TITLE VARCHAR(30) NOT NULL) and add book 1, SQL',
            database: null,
            referenceSql: "CREATE TABLE BOOK (ID INT PRIMARY KEY, TITLE VARCHAR(30) NOT NULL); INSERT INTO BOOK VALUES (1, 'SQL');",
          },
        ],
      },
    });
    assert.deepEqual(worksheet.questions.map((x) => x.kind), ['select', 'change', 'change', 'change']);
    assert.deepEqual(worksheet.questions.map((x) => x.database), [PRACTICAL, PRACTICAL, PRACTICAL, null]);
    assert.deepEqual(worksheet.questions.map((x) => x.referenceTables), [null, 2, 2, 1]);
    assert.deepEqual(worksheet.questions.map((x) => x.referenceRows), [2, null, null, null]);
    [q.select, q.addColumn, q.update, q.create] = worksheet.questions.map((x) => x.id);
  });

  it('hides the teacher\'s copies from students', async () => {
    assert.ok((await databases('s\\_\\_ref\\_%')).length > 0);
    const { results } = await query(ROLL_A, 'SHOW DATABASES');
    const names = results[0].rows.map(([name]) => name);
    assert.ok(!names.some((name) => name.startsWith('s__ref_')), names.join(', '));
  });

  it('gives each student a workspace once the question opens', async () => {
    session = await ok('/v1/teacher/session/start', { title: 'DDL practical', worksheetId: worksheet.id });
    workspace = `s_${ROLL_A}_p${session.id}_q${q.addColumn}`;
    let view = await worksheetOf(ROLL_A);
    assert.deepEqual(view.questions.map((x) => x.kind), ['select', 'change', 'change', 'change']);
    assert.deepEqual(view.questions.map((x) => x.locked), [false, true, true, true]);
    assert.deepEqual(await databases(`s\\_${ROLL_A}\\_p%`), []);
    assert.equal((await submit(ROLL_A, q.select, 'SELECT DEPTNO, DNAME FROM DEPT')).body.verdict.status, 'correct');
    view = await worksheetOf(ROLL_A);
    assert.equal(view.questions[1].database, workspace);
    assert.equal(view.questions[1].startsFrom, PRACTICAL);
    assert.equal(view.questions[1].workspaceProblem, null);
    const rows = await query(ROLL_A, 'SELECT * FROM EMP ORDER BY EMPNO', workspace);
    assert.deepEqual(rows.results[0].rows, [['1', 'ANIL', '10'], ['2', 'MEENA', '20']]);
    const fk = await query(ROLL_A, 'INSERT INTO EMP VALUES (3, \'X\', 99)', workspace);
    // 1452, or 1216 when the user cannot read the parent table's metadata.
    assert.ok([1216, 1452].includes(fk.results[0].code), `the copy keeps the foreign key: ${JSON.stringify(fk.results)}`);
  });

  it('runs the statements in the workspace and checks the tables after each run', async () => {
    const wrong = await check(ROLL_A, q.addColumn, 'ALTER TABLE DEPT ADD CITY VARCHAR(10)');
    assert.equal(wrong.status, 200, JSON.stringify(wrong.body));
    assert.equal(wrong.body.results[0].kind, 'ok');
    assert.equal(wrong.body.database, workspace);
    assert.deepEqual(wrong.body.verdict, { status: 'wrong', reason: 'Table dept: column city has the wrong data type (varchar(10))' });
    const fixed = await check(ROLL_A, q.addColumn, 'ALTER TABLE DEPT MODIFY CITY VARCHAR(20);');
    assert.deepEqual(fixed.body.verdict, { status: 'correct', reason: null });
    const looked = await check(ROLL_A, q.addColumn, 'DESC DEPT');
    assert.equal(looked.body.results[0].kind, 'rows');
    assert.equal(looked.body.verdict.status, 'correct');
    const saved = await submit(ROLL_A, q.addColumn, 'DESC DEPT');
    assert.deepEqual(saved.body.verdict, { status: 'correct', reason: null });
    const detail = await ok('/v1/teacher/student-activity', { sessionId: session.id, roll: ROLL_A });
    const answer = detail.answers.find((a) => a.questionId === q.addColumn);
    assert.equal(answer.sql, 'ALTER TABLE DEPT ADD CITY VARCHAR(10);\nALTER TABLE DEPT MODIFY CITY VARCHAR(20);\nDESC DEPT;');
    const again = await check(ROLL_A, q.addColumn, 'ALTER TABLE DEPT DROP CITY');
    assert.equal(again.status, 409, 'a finished question that changes tables cannot be redone');
  });

  it('carries the workspace on to the next question and resets to the start of it', async () => {
    const view = await worksheetOf(ROLL_A);
    assert.equal(view.questions[2].database, workspace, 'the same workspace carries on');
    const wrong = await check(ROLL_A, q.update, "UPDATE DEPT SET CITY = 'MUMBAI'");
    assert.deepEqual(wrong.body.verdict, { status: 'wrong', reason: 'Table dept: right number of rows but different values' });
    await check(ROLL_A, q.update, 'DROP TABLE EMP');
    const gone = await check(ROLL_A, q.update, 'SELECT 1');
    assert.deepEqual(gone.body.verdict, { status: 'wrong', reason: 'Table emp does not exist' });
    const done = await reset(ROLL_A, q.update);
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.database, workspace);
    const after = await query(ROLL_A, 'SELECT DEPTNO, CITY FROM DEPT ORDER BY DEPTNO; SELECT COUNT(*) FROM EMP', workspace);
    assert.deepEqual(after.results[0].rows, [['10', null], ['20', null]], 'reset keeps question 2\'s column');
    assert.deepEqual(after.results[1].rows, [['2']]);
    const right = await check(ROLL_A, q.update, "UPDATE DEPT SET CITY = 'DELHI' WHERE DNAME = 'SALES'");
    assert.deepEqual(right.body.verdict, { status: 'correct', reason: null });
    assert.equal((await submit(ROLL_A, q.update, '')).body.verdict.status, 'correct');
    const detail = await ok('/v1/teacher/student-activity', { sessionId: session.id, roll: ROLL_A });
    assert.equal(
      detail.answers.find((a) => a.questionId === q.update).sql,
      "UPDATE DEPT SET CITY = 'DELHI' WHERE DNAME = 'SALES';",
      'the saved answer starts after the last reset',
    );
  });

  it('starts a question from an empty database and explains NOT NULL and key mistakes', async () => {
    const view = await worksheetOf(ROLL_A);
    const empty = `s_${ROLL_A}_p${session.id}_q${q.create}`;
    assert.equal(view.questions[3].database, empty);
    assert.equal(view.questions[3].startsFrom, null);
    const listed = await query(ROLL_A, 'SHOW TABLES', empty);
    assert.equal(listed.results[0].rowCount, 0);
    const nullable = await check(ROLL_A, q.create, "CREATE TABLE BOOK (ID INT PRIMARY KEY, TITLE VARCHAR(30)); INSERT INTO BOOK VALUES (1, 'SQL')");
    assert.deepEqual(nullable.body.verdict, { status: 'wrong', reason: 'Table book: column title should not allow NULL (NOT NULL)' });
    const failed = await check(ROLL_A, q.create, 'ALTER TABLE BOOK MODIFY TITLE VARCHAR(30) NOT NULL; ALTER TABLE BOOK DROP PRIMARY KEY');
    assert.deepEqual(failed.body.verdict, { status: 'wrong', reason: 'Table book has no primary key' });
    const broken = await check(ROLL_A, q.create, 'ALTER TABLE BOOK ADD PRIMARY KEY (ID); INSERT INTO BOOK VALUES (1, \'DUP\')');
    assert.equal(broken.body.verdict.status, 'correct', 'the tables are right although the last statement failed');
    assert.equal(broken.body.results.at(-1).kind, 'error');
    assert.equal((await submit(ROLL_A, q.create, '')).body.verdict.status, 'correct');
    const overview = await ok('/v1/teacher/session/overview', { sessionId: session.id });
    const row = overview.students.find((s) => s.username === ROLL_A);
    assert.equal(row.correct, 4);
    assert.deepEqual(overview.questions.map((x) => x.kind), ['select', 'change', 'change', 'change']);
  });

  it('keeps each student\'s workspace private', async () => {
    assert.equal((await submit(ROLL_B, q.select, 'SELECT * FROM DEPT')).body.verdict.status, 'correct');
    const view = await worksheetOf(ROLL_B);
    assert.equal(view.questions[1].database, `s_${ROLL_B}_p${session.id}_q${q.addColumn}`);
    const peek = await query(ROLL_B, `SELECT * FROM ${workspace}.DEPT`);
    assert.equal(peek.results[0].code, 1142);
    const answerElsewhere = await reset(ROLL_B, q.update);
    assert.equal(answerElsewhere.status, 409, 'a locked question cannot be reset');
    const mine = await query(ROLL_B, 'SELECT COUNT(*) FROM DEPT', view.questions[1].database);
    assert.deepEqual(mine.results[0].rows, [['2']]);
  });

  it('makes a workspace again after the teacher resets the student', async () => {
    await ok('/v1/teacher/reset', { roll: ROLL_B });
    assert.deepEqual(await databases(`s\\_${ROLL_B}\\_p%`), []);
    const view = await worksheetOf(ROLL_B);
    const again = await query(ROLL_B, 'SELECT COUNT(*) FROM EMP', view.questions[1].database);
    assert.deepEqual(again.results[0].rows, [['2']]);
  });

  it('keeps the workspace while the practical is stopped, so the student carries on after resuming', async () => {
    const own = `s_${ROLL_B}_p${session.id}_q${q.addColumn}`;
    const started = await check(ROLL_B, q.addColumn, 'ALTER TABLE DEPT ADD CITY VARCHAR(10)');
    assert.equal(started.body.verdict.status, 'wrong');
    await ok('/v1/teacher/session/end', { sessionId: session.id });
    assert.deepEqual(await databases('s\\_\\_ref\\_%'), [], 'the copies of the teacher are dropped');
    assert.equal((await check(ROLL_B, q.addColumn, 'ALTER TABLE DEPT MODIFY CITY VARCHAR(20)')).status, 409);
    assert.equal((await reset(ROLL_B, q.addColumn)).status, 409, 'no reset while stopped');
    assert.equal(await gateway.progress.purgeWorkspaces(), 0, 'a practical stopped today keeps its workspaces');
    await ok('/v1/teacher/session/resume', { sessionId: session.id });
    const view = await worksheetOf(ROLL_B);
    assert.equal(view.questions[1].database, own);
    assert.equal(view.questions[1].lastRun, undefined, 'statements that change tables are not put back in the box');
    const kept = await query(ROLL_B, "SELECT COLUMN_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'dept' AND COLUMN_NAME = 'city'", own);
    assert.deepEqual(kept.results[0].rows, [['varchar(10)']]);
    const done = await check(ROLL_B, q.addColumn, 'ALTER TABLE DEPT MODIFY CITY VARCHAR(20)');
    assert.deepEqual(done.body.verdict, { status: 'correct', reason: null });
  });

  it('drops the workspaces a month after stopping, and makes them again on resuming', async () => {
    const mine = `s\\_%\\_p${session.id}\\_q%`;
    assert.ok((await databases(mine)).length >= 3);
    await query(ROLL_A, `CREATE DATABASE s_${ROLL_A}_mine`);
    const before = (await worksheetOf(ROLL_B)).questions.map((x) => x.status);
    await ok('/v1/teacher/session/end', { sessionId: session.id });
    await pool.query(`UPDATE ${ADMIN_DB}.practical_sessions SET ended_at = NOW() - INTERVAL 31 DAY WHERE session_id = ?`, [session.id]);
    assert.ok((await gateway.progress.purgeWorkspaces()) >= 3);
    assert.deepEqual(await databases(mine), []);
    await ok('/v1/teacher/session/resume', { sessionId: session.id });
    const view = await worksheetOf(ROLL_B);
    assert.deepEqual(view.questions.map((x) => x.status), before);
    assert.equal(view.questions.find((x) => x.kind === 'change').workspaceProblem, null);
    assert.ok((await databases(mine)).length > 0);
  });

  it('drops the workspaces when the practical is deleted', async () => {
    await ok('/v1/teacher/session/end', { sessionId: session.id });
    await ok('/v1/teacher/session/delete', { sessionId: session.id });
    assert.deepEqual(await databases(`s\\_%\\_p${session.id}\\_q%`), []);
    assert.deepEqual(await databases('s\\_\\_ref\\_%'), []);
    assert.deepEqual(await databases(`s\\_${ROLL_A}\\_mine`), [`s_${ROLL_A}_mine`], 'the student\'s own databases stay');
    const view = await ok('/v1/teacher/worksheet/get', { id: worksheet.id });
    assert.equal(view.questions.length, 4);
  });
});
