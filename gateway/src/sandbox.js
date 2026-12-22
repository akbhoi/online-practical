import { createHash } from 'node:crypto';
import mysql from 'mysql2';
import { MAX_CHECK_ROWS } from './answer-check.js';
import { AnswerError, closeConnection, openConnection, plainQuery } from './answer-runner.js';
import {
  PRACTICAL_DATABASE_PATTERN,
  REFERENCE_DATABASE_PATTERN,
  REFERENCE_DATABASE_PREFIX,
  REFERENCE_MYSQL_USER,
} from './identity.js';
import { referenceMysqlPassword } from './passwords.js';
import { leadingKeyword, splitStatements, SqlSplitError } from './sql-split.js';
import { STUDENT_PRIVILEGES } from './students.js';
import { MAX_CHECK_TABLES, rowsDigest } from './table-state.js';

// Workspaces for worksheet questions where students change tables.
//
// A chain is the questions of a worksheet that change tables and start from
// the same practical database (or from an empty one). Each student gets one
// workspace database per chain and practical, a copy of the starting
// database, and does every question of the chain in it, so question 2 can
// insert into the table question 1 created.
//
// The teacher's answer statements are run on copies too ("templates"): the
// template after k statements is what a student's workspace should look like
// after question k, and is also where a workspace starts when a student
// resets question k + 1. Template names are a hash of the starting
// database's contents and the answer statements, so a changed worksheet or
// practical database simply gets new templates. Templates are built one at a
// time, so the answer account never needs more than one connection.

const ER_DB_CREATE_EXISTS = 1007;
const ER_NO_SUCH_THREAD = 1094;
const MAX_REFERENCE_STATEMENTS = 200;
const LOCK_WAIT_SECONDS = 10;
const REFERENCE_RESOURCE_LIMITS =
  'MAX_QUERIES_PER_HOUR 0 MAX_UPDATES_PER_HOUR 0 MAX_CONNECTIONS_PER_HOUR 0 MAX_USER_CONNECTIONS 3';
const FORBIDDEN_IN_ANSWERS = /^\s*(USE|(CREATE|DROP|ALTER)\s+(DATABASE|SCHEMA))\b/i;

// An answer statement of the teacher's failed. index is its question's place
// in the chain.
export class ReferenceStatementError extends AnswerError {
  constructor(index, message) {
    super(message);
    this.index = index;
  }
}

export function templateName(fingerprint, seed, statements) {
  const hash = createHash('sha256').update(`${seed ?? ''}\0${fingerprint}`);
  for (const sql of statements) hash.update('\0\0').update(sql);
  return `${REFERENCE_DATABASE_PREFIX}${hash.digest('hex').slice(0, 24)}`;
}

function rows(connection, sql, values = []) {
  return new Promise((resolve, reject) => {
    connection.query(sql, values, (error, result) => (error ? reject(error) : resolve(result)));
  });
}

function arrays(connection, sql, values = []) {
  return new Promise((resolve, reject) => {
    connection.query({ sql, values, rowsAsArray: true }, (error, result) => (error ? reject(error) : resolve(result)));
  });
}

// Splits the teacher's answer statements and refuses ones that would leave
// the copy they run in.
export function answerStatements(sql) {
  let statements;
  try {
    statements = splitStatements(sql);
  } catch (error) {
    if (error instanceof SqlSplitError) throw new AnswerError(error.message);
    throw error;
  }
  if (statements.length === 0) throw new AnswerError('there are no statements, only comments');
  if (statements.length > MAX_REFERENCE_STATEMENTS) {
    throw new AnswerError(`at most ${MAX_REFERENCE_STATEMENTS} statements are allowed`);
  }
  for (const statement of statements) {
    if (FORBIDDEN_IN_ANSWERS.test(statement)) {
      throw new AnswerError(
        `leave out "${statement.split(/\s+/).slice(0, 3).join(' ')}": the statements run in a copy of the starting database`,
      );
    }
  }
  return statements;
}

export class SandboxManager {
  constructor({ config, adminPool, answers, logger = console }) {
    this.config = config;
    this.adminPool = adminPool;
    this.answers = answers;
    this.logger = logger;
    // Template builds and template clean-up run one at a time.
    this.serial = Promise.resolve();
    // Workspace being created or reset, by name.
    this.workspaceLocks = new Map();
  }

  queue(fn) {
    const run = this.serial.then(fn, fn);
    this.serial = run.catch(() => {});
    return run;
  }

  withWorkspaceLock(name, fn) {
    const previous = this.workspaceLocks.get(name) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.catch(() => {});
    this.workspaceLocks.set(name, tail);
    tail.then(() => {
      if (this.workspaceLocks.get(name) === tail) this.workspaceLocks.delete(name);
    });
    return run;
  }

  // Creates the account the teacher's answer statements run as: full rights
  // on templates only, and read access to practical databases.
  async ensureAccount() {
    const password = referenceMysqlPassword(this.config.studentDbPasswordKey);
    await this.adminPool.query(
      `CREATE USER IF NOT EXISTS ?@'localhost' IDENTIFIED BY ? WITH ${REFERENCE_RESOURCE_LIMITS}`,
      [REFERENCE_MYSQL_USER, password],
    );
    await this.adminPool.query(`ALTER USER ?@'localhost' IDENTIFIED BY ? WITH ${REFERENCE_RESOURCE_LIMITS}`, [
      REFERENCE_MYSQL_USER,
      password,
    ]);
    await this.adminPool.query(
      `GRANT ${STUDENT_PRIVILEGES} ON ${mysql.escapeId(REFERENCE_DATABASE_PATTERN)}.* TO ?@'localhost'`,
      [REFERENCE_MYSQL_USER],
    );
    await this.adminPool.query(
      `GRANT SELECT, SHOW VIEW ON ${mysql.escapeId(PRACTICAL_DATABASE_PATTERN)}.* TO ?@'localhost'`,
      [REFERENCE_MYSQL_USER],
    );
  }

  async adminConnection() {
    const { socketPath, adminUser, adminPassword } = this.config.mysql;
    const connection = await openConnection({ socketPath, user: adminUser, password: adminPassword });
    try {
      await plainQuery(connection, 'SET SESSION lock_wait_timeout = ?', [LOCK_WAIT_SECONDS]);
      await plainQuery(connection, 'SET SESSION max_execution_time = ?', [this.config.limits.queryTimeoutMs]);
    } catch (error) {
      await closeConnection(connection);
      throw error;
    }
    return connection;
  }

  async withAdmin(fn) {
    const connection = await this.adminConnection();
    try {
      return await fn(connection);
    } finally {
      await closeConnection(connection);
    }
  }

  async exists(connection, database) {
    const found = await arrays(connection, 'SELECT 1 FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?', [database]);
    return found.length > 0;
  }

  async baseTables(connection, database) {
    const found = await arrays(
      connection,
      `SELECT TABLE_NAME FROM information_schema.TABLES
        WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME`,
      [database],
    );
    return found.map(([name]) => String(name));
  }

  // Changes whenever the starting database's tables or rows change.
  async fingerprint(connection, seed) {
    if (seed === null) return 'empty';
    if (!(await this.exists(connection, seed))) {
      throw new AnswerError(`the practical database ${seed} does not exist`);
    }
    const hash = createHash('sha256');
    for (const table of await this.baseTables(connection, seed)) {
      const id = `${mysql.escapeId(seed)}.${mysql.escapeId(table)}`;
      const [[, ddl]] = await arrays(connection, `SHOW CREATE TABLE ${id}`);
      const [[, checksum]] = await arrays(connection, `CHECKSUM TABLE ${id}`);
      hash.update(String(ddl)).update('\0').update(String(checksum)).update('\0');
    }
    return hash.digest('hex');
  }

  // Copies every table of source (null: none) with its rows, keys and foreign
  // keys into a new database. Views and triggers are not copied.
  async clone(connection, source, target) {
    await plainQuery(connection, `CREATE DATABASE ${mysql.escapeId(target)} DEFAULT CHARACTER SET utf8mb4`);
    if (source === null) return;
    try {
      await plainQuery(connection, 'SET SESSION foreign_key_checks = 0');
      await plainQuery(connection, `USE ${mysql.escapeId(target)}`);
      for (const table of await this.baseTables(connection, source)) {
        const from = `${mysql.escapeId(source)}.${mysql.escapeId(table)}`;
        const [[, ddl]] = await arrays(connection, `SHOW CREATE TABLE ${from}`);
        // Foreign keys to tables in the same database are written without a
        // database name, so they point at the copy.
        await plainQuery(connection, String(ddl));
        const columns = await arrays(
          connection,
          `SELECT COLUMN_NAME FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND GENERATION_EXPRESSION = '' ORDER BY ORDINAL_POSITION`,
          [source, table],
        );
        const list = columns.map(([name]) => mysql.escapeId(String(name))).join(', ');
        await plainQuery(
          connection,
          `INSERT INTO ${mysql.escapeId(target)}.${mysql.escapeId(table)} (${list}) SELECT ${list} FROM ${from}`,
        );
      }
      await plainQuery(connection, 'SET SESSION foreign_key_checks = 1');
    } catch (error) {
      await plainQuery(connection, `DROP DATABASE IF EXISTS ${mysql.escapeId(target)}`).catch((dropError) =>
        this.logger.error(`Could not remove the half-made copy ${target}`, dropError),
      );
      throw error;
    }
  }

  // Runs one statement as the answer account, killing it if it runs too long
  // (max_execution_time only covers SELECT).
  executeLimited(connection, statement) {
    const { queryTimeoutMs } = this.config.limits;
    return new Promise((resolve, reject) => {
      let timedOut = false;
      const watchdog = setTimeout(() => {
        timedOut = true;
        this.adminPool.query('KILL QUERY ?', [connection.threadId]).catch((error) => {
          if (error.errno !== ER_NO_SUCH_THREAD) this.logger.error('Failed to kill a runaway answer statement', error);
        });
      }, queryTimeoutMs + 500);
      connection.query(statement, (error) => {
        clearTimeout(watchdog);
        if (timedOut) reject(new AnswerError(`it ran longer than ${queryTimeoutMs / 1000} seconds and was stopped`));
        else if (error) reject(error);
        else resolve();
      });
    });
  }

  async runAnswer(database, sql) {
    const statements = answerStatements(sql);
    const connection = await openConnection({
      socketPath: this.config.mysql.socketPath,
      user: REFERENCE_MYSQL_USER,
      password: referenceMysqlPassword(this.config.studentDbPasswordKey),
      database,
    });
    try {
      await plainQuery(connection, 'SET SESSION max_execution_time = ?', [this.config.limits.queryTimeoutMs]);
      for (const [index, statement] of statements.entries()) {
        try {
          await this.executeLimited(connection, statement);
        } catch (error) {
          if (!(error instanceof AnswerError) && typeof error.sqlMessage !== 'string') throw error;
          const label = statements.length > 1 ? `statement ${index + 1} failed` : 'it failed';
          throw new AnswerError(`${label}: ${error.sqlMessage ?? error.message}`);
        }
      }
    } finally {
      await closeConnection(connection);
    }
  }

  // Makes sure the templates for a chain exist: names[k] is the starting
  // database after the answer statements of questions 1..k+1 of the chain.
  // Throws a ReferenceStatementError naming the question whose statements
  // failed, or an AnswerError when the starting database is missing.
  chain(seed, answers) {
    return this.queue(() =>
      this.withAdmin(async (connection) => {
        const fingerprint = await this.fingerprint(connection, seed);
        const names = answers.map((_, k) => templateName(fingerprint, seed, answers.slice(0, k + 1)));
        for (let k = 0; k < names.length; k += 1) {
          if (await this.exists(connection, names[k])) continue;
          await this.clone(connection, k === 0 ? seed : names[k - 1], names[k]);
          try {
            await this.runAnswer(names[k], answers[k]);
          } catch (error) {
            await plainQuery(connection, `DROP DATABASE IF EXISTS ${mysql.escapeId(names[k])}`);
            if (error instanceof AnswerError) throw new ReferenceStatementError(k, error.message);
            throw error;
          }
        }
        return names;
      }),
    );
  }

  // The structure and a hash of the rows of every table in a database.
  async describe(database) {
    return this.withAdmin(async (connection) => {
      if (!(await this.exists(connection, database))) return null;
      const tables = await this.baseTables(connection, database);
      if (tables.length > MAX_CHECK_TABLES) {
        throw new AnswerError(`There are more than ${MAX_CHECK_TABLES} tables, which is too many to check`);
      }
      const summary = {};
      for (const table of tables) {
        summary[table.toLowerCase()] = { columns: {}, primaryKey: [], unique: [], foreignKeys: [] };
      }
      const columns = await arrays(
        connection,
        `SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, EXTRA
           FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME, COLUMN_NAME`,
        [database],
      );
      for (const [table, column, type, nullable, defaultValue, extra] of columns) {
        const entry = summary[String(table).toLowerCase()];
        if (!entry) continue; // a view
        entry.columns[String(column).toLowerCase()] = {
          type: String(type).toLowerCase(),
          nullable: String(nullable) === 'YES',
          default: defaultValue === null ? null : String(defaultValue),
          autoIncrement: /auto_increment/i.test(String(extra ?? '')),
        };
      }
      const keys = await arrays(
        connection,
        `SELECT TABLE_NAME, INDEX_NAME, COLUMN_NAME FROM information_schema.STATISTICS
          WHERE TABLE_SCHEMA = ? AND NON_UNIQUE = 0 ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`,
        [database],
      );
      const uniqueKeys = new Map();
      for (const [table, index, column] of keys) {
        const entry = summary[String(table).toLowerCase()];
        if (!entry) continue;
        const name = String(column).toLowerCase();
        if (String(index) === 'PRIMARY') {
          entry.primaryKey.push(name);
        } else {
          const id = `${table}\0${index}`;
          if (!uniqueKeys.has(id)) uniqueKeys.set(id, { entry, columns: [] });
          uniqueKeys.get(id).columns.push(name);
        }
      }
      for (const { entry, columns: list } of uniqueKeys.values()) entry.unique.push(list.join(','));
      const references = await arrays(
        connection,
        `SELECT TABLE_NAME, CONSTRAINT_NAME, COLUMN_NAME, REFERENCED_TABLE_SCHEMA, REFERENCED_TABLE_NAME,
                REFERENCED_COLUMN_NAME
           FROM information_schema.KEY_COLUMN_USAGE
          WHERE TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME IS NOT NULL
          ORDER BY TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION`,
        [database],
      );
      const foreignKeys = new Map();
      for (const [table, constraint, column, refSchema, refTable, refColumn] of references) {
        const entry = summary[String(table).toLowerCase()];
        if (!entry) continue;
        const id = `${table}\0${constraint}`;
        if (!foreignKeys.has(id)) {
          // A reference within the same database is written without its name,
          // so the teacher's copy and a student's workspace compare equal.
          const target = String(refSchema) === database ? '' : `${refSchema}.`;
          foreignKeys.set(id, { entry, columns: [], target: `${target}${String(refTable).toLowerCase()}`, refColumns: [] });
        }
        foreignKeys.get(id).columns.push(String(column).toLowerCase());
        foreignKeys.get(id).refColumns.push(String(refColumn).toLowerCase());
      }
      for (const fk of foreignKeys.values()) {
        fk.entry.foreignKeys.push(`${fk.columns.join(',')}>${fk.target}(${fk.refColumns.join(',')})`);
      }
      for (const table of tables) {
        const entry = summary[table.toLowerCase()];
        const list = Object.keys(entry.columns)
          .sort()
          .map((c) => mysql.escapeId(c))
          .join(', ');
        const result = await this.answers.collect(
          connection,
          `SELECT ${list} FROM ${mysql.escapeId(database)}.${mysql.escapeId(table)}`,
        );
        entry.rowCount = result.rowCount;
        entry.tooLarge = result.rowCount > MAX_CHECK_ROWS;
        entry.rowsHash = rowsDigest(result.rows);
      }
      return { tables: summary };
    });
  }

  // Creates a student's workspace if it is missing, as a copy of source
  // (a practical database, a template, or null for an empty database).
  // Returns true when it was created.
  ensureWorkspace(name, source) {
    return this.withWorkspaceLock(name, () =>
      this.withAdmin(async (connection) => {
        if (await this.exists(connection, name)) return false;
        try {
          await this.clone(connection, source, name);
        } catch (error) {
          if (error.errno === ER_DB_CREATE_EXISTS) return false;
          throw error;
        }
        return true;
      }),
    );
  }

  // Replaces a workspace with a fresh copy of source.
  resetWorkspace(name, source) {
    return this.withWorkspaceLock(name, () =>
      this.withAdmin(async (connection) => {
        await plainQuery(connection, `DROP DATABASE IF EXISTS ${mysql.escapeId(name)}`);
        await this.clone(connection, source, name);
      }),
    );
  }

  async workspaceExists(name) {
    return this.withAdmin((connection) => this.exists(connection, name));
  }

  async dropMatching(pattern, test) {
    const [found] = await this.adminPool.query('SELECT SCHEMA_NAME AS db FROM information_schema.SCHEMATA WHERE SCHEMA_NAME LIKE ?', [
      pattern,
    ]);
    let dropped = 0;
    for (const { db } of found) {
      if (!test(db)) continue;
      await this.adminPool.query(`DROP DATABASE IF EXISTS ${mysql.escapeId(db)}`);
      dropped += 1;
    }
    return dropped;
  }

  // The ids of the practicals that students still have workspaces of.
  async workspaceSessionIds() {
    const [found] = await this.adminPool.query(
      "SELECT SCHEMA_NAME AS db FROM information_schema.SCHEMATA WHERE SCHEMA_NAME LIKE 's\\_%\\_p%\\_q%'",
    );
    const ids = found.map(({ db }) => /^s_[a-z0-9]{1,20}_p([0-9]+)_q[0-9]+$/.exec(db)?.[1]).filter(Boolean);
    return [...new Set(ids.map(Number))];
  }

  // Removes the students' workspaces of one practical.
  dropSessionWorkspaces(sessionId) {
    const exact = new RegExp(`^s_[a-z0-9]{1,20}_p${sessionId}_q[0-9]+$`);
    return this.dropMatching(`s\\_%\\_p${sessionId}\\_q%`, (db) => exact.test(db));
  }

  // Removes every template. They are rebuilt when needed.
  dropTemplates() {
    return this.queue(() => this.dropMatching(REFERENCE_DATABASE_PATTERN, (db) => db.startsWith(REFERENCE_DATABASE_PREFIX)));
  }
}
