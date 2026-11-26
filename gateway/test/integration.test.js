// End-to-end tests of the gateway against a real MySQL 8 server.
// Needs a local MySQL reachable over its Unix socket and the console_gateway
// account (see infra/vm/create-gateway-user.sql) with privileges on the test
// admin database. Configure with:
//   TEST_MYSQL_SOCKET (default /var/run/mysqld/mysqld.sock)
//   TEST_MYSQL_ADMIN_USER (default console_gateway)
//   TEST_MYSQL_ADMIN_PASSWORD (required)
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import mysql from 'mysql2/promise';
import { createGateway } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { hashPassword, studentMysqlPassword } from '../src/passwords.js';
import { sign } from '../src/signing.js';

const SECRET = 'test-shared-secret-0123456789abcdef';
const ROLL_A = '9901';
const ROLL_B = '9902';

if (!process.env.TEST_MYSQL_ADMIN_PASSWORD) {
  throw new Error('Set TEST_MYSQL_ADMIN_PASSWORD to the console_gateway MySQL password to run integration tests');
}

let gateway;
let baseUrl;
let config;

async function call(path, body, { secret = SECRET, timestamp = String(Date.now()) } = {}) {
  const raw = JSON.stringify(body);
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-gateway-timestamp': timestamp,
      'x-gateway-signature': sign(secret, timestamp, 'POST', path, raw),
    },
    body: raw,
  });
  return { status: response.status, body: await response.json() };
}

async function query(roll, sql, ip = '198.51.100.10') {
  const { status, body } = await call('/v1/student/query', { studentId: roll, sql, ip });
  assert.equal(status, 200, JSON.stringify(body));
  return body;
}

before(async () => {
  config = loadConfig({
    GATEWAY_SHARED_SECRET: SECRET,
    STUDENT_DB_PASSWORD_KEY: 'test-student-db-key-0123456789abcdef',
    TEACHER_PASSWORD_HASH: await hashPassword('teacher-password'),
    MYSQL_SOCKET: process.env.TEST_MYSQL_SOCKET,
    MYSQL_ADMIN_USER: process.env.TEST_MYSQL_ADMIN_USER || 'console_gateway',
    MYSQL_ADMIN_PASSWORD: process.env.TEST_MYSQL_ADMIN_PASSWORD,
    MYSQL_ADMIN_DATABASE: 'console_admin_test',
    QUERY_TIMEOUT_MS: '1500',
    MAX_ROWS: '20',
    DB_QUOTA_MB: '1',
    QUERIES_PER_MINUTE: '1000',
  });
  gateway = await createGateway(config, {
    logger: { warn() {}, error: console.error, log() {} },
  });
  await new Promise((resolve) => gateway.server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${gateway.server.address().port}`;
  // Start from a clean slate if an earlier run was interrupted.
  for (const roll of [ROLL_A, ROLL_B]) {
    if (await gateway.store.exists(roll)) await gateway.store.remove(roll);
  }
  await gateway.policy.set({ restrictToAllowedNetworks: false, allowedRanges: [] });
});

after(async () => {
  for (const roll of [ROLL_A, ROLL_B]) {
    if (await gateway.store.exists(roll)) await gateway.store.remove(roll);
  }
  await gateway.close();
});

describe('gateway', () => {
  it('rejects unsigned, wrongly signed and stale requests', async () => {
    const unsigned = await fetch(`${baseUrl}/v1/teacher/students`, { method: 'POST', body: '{}' });
    assert.equal(unsigned.status, 401);
    assert.equal((await call('/v1/teacher/students', {}, { secret: 'x'.repeat(40) })).status, 401);
    assert.equal((await call('/v1/teacher/students', {}, { timestamp: String(Date.now() - 300000) })).status, 401);
  });

  it('checks the teacher password', async () => {
    assert.equal((await call('/v1/teacher/login', { password: 'nope', ip: '1.2.3.4' })).status, 401);
    assert.equal((await call('/v1/teacher/login', { password: 'teacher-password', ip: '1.2.3.4' })).status, 200);
  });

  it('rejects an invalid CSV without importing anything', async () => {
    const { status, body } = await call('/v1/teacher/import', { csv: `roll,password\n${ROLL_A},abc\n` });
    assert.equal(status, 400);
    assert.match(body.details[0], /password/);
    assert.equal(await gateway.store.exists(ROLL_A), false);
  });

  it('imports students and creates seeded databases', async () => {
    const { status, body } = await call('/v1/teacher/import', {
      csv: `Roll No,Password,Name\n${ROLL_A},alpha-pass,Asha Rao\n${ROLL_B},bravo-pass,"Bala, K"\n`,
    });
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(body, { created: 2, updated: 0 });
    const list = await call('/v1/teacher/students', {});
    const a = list.body.students.find((s) => s.roll === ROLL_A);
    assert.equal(a.name, 'Asha Rao');
    assert.equal(a.database, `s_${ROLL_A}`);
    assert.ok(a.storageBytes > 0);
  });

  it('logs students in with the right password only', async () => {
    const good = await call('/v1/student/login', { roll: ROLL_A, password: 'alpha-pass', ip: '198.51.100.10' });
    assert.equal(good.status, 200);
    assert.equal(good.body.studentId, ROLL_A);
    assert.equal(good.body.name, 'Asha Rao');
    const bad = await call('/v1/student/login', { roll: ROLL_A, password: 'bravo-pass', ip: '198.51.100.10' });
    assert.equal(bad.status, 401);
    const unknown = await call('/v1/student/login', { roll: '777', password: 'alpha-pass', ip: '198.51.100.10' });
    assert.equal(unknown.status, 401);
    assert.equal(unknown.body.error, bad.body.error);
  });

  it('runs SELECT on the seed data, case-insensitively', async () => {
    const { results, database } = await query(ROLL_A, 'select ename, sal from emp where deptno = 10 order by sal desc;');
    assert.equal(database, `s_${ROLL_A}`);
    assert.equal(results.length, 1);
    const [result] = results;
    assert.equal(result.kind, 'rows');
    assert.deepEqual(result.columns, ['ename', 'sal']);
    assert.deepEqual(result.rows, [['RAJESH', '150000.00'], ['ANIL', '80000.00'], ['SAMEER', '30000.00']]);
    assert.equal(result.rowCount, 3);
  });

  it('shows NULL, dates and aggregates the way MySQL prints them', async () => {
    const { results } = await query(
      ROLL_A,
      "SELECT NAME, MARKS, DOB FROM STUDENT WHERE ROLLNO = 9; SELECT COUNT(*), AVG(MARKS) FROM STUDENT; SELECT X'4142' AS b",
    );
    assert.deepEqual(results[0].rows, [['Reyansh Nair', null, '2009-08-01']]);
    assert.deepEqual(results[1].rows, [['12', '81.409091']]);
    assert.deepEqual(results[2].rows, [['0x4142']]);
  });

  it('runs DML and DDL and reports affected rows and info', async () => {
    const { results } = await query(
      ROLL_A,
      `CREATE TABLE marks (id INT PRIMARY KEY, score INT);
       INSERT INTO marks VALUES (1, 50), (2, 60), (3, 70);
       UPDATE marks SET score = score + 5 WHERE id > 1;
       DELETE FROM marks WHERE id = 1;`,
    );
    assert.deepEqual(
      results.map((r) => [r.kind, r.affectedRows]),
      [['ok', 0], ['ok', 3], ['ok', 2], ['ok', 1]],
    );
    assert.equal(results[1].info, 'Records: 3  Duplicates: 0  Warnings: 0');
    assert.match(results[2].info, /Rows matched: 2\s+Changed: 2/);
  });

  it('returns warnings with their text', async () => {
    const { results } = await query(ROLL_A, "INSERT IGNORE INTO marks VALUES (2, 1), ('x', 3)");
    assert.equal(results[0].kind, 'ok');
    assert.ok(results[0].warnings.length >= 1);
    assert.match(results[0].warnings.map((w) => w.message).join(' '), /Duplicate entry|Incorrect integer/);
  });

  it('stops at the first error, like the mysql client', async () => {
    const { results } = await query(ROLL_A, 'SELECT 1; SELECT * FROM nosuchtable; SELECT 3;');
    assert.equal(results.length, 3);
    assert.equal(results[0].kind, 'rows');
    assert.equal(results[1].kind, 'error');
    assert.equal(results[1].code, 1146);
    assert.equal(results[1].sqlState, '42S02');
    assert.match(results[1].message, /nosuchtable' doesn't exist/);
    assert.deepEqual(results[2], { kind: 'note', message: '1 statement(s) after the error were not run.' });
  });

  it('keeps session state between requests (USE, variables)', async () => {
    await query(ROLL_A, 'SET @x = 41');
    const { results } = await query(ROLL_A, 'SELECT @x + 1');
    assert.deepEqual(results[0].rows, [['42']]);
  });

  it('isolates students from each other and from the server', async () => {
    const other = await query(ROLL_A, `SELECT * FROM s_${ROLL_B}.emp`);
    assert.equal(other.results[0].kind, 'error');
    assert.equal(other.results[0].code, 1142);

    const useOther = await query(ROLL_A, `USE s_${ROLL_B}`);
    assert.equal(useOther.results[0].code, 1044);
    assert.match(useOther.results[0].hint, /only use your own database/);

    const dbs = await query(ROLL_A, 'SHOW DATABASES');
    const names = dbs.results[0].rows.map((r) => r[0]);
    assert.ok(names.includes(`s_${ROLL_A}`));
    assert.ok(!names.includes(`s_${ROLL_B}`));
    assert.ok(!names.includes('console_admin_test'));
    assert.ok(!names.includes('mysql'));

    for (const sql of ['SELECT * FROM mysql.user', 'SELECT * FROM console_admin_test.students', "SELECT LOAD_FILE('/etc/passwd')"]) {
      const { results } = await query(ROLL_A, sql);
      const blocked = results[0].kind === 'error' || results[0].rows[0][0] === null;
      assert.ok(blocked, `${sql} should be blocked: ${JSON.stringify(results[0])}`);
    }
    const grant = await query(ROLL_A, `CREATE USER hacker IDENTIFIED BY 'x'`);
    assert.equal(grant.results[0].kind, 'error');
  });

  it('lets a student create extra databases only under their own prefix', async () => {
    const denied = await query(ROLL_A, 'CREATE DATABASE school');
    assert.equal(denied.results[0].code, 1044);
    assert.match(denied.results[0].hint, new RegExp(`s_${ROLL_A}_school`));
    const allowed = await query(ROLL_A, `CREATE DATABASE s_${ROLL_A}_school; USE s_${ROLL_A}_school; CREATE TABLE t (a INT)`);
    assert.ok(allowed.results.every((r) => r.kind === 'ok'), JSON.stringify(allowed.results));
    assert.equal(allowed.results[1].databaseChanged, true);
    assert.equal(allowed.database, `s_${ROLL_A}_school`);
    await query(ROLL_A, `USE s_${ROLL_A}`);
  });

  it('truncates large results to MAX_ROWS but reports the real count', async () => {
    const { results } = await query(ROLL_A, 'SELECT a.EMPNO FROM EMP a, EMP b');
    assert.equal(results[0].rowCount, 196);
    assert.equal(results[0].rows.length, 20);
    assert.equal(results[0].truncated, true);
  });

  it('stops long SELECTs with max_execution_time', async () => {
    const started = Date.now();
    const { results } = await query(ROLL_A, 'SELECT SLEEP(5) FROM EMP');
    assert.ok(Date.now() - started < 4000);
    const first = results[0];
    // MySQL either errors (3024) or returns SLEEP()=1 for the interrupted call.
    assert.ok(first.kind === 'error' ? first.code === 3024 : first.rows.length > 0, JSON.stringify(first));
  });

  it('kills statements even when the student raises max_execution_time', async () => {
    const started = Date.now();
    const { results } = await query(
      ROLL_A,
      'SET SESSION max_execution_time = 600000; CREATE TABLE slow AS SELECT SUM(a.SAL + b.SAL + c.SAL + d.SAL + e.SAL + f.SAL + g.SAL) AS n FROM EMP a, EMP b, EMP c, EMP d, EMP e, EMP f, EMP g;',
    );
    assert.ok(Date.now() - started < 6000, `took ${Date.now() - started} ms`);
    const last = results[results.length - 1];
    assert.equal(last.kind, 'error');
    assert.equal(last.code, 1317);
    assert.match(last.message, /longer than 1.5 seconds/);
    const after = await query(ROLL_A, 'SELECT 1');
    assert.deepEqual(after.results[0].rows, [['1']]);
  });

  it('enforces the storage quota but still allows freeing space', async () => {
    await query(ROLL_B, "CREATE TABLE big (id INT AUTO_INCREMENT PRIMARY KEY, pad CHAR(255) DEFAULT 'x')");
    const fill = await query(
      ROLL_B,
      `INSERT INTO big (pad) SELECT 'x' FROM EMP a, EMP b, EMP c, STUDENT d;`,
    );
    assert.equal(fill.results[0].kind, 'ok', JSON.stringify(fill.results[0]));
    await query(ROLL_B, 'ANALYZE TABLE big');
    const blocked = await query(ROLL_B, 'INSERT INTO big (pad) VALUES (\'y\')');
    assert.equal(blocked.results[0].kind, 'error');
    assert.match(blocked.results[0].message, /more than 1 MB/);
    const read = await query(ROLL_B, 'SELECT COUNT(*) FROM big');
    assert.deepEqual(read.results[0].rows, [['32928']]);
    const freed = await query(ROLL_B, 'DROP TABLE big');
    assert.equal(freed.results[0].kind, 'ok');
    const again = await query(ROLL_B, 'CREATE TABLE ok_again (a INT)');
    assert.equal(again.results[0].kind, 'ok');
  });

  it('resets a student to the seed data, removing extra databases', async () => {
    await query(ROLL_A, 'DELETE FROM EMP; DROP TABLE STUDENT');
    const { status } = await call('/v1/teacher/reset', { roll: ROLL_A });
    assert.equal(status, 200);
    const { results } = await query(ROLL_A, 'SELECT COUNT(*) FROM EMP; SELECT COUNT(*) FROM STUDENT; SHOW TABLES');
    assert.deepEqual(results[0].rows, [['14']]);
    assert.deepEqual(results[1].rows, [['12']]);
    assert.deepEqual(results[2].rows.map((r) => r[0]).sort(), ['dept', 'emp', 'student']);
    const dbs = await query(ROLL_A, 'SHOW DATABASES');
    assert.ok(!dbs.results[0].rows.some((r) => r[0] === `s_${ROLL_A}_school`));
  });

  it('recovers when a student drops their own database', async () => {
    const dropped = await query(ROLL_B, `DROP DATABASE s_${ROLL_B}`);
    assert.equal(dropped.results[0].kind, 'ok');
    await gateway.runner.closeSession(ROLL_B);
    const noDb = await query(ROLL_B, 'SELECT DATABASE()');
    assert.deepEqual(noDb.results[0].rows, [[null]]);
    const recreate = await query(ROLL_B, `CREATE DATABASE s_${ROLL_B}; USE s_${ROLL_B}; CREATE TABLE t (a INT)`);
    assert.ok(recreate.results.every((r) => r.kind === 'ok'));
  });

  it('applies MySQL resource limits to student accounts', async () => {
    const admin = await mysql.createConnection({
      socketPath: config.mysql.socketPath,
      user: config.mysql.adminUser,
      password: config.mysql.adminPassword,
    });
    try {
      const connections = [];
      try {
        for (let i = 0; i < 4; i += 1) {
          connections.push(
            await mysql.createConnection({
              socketPath: config.mysql.socketPath,
              user: `stu_${ROLL_A}`,
              password: studentMysqlPassword(config.studentDbPasswordKey, ROLL_A),
            }),
          );
        }
        assert.fail('a fourth concurrent connection should be refused');
      } catch (error) {
        assert.equal(error.errno, 1226);
      } finally {
        await Promise.all(connections.map((c) => c.end()));
      }
    } finally {
      await admin.end();
    }
  });

  it('restricts students to allowed networks when the teacher turns it on', async () => {
    const bad = await call('/v1/teacher/settings/set', { policy: { restrictToAllowedNetworks: true, allowedRanges: [] } });
    assert.equal(bad.status, 400);
    const set = await call('/v1/teacher/settings/set', {
      policy: { restrictToAllowedNetworks: true, allowedRanges: ['203.0.113.0/24', '2001:db8::/32'] },
    });
    assert.equal(set.status, 200);
    const outside = await call('/v1/student/query', { studentId: ROLL_A, sql: 'SELECT 1', ip: '198.51.100.10' });
    assert.equal(outside.status, 403);
    const outsideLogin = await call('/v1/student/login', { roll: ROLL_A, password: 'alpha-pass', ip: '198.51.100.10' });
    assert.equal(outsideLogin.status, 403);
    const inside = await call('/v1/student/query', { studentId: ROLL_A, sql: 'SELECT 1', ip: '203.0.113.99' });
    assert.equal(inside.status, 200);
    const inside6 = await call('/v1/student/query', { studentId: ROLL_A, sql: 'SELECT 1', ip: '2001:db8:1::5' });
    assert.equal(inside6.status, 200);
    await call('/v1/teacher/settings/set', { policy: { restrictToAllowedNetworks: false, allowedRanges: ['203.0.113.0/24'] } });
    const get = await call('/v1/teacher/settings/get', {});
    assert.deepEqual(get.body, { restrictToAllowedNetworks: false, allowedRanges: ['203.0.113.0/24'] });
  });

  it('re-importing updates passwords without touching data', async () => {
    await query(ROLL_A, 'CREATE TABLE keepme (a INT)');
    const { body } = await call('/v1/teacher/import', { csv: `${ROLL_A},new-alpha-pass,Asha R` });
    assert.deepEqual(body, { created: 0, updated: 1 });
    assert.equal((await call('/v1/student/login', { roll: ROLL_A, password: 'alpha-pass', ip: '1.1.1.1' })).status, 401);
    assert.equal((await call('/v1/student/login', { roll: ROLL_A, password: 'new-alpha-pass', ip: '1.1.1.1' })).status, 200);
    const { results } = await query(ROLL_A, "SHOW TABLES LIKE 'keepme'");
    assert.equal(results[0].rows.length, 1);
  });

  it('deletes a student, their databases and their MySQL user', async () => {
    const { status } = await call('/v1/teacher/delete', { roll: ROLL_B });
    assert.equal(status, 200);
    assert.equal(await gateway.store.exists(ROLL_B), false);
    assert.deepEqual(await gateway.store.studentDatabases(ROLL_B), []);
    const afterDelete = await call('/v1/student/query', { studentId: ROLL_B, sql: 'SELECT 1', ip: '1.1.1.1' });
    assert.equal(afterDelete.status, 401);
  });
});
