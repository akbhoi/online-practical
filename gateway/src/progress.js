import { readFile } from 'node:fs/promises';
import mysql from 'mysql2/promise';
import { compareSummaries, MAX_CHECK_ROWS, summarizeResult } from './answer-check.js';
import { AnswerError } from './answer-runner.js';
import { withScriptConnection } from './admin-db.js';
import { ValidationError, workspaceName } from './identity.js';
import { javaVerdict, referenceOutputs, validateJavaTests } from './java-check.js';
import { javaRunProblem, JavaRunnerError } from './java-client.js';
import { answerStatements, ReferenceStatementError } from './sandbox.js';
import { compareStates } from './table-state.js';

// Progress tracking for practical classes: worksheets with auto-checked
// answers, start/end of a practical session, the query history of every
// student, a live overview for the teacher and an end-of-class CSV.
//
// Students see whether each of their answers is right, and why not, but
// never the teacher's answer query.
//
// A question is one of two kinds. A "select" question is answered by one
// SELECT, checked by comparing its rows with the teacher's query. A "change"
// question asks students to create, alter or fill tables (DDL and DML): each
// student works in their own copy of the question's starting database (their
// workspace, see sandbox.js) and the tables in it are compared with the
// tables the teacher's answer statements produce. A "java" question is
// answered with a Java program, run on the question's test inputs and
// checked by its output (see java-check.js). A worksheet is either all Java
// or all SQL, so a practical happens on one page of the console.

const SCHEMA_FILE = new URL('../sql/progress-schema.sql', import.meta.url);
const RETENTION_SETTING = 'history_retention';
const DEFAULT_RETENTION_DAYS = 90;
const MAX_RETENTION_DAYS = 3650;
const LOG_SQL_LENGTH = 2000;
const ANSWER_SQL_LENGTH = 4000;
const MESSAGE_LENGTH = 255;
const MAX_QUESTIONS = 50;
const MAX_TITLE = 200;
const MAX_PROMPT = 1000;
const MAX_REFERENCE_SQL = 20000;
const PURGE_BATCH = 5000;
const PURGE_INTERVAL_MS = 6 * 60 * 60 * 1000;
// How long the students' workspaces of a stopped practical are kept.
const WORKSPACE_KEEP_DAYS = 365;
const CLASS_BUSY = 'A practical is already running for this class. Stop it first.';
const SESSION_CACHE_MS = 5000;
const HISTORY_LIMIT = 500;
const RECENT_PER_STUDENT = 5;
const PRACTICAL_DB_PATTERN = /^prac_[a-z0-9_]{1,59}$/;
export const QUESTION_KINDS = ['select', 'change', 'java'];
// Logged in the query history when a student resets their workspace.
const RESET_MARKER = '-- Reset workspace';

export class NotFoundError extends Error {
  constructor(message) {
    super(message);
    this.status = 404;
  }
}

export class ConflictError extends Error {
  constructor(message) {
    super(message);
    this.status = 409;
  }
}

function cut(text, length) {
  return text.length > length ? text.slice(0, length) : text;
}

function text(value, field, max, { optional = false } = {}) {
  if (value === undefined || value === null) {
    if (optional) return null;
    throw new ValidationError(`${field} is required`);
  }
  if (typeof value !== 'string') throw new ValidationError(`${field} must be text`);
  const trimmed = value.trim();
  if (trimmed === '') {
    if (optional) return null;
    throw new ValidationError(`${field} is required`);
  }
  if (trimmed.length > max) throw new ValidationError(`${field} must be at most ${max} characters`);
  return trimmed;
}

export function positiveId(value, field) {
  if (!Number.isSafeInteger(value) || value < 1) throw new ValidationError(`${field} must be a positive whole number`);
  return value;
}

function parseJson(value) {
  if (value === null || value === undefined) return null;
  return typeof value === 'string' ? JSON.parse(value) : value;
}

function csvField(value) {
  const textValue = value === null || value === undefined ? '' : String(value);
  // A leading =, +, - or @ would run as a formula in Excel; prefix a quote.
  const safe = /^[=+\-@\t\r]/.test(textValue) ? `'${textValue}` : textValue;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function toCsv(rows) {
  return `${rows.map((row) => row.map(csvField).join(',')).join('\r\n')}\r\n`;
}

// Validates a worksheet sent by the teacher page. Questions keep their id
// when edited so earlier answers stay attached to them.
export function validateWorksheet(input) {
  if (typeof input !== 'object' || input === null) throw new ValidationError('Worksheet must be an object');
  const title = text(input.title, 'Worksheet title', MAX_TITLE);
  if (!Array.isArray(input.questions) || input.questions.length === 0) {
    throw new ValidationError('Add at least one question');
  }
  if (input.questions.length > MAX_QUESTIONS) throw new ValidationError(`A worksheet can have at most ${MAX_QUESTIONS} questions`);
  const seenIds = new Set();
  const questions = input.questions.map((q, index) => {
    const label = `Question ${index + 1}`;
    if (typeof q !== 'object' || q === null) throw new ValidationError(`${label} is not valid`);
    let id = null;
    if (q.id !== undefined && q.id !== null) {
      id = positiveId(q.id, `${label} id`);
      if (seenIds.has(id)) throw new ValidationError(`${label} repeats an earlier question`);
      seenIds.add(id);
    }
    const kind = q.kind === undefined || q.kind === null ? 'select' : q.kind;
    if (!QUESTION_KINDS.includes(kind)) {
      throw new ValidationError(`${label}: the question type must be "select", "change" or "java"`);
    }
    if (kind === 'java') {
      return {
        id,
        position: index + 1,
        kind,
        prompt: text(q.prompt, `${label} text`, MAX_PROMPT),
        database: null,
        referenceSql: text(q.referenceSql, `${label} answer program`, MAX_REFERENCE_SQL),
        orderMatters: false,
        ...validateJavaTests(q, label),
      };
    }
    // A question that changes tables may start from an empty database.
    const database = text(q.database, `${label} database`, 64, { optional: kind === 'change' })?.toLowerCase() ?? null;
    if (database !== null && !PRACTICAL_DB_PATTERN.test(database)) {
      throw new ValidationError(`${label}: choose a practical database (its name starts with prac_)`);
    }
    if (q.orderMatters !== undefined && typeof q.orderMatters !== 'boolean') {
      throw new ValidationError(`${label}: "order matters" must be true or false`);
    }
    const referenceSql = text(q.referenceSql, `${label} answer ${kind === 'change' ? 'statements' : 'query'}`, MAX_REFERENCE_SQL);
    if (kind === 'change') {
      try {
        answerStatements(referenceSql);
      } catch (error) {
        if (error instanceof AnswerError) throw new ValidationError(`${label}: ${error.message}`);
        throw error;
      }
    }
    return {
      id,
      position: index + 1,
      kind,
      prompt: text(q.prompt, `${label} text`, MAX_PROMPT),
      database,
      referenceSql,
      orderMatters: kind === 'select' && q.orderMatters === true,
      match: null,
      tests: null,
      starter: null,
    };
  });
  const javaCount = questions.filter((q) => q.kind === 'java').length;
  if (javaCount > 0 && javaCount < questions.length) {
    throw new ValidationError('A worksheet has either Java questions or SQL questions, not both. Make two worksheets.');
  }
  return { title, questions };
}

// Groups the questions that change tables by their starting database (''
// for an empty one), in worksheet order. Every question of a group is done
// in the same workspace, so each one carries on from the one before.
export function changeChains(questions) {
  const chains = new Map();
  for (const q of questions) {
    if (q.kind !== 'change') continue;
    const key = q.database ?? '';
    if (!chains.has(key)) chains.set(key, []);
    chains.get(key).push(q);
  }
  return chains;
}

export function validateRetentionDays(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_RETENTION_DAYS) {
    throw new ValidationError(`Keep history for 1 to ${MAX_RETENTION_DAYS} days`);
  }
  return value;
}

export class ProgressStore {
  // queries: the QueryRunner, which runs a student's statements in their
  // workspace on their console connection. sandboxes: the SandboxManager.
  // java: the Java runner client (java-client.js).
  constructor({ pool, config, answers, sandboxes, queries, java = null, logger = console }) {
    this.pool = pool;
    this.java = java;
    this.config = config;
    this.answers = answers;
    this.sandboxes = sandboxes;
    this.queries = queries;
    this.logger = logger;
    const db = mysql.escapeId(config.mysql.adminDatabase);
    this.t = {
      students: `${db}.students`,
      classes: `${db}.classes`,
      settings: `${db}.settings`,
      worksheets: `${db}.worksheets`,
      questions: `${db}.worksheet_questions`,
      sessions: `${db}.practical_sessions`,
      answers: `${db}.worksheet_answers`,
      log: `${db}.query_log`,
    };
    this.sessionCache = null;
    this.sessionCachedAt = 0;
    this.purgeTimer = null;
  }

  async ensureSchema() {
    const sql = await readFile(SCHEMA_FILE, 'utf8');
    await withScriptConnection(this.config.mysql, this.config.mysql.adminDatabase, (c) => c.query(sql));
  }

  startPurgeSchedule() {
    const run = () => {
      this.purgeExpired().catch((error) => this.logger.error('Purging old query history failed', error));
      this.purgeWorkspaces().catch((error) => this.logger.error('Removing old practical workspaces failed', error));
    };
    run();
    this.purgeTimer = setInterval(run, PURGE_INTERVAL_MS);
    this.purgeTimer.unref();
  }

  close() {
    if (this.purgeTimer) clearInterval(this.purgeTimer);
  }

  // ---------------------------------------------------------------- settings

  async retentionDays() {
    const [rows] = await this.pool.query(`SELECT value FROM ${this.t.settings} WHERE name = ?`, [RETENTION_SETTING]);
    const stored = rows.length > 0 ? parseJson(rows[0].value) : null;
    return Number.isSafeInteger(stored?.days) ? stored.days : DEFAULT_RETENTION_DAYS;
  }

  async setRetentionDays(days) {
    const valid = validateRetentionDays(days);
    await this.pool.query(
      `INSERT INTO ${this.t.settings} (name, value) VALUES (?, CAST(? AS JSON))
         ON DUPLICATE KEY UPDATE value = VALUES(value)`,
      [RETENTION_SETTING, JSON.stringify({ days: valid })],
    );
    const purged = await this.purgeOlderThan(valid);
    return { days: valid, purged };
  }

  // Deletes in batches so a large purge never locks the table for long.
  async purgeOlderThan(days) {
    let total = 0;
    for (;;) {
      const [result] = await this.pool.query(
        `DELETE FROM ${this.t.log} WHERE ran_at < NOW() - INTERVAL ? DAY ORDER BY ran_at LIMIT ${PURGE_BATCH}`,
        [days],
      );
      total += result.affectedRows;
      if (result.affectedRows < PURGE_BATCH) return total;
    }
  }

  async purgeExpired() {
    const purged = await this.purgeOlderThan(await this.retentionDays());
    if (purged > 0) this.logger.log(`Purged ${purged} query history rows past the retention period`);
    return purged;
  }

  // Removes the workspaces of practicals stopped more than
  // WORKSPACE_KEEP_DAYS ago, since they count towards the students' storage
  // quota, and any left behind by a deleted practical. Such a practical can
  // still be resumed: a student's workspace is then made again as it was at
  // the start of the question they are on.
  async purgeWorkspaces() {
    const ids = await this.sandboxes.workspaceSessionIds();
    if (ids.length === 0) return 0;
    const [rows] = await this.pool.query(
      `SELECT session_id FROM ${this.t.sessions}
        WHERE session_id IN (?) AND (running = 1 OR ended_at >= NOW() - INTERVAL ? DAY)`,
      [ids, WORKSPACE_KEEP_DAYS],
    );
    const keep = new Set(rows.map((r) => r.session_id));
    let dropped = 0;
    for (const id of ids) {
      if (keep.has(id)) continue;
      try {
        dropped += await this.sandboxes.dropSessionWorkspaces(id);
      } catch (error) {
        // The others are still removed; the next run tries this one again.
        this.logger.error(`Could not remove the workspaces of practical ${id}`, error);
      }
    }
    if (dropped > 0) this.logger.log(`Removed ${dropped} workspaces of old practicals`);
    return dropped;
  }

  async clearHistory() {
    let total = 0;
    for (;;) {
      const [result] = await this.pool.query(`DELETE FROM ${this.t.log} LIMIT ${PURGE_BATCH}`);
      total += result.affectedRows;
      if (result.affectedRows < PURGE_BATCH) return total;
    }
  }

  // Refuses while a practical runs for any of these students, whose answers
  // are about to be deleted.
  async requireNoPracticalFor(studentIds) {
    this.sessionCache = null;
    const running = await this.runningSessions();
    if (running.length === 0) return;
    const [rows] = await this.pool.query(`SELECT DISTINCT class_id FROM ${this.t.students} WHERE student_id IN (?)`, [studentIds]);
    const classIds = new Set(rows.map((r) => r.class_id));
    const busy = running.find((s) => s.classId === null || classIds.has(s.classId));
    if (busy) throw new ConflictError(`"${busy.title}" is running for ${busy.className ?? 'all classes'}. Stop it first.`);
  }

  // Deletes a student's answers, marks and query history.
  async clearStudent(studentId) {
    await this.pool.query(`DELETE FROM ${this.t.answers} WHERE student_id = ?`, [studentId]);
    for (;;) {
      const [result] = await this.pool.query(`DELETE FROM ${this.t.log} WHERE student_id = ? LIMIT ${PURGE_BATCH}`, [studentId]);
      if (result.affectedRows < PURGE_BATCH) return;
    }
  }

  async historyStats() {
    const [[counts]] = await this.pool.query(
      `SELECT COUNT(*) AS \`rows\`, MIN(ran_at) AS oldest FROM ${this.t.log}`,
    );
    const [[size]] = await this.pool.query(
      `SELECT COALESCE(SUM(DATA_LENGTH + INDEX_LENGTH), 0) AS bytes FROM information_schema.TABLES
         WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'query_log'`,
      [this.config.mysql.adminDatabase],
    );
    return {
      rows: Number(counts.rows),
      oldest: counts.oldest,
      bytes: Number(size.bytes),
      retentionDays: await this.retentionDays(),
    };
  }

  // -------------------------------------------------------------- worksheets

  async listWorksheets() {
    const [rows] = await this.pool.query(
      `SELECT w.worksheet_id, w.title, w.updated_at, COUNT(q.question_id) AS questions,
              COALESCE(SUM(q.kind = 'java'), 0) AS java_questions
         FROM ${this.t.worksheets} w LEFT JOIN ${this.t.questions} q ON q.worksheet_id = w.worksheet_id
         GROUP BY w.worksheet_id ORDER BY w.updated_at DESC, w.worksheet_id DESC`,
    );
    return rows.map((r) => ({
      id: r.worksheet_id,
      title: r.title,
      updatedAt: r.updated_at,
      questions: Number(r.questions),
      language: Number(r.java_questions) > 0 ? 'java' : 'sql',
    }));
  }

  async questions(worksheetId) {
    const [rows] = await this.pool.query(
      `SELECT question_id, position, kind, prompt, practical_db, reference_sql, order_matters, reference_summary,
              output_match, test_inputs, starter_code
         FROM ${this.t.questions} WHERE worksheet_id = ? ORDER BY position`,
      [worksheetId],
    );
    return rows.map((r) => ({
      id: r.question_id,
      position: r.position,
      kind: r.kind,
      prompt: r.prompt,
      database: r.practical_db,
      referenceSql: r.reference_sql,
      orderMatters: Boolean(r.order_matters),
      match: r.output_match,
      tests: parseJson(r.test_inputs),
      starter: r.starter_code,
      summary: parseJson(r.reference_summary),
    }));
  }

  async getWorksheet(worksheetId) {
    const [rows] = await this.pool.query(`SELECT worksheet_id, title FROM ${this.t.worksheets} WHERE worksheet_id = ?`, [
      worksheetId,
    ]);
    if (rows.length === 0) throw new NotFoundError('That worksheet no longer exists');
    const questions = (await this.questions(worksheetId)).map(({ summary, ...q }) => ({
      ...q,
      referenceRows: q.kind === 'select' ? (summary?.rowCount ?? null) : null,
      referenceTables: q.kind === 'change' && summary?.state ? Object.keys(summary.state.tables).length : null,
      // What the teacher's program printed for each test input.
      expectedOutputs: q.kind === 'java' ? (summary?.outputs ?? null) : null,
    }));
    return { id: rows[0].worksheet_id, title: rows[0].title, questions };
  }

  async practicalDatabaseExists(name) {
    const [rows] = await this.pool.query('SELECT 1 FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?', [name]);
    return rows.length > 0;
  }

  // Runs a reference query and returns its summary, or throws a
  // ValidationError that names the question.
  async referenceSummary(question, label) {
    if (!(await this.practicalDatabaseExists(question.database))) {
      throw new ValidationError(`${label}: the practical database ${question.database} does not exist`);
    }
    let result;
    try {
      result = await this.answers.runReference(question.database, question.referenceSql);
    } catch (error) {
      if (error instanceof AnswerError || typeof error.sqlMessage === 'string') {
        throw new ValidationError(`${label}: the answer query failed: ${error.sqlMessage ?? error.message}`);
      }
      throw error;
    }
    if (result.tooLarge) {
      throw new ValidationError(`${label}: the answer has more than ${MAX_CHECK_ROWS} rows, which is too many to check`);
    }
    return summarizeResult(result);
  }

  // Runs the answer statements of every question that changes tables, chain
  // by chain (see sandbox.js), and summarizes the tables they leave. Returns
  // a map from each such question to its summary, plus problems to show the
  // teacher.
  async changeSummaries(questions) {
    const summaries = new Map();
    const problems = [];
    for (const chain of changeChains(questions).values()) {
      const seed = chain[0].database;
      try {
        const names = await this.sandboxes.chain(
          seed,
          chain.map((q) => q.referenceSql),
        );
        for (const [k, question] of chain.entries()) {
          summaries.set(question, { kind: 'change', state: await this.sandboxes.describe(names[k]) });
        }
      } catch (error) {
        if (error instanceof ReferenceStatementError) {
          const question = chain[error.index];
          const earlier = chain.slice(0, error.index).map((q) => q.position);
          const after = earlier.length > 0 ? ` (run after the answers to question ${earlier.join(', ')})` : '';
          problems.push(`Question ${question.position}: the answer statements failed${after}: ${error.message}`);
        } else if (error instanceof AnswerError || typeof error.sqlMessage === 'string') {
          problems.push(`Question ${chain[0].position}: ${error.sqlMessage ?? error.message}`);
        } else {
          throw error;
        }
      }
    }
    return { summaries, problems };
  }

  // Runs the teacher's program for a Java question on its test inputs and
  // returns what it printed, or throws a ValidationError naming the question.
  async javaSummary(question, label) {
    if (!this.java) throw new ValidationError(`${label}: Java is not set up on the lab server`);
    if (!Array.isArray(question.tests) || question.tests.length === 0) {
      throw new ValidationError(`${label}: the question has no test inputs; edit it and add them`);
    }
    let response;
    try {
      response = await this.java.run(question.referenceSql, question.tests);
    } catch (error) {
      if (error instanceof JavaRunnerError) throw new ValidationError(`${label}: ${error.message}`);
      throw error;
    }
    return referenceOutputs(response, label);
  }

  // Summaries of every question's answer, in order, or a ValidationError
  // listing every answer that needs fixing. keepJava: Java questions keep
  // the outputs already stored (they do not depend on practical data).
  async summarize(questions, message, { keepJava = false } = {}) {
    const problems = [];
    const summaries = new Map();
    for (const question of questions) {
      if (question.kind === 'change') continue;
      const label = `Question ${question.position}`;
      try {
        if (question.kind === 'java') {
          const kept = keepJava && question.summary?.kind === 'java' ? question.summary : null;
          summaries.set(question, kept ?? (await this.javaSummary(question, label)));
          continue;
        }
        summaries.set(question, await this.referenceSummary(question, label));
      } catch (error) {
        if (!(error instanceof ValidationError)) throw error;
        problems.push(error.message);
      }
    }
    const changes = await this.changeSummaries(questions);
    for (const [question, summary] of changes.summaries) summaries.set(question, summary);
    problems.push(...changes.problems);
    if (problems.length > 0) {
      problems.sort((a, b) => Number(/\d+/.exec(a)?.[0]) - Number(/\d+/.exec(b)?.[0]));
      const error = new ValidationError(message);
      error.details = problems;
      throw error;
    }
    return questions.map((q) => summaries.get(q));
  }

  // Creates or replaces a worksheet. Every answer query is run first, so a
  // worksheet with a broken answer is never saved. Questions removed from
  // the worksheet lose their recorded answers.
  async saveWorksheet(worksheetId, input) {
    const worksheet = validateWorksheet(input);
    const summaries = await this.summarize(worksheet.questions, 'Some answers need fixing; the worksheet was not saved');

    let savedId;
    const connection = await this.pool.getConnection();
    try {
      await connection.beginTransaction();
      let id = worksheetId;
      if (id === null) {
        const [result] = await connection.query(`INSERT INTO ${this.t.worksheets} (title) VALUES (?)`, [worksheet.title]);
        id = result.insertId;
      } else {
        const [result] = await connection.query(
          `UPDATE ${this.t.worksheets} SET title = ?, updated_at = NOW() WHERE worksheet_id = ?`,
          [worksheet.title, id],
        );
        if (result.affectedRows === 0) throw new NotFoundError('That worksheet no longer exists');
      }
      const [existing] = await connection.query(
        `SELECT question_id FROM ${this.t.questions} WHERE worksheet_id = ? FOR UPDATE`,
        [id],
      );
      const existingIds = new Set(existing.map((r) => r.question_id));
      for (const question of worksheet.questions) {
        if (question.id !== null && !existingIds.has(question.id)) {
          throw new ValidationError(`Question ${question.position} belongs to another worksheet; reload the page`);
        }
      }
      const keep = new Set(worksheet.questions.map((q) => q.id).filter((qid) => qid !== null));
      const removed = [...existingIds].filter((qid) => !keep.has(qid));
      if (removed.length > 0) {
        await connection.query(`DELETE FROM ${this.t.questions} WHERE question_id IN (?)`, [removed]);
      }
      for (let i = 0; i < worksheet.questions.length; i += 1) {
        const q = worksheet.questions[i];
        const values = [
          q.position, q.kind, q.prompt, q.database, q.referenceSql, q.orderMatters, JSON.stringify(summaries[i]),
          q.match, q.tests === null ? null : JSON.stringify(q.tests), q.starter,
        ];
        if (q.id === null) {
          await connection.query(
            `INSERT INTO ${this.t.questions}
               (worksheet_id, position, kind, prompt, practical_db, reference_sql, order_matters, reference_summary,
                output_match, test_inputs, starter_code)
               VALUES (?, ?, ?, ?, ?, ?, ?, CAST(? AS JSON), ?, CAST(? AS JSON), ?)`,
            [id, ...values],
          );
        } else {
          await connection.query(
            `UPDATE ${this.t.questions} SET position = ?, kind = ?, prompt = ?, practical_db = ?, reference_sql = ?,
               order_matters = ?, reference_summary = CAST(? AS JSON), output_match = ?, test_inputs = CAST(? AS JSON),
               starter_code = ? WHERE question_id = ?`,
            [...values, q.id],
          );
        }
      }
      await connection.commit();
      savedId = id;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
    // Answers already given during the running practical are checked again
    // against the edited answer queries.
    this.sessionCache = null;
    for (const running of await this.runningSessions()) {
      if (running.worksheetId === savedId) await this.recheckSession(running.id);
    }
    return this.getWorksheet(savedId);
  }

  async deleteWorksheet(worksheetId) {
    if ((await this.runningSessions()).some((running) => running.worksheetId === worksheetId)) {
      throw new ConflictError('This worksheet is in use by a practical that is running. Stop the practical first.');
    }
    const [result] = await this.pool.query(`DELETE FROM ${this.t.worksheets} WHERE worksheet_id = ?`, [worksheetId]);
    if (result.affectedRows === 0) throw new NotFoundError('That worksheet no longer exists');
  }

  // ---------------------------------------------------------------- sessions

  // 'java' when the practical's worksheet has Java questions: students do it
  // on the Java page. Otherwise 'sql'.
  sessionLanguage() {
    return `IF(EXISTS (SELECT 1 FROM ${this.t.questions} lq WHERE lq.worksheet_id = s.worksheet_id AND lq.kind = 'java'),
                'java', 'sql')`;
  }

  sessionRow(r) {
    return {
      id: r.session_id,
      title: r.title,
      worksheetId: r.worksheet_id,
      worksheetTitle: r.worksheet_title ?? null,
      language: r.language ?? 'sql',
      // null: the practical is for every student.
      classId: r.class_id,
      className: r.class_name,
      startedAt: r.started_at,
      endedAt: r.ended_at,
      running: r.ended_at === null,
    };
  }

  // Every practical running now: at most one per class, or one for every
  // student (classId null) on its own.
  async runningSessions() {
    if (this.sessionCache && Date.now() - this.sessionCachedAt < SESSION_CACHE_MS) return this.sessionCache.value;
    const [rows] = await this.pool.query(
      `SELECT s.session_id, s.title, s.worksheet_id, s.class_id, s.class_name, s.started_at, s.ended_at,
              w.title AS worksheet_title, ${this.sessionLanguage()} AS language
         FROM ${this.t.sessions} s LEFT JOIN ${this.t.worksheets} w ON w.worksheet_id = s.worksheet_id
        WHERE s.running = 1 ORDER BY s.session_id`,
    );
    const value = rows.map((r) => this.sessionRow(r));
    this.sessionCache = { value };
    this.sessionCachedAt = Date.now();
    return value;
  }

  // The practical a student of this class (null: no class) takes part in.
  async runningSessionFor(classId) {
    const running = await this.runningSessions();
    return (
      (classId !== null && running.find((s) => s.classId === classId)) ||
      running.find((s) => s.classId === null) ||
      null
    );
  }

  async getSession(sessionId) {
    const [rows] = await this.pool.query(
      `SELECT s.session_id, s.title, s.worksheet_id, s.class_id, s.class_name, s.started_at, s.ended_at,
              w.title AS worksheet_title, ${this.sessionLanguage()} AS language
         FROM ${this.t.sessions} s LEFT JOIN ${this.t.worksheets} w ON w.worksheet_id = s.worksheet_id
         WHERE s.session_id = ?`,
      [sessionId],
    );
    if (rows.length === 0) throw new NotFoundError('That practical session does not exist');
    return this.sessionRow(rows[0]);
  }

  async listSessions() {
    const [rows] = await this.pool.query(
      `SELECT s.session_id, s.title, s.worksheet_id, s.class_id, s.class_name, s.started_at, s.ended_at,
              w.title AS worksheet_title, ${this.sessionLanguage()} AS language
         FROM ${this.t.sessions} s LEFT JOIN ${this.t.worksheets} w ON w.worksheet_id = s.worksheet_id
         ORDER BY s.session_id DESC LIMIT 100`,
    );
    return rows.map((r) => this.sessionRow(r));
  }

  // Throws when a practical for this class (null: every student) cannot run
  // next to the ones running now.
  async requireFreeClass(classId, className) {
    this.sessionCache = null;
    const running = await this.runningSessions();
    const everyone = running.find((s) => s.classId === null);
    if (everyone) {
      throw new ConflictError(`"${everyone.title}" is running for all classes. Stop it first.`);
    }
    if (classId === null && running.length > 0) {
      throw new ConflictError('Practicals are running for some classes. Stop them before running one for all classes.');
    }
    const sameClass = running.find((s) => s.classId === classId);
    if (sameClass) throw new ConflictError(`"${sameClass.title}" is already running for ${className}. Stop it first.`);
  }

  // Starts a practical. The worksheet's answer queries are run again first,
  // because the practical databases may have changed since it was saved.
  // A practical is for one class, or for every student (classId null). Each
  // class can have one running practical; one for every student can only
  // run on its own, since every student would take part in it.
  async startSession({ title, worksheetId, classId }) {
    const sessionTitle = text(title, 'Practical title', MAX_TITLE);
    let className = null;
    let cid = null;
    if (classId !== undefined && classId !== null) {
      cid = positiveId(classId, 'classId');
      const [rows] = await this.pool.query(`SELECT name FROM ${this.t.classes} WHERE class_id = ?`, [cid]);
      if (rows.length === 0) throw new NotFoundError('That class no longer exists');
      className = rows[0].name;
    }
    await this.requireFreeClass(cid, className);
    let wid = null;
    if (worksheetId !== undefined && worksheetId !== null) {
      wid = positiveId(worksheetId, 'worksheetId');
      await this.refreshReferences(wid);
    }
    try {
      const [result] = await this.pool.query(
        `INSERT INTO ${this.t.sessions} (title, worksheet_id, class_id, class_name) VALUES (?, ?, ?, ?)`,
        [sessionTitle, wid, cid, className],
      );
      this.sessionCache = null;
      return this.getSession(result.insertId);
    } catch (error) {
      if (error.errno === 1062) throw new ConflictError(CLASS_BUSY);
      if (error.errno === 1452) throw new NotFoundError('That worksheet no longer exists');
      throw error;
    }
  }

  // Stops one running practical. Without a sessionId it stops the only one
  // running, as pages made before classes expect. Answers and workspaces are
  // kept, so the teacher can resume it the next day or later; until then
  // nobody can check, submit or reset, and the class is free for another
  // practical.
  async endSession(sessionId = null) {
    let id = sessionId;
    if (id === null) {
      this.sessionCache = null;
      const running = await this.runningSessions();
      if (running.length === 0) return { ended: 0 };
      if (running.length > 1) throw new ValidationError('Several practicals are running. Say which one to stop.');
      id = running[0].id;
    }
    const [result] = await this.pool.query(
      `UPDATE ${this.t.sessions} SET ended_at = NOW() WHERE session_id = ? AND running = 1`,
      [id],
    );
    this.sessionCache = null;
    if (result.affectedRows > 0) await this.dropUnusedTemplates();
    return { ended: result.affectedRows };
  }

  // Runs a stopped practical again: students carry on with the answers and
  // workspaces they had. The worksheet's answers are run again first, as when
  // starting; if the worksheet was edited since the practical stopped, the
  // students' answers are checked against it too.
  async resumeSession(sessionId) {
    const session = await this.getSession(sessionId);
    if (session.running) return session;
    if (session.classId !== null) {
      const [rows] = await this.pool.query(`SELECT 1 FROM ${this.t.classes} WHERE class_id = ?`, [session.classId]);
      if (rows.length === 0) throw new NotFoundError('The class of this practical no longer exists, so it cannot be resumed.');
    }
    await this.requireFreeClass(session.classId, session.className);
    if (session.worksheetId !== null) {
      const [[worksheet]] = await this.pool.query(
        `SELECT w.updated_at >= s.ended_at AS edited
           FROM ${this.t.sessions} s JOIN ${this.t.worksheets} w ON w.worksheet_id = s.worksheet_id
          WHERE s.session_id = ?`,
        [sessionId],
      );
      if (worksheet?.edited) await this.recheckSession(sessionId);
      else await this.refreshReferences(session.worksheetId);
    }
    try {
      await this.pool.query(`UPDATE ${this.t.sessions} SET ended_at = NULL WHERE session_id = ?`, [sessionId]);
    } catch (error) {
      if (error.errno === 1062) throw new ConflictError(CLASS_BUSY);
      throw error;
    }
    this.sessionCache = null;
    return this.getSession(sessionId);
  }

  // Deletes a stopped practical with its answers, marks and workspaces. The
  // queries students ran stay in their own history, outside any practical.
  async deleteSession(sessionId) {
    await this.getSession(sessionId); // a clear error when it does not exist
    const connection = await this.pool.getConnection();
    try {
      await connection.beginTransaction();
      const [result] = await connection.query(
        `DELETE FROM ${this.t.sessions} WHERE session_id = ? AND ended_at IS NOT NULL`,
        [sessionId],
      );
      if (result.affectedRows === 0) {
        throw new ConflictError('That practical is running. Stop it before deleting it.');
      }
      await connection.query(`UPDATE ${this.t.log} SET session_id = NULL WHERE session_id = ?`, [sessionId]);
      await connection.commit();
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
    this.sessionCache = null;
    try {
      await this.sandboxes.dropSessionWorkspaces(sessionId);
    } catch (error) {
      // The practical is gone either way; purgeWorkspaces tries again.
      this.logger.error(`Could not remove the workspaces of practical ${sessionId}`, error);
    }
    return { deleted: 1 };
  }

  // Removes the answer templates once no practical is running. A failure is
  // logged: the practical has stopped either way.
  async dropUnusedTemplates() {
    try {
      if ((await this.runningSessions()).length === 0) await this.sandboxes.dropTemplates();
    } catch (error) {
      this.logger.error('Could not remove the answer templates', error);
    }
  }

  async refreshReferences(worksheetId) {
    const questions = await this.questions(worksheetId);
    if (questions.length === 0) {
      const [rows] = await this.pool.query(`SELECT 1 FROM ${this.t.worksheets} WHERE worksheet_id = ?`, [worksheetId]);
      if (rows.length === 0) throw new NotFoundError('That worksheet no longer exists');
    }
    const summaries = await this.summarize(questions, 'Some answers in the worksheet no longer run; fix them first', {
      keepJava: true,
    });
    for (const [i, question] of questions.entries()) {
      await this.pool.query(`UPDATE ${this.t.questions} SET reference_summary = CAST(? AS JSON) WHERE question_id = ?`, [
        JSON.stringify(summaries[i]),
        question.id,
      ]);
    }
  }

  // Re-runs every stored answer of a session against fresh reference
  // results, for example after the teacher changed practical data.
  async recheckSession(sessionId) {
    const session = await this.getSession(sessionId);
    if (session.worksheetId === null) return { rechecked: 0 };
    await this.refreshReferences(session.worksheetId);
    const questions = new Map((await this.questions(session.worksheetId)).map((q) => [q.id, q]));
    const [rows] = await this.pool.query(
      `SELECT question_id, student_id, sql_text FROM ${this.t.answers} WHERE session_id = ?`,
      [sessionId],
    );
    let rechecked = 0;
    for (const row of rows) {
      const question = questions.get(row.question_id);
      // An answer that changed tables was checked against the student's
      // workspace when they submitted it; the workspace has moved on since.
      // Java answers are not run again here: 40 students' programs would
      // take minutes. Students submit again after the teacher edits a
      // Java question.
      if (!question || question.kind !== 'select') continue;
      rechecked += 1;
      const verdict = await this.check(row.student_id, question, row.sql_text);
      await this.pool.query(
        `UPDATE ${this.t.answers} SET status = ?, reason = ?
           WHERE session_id = ? AND question_id = ? AND student_id = ?`,
        [verdict.status, verdict.reason, sessionId, row.question_id, row.student_id],
      );
    }
    return { rechecked };
  }

  // ----------------------------------------------------------------- history

  // Records one run from the console. Never throws: a failed history write
  // must not fail the student's query, so it is logged instead.
  // Records a run in the query history. An SQL run passes the gateway's
  // response; a Java or Python run passes language 'java' or 'python', its
  // source as sql and problem: why it failed, or null.
  async logRun({ student, sql, database = null, response, questionId = null, language = 'sql', problem = null }) {
    const { studentId } = student;
    try {
      let statements;
      let errorMessage;
      if (language === 'java' || language === 'python') {
        statements = 1;
        errorMessage = problem;
      } else {
        const results = Array.isArray(response?.results) ? response.results : [];
        const error = results.find((r) => r.kind === 'error');
        statements = new Set(results.map((r) => r.statement).filter(Boolean)).size || (error ? 1 : 0);
        errorMessage = error ? String(error.message ?? '') : null;
      }
      const session = await this.runningSessionFor(student.classId);
      await this.pool.query(
        `INSERT INTO ${this.t.log}
           (student_id, session_id, question_id, language, database_name, sql_text, statements, outcome, error_message)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          studentId,
          session?.id ?? null,
          questionId,
          language,
          typeof database === 'string' ? cut(database, 64) : null,
          cut(sql.trim(), LOG_SQL_LENGTH),
          Math.min(statements, 65535),
          errorMessage === null ? 'ok' : 'error',
          errorMessage === null ? null : cut(errorMessage, MESSAGE_LENGTH),
        ],
      );
    } catch (error) {
      this.logger.error(`Could not record query history for ${studentId}`, error);
    }
  }

  async history({ studentId, sessionId = null, limit = HISTORY_LIMIT }) {
    const params = [studentId];
    let where = 'student_id = ?';
    if (sessionId !== null) {
      where += ' AND session_id = ?';
      params.push(sessionId);
    }
    const [rows] = await this.pool.query(
      `SELECT log_id, ran_at, language, database_name, sql_text, statements, outcome, error_message, question_id
         FROM ${this.t.log} WHERE ${where} ORDER BY log_id DESC LIMIT ${Math.min(limit, HISTORY_LIMIT)}`,
      params,
    );
    return rows.map((r) => ({
      id: Number(r.log_id),
      ranAt: r.ran_at,
      language: r.language,
      database: r.database_name,
      sql: r.sql_text,
      statements: r.statements,
      outcome: r.outcome,
      error: r.error_message,
      questionId: r.question_id,
    }));
  }

  // ----------------------------------------------------------------- answers

  // Runs a student's Java program on the question's test inputs and compares
  // its output. Stops at the first run that fails.
  async checkJava(question, source) {
    if (question.summary?.kind !== 'java' || question.summary.outputs.length !== question.tests.length) {
      return { status: 'error', reason: 'The answer program has not been checked yet', tests: [], compile: null };
    }
    if (!this.java) throw new ConflictError('Java is not set up on the lab server. Tell your teacher.');
    const response = await this.java.run(source, question.tests, { stopAfterFailure: true });
    return { ...javaVerdict(question.summary, question, response), compile: response.compile, response };
  }

  async check(studentId, question, sql) {
    if (!question.summary) return { status: 'error', reason: 'The answer query has not been checked yet', result: null };
    let result;
    try {
      result = await this.answers.runAsStudent(studentId, question.database, sql);
    } catch (error) {
      // MySQL errors (bad SQL, no access) are the student's; anything else
      // (the server is down) is the gateway's and goes to the caller.
      if (error instanceof AnswerError || typeof error.sqlMessage === 'string') {
        return { status: 'error', reason: cut(error.sqlMessage ?? error.message, MESSAGE_LENGTH), error, result: null };
      }
      throw error;
    }
    if (result.tooLarge) {
      return { status: 'wrong', reason: `More than ${MAX_CHECK_ROWS} rows`, result };
    }
    const verdict = compareSummaries(question.summary, summarizeResult(result), { orderMatters: question.orderMatters });
    return { status: verdict.correct ? 'correct' : 'wrong', reason: verdict.reason, result };
  }

  // Compares the tables in a student's workspace with the tables the
  // teacher's answer statements leave.
  async checkWorkspace(workspace, question) {
    if (!question.summary?.state) {
      return { status: 'error', reason: 'The answer statements have not been checked yet' };
    }
    let state;
    try {
      state = await this.sandboxes.describe(workspace);
    } catch (error) {
      if (error instanceof AnswerError) return { status: 'wrong', reason: error.message };
      throw error;
    }
    if (state === null) {
      return { status: 'error', reason: `Your workspace ${workspace} was dropped. Press Reset to get it back.` };
    }
    const verdict = compareStates(question.summary.state, state);
    return { status: verdict.correct ? 'correct' : 'wrong', reason: verdict.reason };
  }

  async runningWorksheet(student) {
    const session = await this.runningSessionFor(student.classId);
    if (!session || session.worksheetId === null) return { session, questions: [] };
    return { session, questions: await this.questions(session.worksheetId) };
  }

  async correctQuestionIds(sessionId, studentId) {
    const [rows] = await this.pool.query(
      `SELECT question_id FROM ${this.t.answers} WHERE session_id = ? AND student_id = ? AND status = 'correct'`,
      [sessionId, studentId],
    );
    return new Set(rows.map((r) => r.question_id));
  }

  // Questions are done in order: a question opens only once every earlier
  // one has a correct answer. Returns the number of the first question that
  // is not yet correct (everything after it is locked), or Infinity.
  async firstOpenQuestion(sessionId, studentId, questions) {
    const correct = await this.correctQuestionIds(sessionId, studentId);
    const open = questions.find((q) => !correct.has(q.id));
    return open ? open.position : Infinity;
  }

  // Where a student works on a question that changes tables: the workspace
  // of its chain, and what a new or reset workspace starts as. Questions are
  // done in order, so the student has finished the first `done` questions of
  // the chain, and their workspace starts as the teacher's tables after
  // those questions' answers.
  workspacePlan(student, session, question, questions, correct) {
    const chain = changeChains(questions).get(question.database ?? '');
    const done = chain.findIndex((q) => !correct.has(q.id));
    return {
      name: workspaceName(student.studentId, session.id, chain[0].id),
      chain,
      seed: chain[0].database,
      before: chain.slice(0, done === -1 ? chain.length : done).map((q) => q.referenceSql),
    };
  }

  async workspaceSource(plan) {
    if (plan.before.length === 0) return plan.seed;
    const names = await this.sandboxes.chain(plan.seed, plan.before);
    return names[names.length - 1];
  }

  // Creates the student's workspace if it is missing (first visit, or the
  // teacher reset the student's databases). Returns a problem to show the
  // student instead when the teacher's answer statements no longer run.
  async ensureWorkspace(plan) {
    try {
      await this.sandboxes.ensureWorkspace(plan.name, await this.workspaceSource(plan));
      return null;
    } catch (error) {
      if (error instanceof AnswerError || typeof error.sqlMessage === 'string') {
        this.logger.error(`Could not make workspace ${plan.name}`, error);
        return 'Your workspace could not be made. Ask your teacher to check the practical.';
      }
      throw error;
    }
  }

  // What a student sees: the questions, and for each one they submitted
  // whether their latest answer is right (students learn from the feedback
  // straight away). Questions after the first one that is not yet correct
  // are locked and their text is not sent. Never the teacher's answer query.
  // A question that changes tables names the student's workspace as its
  // database, and the workspace is made if it does not exist yet.
  async studentWorksheet(student) {
    const { session, questions } = await this.runningWorksheet(student);
    if (!session) return { practical: null, questions: [] };
    const [rows] = await this.pool.query(
      `SELECT question_id, submitted_at, status, sql_text FROM ${this.t.answers} WHERE session_id = ? AND student_id = ?`,
      [session.id, student.studentId],
    );
    const submitted = new Map(rows.map((r) => [r.question_id, r]));
    const lastRuns = await this.lastRuns(session.id, student.studentId);
    const correct = new Set(rows.filter((r) => r.status === 'correct').map((r) => r.question_id));
    const firstOpen = questions.find((q) => !correct.has(q.id))?.position ?? Infinity;
    const workspaces = new Map();
    for (const q of questions) {
      if (q.kind !== 'change' || q.position > firstOpen) continue;
      const plan = this.workspacePlan(student, session, q, questions, correct);
      if (!workspaces.has(plan.name)) workspaces.set(plan.name, { problem: await this.ensureWorkspace(plan) });
      q.workspace = plan.name;
    }
    return {
      practical: { title: session.title, className: session.className, language: session.language },
      questions: questions.map((q) => {
        const locked = q.position > firstOpen;
        const change = q.kind === 'change';
        const entry = {
          id: q.id,
          number: q.position,
          kind: q.kind,
          prompt: locked ? null : q.prompt,
          database: locked ? null : change ? q.workspace : q.database,
          locked,
          submittedAt: submitted.get(q.id)?.submitted_at ?? null,
          status: submitted.get(q.id)?.status ?? null,
          // The student's own saved answer, shown back to them for reference.
          answer: submitted.get(q.id)?.sql_text ?? null,
        };
        // The last query run for an open SELECT question, so a student who
        // closed the tab (or comes back after the practical was stopped) finds it in the box.
        // Not for questions that change tables: running those again would
        // change the tables twice.
        if (!change && !locked) entry.lastRun = lastRuns.get(q.id) ?? null;
        if (q.kind === 'java' && !locked) {
          entry.tests = q.tests.length;
          // The inputs are shown to students; the expected outputs are not.
          entry.testInputs = q.tests;
          entry.match = q.match;
          // What the Java box starts with for this question, or null.
          entry.starter = q.starter;
          // The history keeps the first 2000 characters of a program; a cut
          // program would not compile, so it is not offered back.
          if (entry.lastRun !== null && entry.lastRun.length >= LOG_SQL_LENGTH) entry.lastRun = null;
        }
        if (change && !locked) {
          entry.startsFrom = q.database;
          entry.workspaceProblem = workspaces.get(q.workspace)?.problem ?? null;
        }
        return entry;
      }),
    };
  }

  // The latest query a student ran for each question of a practical.
  async lastRuns(sessionId, studentId) {
    const [rows] = await this.pool.query(
      `SELECT l.question_id, l.sql_text FROM ${this.t.log} l
         JOIN (SELECT question_id, MAX(log_id) AS log_id FROM ${this.t.log}
                WHERE session_id = ? AND student_id = ? AND question_id IS NOT NULL GROUP BY question_id) latest
           ON latest.log_id = l.log_id`,
      [sessionId, studentId],
    );
    return new Map(rows.map((r) => [r.question_id, r.sql_text]));
  }

  // The question a student may answer now: on the running worksheet and not
  // locked behind an earlier question that is not yet correct. A question
  // that changes tables cannot be answered again once it is correct, since
  // later questions carry on changing the same workspace.
  async answerableQuestion(student, questionId) {
    const { session, questions } = await this.runningWorksheet(student);
    if (!session) throw new ConflictError('No practical is running for your class right now, so answers cannot be checked.');
    const question = questions.find((q) => q.id === questionId);
    if (!question) throw new NotFoundError('That question is not on the current worksheet. Reload the page.');
    const correct = await this.correctQuestionIds(session.id, student.studentId);
    const firstOpen = questions.find((q) => !correct.has(q.id))?.position ?? Infinity;
    if (question.position > firstOpen) {
      throw new ConflictError(
        `Answer question ${firstOpen} correctly first. Questions open one at a time, in order.`,
      );
    }
    if (question.kind === 'change' && correct.has(question.id)) {
      throw new ConflictError(`Question ${question.position} is already done. Go on to the next question.`);
    }
    return { session, question, questions, correct };
  }

  validAnswerSql(sql) {
    if (typeof sql !== 'string') throw new ValidationError('sql is required');
    if (sql.length > ANSWER_SQL_LENGTH) {
      throw new ValidationError(`An answer can be at most ${ANSWER_SQL_LENGTH} characters long`);
    }
  }

  // What the console shows for a checked answer: the query's own result
  // (like running it) and whether it is right.
  answerResponse(question, sql, verdict) {
    const response = {
      results: [],
      question: { id: question.id, number: question.position },
      verdict: { status: verdict.status, reason: verdict.status === 'correct' ? null : verdict.reason },
    };
    const statement = verdict.result?.statement ?? sql.trim().replace(/;\s*$/, '');
    if (verdict.result) {
      const { maxRows } = this.config.limits;
      response.results.push({
        kind: 'rows',
        statement,
        columns: verdict.result.columns,
        rows: verdict.result.rows.slice(0, maxRows),
        rowCount: verdict.result.rowCount,
        truncated: verdict.result.rowCount > maxRows,
        timeMs: verdict.result.timeMs,
      });
    } else {
      const err = verdict.error;
      response.results.push({
        kind: 'error',
        statement,
        code: err?.errno ?? null,
        sqlState: err?.sqlState ?? null,
        message: verdict.reason,
      });
    }
    return response;
  }

  // What the Java page shows for a checked program: the compile result, each
  // test input with what the program printed, and whether it is right.
  javaAnswerResponse(question, verdict) {
    return {
      question: { id: question.id, number: question.position },
      verdict: { status: verdict.status, reason: verdict.status === 'correct' ? null : verdict.reason },
      compile: verdict.compile,
      tests: verdict.tests,
    };
  }

  async logJavaCheck(student, question, source, verdict) {
    const problem = verdict.response && !verdict.response.compile.ok
      ? javaRunProblem(verdict.response)
      : verdict.status === 'error' ? verdict.reason : null;
    await this.logRun({ student, sql: source, language: 'java', problem, questionId: question.id });
  }

  // Runs a student's statements for a question that changes tables in their
  // workspace, on their console connection (so it behaves exactly like the
  // console), then checks the tables. The changes stay: the student builds
  // the answer up over several runs.
  async runInWorkspace(student, context, sql) {
    const { session, question, questions, correct } = context;
    const plan = this.workspacePlan(student, session, question, questions, correct);
    const problem = await this.ensureWorkspace(plan);
    if (problem) throw new ConflictError(problem);
    const run = await this.queries.run(student.studentId, sql, { database: plan.name });
    let verdict = await this.checkWorkspace(plan.name, question);
    const failed = run.results.find((r) => r.kind === 'error');
    if (failed && verdict.status !== 'correct') verdict = { status: 'error', reason: verdict.reason };
    const response = {
      ...run,
      question: { id: question.id, number: question.position },
      verdict: { status: verdict.status, reason: verdict.status === 'correct' ? null : verdict.reason },
    };
    await this.logRun({ student, sql, database: plan.name, response, questionId: question.id });
    return response;
  }

  // Runs a student's query for a question and says whether it is right,
  // without saving it as their answer. The student presses Submit to save a
  // correct answer and move on. The run goes into their query history.
  async checkAnswer(student, questionId, sql) {
    const context = await this.answerableQuestion(student, questionId);
    this.validAnswerSql(sql);
    if (context.question.kind === 'change') return this.runInWorkspace(student, context, sql);
    if (context.question.kind === 'java') {
      const { question } = context;
      const verdict = await this.checkJava(question, sql);
      await this.logJavaCheck(student, question, sql, verdict);
      return this.javaAnswerResponse(question, verdict);
    }
    const { question } = context;
    const verdict = await this.check(student.studentId, question, sql);
    const response = this.answerResponse(question, sql, verdict);
    await this.logRun({ student, sql, database: question.database, response, questionId: question.id });
    return response;
  }

  // Every statement a student ran without an error for a question that
  // changes tables since they last reset it, oldest first: what the teacher
  // sees as their answer.
  async workspaceStatements(sessionId, studentId, questionId) {
    const [rows] = await this.pool.query(
      `SELECT sql_text FROM ${this.t.log}
        WHERE session_id = ? AND student_id = ? AND question_id = ? AND outcome = 'ok' ORDER BY log_id`,
      [sessionId, studentId, questionId],
    );
    const lastReset = rows.findLastIndex((r) => r.sql_text.startsWith(RESET_MARKER));
    const text = rows
      .slice(lastReset + 1)
      .map((r) => r.sql_text.trim().replace(/;?$/, ';'))
      .join('\n');
    return text.length > ANSWER_SQL_LENGTH ? `…${text.slice(text.length - ANSWER_SQL_LENGTH + 1)}` : text;
  }

  async saveAnswer(sessionId, questionId, studentId, sql, verdict) {
    await this.pool.query(
      `INSERT INTO ${this.t.answers} (session_id, question_id, student_id, sql_text, status, reason)
         VALUES (?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE sql_text = VALUES(sql_text), status = VALUES(status), reason = VALUES(reason),
           attempts = attempts + 1, submitted_at = NOW()`,
      [sessionId, questionId, studentId, sql, verdict.status, verdict.reason === null ? null : cut(verdict.reason, MESSAGE_LENGTH)],
    );
  }

  // Checks and stores a student's answer. For a question that changes
  // tables nothing is run: the workspace is checked as it is now.
  async submitAnswer(student, questionId, sql) {
    const { studentId } = student;
    const { session, question, questions, correct } = await this.answerableQuestion(student, questionId);
    this.validAnswerSql(sql);
    if (question.kind === 'change') {
      const plan = this.workspacePlan(student, session, question, questions, correct);
      const verdict = await this.checkWorkspace(plan.name, question);
      const statements = (await this.workspaceStatements(session.id, studentId, question.id)) || sql.trim() || '(none)';
      await this.saveAnswer(session.id, question.id, studentId, statements, verdict);
      return {
        results: [{ kind: 'note', message: `Saved your tables as your answer to question ${question.position}.` }],
        question: { id: question.id, number: question.position },
        verdict: { status: verdict.status, reason: verdict.status === 'correct' ? null : verdict.reason },
      };
    }
    if (question.kind === 'java') {
      const verdict = await this.checkJava(question, sql);
      await this.saveAnswer(session.id, question.id, studentId, sql.trim(), verdict);
      await this.logJavaCheck(student, question, sql, verdict);
      return this.javaAnswerResponse(question, verdict);
    }
    const verdict = await this.check(studentId, question, sql);
    await this.saveAnswer(session.id, question.id, studentId, sql.trim(), verdict);
    const response = this.answerResponse(question, sql, verdict);
    response.results.push({
      kind: 'note',
      message: `Saved as your answer to question ${question.position}. You can submit again to replace it.`,
    });
    await this.logRun({ student, sql, database: question.database, response, questionId: question.id });
    return response;
  }

  // Puts a student's workspace back to how it was at the start of the
  // question they are on. Their console connection is closed first so an
  // open transaction or lock cannot hold up dropping the database.
  async resetWorkspace(student, questionId) {
    const { session, question, questions, correct } = await this.answerableQuestion(student, questionId);
    if (question.kind !== 'change') throw new ValidationError('Only questions that change tables have a workspace to reset');
    const plan = this.workspacePlan(student, session, question, questions, correct);
    let source;
    try {
      source = await this.workspaceSource(plan);
    } catch (error) {
      if (error instanceof AnswerError || typeof error.sqlMessage === 'string') {
        this.logger.error(`Could not reset workspace ${plan.name}`, error);
        throw new ConflictError('Your workspace could not be made. Ask your teacher to check the practical.');
      }
      throw error;
    }
    await this.queries.closeSession(student.studentId);
    await this.sandboxes.resetWorkspace(plan.name, source);
    await this.logRun({
      student,
      sql: `${RESET_MARKER} ${plan.name} for question ${question.position}`,
      database: plan.name,
      response: { results: [{ kind: 'ok' }] },
      questionId: question.id,
    });
    return { database: plan.name, question: { id: question.id, number: question.position } };
  }

  // -------------------------------------------------------- teacher overview

  // The students a practical is for: its class (or everyone), plus anyone
  // who took part and has since moved to another class.
  async students(session) {
    const params = [];
    let where = '';
    if (session.classId !== null) {
      where = `WHERE s.class_id = ? OR s.student_id IN (SELECT student_id FROM ${this.t.log} WHERE session_id = ?)
                  OR s.student_id IN (SELECT student_id FROM ${this.t.answers} WHERE session_id = ?)`;
      params.push(session.classId, session.id, session.id);
    }
    const [rows] = await this.pool.query(
      `SELECT s.student_id, s.roll, s.name, c.name AS class_name
         FROM ${this.t.students} s LEFT JOIN ${this.t.classes} c ON c.class_id = s.class_id
         ${where} ORDER BY LENGTH(s.username), s.username`,
      params,
    );
    return rows;
  }

  // One payload for the live class view and the answer grid, polled while a
  // practical runs. Submitted SQL is left out to keep it small; the teacher
  // opens a student to see it.
  async overview(sessionId) {
    const session = await this.getSession(sessionId);
    const questions = session.worksheetId === null ? [] : await this.questions(session.worksheetId);
    const [activity] = await this.pool.query(
      `SELECT student_id, COUNT(*) AS queries, SUM(outcome = 'error') AS errors, MIN(ran_at) AS first_at,
              MAX(ran_at) AS last_at
         FROM ${this.t.log} WHERE session_id = ? GROUP BY student_id`,
      [sessionId],
    );
    const [recent] = await this.pool.query(
      `SELECT student_id, outcome, sql_text, error_message FROM (
         SELECT student_id, outcome, sql_text, error_message,
                ROW_NUMBER() OVER (PARTITION BY student_id ORDER BY log_id DESC) AS rn
           FROM ${this.t.log} WHERE session_id = ?) latest
        WHERE rn <= ${RECENT_PER_STUDENT} ORDER BY student_id, rn`,
      [sessionId],
    );
    const [answers] = await this.pool.query(
      `SELECT student_id, question_id, status, attempts, submitted_at FROM ${this.t.answers} WHERE session_id = ?`,
      [sessionId],
    );

    const byStudent = new Map();
    for (const s of await this.students(session)) {
      byStudent.set(s.student_id, {
        studentId: s.student_id,
        roll: s.roll,
        username: s.roll,
        name: s.name,
        className: s.class_name,
        queries: 0,
        errors: 0,
        firstAt: null,
        lastAt: null,
        lastSql: null,
        lastOutcome: null,
        lastError: null,
        errorStreak: 0,
        answers: {},
        correct: 0,
      });
    }
    for (const a of activity) {
      const entry = byStudent.get(a.student_id);
      if (!entry) continue;
      entry.queries = Number(a.queries);
      entry.errors = Number(a.errors);
      entry.firstAt = a.first_at;
      entry.lastAt = a.last_at;
    }
    const streakOpen = new Map();
    for (const r of recent) {
      const entry = byStudent.get(r.student_id);
      if (!entry) continue;
      if (entry.lastOutcome === null) {
        entry.lastOutcome = r.outcome;
        entry.lastSql = cut(r.sql_text, 200);
        entry.lastError = r.error_message;
        streakOpen.set(r.student_id, true);
      }
      if (streakOpen.get(r.student_id)) {
        if (r.outcome === 'error') entry.errorStreak += 1;
        else streakOpen.set(r.student_id, false);
      }
    }
    for (const a of answers) {
      const entry = byStudent.get(a.student_id);
      if (!entry) continue;
      entry.answers[a.question_id] = { status: a.status, attempts: a.attempts, submittedAt: a.submitted_at };
      if (a.status === 'correct') entry.correct += 1;
    }
    return {
      session,
      questions: questions.map((q) => ({ id: q.id, number: q.position, kind: q.kind, prompt: q.prompt, database: q.database })),
      students: [...byStudent.values()],
    };
  }

  async studentDetail(sessionId, studentId) {
    const [students] = await this.pool.query(
      `SELECT s.roll, s.name, c.name AS class_name
         FROM ${this.t.students} s LEFT JOIN ${this.t.classes} c ON c.class_id = s.class_id WHERE s.student_id = ?`,
      [studentId],
    );
    if (students.length === 0) throw new NotFoundError('That student no longer exists');
    let answers = [];
    if (sessionId !== null) {
      const [rows] = await this.pool.query(
        `SELECT a.question_id, q.position, a.sql_text, a.status, a.reason, a.attempts, a.submitted_at
           FROM ${this.t.answers} a JOIN ${this.t.questions} q ON q.question_id = a.question_id
           WHERE a.session_id = ? AND a.student_id = ? ORDER BY q.position`,
        [sessionId, studentId],
      );
      answers = rows.map((r) => ({
        questionId: r.question_id,
        number: r.position,
        sql: r.sql_text,
        status: r.status,
        reason: r.reason,
        attempts: r.attempts,
        submittedAt: r.submitted_at,
      }));
    }
    return {
      studentId,
      roll: students[0].roll,
      username: students[0].roll,
      name: students[0].name,
      className: students[0].class_name,
      answers,
      history: await this.history({ studentId, sessionId }),
    };
  }

  async exportCsv(sessionId) {
    const { session, questions, students } = await this.overview(sessionId);
    const header = ['Username', 'Name', 'Class', 'Queries run', 'Errors', 'First query at', 'Last query at'];
    for (const q of questions) header.push(`Q${q.number}`);
    if (questions.length > 0) header.push('Correct', 'Out of');
    const rows = [header];
    for (const s of students) {
      const seconds = (value) => (value ? String(value).slice(0, 19) : '');
      const row = [s.username, s.name ?? '', s.className ?? '', s.queries, s.errors, seconds(s.firstAt), seconds(s.lastAt)];
      for (const q of questions) {
        const answer = s.answers[q.id];
        row.push(answer ? (answer.status === 'correct' ? 1 : 0) : '');
      }
      if (questions.length > 0) row.push(s.correct, questions.length);
      rows.push(row);
    }
    const day = String(session.startedAt).slice(0, 10);
    const slug = [session.className, session.title].filter(Boolean).join(' ').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'practical';
    return { filename: `${day}-${slug}.csv`, csv: toCsv(rows) };
  }
}
