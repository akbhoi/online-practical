import mysql from 'mysql2';
import { MAX_CHECK_ROWS } from './answer-check.js';
import { mysqlUserName } from './identity.js';
import { studentMysqlPassword } from './passwords.js';
import { leadingKeyword, splitStatements, SqlSplitError } from './sql-split.js';

// Runs one read-only query for worksheet checking on its own short-lived
// connection, so it never touches the student's console session (its current
// database, variables or queue). Student answers run as the student's own
// MySQL user, so MySQL itself limits them to what the student may read.
// Reference queries run as the gateway account inside a READ ONLY
// transaction, so a mistaken reference query cannot change practical data.

const READ_KEYWORDS = new Set(['SELECT', 'WITH', 'TABLE']);
const ER_NO_SUCH_THREAD = 1094;
const ER_QUERY_INTERRUPTED = 1317;

export class AnswerError extends Error {
  constructor(message, { code = null } = {}) {
    super(message);
    this.code = code;
  }
}

// Returns the single SELECT statement in sql, or throws an AnswerError that
// explains what is wrong in words a student understands.
export function singleSelect(sql) {
  if (typeof sql !== 'string' || sql.trim() === '') throw new AnswerError('Type your answer query first.');
  let statements;
  try {
    statements = splitStatements(sql);
  } catch (error) {
    if (error instanceof SqlSplitError) throw new AnswerError(error.message);
    throw error;
  }
  if (statements.length === 0) throw new AnswerError('There is only a comment here, no query.');
  if (statements.length > 1) throw new AnswerError('An answer must be exactly one SELECT query.');
  if (!READ_KEYWORDS.has(leadingKeyword(statements[0]))) {
    throw new AnswerError('An answer must be a SELECT query.');
  }
  return statements[0];
}

// Same text form as the console shows: MySQL's own text for every value,
// binary columns as hex.
function typeCast(field, next) {
  switch (field.type) {
    case 'BLOB':
    case 'TINY_BLOB':
    case 'MEDIUM_BLOB':
    case 'LONG_BLOB':
    case 'STRING':
    case 'VAR_STRING':
    case 'BIT':
    case 'GEOMETRY':
      return field.buffer();
    default:
      return field.string();
  }
}

const BINARY_CHARSET = 63;

function cellText(value, binary) {
  if (value === null || value === undefined) return null;
  if (Buffer.isBuffer(value)) return binary ? `0x${value.toString('hex').toUpperCase()}` : value.toString('utf8');
  return String(value);
}

export function openConnection(options) {
  return new Promise((resolve, reject) => {
    const connection = mysql.createConnection({
      charset: 'utf8mb4',
      multipleStatements: false,
      supportBigNumbers: true,
      bigNumberStrings: true,
      dateStrings: true,
      jsonStrings: true,
      typeCast,
      connectTimeout: 5000,
      ...options,
    });
    connection.connect((error) => {
      if (error) {
        connection.destroy();
        reject(error);
        return;
      }
      resolve(connection);
    });
  });
}

export function plainQuery(connection, sql, values) {
  return new Promise((resolve, reject) => {
    connection.query(sql, values, (error) => (error ? reject(error) : resolve()));
  });
}

export function closeConnection(connection) {
  return new Promise((resolve) => {
    connection.end((error) => {
      if (error) connection.destroy();
      resolve();
    });
  });
}

export class AnswerRunner {
  constructor({ config, adminPool }) {
    this.config = config;
    this.adminPool = adminPool;
  }

  // Reads every row (up to MAX_CHECK_ROWS) of one statement. A watchdog kills
  // the query if it outlives the time limit, because an optimizer hint can
  // raise max_execution_time for a single SELECT.
  collect(connection, statement) {
    const { queryTimeoutMs } = this.config.limits;
    return new Promise((resolve, reject) => {
      let columns = null;
      let binary = [];
      const rows = [];
      let rowCount = 0;
      let timedOut = false;
      const started = process.hrtime.bigint();
      const watchdog = setTimeout(() => {
        timedOut = true;
        this.adminPool.query('KILL QUERY ?', [connection.threadId]).catch((error) => {
          if (error.errno !== ER_NO_SUCH_THREAD) console.error('Failed to kill runaway answer query', error);
        });
      }, queryTimeoutMs + 500);

      const query = connection.query({ sql: statement, rowsAsArray: true });
      query.on('fields', (fields) => {
        if (!Array.isArray(fields)) return;
        if (columns !== null) return; // only the first result set counts
        columns = fields.map((f) => f.name);
        binary = fields.map((f) => f.characterSet === BINARY_CHARSET);
      });
      query.on('result', (row) => {
        if (!Array.isArray(row)) return;
        rowCount += 1;
        if (rows.length < MAX_CHECK_ROWS) rows.push(row.map((value, i) => cellText(value, binary[i])));
      });
      const timeoutError = () =>
        new AnswerError(`The query ran longer than ${queryTimeoutMs / 1000} seconds and was stopped.`, {
          code: ER_QUERY_INTERRUPTED,
        });
      query.on('error', (error) => {
        clearTimeout(watchdog);
        reject(timedOut && error.errno === ER_QUERY_INTERRUPTED ? timeoutError() : error);
      });
      query.on('end', () => {
        clearTimeout(watchdog);
        // A killed SLEEP() returns normally, so a watchdog kill always
        // counts as a timeout, whatever the server answered.
        if (timedOut) {
          reject(timeoutError());
          return;
        }
        if (columns === null) {
          reject(new AnswerError('The query did not return any columns.'));
          return;
        }
        resolve({
          columns,
          rows,
          rowCount,
          tooLarge: rowCount > MAX_CHECK_ROWS,
          timeMs: Math.round(Number(process.hrtime.bigint() - started) / 1e6),
        });
      });
    });
  }

  async runAsStudent(studentId, database, sql) {
    const statement = singleSelect(sql);
    const connection = await openConnection({
      socketPath: this.config.mysql.socketPath,
      user: mysqlUserName(studentId),
      password: studentMysqlPassword(this.config.studentDbPasswordKey, studentId),
      database,
    });
    try {
      await plainQuery(connection, 'SET SESSION max_execution_time = ?', [this.config.limits.queryTimeoutMs]);
      return { statement, ...(await this.collect(connection, statement)) };
    } finally {
      await closeConnection(connection);
    }
  }

  async runReference(database, sql) {
    const statement = singleSelect(sql);
    const connection = await openConnection({
      socketPath: this.config.mysql.socketPath,
      user: this.config.mysql.adminUser,
      password: this.config.mysql.adminPassword,
      database,
    });
    try {
      await plainQuery(connection, 'SET SESSION max_execution_time = ?', [this.config.limits.queryTimeoutMs]);
      await plainQuery(connection, 'START TRANSACTION READ ONLY');
      try {
        return { statement, ...(await this.collect(connection, statement)) };
      } finally {
        await plainQuery(connection, 'ROLLBACK').catch(() => {});
      }
    } finally {
      await closeConnection(connection);
    }
  }
}
