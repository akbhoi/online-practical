import mysql from 'mysql2';
import { databaseName, mysqlUserName } from './identity.js';
import { studentMysqlPassword } from './passwords.js';
import { leadingKeyword, splitStatements, SqlSplitError } from './sql-split.js';

const MAX_CELL_LENGTH = 2000;
const BINARY_CHARSET = 63;

// Statements still allowed once a student is over their storage quota, so
// they can look around and free space.
const ALLOWED_OVER_QUOTA = new Set([
  'SELECT', 'SHOW', 'DESC', 'DESCRIBE', 'EXPLAIN', 'USE', 'DROP', 'DELETE', 'TRUNCATE', 'WITH', 'HELP',
]);

const ER_QUERY_INTERRUPTED = 1317;
const ER_QUERY_TIMEOUT = 3024;
const ER_DBACCESS_DENIED = 1044;
const ER_BAD_DB = 1049;
const ER_USER_LIMIT_REACHED = 1226;

// Every column value is read as the exact text MySQL sends, which is what the
// terminal client prints (dates, decimals and floats are not reformatted).
// Binary columns are read as bytes and shown in hex like the mysql client.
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

function clip(text) {
  return text.length > MAX_CELL_LENGTH ? `${text.slice(0, MAX_CELL_LENGTH)}…` : text;
}

function formatCell(value, isBinary) {
  if (value === null || value === undefined) return null;
  if (Buffer.isBuffer(value)) {
    return clip(isBinary ? `0x${value.toString('hex').toUpperCase()}` : value.toString('utf8'));
  }
  return clip(String(value));
}

function sqlErrorEntry(error, statement) {
  return {
    kind: 'error',
    statement,
    code: error.errno ?? null,
    sqlState: error.sqlState ?? null,
    message: error.sqlMessage ?? error.message,
  };
}

function hintFor(entry, studentId, statement) {
  const db = databaseName(studentId);
  if (entry.code === ER_DBACCESS_DENIED) {
    return `You can only use your own database ${db}. To make another one, give it a name that starts with ${db}_, for example CREATE DATABASE ${db}_school;`;
  }
  if (entry.code === ER_QUERY_TIMEOUT || entry.code === ER_QUERY_INTERRUPTED) {
    return 'The statement ran too long and was stopped. Check for a missing join condition or a very large result.';
  }
  if (entry.code === ER_USER_LIMIT_REACHED) {
    return 'You have run too many statements in the last hour. Wait a while or ask your teacher.';
  }
  if (entry.code === 1046 && /^(CREATE|SELECT|INSERT|SHOW|DESC)/.test(leadingKeyword(statement))) {
    return `No database is selected. Run USE ${db}; first.`;
  }
  return undefined;
}

class StudentSession {
  constructor(connection) {
    this.connection = connection;
    this.queue = Promise.resolve();
    this.lastUsed = Date.now();
    this.dead = false;
    connection.on('error', () => {
      this.dead = true;
    });
    connection.on('end', () => {
      this.dead = true;
    });
  }

  // Runs fn after every earlier request from the same student has finished,
  // so two quick clicks never run statements on one connection at once.
  enqueue(fn) {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  close() {
    this.dead = true;
    return new Promise((resolve) => {
      this.connection.end(() => resolve());
    }).catch(() => this.connection.destroy());
  }
}

export class QueryRunner {
  constructor({ config, adminPool, store }) {
    this.config = config;
    this.adminPool = adminPool;
    this.store = store;
    this.sessions = new Map();
    this.pendingConnects = new Map();
    this.reaper = setInterval(() => this.closeIdleSessions(), 60000);
    this.reaper.unref();
  }

  connect(studentId, withDatabase = true) {
    const { mysql: mysqlConfig, limits } = this.config;
    return new Promise((resolve, reject) => {
      const connection = mysql.createConnection({
        socketPath: mysqlConfig.socketPath,
        user: mysqlUserName(studentId),
        password: studentMysqlPassword(this.config.studentDbPasswordKey, studentId),
        database: withDatabase ? databaseName(studentId) : undefined,
        charset: 'utf8mb4',
        multipleStatements: false,
        supportBigNumbers: true,
        bigNumberStrings: true,
        dateStrings: true,
        jsonStrings: true,
        typeCast,
        connectTimeout: 5000,
      });
      connection.connect((error) => {
        if (error) {
          connection.destroy();
          reject(error);
          return;
        }
        connection.query('SET SESSION max_execution_time = ?', [limits.queryTimeoutMs], (setError) => {
          if (setError) {
            connection.destroy();
            reject(setError);
            return;
          }
          resolve(connection);
        });
      });
    });
  }

  async openSession(studentId) {
    let connection;
    try {
      connection = await this.connect(studentId, true);
    } catch (error) {
      // The student dropped their own main database. Connect without a
      // default database so they can CREATE it again or USE another one.
      if (error.errno !== ER_BAD_DB) throw error;
      connection = await this.connect(studentId, false);
    }
    return new StudentSession(connection);
  }

  async session(studentId) {
    const existing = this.sessions.get(studentId);
    if (existing && !existing.dead) return existing;
    if (existing) this.sessions.delete(studentId);

    // Two requests arriving together share one connection attempt.
    let pending = this.pendingConnects.get(studentId);
    if (!pending) {
      pending = this.openSession(studentId).finally(() => this.pendingConnects.delete(studentId));
      this.pendingConnects.set(studentId, pending);
    }
    const created = await pending;
    this.sessions.set(studentId, created);
    return created;
  }

  async closeSession(studentId) {
    const session = this.sessions.get(studentId);
    this.sessions.delete(studentId);
    if (session) await session.close();
  }

  async closeIdleSessions() {
    const cutoff = Date.now() - this.config.limits.idleConnectionMs;
    for (const [studentId, session] of this.sessions) {
      if (session.dead || session.lastUsed < cutoff) {
        this.sessions.delete(studentId);
        await session.close();
      }
    }
  }

  async closeAll() {
    clearInterval(this.reaper);
    const all = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(all.map((s) => s.close()));
  }

  // Executes one statement on the student's connection, keeping at most
  // maxRows rows in memory however large the result is.
  executeStatement(connection, statement) {
    const { maxRows, queryTimeoutMs } = this.config.limits;
    return new Promise((resolve, reject) => {
      const results = [];
      let current = null;
      let timedOut = false;
      const started = process.hrtime.bigint();

      // Students can raise max_execution_time in their own session and it
      // does not apply to INSERT ... SELECT or UPDATE, so the gateway also
      // kills anything that runs past the limit.
      const watchdog = setTimeout(() => {
        timedOut = true;
        this.adminPool.query('KILL QUERY ?', [connection.threadId]).catch((error) => {
          if (error.errno !== 1094) console.error('Failed to kill runaway query', error);
        });
      }, queryTimeoutMs + 500);

      const query = connection.query({ sql: statement, rowsAsArray: true });
      query.on('fields', (fields) => {
        // mysql2 also emits 'fields' (with no fields) before an OK packet.
        if (!Array.isArray(fields)) return;
        current = {
          kind: 'rows',
          columns: fields.map((f) => f.name),
          binary: fields.map((f) => f.characterSet === BINARY_CHARSET),
          rows: [],
          rowCount: 0,
          truncated: false,
        };
        results.push(current);
      });
      query.on('result', (row) => {
        if (Array.isArray(row) && current) {
          current.rowCount += 1;
          if (current.rows.length < maxRows) {
            current.rows.push(row.map((value, i) => formatCell(value, current.binary[i])));
          } else {
            current.truncated = true;
          }
          return;
        }
        current = null;
        results.push({
          kind: 'ok',
          affectedRows: row.affectedRows ?? 0,
          changedRows: row.changedRows ?? 0,
          insertId: row.insertId ? String(row.insertId) : null,
          info: row.info ? row.info.trim() : '',
          warningCount: row.warningStatus ?? 0,
        });
      });
      query.on('error', (error) => {
        clearTimeout(watchdog);
        if (timedOut && error.errno === ER_QUERY_INTERRUPTED) {
          error.sqlMessage = `Query execution was interrupted because it ran longer than ${queryTimeoutMs / 1000} seconds`;
        }
        reject(error);
      });
      query.on('end', () => {
        clearTimeout(watchdog);
        const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
        for (const result of results) {
          result.timeMs = Math.round(elapsedMs);
          delete result.binary;
        }
        resolve(results);
      });
    });
  }

  simpleQuery(connection, sql) {
    return new Promise((resolve, reject) => {
      connection.query({ sql, rowsAsArray: true }, (error, rows) => (error ? reject(error) : resolve(rows)));
    });
  }

  async warnings(connection) {
    const rows = await this.simpleQuery(connection, 'SHOW WARNINGS');
    return rows.map(([level, code, message]) => ({
      level: String(level),
      code: Number(code),
      message: String(message),
    }));
  }

  // Runs everything a student typed. Returns one entry per statement result;
  // stops at the first error the way the mysql client does in batch mode.
  async run(studentId, sql) {
    const { maxSqlLength, maxStatements, dbQuotaBytes } = this.config.limits;
    if (typeof sql !== 'string' || sql.trim() === '') {
      return { results: [{ kind: 'error', message: 'Type an SQL statement first.' }] };
    }
    if (sql.length > maxSqlLength) {
      return {
        results: [{ kind: 'error', message: `That is too long to run at once (limit ${maxSqlLength} characters).` }],
      };
    }

    let statements;
    try {
      statements = splitStatements(sql);
    } catch (error) {
      if (error instanceof SqlSplitError) {
        return { results: [{ kind: 'error', message: error.message }] };
      }
      throw error;
    }
    if (statements.length === 0) {
      return { results: [{ kind: 'error', message: 'There is only a comment here, no statement to run.' }] };
    }
    if (statements.length > maxStatements) {
      return {
        results: [{ kind: 'error', message: `You can run at most ${maxStatements} statements at once.` }],
      };
    }

    const overQuota = (await this.store.storageBytes(studentId)) > dbQuotaBytes;
    let session;
    try {
      session = await this.session(studentId);
    } catch (error) {
      if (error.errno === undefined) throw error;
      const entry = sqlErrorEntry(error, null);
      const hint = hintFor(entry, studentId, '');
      if (hint) entry.hint = hint;
      return { results: [entry] };
    }

    return session.enqueue(async () => {
      session.lastUsed = Date.now();
      const results = [];
      for (let index = 0; index < statements.length; index += 1) {
        const statement = statements[index];
        if (overQuota && !ALLOWED_OVER_QUOTA.has(leadingKeyword(statement))) {
          results.push({
            kind: 'error',
            statement,
            message: `Your databases use more than ${Math.round(dbQuotaBytes / 1048576)} MB. Drop or empty some tables, or ask your teacher to reset your database.`,
          });
          break;
        }
        try {
          const statementResults = await this.executeStatement(session.connection, statement);
          for (const result of statementResults) {
            result.statement = statement;
            if (result.kind === 'ok' && leadingKeyword(statement) === 'USE') result.databaseChanged = true;
            if (result.kind === 'ok' && result.warningCount > 0) result.warnings = await this.warnings(session.connection);
            results.push(result);
          }
        } catch (error) {
          if (error.errno === undefined && !error.fatal) throw error;
          const entry = sqlErrorEntry(error, statement);
          const hint = hintFor(entry, studentId, statement);
          if (hint) entry.hint = hint;
          if (error.fatal || session.dead) {
            this.sessions.delete(studentId);
            session.dead = true;
            entry.hint = 'The connection to the database was reset. Your data is safe; run the statement again.';
          }
          results.push(entry);
          const skipped = statements.length - index - 1;
          if (skipped > 0) {
            results.push({ kind: 'note', message: `${skipped} statement(s) after the error were not run.` });
          }
          break;
        }
      }

      // undefined (left out of the JSON) means "unknown", e.g. after the
      // connection was reset; null means no database is selected.
      let database;
      if (!session.dead) {
        const [[current]] = await this.simpleQuery(session.connection, 'SELECT DATABASE()');
        database = current === null ? null : String(current);
      }
      session.lastUsed = Date.now();
      return { results, database };
    });
  }
}
