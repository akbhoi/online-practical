// Integration tests for classes, usernames, first-login names and the
// upgrade of an admin database made before classes existed. Runs against a
// real MySQL 8 server; same configuration as integration.test.js. It drops
// and recreates the tables of the test admin database.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import mysql from 'mysql2/promise';
import { createGateway } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { migrateAdminDatabase } from '../src/migrations.js';
import { hashPassword } from '../src/passwords.js';
import { sign } from '../src/signing.js';

const SECRET = 'test-shared-secret-0123456789abcdef';
const ADMIN_DB = 'console_admin_test';
const OLD_A = '9931';
const OLD_B = '9932';
const NEW_C = '9933';
const NEW_D = '9934';
const IDS = [OLD_A, OLD_B, NEW_C, NEW_D, '99312'];
const PRACTICAL = 'prac_classes';
const IP = '198.51.100.10';

if (!process.env.TEST_MYSQL_ADMIN_PASSWORD) {
  throw new Error('Set TEST_MYSQL_ADMIN_PASSWORD to the console_gateway MySQL password to run integration tests');
}

const mysqlOptions = {
  socketPath: process.env.TEST_MYSQL_SOCKET || '/var/run/mysqld/mysqld.sock',
  user: process.env.TEST_MYSQL_ADMIN_USER || 'console_gateway',
  password: process.env.TEST_MYSQL_ADMIN_PASSWORD,
  database: ADMIN_DB,
  multipleStatements: true,
};

// The two tables as the gateway created them before classes existed.
const OLD_SCHEMA = `
  CREATE TABLE students (
    student_id    VARCHAR(20)  NOT NULL PRIMARY KEY,
    roll          VARCHAR(20)  NOT NULL,
    name          VARCHAR(100) NULL,
    password_hash VARCHAR(255) NOT NULL,
    created_at    TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at    TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    last_login_at TIMESTAMP    NULL,
    last_reset_at TIMESTAMP    NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
  CREATE TABLE worksheets (
    worksheet_id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    title        VARCHAR(200) NOT NULL,
    created_at   TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at   TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
  CREATE TABLE practical_sessions (
    session_id   INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    title        VARCHAR(200) NOT NULL,
    worksheet_id INT UNSIGNED NULL,
    started_at   TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
    ended_at     TIMESTAMP    NULL,
    running      TINYINT      AS (IF(ended_at IS NULL, 1, NULL)) STORED,
    UNIQUE KEY one_running (running),
    CONSTRAINT fk_session_worksheet FOREIGN KEY (worksheet_id)
      REFERENCES worksheets (worksheet_id) ON DELETE SET NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;`;

const ADMIN_TABLES = [
  'query_log', 'worksheet_answers', 'practical_sessions', 'worksheet_questions', 'worksheets', 'students', 'classes',
];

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

const login = (username, password) => call('/v1/student/login', { username, password, ip: IP });
const asStudent = (session, extra = {}) => ({ studentId: session.studentId, version: session.version, ip: IP, ...extra });

async function dropStudentAccounts(connection) {
  for (const id of IDS) {
    const [dbs] = await connection.query(
      'SELECT SCHEMA_NAME AS db FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ? OR SCHEMA_NAME LIKE ?',
      [`s_${id}`, `s\\_${id}\\_%`],
    );
    for (const { db } of dbs) await connection.query(`DROP DATABASE ${mysql.escapeId(db)}`);
    await connection.query("DROP USER IF EXISTS ?@'localhost'", [`stu_${id}`]);
  }
}

before(async () => {
  // Build the admin database the way an older gateway left it.
  const connection = await mysql.createConnection(mysqlOptions);
  try {
    await connection.query('SET FOREIGN_KEY_CHECKS = 0');
    for (const table of ADMIN_TABLES) await connection.query(`DROP TABLE IF EXISTS ${mysql.escapeId(table)}`);
    await connection.query('SET FOREIGN_KEY_CHECKS = 1');
    await dropStudentAccounts(connection);
    await connection.query(`DROP DATABASE IF EXISTS ${PRACTICAL}`);
    await connection.query(OLD_SCHEMA);
    await connection.query(
      `INSERT INTO students (student_id, roll, name, password_hash) VALUES (?, ?, 'Asha Rao', ?), (?, ?, NULL, ?)`,
      [OLD_A, OLD_A, await hashPassword('alpha-pass'), OLD_B, OLD_B, await hashPassword('bravo-pass')],
    );
    await connection.query(
      "INSERT INTO practical_sessions (title, ended_at) VALUES ('Old ended', NOW()), ('Old running', NULL)",
    );
  } finally {
    await connection.end();
  }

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
  gateway = await createGateway(config, { logger: { warn() {}, error() {}, log() {} } });
  pool = gateway.store.pool;
  await new Promise((resolve) => gateway.server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${gateway.server.address().port}`;
  // The old rows had no MySQL users in this test; give them one.
  await gateway.store.provision(OLD_A);
  await gateway.store.provision(OLD_B);
  await gateway.policy.set({ restrictToAllowedNetworks: false, allowedRanges: [] });
});

after(async () => {
  if (gateway) {
    await pool.query(`DELETE FROM ${ADMIN_DB}.practical_sessions`);
    await pool.query(`DELETE FROM ${ADMIN_DB}.worksheets`);
    await pool.query(`DELETE FROM ${ADMIN_DB}.students`);
    await pool.query(`DELETE FROM ${ADMIN_DB}.classes`);
    await dropStudentAccounts(pool);
    await pool.query(`DROP DATABASE IF EXISTS ${PRACTICAL}`);
    await gateway.close();
  }
});

describe('upgrading an admin database made before classes', () => {
  it('keeps every student login and gives no class', async () => {
    const [rows] = await pool.query(
      `SELECT student_id, username, class_id, credentials_version FROM ${ADMIN_DB}.students ORDER BY student_id`,
    );
    assert.deepEqual(
      rows.map((r) => [r.student_id, r.username, r.class_id, r.credentials_version]),
      [[OLD_A, OLD_A, null, 0], [OLD_B, OLD_B, null, 0]],
    );
    const a = await login(OLD_A, 'alpha-pass');
    assert.equal(a.status, 200, JSON.stringify(a.body));
    assert.deepEqual(
      { ...a.body },
      {
        studentId: OLD_A, roll: OLD_A, username: OLD_A, name: 'Asha Rao', className: null, database: `s_${OLD_A}`, version: 0,
      },
    );
    // Sessions made before versions existed carry none and stay valid.
    const reload = await call('/v1/student/session', { studentId: OLD_A, ip: IP });
    assert.equal(reload.status, 200);
  });

  it('turns past practicals into all-class practicals and drops the one-practical limit', async () => {
    const { running, sessions } = await ok('/v1/teacher/session/list', {});
    assert.deepEqual(running.map((s) => [s.title, s.classId]), [['Old running', null]]);
    assert.equal(sessions.length, 2);
    const [keys] = await pool.query(
      `SELECT INDEX_NAME AS name FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'practical_sessions' AND INDEX_NAME LIKE 'one\\_running%'`,
      [ADMIN_DB],
    );
    assert.deepEqual(keys.map((k) => k.name), ['one_running_per_class']);
  });

  it('can run the migration again safely', async () => {
    await migrateAdminDatabase(pool, ADMIN_DB, { logger: { log() {} } });
    const [[{ n }]] = await pool.query(`SELECT COUNT(*) AS n FROM ${ADMIN_DB}.students`);
    assert.equal(Number(n), 2);
  });
});

describe('student names', () => {
  it('asks a student with no name once and then locks it', async () => {
    const b = (await login(OLD_B, 'bravo-pass')).body;
    assert.equal(b.name, null);
    const bad = await call('/v1/student/name', asStudent(b, { name: 'x' }));
    assert.equal(bad.status, 400);
    const html = await call('/v1/student/name', asStudent(b, { name: '<b>Bala</b>' }));
    assert.equal(html.status, 400);
    const saved = await ok('/v1/student/name', asStudent(b, { name: '  Bala   Krishnan ' }));
    assert.equal(saved.name, 'Bala Krishnan');
    const again = await call('/v1/student/name', asStudent(b, { name: 'Someone Else' }));
    assert.equal(again.status, 409);
    const [[row]] = await pool.query(`SELECT name FROM ${ADMIN_DB}.students WHERE student_id = ?`, [OLD_B]);
    assert.equal(row.name, 'Bala Krishnan');
  });

  it('lets the teacher change a name, and clear it to ask again', async () => {
    await ok('/v1/teacher/student/update', { studentId: OLD_B, changes: { name: 'Bala K' } });
    const b = (await login(OLD_B, 'bravo-pass')).body;
    assert.equal(b.name, 'Bala K');
    // A name change does not log the student out.
    assert.equal(b.version, 0);
    await ok('/v1/teacher/student/update', { studentId: OLD_B, changes: { name: null } });
    assert.equal((await ok('/v1/student/session', asStudent(b))).name, null);
    await ok('/v1/student/name', asStudent(b, { name: 'Bala Krishnan' }));
  });

  it('keeps names when a CSV without names is imported', async () => {
    const result = await ok('/v1/teacher/import', { csv: `username,password\n${OLD_A},\n` });
    assert.deepEqual(result, { created: 0, updated: 1, classesCreated: 0 });
    assert.equal((await login(OLD_A, 'alpha-pass')).body.name, 'Asha Rao');
  });
});

describe('classes', () => {
  let twelveA;
  let elevenB;

  it('creates, renames and refuses duplicate classes', async () => {
    twelveA = (await ok('/v1/teacher/class/save', { name: 'XII A' })).class;
    elevenB = (await ok('/v1/teacher/class/save', { name: 'XI-B' })).class;
    assert.equal((await call('/v1/teacher/class/save', { name: 'xii a' })).status, 409);
    assert.equal((await call('/v1/teacher/class/save', { name: '  ' })).status, 400);
    const renamed = await ok('/v1/teacher/class/save', { id: elevenB.id, name: 'XI B' });
    assert.equal(renamed.name, 'XI B');
  });

  it('imports students into classes, creating missing ones', async () => {
    const missing = await call('/v1/teacher/import', { csv: `username,password,class\n${NEW_C},,XI B\n` });
    assert.equal(missing.status, 400);
    assert.match(missing.body.details[0], /new student, so a password is needed/);

    const result = await ok('/v1/teacher/import', {
      csv: `Username,Password,Name,Class\n${OLD_A},,,XII A\n${NEW_C},charlie-pass,Chetan,XI B\n${NEW_D},delta-pass,Divya,X C\n`,
    });
    assert.deepEqual(result, { created: 2, updated: 1, classesCreated: 1 });
    const { students, classes, unassigned } = await ok('/v1/teacher/students', {});
    const byId = new Map(students.map((s) => [s.studentId, s]));
    assert.equal(byId.get(OLD_A).className, 'XII A');
    assert.equal(byId.get(NEW_C).className, 'XI B');
    assert.equal(byId.get(NEW_D).className, 'X C');
    assert.equal(byId.get(OLD_B).classId, null);
    assert.deepEqual(classes.map((c) => [c.name, c.students]), [['X C', 1], ['XI B', 1], ['XII A', 1]]);
    assert.equal(unassigned, 1);
    // A blank password kept the old one, so the student stays logged in.
    const a = (await login(OLD_A, 'alpha-pass')).body;
    assert.equal(a.version, 0);
    assert.equal(a.className, 'XII A');
  });

  it('refuses to delete a class that has students', async () => {
    const { classes } = await ok('/v1/teacher/classes', {});
    const xc = classes.find((c) => c.name === 'X C');
    assert.equal((await call('/v1/teacher/class/delete', { id: xc.id })).status, 409);
    await ok('/v1/teacher/student/update', { studentId: NEW_D, changes: { classId: null } });
    assert.deepEqual(await ok('/v1/teacher/class/delete', { id: xc.id }), { deleted: 1 });
    assert.equal((await call('/v1/teacher/student/update', { studentId: NEW_D, changes: { classId: xc.id } })).status, 404);
  });

  it('runs one practical per class and shows each class only its own', async () => {
    await ok('/v1/teacher/query', {
      sql: `CREATE DATABASE ${PRACTICAL}; USE ${PRACTICAL}; CREATE TABLE T (A INT); INSERT INTO T VALUES (1), (2);`,
    });
    const worksheet = await ok('/v1/teacher/worksheet/save', {
      worksheet: { title: 'Count', questions: [{ prompt: 'Count T', database: PRACTICAL, referenceSql: 'SELECT COUNT(*) FROM T' }] },
    });

    const blocked = await call('/v1/teacher/session/start', { title: 'XII', worksheetId: worksheet.id, classId: twelveA.id });
    assert.equal(blocked.status, 409);
    assert.match(blocked.body.error, /running for all classes/);
    // Several running practicals need the id of the one to end; one alone does not.
    assert.deepEqual(await ok('/v1/teacher/session/end', {}), { ended: 1 });

    const twelve = await ok('/v1/teacher/session/start', { title: 'XII P1', worksheetId: worksheet.id, classId: twelveA.id });
    const eleven = await ok('/v1/teacher/session/start', { title: 'XI P1', classId: elevenB.id });
    assert.equal(twelve.className, 'XII A');
    assert.equal((await call('/v1/teacher/session/start', { title: 'Again', classId: twelveA.id })).status, 409);
    assert.equal((await call('/v1/teacher/session/start', { title: 'All' })).status, 409);
    assert.equal((await call('/v1/teacher/session/end', {})).status, 400);

    const a = (await login(OLD_A, 'alpha-pass')).body;
    const c = (await login(NEW_C, 'charlie-pass')).body;
    const b = (await login(OLD_B, 'bravo-pass')).body;
    const viewA = await ok('/v1/student/worksheet', asStudent(a));
    assert.deepEqual(viewA.practical, { title: 'XII P1', className: 'XII A', language: 'sql' });
    assert.equal(viewA.questions.length, 1);
    assert.deepEqual((await ok('/v1/student/worksheet', asStudent(c))).practical, { title: 'XI P1', className: 'XI B', language: 'sql' });
    assert.deepEqual(await ok('/v1/student/worksheet', asStudent(b)), { practical: null, questions: [] });

    const answer = await ok('/v1/student/submit', asStudent(a, { questionId: viewA.questions[0].id, sql: 'SELECT COUNT(*) FROM T' }));
    assert.equal(answer.verdict.status, 'correct');
    await ok('/v1/student/query', asStudent(c, { sql: 'SELECT 1' }));
    const [[logged]] = await pool.query(
      `SELECT session_id FROM ${ADMIN_DB}.query_log WHERE student_id = ? ORDER BY log_id DESC LIMIT 1`,
      [NEW_C],
    );
    assert.equal(logged.session_id, eleven.id);

    const overview = await ok('/v1/teacher/session/overview', { sessionId: twelve.id });
    assert.deepEqual(overview.students.map((s) => s.studentId), [OLD_A]);
    assert.equal(overview.students[0].correct, 1);
    const { csv, filename } = await ok('/v1/teacher/session/export', { sessionId: twelve.id });
    assert.match(filename, /-xii-a-xii-p1\.csv$/);
    assert.match(csv.split('\r\n')[1], new RegExp(`^${OLD_A},Asha Rao,XII A,`));

    assert.deepEqual(await ok('/v1/teacher/session/end', { sessionId: twelve.id }), { ended: 1 });
    assert.deepEqual(await ok('/v1/teacher/session/end', { sessionId: eleven.id }), { ended: 1 });
  });

  it('resets only the chosen class', async () => {
    assert.deepEqual(await ok('/v1/teacher/reset', { all: true, classId: elevenB.id }), { reset: 1 });
    assert.deepEqual(await ok('/v1/teacher/reset', { all: true, classId: null }), { reset: 2 });
  });
});

describe('new season', () => {
  const season = (studentIds) => call('/v1/teacher/season/reset', { studentIds });

  it('waits for the running practical of the students to stop', async () => {
    const { students } = await ok('/v1/teacher/students', {});
    const student = students.find((s) => s.studentId === OLD_A);
    const session = await ok('/v1/teacher/session/start', { title: 'Still on', classId: student.classId });
    const refused = await season([OLD_A]);
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /"Still on" is running/);
    await ok('/v1/teacher/session/end', { sessionId: session.id });
    assert.equal((await season([])).status, 400);
    assert.equal((await season(Array(11).fill(OLD_A))).status, 400);
  });

  it('deletes everything of the old student but keeps the login for the new one', async () => {
    const old = (await login(OLD_A, 'alpha-pass')).body;
    await ok('/v1/student/query', asStudent(old, { sql: `CREATE TABLE MINE (A INT); CREATE DATABASE s_${OLD_A}_x` }));
    const count = async (table, id) => {
      const [[row]] = await pool.query(`SELECT COUNT(*) AS n FROM ${ADMIN_DB}.${table} WHERE student_id = ?`, [id]);
      return Number(row.n);
    };
    assert.ok((await count('query_log', OLD_A)) > 0);
    assert.ok((await count('worksheet_answers', OLD_A)) > 0);
    const others = await count('query_log', NEW_C);
    assert.ok(others > 0);
    const className = old.className;

    assert.deepEqual((await season([OLD_A, 'gone99'])).body, { reset: 1 });
    assert.deepEqual([await count('query_log', OLD_A), await count('worksheet_answers', OLD_A)], [0, 0]);
    assert.equal(await count('query_log', NEW_C), others, 'other students keep their data');
    assert.equal((await call('/v1/student/query', asStudent(old, { sql: 'SELECT 1' }))).status, 401, 'the old student is logged out');

    const fresh = (await login(OLD_A, 'alpha-pass')).body;
    assert.equal(fresh.name, null, 'the new student is asked for a name');
    assert.equal(fresh.className, className);
    const { own } = await ok('/v1/student/databases', asStudent(fresh));
    assert.deepEqual(own, [`s_${OLD_A}`]);
    const tables = await ok('/v1/student/query', asStudent(fresh, { sql: 'SHOW TABLES' }));
    assert.deepEqual(tables.results[0].rows, []);
    assert.equal((await ok('/v1/student/name', asStudent(fresh, { name: 'Asha Rao' }))).name, 'Asha Rao');
  });
});

describe('usernames and passwords', () => {
  it('lets the teacher rename a student, keeping their data, and logs them out', async () => {
    const before = (await login(OLD_A, 'alpha-pass')).body;
    await ok('/v1/student/query', asStudent(before, { sql: 'CREATE TABLE keepme (a INT)' }));
    const { student } = await ok('/v1/teacher/student/update', { studentId: OLD_A, changes: { username: 'Asha12' } });
    assert.deepEqual([student.studentId, student.username, student.database], [OLD_A, 'Asha12', `s_${OLD_A}`]);

    const stale = await call('/v1/student/query', asStudent(before, { sql: 'SELECT 1' }));
    assert.equal(stale.status, 401);
    assert.match(stale.body.error, /changed your username or password/);
    assert.equal((await login(OLD_A, 'alpha-pass')).status, 401);
    const after = (await login('asha12', 'alpha-pass')).body;
    assert.equal(after.username, 'Asha12');
    const tables = await ok('/v1/student/query', asStudent(after, { sql: "SHOW TABLES LIKE 'keepme'" }));
    assert.equal(tables.results[0].rows.length, 1);
  });

  it('gives a new student with a freed username a different internal key', async () => {
    const result = await ok('/v1/teacher/import', { csv: `${OLD_A},echo-pass,Esha` });
    assert.deepEqual(result, { created: 1, updated: 0, classesCreated: 0 });
    const e = (await login(OLD_A, 'echo-pass')).body;
    assert.equal(e.studentId, '99312');
    assert.equal(e.database, 's_99312');
    assert.equal((await call('/v1/teacher/student/update', { studentId: '99312', changes: { username: 'asha12' } })).status, 409);
    await ok('/v1/teacher/delete', { studentId: '99312' });
  });

  it('lets the teacher set a password, which ends old sessions', async () => {
    const before = (await login(NEW_C, 'charlie-pass')).body;
    assert.equal((await call('/v1/teacher/student/update', { studentId: NEW_C, changes: { password: 'abc' } })).status, 400);
    await ok('/v1/teacher/student/update', { studentId: NEW_C, changes: { password: 'charlie-new' } });
    assert.equal((await call('/v1/student/session', asStudent(before))).status, 401);
    assert.equal((await login(NEW_C, 'charlie-pass')).status, 401);
    const after = (await login(NEW_C, 'charlie-new')).body;
    assert.equal(after.version, before.version + 1);
    assert.equal((await call('/v1/student/session', asStudent(after))).status, 200);
  });

  it('finds students by username for pages that send one', async () => {
    const detail = await ok('/v1/teacher/student-activity', { roll: 'Asha12' });
    assert.equal(detail.studentId, OLD_A);
    assert.equal((await call('/v1/teacher/reset', { roll: 'nobody1' })).status, 404);
  });
});
