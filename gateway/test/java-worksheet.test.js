// Java worksheets end to end: the gateway against a real MySQL 8 server and
// the real Java runner (java-runner/), which needs bubblewrap and JDK 21
// (see java-runner/test/runner.test.js). Same MySQL configuration as
// integration.test.js.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import mysql from 'mysql2/promise';
import { loadConfig as loadRunnerConfig } from '../../java-runner/src/config.js';
import { startServer as startRunner } from '../../java-runner/src/server.js';
import { createGateway } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { lastLine, linesMatch, normalizeOutput, outputsMatch } from '../src/java-check.js';
import { migrateAdminDatabase } from '../src/migrations.js';
import { sign } from '../src/signing.js';

const SECRET = 'test-shared-secret-0123456789abcdef';
const ROLL = '9941';
const ADMIN_DB = 'console_admin_test';
const IP = '198.51.100.10';

if (!process.env.TEST_MYSQL_ADMIN_PASSWORD) {
  throw new Error('Set TEST_MYSQL_ADMIN_PASSWORD to the console_gateway MySQL password to run integration tests');
}

let gateway;
let baseUrl;
let pool;
let dir;
let runner;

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

async function ok(urlPath, body) {
  const result = await call(urlPath, body);
  assert.equal(result.status, 200, `${urlPath}: ${JSON.stringify(result.body)}`);
  return result.body;
}

const student = (route, body = {}) => call(`/v1/student/${route}`, { studentId: ROLL, ip: IP, ...body });

async function cleanAdminTables() {
  await pool.query(`DELETE FROM ${mysql.escapeId(ADMIN_DB)}.practical_sessions`);
  await pool.query(`DELETE FROM ${mysql.escapeId(ADMIN_DB)}.worksheets`);
}

const FACTORIAL = `import java.util.Scanner;
public class Factorial {
  public static void main(String[] args) {
    Scanner in = new Scanner(System.in);
    System.out.print("Enter n: ");
    int n = in.nextInt();
    long f = 1;
    for (int i = 2; i <= n; i++) f *= i;
    System.out.println();
    System.out.println("Factorial = " + f);
  }
}`;

// Same answer, another class name, other prompts and a trailing space.
const FACTORIAL_STUDENT = `import java.util.*;
class Fact {
  public static void main(String[] args) {
    Scanner sc = new Scanner(System.in);
    System.out.println("Type a number");
    int n = sc.nextInt();
    long f = 1;
    while (n > 1) f *= n--;
    System.out.println("Factorial = " + f + "  ");
  }
}`;

const EVEN_ODD = `import java.util.Scanner;
public class EvenOdd {
  public static void main(String[] args) {
    int n = new Scanner(System.in).nextInt();
    System.out.println(n % 2 == 0 ? "Even" : "Odd");
  }
}`;

const javaWorksheet = (questions) => ({ title: 'Java practical 1', questions });

before(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'gateway-java-worksheet-'));
  mkdirSync(path.join(dir, 'work'));
  runner = await startRunner(
    loadRunnerConfig({
      JAVA_RUNNER_WORK_DIR: path.join(dir, 'work'),
      JAVA_RUNNER_SOCKET: path.join(dir, 'runner.sock'),
      JAVA_RUN_TIMEOUT_MS: '3000',
      JAVA_RUN_CPU_SECONDS: '2',
    }),
    { log: { log() {}, warn() {}, error: console.error } },
  );
  const config = loadConfig({
    GATEWAY_SHARED_SECRET: SECRET,
    STUDENT_DB_PASSWORD_KEY: 'test-student-db-key-0123456789abcdef',
    MYSQL_SOCKET: process.env.TEST_MYSQL_SOCKET,
    MYSQL_ADMIN_USER: process.env.TEST_MYSQL_ADMIN_USER || 'console_gateway',
    MYSQL_ADMIN_PASSWORD: process.env.TEST_MYSQL_ADMIN_PASSWORD,
    MYSQL_ADMIN_DATABASE: ADMIN_DB,
    QUERIES_PER_MINUTE: '1000',
    JAVA_RUNNER_SOCKET: path.join(dir, 'runner.sock'),
  });
  gateway = await createGateway(config, { logger: { warn() {}, error: console.error, log() {} } });
  pool = gateway.store.pool;
  await new Promise((resolve) => gateway.server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${gateway.server.address().port}`;
  if (await gateway.store.exists(ROLL)) await gateway.store.remove(ROLL);
  await cleanAdminTables();
  await gateway.policy.set({ restrictToAllowedNetworks: false, allowedRanges: [] });
  await ok('/v1/teacher/import', { csv: `${ROLL},java-pass,Jaya` });
});

after(async () => {
  if (gateway) {
    if (await gateway.store.exists(ROLL)) await gateway.store.remove(ROLL);
    await cleanAdminTables();
    await gateway.close();
  }
  await runner?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('output matching', () => {
  it('ignores line endings, trailing spaces and blank lines at the end', () => {
    assert.equal(normalizeOutput('a  \r\nb\t\r\n\r\n\n'), 'a\nb');
    assert.ok(outputsMatch('Sum = 5\n', 'Sum = 5  \r\n\r\n', 'exact'));
    assert.ok(!outputsMatch('Sum = 5\n', ' Sum = 5\n', 'exact'));
    assert.ok(!outputsMatch('a\nb\n', 'a\n\nb\n', 'exact'));
  });
  it('compares only the last line printed in last-line mode', () => {
    assert.equal(lastLine('Enter n: \nFactorial = 120  \n\n'), 'Factorial = 120');
    assert.ok(outputsMatch('Enter n: \nFactorial = 120\n', 'n?\n  Factorial = 120\n', 'last-line'));
    assert.ok(!outputsMatch('Factorial = 120\n', 'Factorial = 121\n', 'last-line'));
  });
  it('leaves out prompts at the start of the last line in last-line mode', () => {
    assert.ok(outputsMatch('Enter n: Factorial = 120\n', 'Factorial = 120\n', 'last-line'));
    assert.ok(outputsMatch('Enter n: Factorial = 120\n', 'Type a number? Factorial = 120\n', 'last-line'));
    assert.ok(!outputsMatch('Enter n: Factorial = 120\n', 'Enter n: Factorial = 24\n', 'last-line'));
    assert.ok(!outputsMatch('Enter n: Factorial = 120\n', 'Factorial = 120\n', 'exact'));
  });
  it('lets numbers differ by up to 0.01', () => {
    assert.ok(linesMatch('Average = 12.5', 'Average = 12.50'));
    assert.ok(linesMatch('Percent = 33.333333333333336', 'Percent = 33.33'));
    assert.ok(linesMatch('Big = 1.0E7', 'Big = 10000000'));
    assert.ok(linesMatch('-2.5 and 3', '-2.50 and 3.0'));
    assert.ok(!linesMatch('Average = 12.5', 'Average = 12.52'));
    assert.ok(!linesMatch('Sum = 5', 'Total = 5'));
    assert.ok(!linesMatch('1 2 3', '1 2'));
    assert.ok(outputsMatch('Area = 78.53981633974483\n', 'Area = 78.54\n', 'exact'));
  });
});

describe('Java worksheets', () => {
  let worksheet;
  let session;

  it('refuses a worksheet that mixes Java and SQL questions', async () => {
    const result = await call('/v1/teacher/worksheet/save', {
      worksheet: javaWorksheet([
        { kind: 'java', prompt: 'Even or odd', referenceSql: EVEN_ODD, tests: ['4', '5', '6', '7'] },
        { kind: 'change', prompt: 'Make a table', referenceSql: 'CREATE TABLE T (A INT);' },
      ]),
    });
    assert.equal(result.status, 400);
    assert.match(result.body.error, /either Java questions or SQL questions/);
  });

  it('needs exactly four test inputs', async () => {
    const result = await call('/v1/teacher/worksheet/save', {
      worksheet: javaWorksheet([{ kind: 'java', prompt: 'Even or odd', referenceSql: EVEN_ODD, tests: ['4', '5', '6'] }]),
    });
    assert.equal(result.status, 400);
    assert.match(result.body.error, /Question 1: give exactly 4 test inputs/);
  });

  it('names the question and test when the teacher program fails', async () => {
    const result = await call('/v1/teacher/worksheet/save', {
      worksheet: javaWorksheet([
        { kind: 'java', prompt: 'Even or odd', referenceSql: EVEN_ODD, tests: ['4', 'four', '6', '7'] },
        { kind: 'java', prompt: 'Broken', referenceSql: 'class X { void f( }', tests: ['', '', '', ''] },
      ]),
    });
    assert.equal(result.status, 400, JSON.stringify(result.body));
    assert.deepEqual(result.body.details.length, 2);
    assert.match(result.body.details[0], /^Question 1, test 2: your program did not finish \(.*InputMismatchException/);
    assert.match(result.body.details[1], /^Question 2: your program does not compile/);
  });

  it('saves the expected outputs of the teacher program', async () => {
    worksheet = await ok('/v1/teacher/worksheet/save', {
      worksheet: javaWorksheet([
        {
          kind: 'java',
          prompt: 'Print the factorial of n.',
          referenceSql: FACTORIAL,
          tests: ['5', '10\r\n', '1', '3'],
          match: 'last-line',
          starter: 'import java.util.Scanner;\r\n\r\nclass Factorial {\r\n}\r\n',
        },
        { kind: 'java', prompt: 'Print Even or Odd.', referenceSql: EVEN_ODD, tests: ['4', '7', '0', '-3'], starter: '  ' },
      ]),
    });
    assert.deepEqual(
      worksheet.questions.map((q) => [q.kind, q.match, q.tests, q.expectedOutputs, q.database, q.starter]),
      [
        [
          'java', 'last-line', ['5', '10\n', '1', '3'],
          ['Enter n: \nFactorial = 120\n', 'Enter n: \nFactorial = 3628800\n', 'Enter n: \nFactorial = 1\n', 'Enter n: \nFactorial = 6\n'],
          null, 'import java.util.Scanner;\n\nclass Factorial {\n}\n',
        ],
        ['java', 'exact', ['4', '7', '0', '-3'], ['Even\n', 'Odd\n', 'Even\n', 'Odd\n'], null, null],
      ],
    );
    const { worksheets } = await ok('/v1/teacher/worksheets', {});
    assert.equal(worksheets.find((w) => w.id === worksheet.id).language, 'java');
  });

  it('runs the practical on the Java page', async () => {
    session = await ok('/v1/teacher/session/start', { title: 'Java lab', worksheetId: worksheet.id });
    assert.equal(session.language, 'java');
    const { body } = await student('worksheet');
    assert.equal(body.practical.language, 'java');
    assert.deepEqual(
      body.questions.map((q) => [q.number, q.kind, q.locked, q.tests ?? null, q.match ?? null, q.database]),
      [[1, 'java', false, 4, 'last-line', null], [2, 'java', true, null, null, null]],
    );
    assert.deepEqual(body.questions[0].testInputs, ['5', '10\n', '1', '3']);
    assert.equal(body.questions[0].starter, 'import java.util.Scanner;\n\nclass Factorial {\n}\n');
    assert.equal(body.questions[1].starter, undefined);
    assert.equal(body.questions[1].testInputs, undefined);
    // Free runs with the student's own input stay open in a Java practical.
    const free = await student('java/run', { source: EVEN_ODD, input: '3' });
    assert.equal(free.status, 200, JSON.stringify(free.body));
    assert.equal(free.body.run.stdout, 'Odd\n');
  });

  it('checks a program on every test input without saving it', async () => {
    const q1 = worksheet.questions[0].id;
    const wrong = await student('check', { questionId: q1, sql: FACTORIAL_STUDENT.replace('f *= n--', 'f += n--') });
    assert.equal(wrong.status, 200, JSON.stringify(wrong.body));
    assert.deepEqual(wrong.body.verdict, { status: 'wrong', reason: 'Test 1: the last line of your output does not match' });
    assert.deepEqual(wrong.body.tests.map((t) => t.passed), [false, false, true, true]);
    assert.equal(wrong.body.tests[0].input, '5');
    assert.equal(wrong.body.tests[0].stdout, 'Type a number\nFactorial = 15  \n');
    assert.equal(JSON.stringify(wrong.body).includes('120'), false, 'the expected output is not sent');

    const right = await student('check', { questionId: q1, sql: FACTORIAL_STUDENT });
    assert.deepEqual(right.body.verdict, { status: 'correct', reason: null });
    assert.deepEqual(right.body.tests.map((t) => t.passed), [true, true, true, true]);
    const [[row]] = await pool.query(`SELECT COUNT(*) AS n FROM ${ADMIN_DB}.worksheet_answers`);
    assert.equal(Number(row.n), 0);
  });

  it('reports compile errors and stops after the first failing run', async () => {
    const q1 = worksheet.questions[0].id;
    const broken = await student('check', { questionId: q1, sql: 'class A { void f( }' });
    assert.equal(broken.body.verdict.status, 'error');
    assert.equal(broken.body.compile.ok, false);
    assert.match(broken.body.compile.errors, /error:/);

    const crash = await student('check', {
      questionId: q1,
      sql: 'class A { public static void main(String[] a) { System.out.println(1 / 0); } }',
    });
    assert.deepEqual(crash.body.verdict, { status: 'error', reason: 'Test 1: Exception in thread "main" java.lang.ArithmeticException: / by zero' });
    assert.deepEqual(crash.body.tests.map((t) => [t.outcome, t.passed]), [['error', false], ['skipped', null], ['skipped', null], ['skipped', null]]);
  });

  it('saves a correct program, opens the next question and offers the program back', async () => {
    const [q1, q2] = worksheet.questions.map((q) => q.id);
    const saved = await student('submit', { questionId: q1, sql: FACTORIAL_STUDENT });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.verdict.status, 'correct');
    const { body } = await student('worksheet');
    assert.deepEqual(body.questions.map((q) => [q.status, q.locked]), [['correct', false], [null, false]]);
    assert.equal(body.questions[0].answer, FACTORIAL_STUDENT.trim());
    assert.equal(body.questions[0].lastRun, FACTORIAL_STUDENT);

    const exact = await student('submit', { questionId: q2, sql: EVEN_ODD.replace('"Odd"', '"odd"') });
    assert.deepEqual(exact.body.verdict, { status: 'wrong', reason: 'Test 2: your output does not match' });
    assert.deepEqual(exact.body.tests.map((t) => t.passed), [true, false, true, false]);
  });

  it('shows Java answers and runs to the teacher', async () => {
    const overview = await ok('/v1/teacher/session/overview', { sessionId: session.id });
    assert.deepEqual(overview.questions.map((q) => q.kind), ['java', 'java']);
    const detail = await ok('/v1/teacher/student-activity', { roll: ROLL, sessionId: session.id });
    assert.deepEqual(detail.answers.map((a) => a.status).sort(), ['correct', 'wrong']);
    assert.ok(detail.history.every((h) => h.language === 'java'));
    assert.equal(detail.history.find((h) => h.error?.startsWith('Compile error')) !== undefined, true);
  });

  it('closes Java practice during an SQL practical', async () => {
    await ok('/v1/teacher/session/end', { sessionId: session.id });
    const sql = await ok('/v1/teacher/worksheet/save', {
      worksheet: { title: 'SQL', questions: [{ kind: 'change', prompt: 'Make T', referenceSql: 'CREATE TABLE T (A INT);' }] },
    });
    const sqlSession = await ok('/v1/teacher/session/start', { title: 'SQL lab', worksheetId: sql.id });
    assert.equal(sqlSession.language, 'sql');
    const blocked = await student('java/run', { source: EVEN_ODD, input: '3' });
    assert.equal(blocked.status, 409);
    await ok('/v1/teacher/session/end', { sessionId: sqlSession.id });
  });

  it('migrates a question table made before Java questions', async () => {
    const table = `${mysql.escapeId(ADMIN_DB)}.worksheet_questions`;
    await cleanAdminTables();
    await pool.query(`ALTER TABLE ${table} DROP COLUMN starter_code, DROP COLUMN test_inputs, DROP COLUMN output_match`);
    await pool.query(`ALTER TABLE ${table} MODIFY kind ENUM('select', 'change') NOT NULL DEFAULT 'select'`);
    await migrateAdminDatabase(pool, ADMIN_DB, { logger: { log() {} } });
    await migrateAdminDatabase(pool, ADMIN_DB, { logger: { log() {} } });
    const [columns] = await pool.query(
      `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'worksheet_questions' AND COLUMN_NAME IN ('kind', 'output_match', 'starter_code', 'test_inputs')
        ORDER BY COLUMN_NAME`,
      [ADMIN_DB],
    );
    assert.deepEqual(columns.map((c) => [c.name, c.type]), [
      ['kind', "enum('select','change','java')"],
      ['output_match', "enum('exact','last-line')"],
      ['starter_code', 'text'],
      ['test_inputs', 'json'],
    ]);
  });
});
