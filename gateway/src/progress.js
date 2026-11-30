import { readFile } from 'node:fs/promises';
import mysql from 'mysql2/promise';
import { compareSummaries, MAX_CHECK_ROWS, summarizeResult } from './answer-check.js';
import { AnswerError } from './answer-runner.js';
import { withScriptConnection } from './admin-db.js';
import { ValidationError } from './identity.js';

// Progress tracking for practical classes: worksheets with auto-checked
// answers, start/end of a practical session, the query history of every
// student, a live overview for the teacher and an end-of-class CSV.
//
// Students see whether each of their answers is right, and why not, but
// never the teacher's answer query.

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
const SESSION_CACHE_MS = 5000;
const HISTORY_LIMIT = 500;
const RECENT_PER_STUDENT = 5;
const PRACTICAL_DB_PATTERN = /^prac_[a-z0-9_]{1,59}$/;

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
    const database = text(q.database, `${label} database`, 64).toLowerCase();
    if (!PRACTICAL_DB_PATTERN.test(database)) {
      throw new ValidationError(`${label}: choose a practical database (its name starts with prac_)`);
    }
    if (q.orderMatters !== undefined && typeof q.orderMatters !== 'boolean') {
      throw new ValidationError(`${label}: "order matters" must be true or false`);
    }
    return {
      id,
      position: index + 1,
      prompt: text(q.prompt, `${label} text`, MAX_PROMPT),
      database,
      referenceSql: text(q.referenceSql, `${label} answer query`, MAX_REFERENCE_SQL),
      orderMatters: q.orderMatters === true,
    };
  });
  return { title, questions };
}

export function validateRetentionDays(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_RETENTION_DAYS) {
    throw new ValidationError(`Keep history for 1 to ${MAX_RETENTION_DAYS} days`);
  }
  return value;
}

export class ProgressStore {
  constructor({ pool, config, answers, logger = console }) {
    this.pool = pool;
    this.config = config;
    this.answers = answers;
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
    const run = () =>
      this.purgeExpired().catch((error) => this.logger.error('Purging old query history failed', error));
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

  async clearHistory() {
    let total = 0;
    for (;;) {
      const [result] = await this.pool.query(`DELETE FROM ${this.t.log} LIMIT ${PURGE_BATCH}`);
      total += result.affectedRows;
      if (result.affectedRows < PURGE_BATCH) return total;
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
      `SELECT w.worksheet_id, w.title, w.updated_at, COUNT(q.question_id) AS questions
         FROM ${this.t.worksheets} w LEFT JOIN ${this.t.questions} q ON q.worksheet_id = w.worksheet_id
         GROUP BY w.worksheet_id ORDER BY w.updated_at DESC, w.worksheet_id DESC`,
    );
    return rows.map((r) => ({ id: r.worksheet_id, title: r.title, updatedAt: r.updated_at, questions: Number(r.questions) }));
  }

  async questions(worksheetId) {
    const [rows] = await this.pool.query(
      `SELECT question_id, position, prompt, practical_db, reference_sql, order_matters, reference_summary
         FROM ${this.t.questions} WHERE worksheet_id = ? ORDER BY position`,
      [worksheetId],
    );
    return rows.map((r) => ({
      id: r.question_id,
      position: r.position,
      prompt: r.prompt,
      database: r.practical_db,
      referenceSql: r.reference_sql,
      orderMatters: Boolean(r.order_matters),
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
      referenceRows: summary?.rowCount ?? null,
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

  // Creates or replaces a worksheet. Every answer query is run first, so a
  // worksheet with a broken answer is never saved. Questions removed from
  // the worksheet lose their recorded answers.
  async saveWorksheet(worksheetId, input) {
    const worksheet = validateWorksheet(input);
    const problems = [];
    const summaries = [];
    for (const question of worksheet.questions) {
      try {
        summaries.push(await this.referenceSummary(question, `Question ${question.position}`));
      } catch (error) {
        if (!(error instanceof ValidationError)) throw error;
        problems.push(error.message);
      }
    }
    if (problems.length > 0) {
      const error = new ValidationError('Some answer queries need fixing; the worksheet was not saved');
      error.details = problems;
      throw error;
    }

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
        const values = [q.position, q.prompt, q.database, q.referenceSql, q.orderMatters, JSON.stringify(summaries[i])];
        if (q.id === null) {
          await connection.query(
            `INSERT INTO ${this.t.questions}
               (worksheet_id, position, prompt, practical_db, reference_sql, order_matters, reference_summary)
               VALUES (?, ?, ?, ?, ?, ?, CAST(? AS JSON))`,
            [id, ...values],
          );
        } else {
          await connection.query(
            `UPDATE ${this.t.questions} SET position = ?, prompt = ?, practical_db = ?, reference_sql = ?,
               order_matters = ?, reference_summary = CAST(? AS JSON) WHERE question_id = ?`,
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
      throw new ConflictError('This worksheet is in use by a practical that is running. End the practical first.');
    }
    const [result] = await this.pool.query(`DELETE FROM ${this.t.worksheets} WHERE worksheet_id = ?`, [worksheetId]);
    if (result.affectedRows === 0) throw new NotFoundError('That worksheet no longer exists');
  }

  // ---------------------------------------------------------------- sessions

  sessionRow(r) {
    return {
      id: r.session_id,
      title: r.title,
      worksheetId: r.worksheet_id,
      worksheetTitle: r.worksheet_title ?? null,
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
              w.title AS worksheet_title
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
              w.title AS worksheet_title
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
              w.title AS worksheet_title
         FROM ${this.t.sessions} s LEFT JOIN ${this.t.worksheets} w ON w.worksheet_id = s.worksheet_id
         ORDER BY s.session_id DESC LIMIT 100`,
    );
    return rows.map((r) => this.sessionRow(r));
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
    this.sessionCache = null;
    const running = await this.runningSessions();
    const everyone = running.find((s) => s.classId === null);
    if (everyone) {
      throw new ConflictError(`"${everyone.title}" is running for all classes. End it first.`);
    }
    if (cid === null && running.length > 0) {
      throw new ConflictError('Practicals are running for some classes. End them before starting one for all classes.');
    }
    const sameClass = running.find((s) => s.classId === cid);
    if (sameClass) throw new ConflictError(`"${sameClass.title}" is already running for ${className}. End it first.`);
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
      if (error.errno === 1062) throw new ConflictError('A practical is already running for this class. End it first.');
      if (error.errno === 1452) throw new NotFoundError('That worksheet no longer exists');
      throw error;
    }
  }

  // Ends one running practical. Without a sessionId it ends the only one
  // running, as pages made before classes expect.
  async endSession(sessionId = null) {
    let id = sessionId;
    if (id === null) {
      this.sessionCache = null;
      const running = await this.runningSessions();
      if (running.length === 0) return { ended: 0 };
      if (running.length > 1) throw new ValidationError('Several practicals are running. Say which one to end.');
      id = running[0].id;
    }
    const [result] = await this.pool.query(
      `UPDATE ${this.t.sessions} SET ended_at = NOW() WHERE session_id = ? AND running = 1`,
      [id],
    );
    this.sessionCache = null;
    return { ended: result.affectedRows };
  }

  async refreshReferences(worksheetId) {
    const questions = await this.questions(worksheetId);
    if (questions.length === 0) {
      const [rows] = await this.pool.query(`SELECT 1 FROM ${this.t.worksheets} WHERE worksheet_id = ?`, [worksheetId]);
      if (rows.length === 0) throw new NotFoundError('That worksheet no longer exists');
    }
    const problems = [];
    for (const question of questions) {
      try {
        const summary = await this.referenceSummary(question, `Question ${question.position}`);
        await this.pool.query(`UPDATE ${this.t.questions} SET reference_summary = CAST(? AS JSON) WHERE question_id = ?`, [
          JSON.stringify(summary),
          question.id,
        ]);
      } catch (error) {
        if (!(error instanceof ValidationError)) throw error;
        problems.push(error.message);
      }
    }
    if (problems.length > 0) {
      const error = new ValidationError('Some answer queries in the worksheet no longer run; fix them first');
      error.details = problems;
      throw error;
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
    for (const row of rows) {
      const question = questions.get(row.question_id);
      if (!question) continue;
      const verdict = await this.check(row.student_id, question, row.sql_text);
      await this.pool.query(
        `UPDATE ${this.t.answers} SET status = ?, reason = ?
           WHERE session_id = ? AND question_id = ? AND student_id = ?`,
        [verdict.status, verdict.reason, sessionId, row.question_id, row.student_id],
      );
    }
    return { rechecked: rows.length };
  }

  // ----------------------------------------------------------------- history

  // Records one run from the console. Never throws: a failed history write
  // must not fail the student's query, so it is logged instead.
  async logRun({ student, sql, database, response, questionId = null }) {
    const { studentId } = student;
    try {
      const results = Array.isArray(response?.results) ? response.results : [];
      const error = results.find((r) => r.kind === 'error');
      const statements = new Set(results.map((r) => r.statement).filter(Boolean)).size || (error ? 1 : 0);
      const session = await this.runningSessionFor(student.classId);
      await this.pool.query(
        `INSERT INTO ${this.t.log}
           (student_id, session_id, question_id, database_name, sql_text, statements, outcome, error_message)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          studentId,
          session?.id ?? null,
          questionId,
          typeof database === 'string' ? cut(database, 64) : null,
          cut(sql.trim(), LOG_SQL_LENGTH),
          Math.min(statements, 65535),
          error ? 'error' : 'ok',
          error ? cut(String(error.message ?? ''), MESSAGE_LENGTH) : null,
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
      `SELECT log_id, ran_at, database_name, sql_text, statements, outcome, error_message, question_id
         FROM ${this.t.log} WHERE ${where} ORDER BY log_id DESC LIMIT ${Math.min(limit, HISTORY_LIMIT)}`,
      params,
    );
    return rows.map((r) => ({
      id: Number(r.log_id),
      ranAt: r.ran_at,
      database: r.database_name,
      sql: r.sql_text,
      statements: r.statements,
      outcome: r.outcome,
      error: r.error_message,
      questionId: r.question_id,
    }));
  }

  // ----------------------------------------------------------------- answers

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

  async runningWorksheet(student) {
    const session = await this.runningSessionFor(student.classId);
    if (!session || session.worksheetId === null) return { session, questions: [] };
    return { session, questions: await this.questions(session.worksheetId) };
  }

  // Questions are done in order: a question opens only once every earlier
  // one has a correct answer. Returns the number of the first question that
  // is not yet correct (everything after it is locked), or Infinity.
  async firstOpenQuestion(sessionId, studentId, questions) {
    const [rows] = await this.pool.query(
      `SELECT question_id FROM ${this.t.answers} WHERE session_id = ? AND student_id = ? AND status = 'correct'`,
      [sessionId, studentId],
    );
    const correct = new Set(rows.map((r) => r.question_id));
    const open = questions.find((q) => !correct.has(q.id));
    return open ? open.position : Infinity;
  }

  // What a student sees: the questions, and for each one they submitted
  // whether their latest answer is right (students learn from the feedback
  // straight away). Questions after the first one that is not yet correct
  // are locked and their text is not sent. Never the teacher's answer query.
  async studentWorksheet(student) {
    const { session, questions } = await this.runningWorksheet(student);
    if (!session) return { practical: null, questions: [] };
    const [rows] = await this.pool.query(
      `SELECT question_id, submitted_at, status, sql_text FROM ${this.t.answers} WHERE session_id = ? AND student_id = ?`,
      [session.id, student.studentId],
    );
    const submitted = new Map(rows.map((r) => [r.question_id, r]));
    const firstOpen = questions.find((q) => submitted.get(q.id)?.status !== 'correct')?.position ?? Infinity;
    return {
      practical: { title: session.title, className: session.className },
      questions: questions.map((q) => {
        const locked = q.position > firstOpen;
        return {
          id: q.id,
          number: q.position,
          prompt: locked ? null : q.prompt,
          database: locked ? null : q.database,
          locked,
          submittedAt: submitted.get(q.id)?.submitted_at ?? null,
          status: submitted.get(q.id)?.status ?? null,
          // The student's own saved answer, shown back to them for reference.
          answer: submitted.get(q.id)?.sql_text ?? null,
        };
      }),
    };
  }

  // The question a student may answer now: on the running worksheet and not
  // locked behind an earlier question that is not yet correct.
  async answerableQuestion(student, questionId, sql) {
    const { session, questions } = await this.runningWorksheet(student);
    if (!session) throw new ConflictError('No practical is running for your class right now, so answers cannot be checked.');
    const question = questions.find((q) => q.id === questionId);
    if (!question) throw new NotFoundError('That question is not on the current worksheet. Reload the page.');
    const firstOpen = await this.firstOpenQuestion(session.id, student.studentId, questions);
    if (question.position > firstOpen) {
      throw new ConflictError(
        `Answer question ${firstOpen} correctly first. Questions open one at a time, in order.`,
      );
    }
    if (typeof sql !== 'string') throw new ValidationError('sql is required');
    if (sql.length > ANSWER_SQL_LENGTH) {
      throw new ValidationError(`An answer can be at most ${ANSWER_SQL_LENGTH} characters long`);
    }
    return { session, question };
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

  // Runs a student's query for a question and says whether it is right,
  // without saving it as their answer. The student presses Submit to save a
  // correct answer and move on. The run goes into their query history.
  async checkAnswer(student, questionId, sql) {
    const { question } = await this.answerableQuestion(student, questionId, sql);
    const verdict = await this.check(student.studentId, question, sql);
    const response = this.answerResponse(question, sql, verdict);
    await this.logRun({ student, sql, database: question.database, response, questionId: question.id });
    return response;
  }

  // Checks and stores a student's answer.
  async submitAnswer(student, questionId, sql) {
    const { studentId } = student;
    const { session, question } = await this.answerableQuestion(student, questionId, sql);
    const verdict = await this.check(studentId, question, sql);
    await this.pool.query(
      `INSERT INTO ${this.t.answers} (session_id, question_id, student_id, sql_text, status, reason)
         VALUES (?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE sql_text = VALUES(sql_text), status = VALUES(status), reason = VALUES(reason),
           attempts = attempts + 1, submitted_at = NOW()`,
      [session.id, question.id, studentId, sql.trim(), verdict.status, verdict.reason],
    );
    const response = this.answerResponse(question, sql, verdict);
    response.results.push({
      kind: 'note',
      message: `Saved as your answer to question ${question.position}. You can submit again to replace it.`,
    });
    await this.logRun({ student, sql, database: question.database, response, questionId: question.id });
    return response;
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
      questions: questions.map((q) => ({ id: q.id, number: q.position, prompt: q.prompt, database: q.database })),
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
