import mysql from 'mysql2';
import { databaseName, mysqlUserName, PRACTICAL_PREFIX, TEACHER_MYSQL_USER } from './identity.js';
import { studentMysqlPassword, teacherMysqlPassword } from './passwords.js';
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
const ER_NO_DB_ERROR = 1046;
const ER_TABLEACCESS_DENIED = 1142;

// Session key for the teacher's connection. Roll numbers are letters and
// digits only, so it can never clash with a student's key.
const TEACHER_SESSION_KEY = 'teacher:';

// The teacher pastes whole datasets (CREATE TABLE plus many INSERTs), so the
// teacher's runs get larger limits than a student's. A run stops starting new
// statements after TEACHER_BATCH_MS so the response arrives before the
// Worker's 60 second gateway timeout.
const TEACHER_MAX_SQL_LENGTH = 200000;
const TEACHER_MAX_STATEMENTS = 1000;
const TEACHER_BATCH_MS = 45000;

const PRACTICAL_MENTION = new RegExp(`\\b${PRACTICAL_PREFIX}`, 'i');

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

function commonHint(entry) {
  if (entry.code === ER_QUERY_TIMEOUT || entry.code === ER_QUERY_INTERRUPTED) {
    return 'The statement ran too long and was stopped. Check for a missing join condition or a very large result.';
  }
  if (entry.code === ER_USER_LIMIT_REACHED) {
    return 'You have run too many statements in the last hour. Wait a while or ask your teacher.';
  }
  return undefined;
}

// currentDatabase is the session's database when the statement failed (null
// for none, undefined when unknown).
function studentHint(entry, studentId, statement, currentDatabase) {
  const db = databaseName(studentId);
  const aboutPractical = PRACTICAL_MENTION.test(statement) || (currentDatabase ?? '').startsWith(PRACTICAL_PREFIX);
  if ((entry.code === ER_DBACCESS_DENIED || entry.code === ER_TABLEACCESS_DENIED) && aboutPractical) {
    return `Practical databases (${PRACTICAL_PREFIX}…) are read-only. Make and change tables in your own database ${db}; to work on a copy, run for example CREATE TABLE ${db}.emp AS SELECT * FROM ${PRACTICAL_PREFIX}school.emp;`;
  }
  if (entry.code === ER_DBACCESS_DENIED) {
    return `You can only use your own database ${db}. To make another one, give it a name that starts with ${db}_, for example CREATE DATABASE ${db}_school;`;
  }
  if (entry.code === ER_NO_DB_ERROR && /^(CREATE|SELECT|INSERT|SHOW|DESC)/.test(leadingKeyword(statement))) {
    return `No database is selected. Choose one in the Database list, or run USE ${db}; first.`;
  }
  return commonHint(entry);
}

function teacherHint(entry, _statement) {
  if (entry.code === ER_DBACCESS_DENIED) {
    return `Practical databases must have names that start with ${PRACTICAL_PREFIX}, for example CREATE DATABASE ${PRACTICAL_PREFIX}school; This page cannot change student databases.`;
  }
  if (entry.code === ER_NO_DB_ERROR) {
    return `No database is selected. Choose a practical database in the Database list, or run USE ${PRACTICAL_PREFIX}school; first.`;
  }
  return commonHint(entry);
}

class StudentSession {
  constructor(connection, database) {
    this.connection = connection;
    // Database selected on the connection: null for none.
    this.database = database;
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

  // Everything that differs between running a student's SQL and the
  // teacher's: the MySQL account, limits, hints and the storage quota.
  studentAccount(studentId) {
    const { maxSqlLength, maxStatements, dbQuotaBytes } = this.config.limits;
    return {
      key: studentId,
      user: mysqlUserName(studentId),
      password: studentMysqlPassword(this.config.studentDbPasswordKey, studentId),
      defaultDatabase: databaseName(studentId),
      maxSqlLength,
      maxStatements,
      batchMs: null,
      hint: (entry, statement, currentDatabase) => studentHint(entry, studentId, statement, currentDatabase),
      overQuota: async () => (await this.store.storageBytes(studentId)) > dbQuotaBytes,
    };
  }

  teacherAccount() {
    return {
      key: TEACHER_SESSION_KEY,
      user: TEACHER_MYSQL_USER,
      password: teacherMysqlPassword(this.config.studentDbPasswordKey),
      defaultDatabase: null,
      maxSqlLength: TEACHER_MAX_SQL_LENGTH,
      maxStatements: TEACHER_MAX_STATEMENTS,
      batchMs: TEACHER_BATCH_MS,
      hint: (entry, statement) => teacherHint(entry, statement),
      overQuota: async () => false,
    };
  }

  connect(account, database) {
    const { mysql: mysqlConfig, limits } = this.config;
    return new Promise((resolve, reject) => {
      const connection = mysql.createConnection({
        socketPath: mysqlConfig.socketPath,
        user: account.user,
        password: account.password,
        database: database ?? undefined,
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

  async openSession(account) {
    if (account.defaultDatabase === null) {
      return new StudentSession(await this.connect(account, null), null);
    }
    try {
      return new StudentSession(await this.connect(account, account.defaultDatabase), account.defaultDatabase);
    } catch (error) {
      // The student dropped their own main database. Connect without a
      // default database so they can CREATE it again or USE another one.
      if (error.errno !== ER_BAD_DB) throw error;
      return new StudentSession(await this.connect(account, null), null);
    }
  }

  async session(account) {
    const { key } = account;
    const existing = this.sessions.get(key);
    if (existing && !existing.dead) return existing;
    if (existing) this.sessions.delete(key);

    // Two requests arriving together share one connection attempt.
    let pending = this.pendingConnects.get(key);
    if (!pending) {
      pending = this.openSession(account).finally(() => this.pendingConnects.delete(key));
      this.pendingConnects.set(key, pending);
    }
    const created = await pending;
    this.sessions.set(key, created);
    return created;
  }

  // Closes a student's connection (the key is their student id).
  async closeSession(key) {
    const session = this.sessions.get(key);
    this.sessions.delete(key);
    if (session) await session.close();
  }

  async closeTeacherSession() {
    await this.closeSession(TEACHER_SESSION_KEY);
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

  // Runs everything a student typed, in the database chosen in the console
  // (null keeps the connection's current database).
  run(studentId, sql, { database = null } = {}) {
    return this.execute(this.studentAccount(studentId), sql, database);
  }

  // Runs the teacher's SQL as the teacher's MySQL account, which can only
  // create and change practical (prac_*) databases.
  runTeacher(sql, { database = null } = {}) {
    return this.execute(this.teacherAccount(), sql, database);
  }

  async currentDatabase(session) {
    const [[current]] = await this.simpleQuery(session.connection, 'SELECT DATABASE()');
    return current === null ? null : String(current);
  }

  // Returns one entry per statement result; stops at the first error the way
  // the mysql client does in batch mode.
  async execute(account, sql, database) {
    const { maxSqlLength, maxStatements } = account;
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

    const overQuota = await account.overQuota();
    let session;
    try {
      session = await this.session(account);
    } catch (error) {
      if (error.errno === undefined) throw error;
      const entry = sqlErrorEntry(error, null);
      const hint = account.hint(entry, '', undefined);
      if (hint) entry.hint = hint;
      return { results: [entry] };
    }

    return session.enqueue(async () => {
      session.lastUsed = Date.now();
      const started = Date.now();
      const results = [];

      // Switch to the database picked in the console. MySQL decides whether
      // the account may use it, exactly as for a typed USE.
      if (database !== null && database !== session.database) {
        const statement = `USE ${mysql.escapeId(database)}`;
        try {
          await this.simpleQuery(session.connection, statement);
          session.database = database;
        } catch (error) {
          if (error.errno === undefined && !error.fatal) throw error;
          const entry = sqlErrorEntry(error, statement);
          const hint = account.hint(entry, statement, session.database);
          if (hint) entry.hint = hint;
          if (error.fatal || session.dead) {
            this.sessions.delete(account.key);
            session.dead = true;
            entry.hint = 'The connection to the database was reset. Your data is safe; run the statement again.';
          }
          results.push(entry, { kind: 'note', message: 'Nothing was run. Choose another database and try again.' });
          return { results, database: session.dead ? undefined : session.database };
        }
      }

      for (let index = 0; index < statements.length; index += 1) {
        const statement = statements[index];
        if (account.batchMs !== null && index > 0 && Date.now() - started > account.batchMs) {
          results.push({
            kind: 'note',
            message: `Stopped after ${index} statements because the run took longer than ${account.batchMs / 1000} seconds. The remaining ${statements.length - index} statement(s) were not run; run them again.`,
          });
          break;
        }
        if (overQuota && !ALLOWED_OVER_QUOTA.has(leadingKeyword(statement))) {
          results.push({
            kind: 'error',
            statement,
            message: `Your databases use more than ${Math.round(this.config.limits.dbQuotaBytes / 1048576)} MB. Drop or empty some tables, or ask your teacher to reset your database.`,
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
          if (error.fatal || session.dead) {
            this.sessions.delete(account.key);
            session.dead = true;
            entry.hint = 'The connection to the database was reset. Your data is safe; run the statement again.';
          } else {
            const current = entry.code === ER_TABLEACCESS_DENIED ? await this.currentDatabase(session) : session.database;
            const hint = account.hint(entry, statement, current);
            if (hint) entry.hint = hint;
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
      let current;
      if (!session.dead) {
        current = await this.currentDatabase(session);
        session.database = current;
      }
      session.lastUsed = Date.now();
      return { results, database: current };
    });
  }
}
