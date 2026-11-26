import mysql from 'mysql2/promise';
import {
  databaseName,
  extraDatabasePattern,
  mainDatabasePattern,
  mysqlUserName,
  PRACTICAL_DATABASE_PATTERN,
  TEACHER_MYSQL_USER,
  ValidationError,
} from './identity.js';
import { hashPassword, studentMysqlPassword, teacherMysqlPassword } from './passwords.js';

// Privileges a student gets on their own databases. Nothing server-wide:
// no FILE, PROCESS, SUPER, GRANT OPTION, or access to any other database.
export const STUDENT_PRIVILEGES = [
  'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'CREATE', 'DROP', 'ALTER', 'INDEX',
  'CREATE VIEW', 'SHOW VIEW', 'REFERENCES', 'CREATE TEMPORARY TABLES', 'LOCK TABLES',
].join(', ');

// What every student may do in the teacher's practical databases: read only.
const PRACTICAL_READ_PRIVILEGES = 'SELECT, SHOW VIEW';

// Most practical tables a teacher listing counts rows for.
const MAX_LISTED_PRACTICAL_TABLES = 300;

// ER_DBACCESS_DENIED / ER_ACCESS_DENIED: the gateway's own MySQL account
// lacks a privilege it needs.
const ACCESS_DENIED_CODES = new Set([1044, 1045, 1227, 1410]);

// The teacher's account has no hourly caps (loading a dataset can be many
// statements); it only gets the same small connection limit.
const TEACHER_RESOURCE_LIMITS =
  'MAX_QUERIES_PER_HOUR 0 MAX_UPDATES_PER_HOUR 0 MAX_CONNECTIONS_PER_HOUR 0 MAX_USER_CONNECTIONS 3';

export class SetupError extends Error {}

// MySQL account-level limits, enforced by the server itself.
const RESOURCE_LIMITS = [
  'MAX_QUERIES_PER_HOUR 5000',
  'MAX_UPDATES_PER_HOUR 2000',
  'MAX_CONNECTIONS_PER_HOUR 300',
  'MAX_USER_CONNECTIONS 3',
].join(' ');

export class NotFoundError extends Error {
  constructor(message) {
    super(message);
    this.status = 404;
  }
}

export class StudentStore {
  constructor({ pool, config, onStudentDisconnect }) {
    this.pool = pool;
    this.config = config;
    this.table = `${mysql.escapeId(config.mysql.adminDatabase)}.students`;
    this.settingsTable = `${mysql.escapeId(config.mysql.adminDatabase)}.settings`;
    // Called before a student's databases are reset or dropped so the query
    // runner can close that student's open session.
    this.onStudentDisconnect = onStudentDisconnect;
  }

  async findForLogin(studentId) {
    const [rows] = await this.pool.query(
      `SELECT student_id, roll, name, password_hash FROM ${this.table} WHERE student_id = ?`,
      [studentId],
    );
    return rows[0] ?? null;
  }

  async exists(studentId) {
    const [rows] = await this.pool.query(`SELECT 1 FROM ${this.table} WHERE student_id = ?`, [studentId]);
    return rows.length > 0;
  }

  async recordLogin(studentId) {
    await this.pool.query(`UPDATE ${this.table} SET last_login_at = NOW() WHERE student_id = ?`, [studentId]);
  }

  async list() {
    const [students] = await this.pool.query(
      `SELECT student_id, roll, name, created_at, last_login_at, last_reset_at
         FROM ${this.table} ORDER BY LENGTH(student_id), student_id`,
    );
    const [sizes] = await this.pool.query(
      `SELECT TABLE_SCHEMA AS db, COALESCE(SUM(DATA_LENGTH + INDEX_LENGTH), 0) AS bytes, COUNT(*) AS tables
         FROM information_schema.TABLES WHERE TABLE_SCHEMA LIKE 's\\_%' GROUP BY TABLE_SCHEMA`,
    );
    const usage = new Map();
    for (const row of sizes) {
      const owner = /^s_([a-z0-9]+)(?:_.*)?$/.exec(row.db)?.[1];
      if (!owner) continue;
      const entry = usage.get(owner) ?? { bytes: 0, databases: 0 };
      entry.bytes += Number(row.bytes);
      entry.databases += 1;
      usage.set(owner, entry);
    }
    return students.map((s) => ({
      roll: s.roll,
      studentId: s.student_id,
      name: s.name,
      database: databaseName(s.student_id),
      createdAt: s.created_at,
      lastLoginAt: s.last_login_at,
      lastResetAt: s.last_reset_at,
      storageBytes: usage.get(s.student_id)?.bytes ?? 0,
    }));
  }

  // Creates or updates students from a validated CSV import. New students get
  // a MySQL user and an empty database; existing students keep their
  // data and only get the new password and name.
  async importStudents(records) {
    const [[{ count }]] = await this.pool.query(`SELECT COUNT(*) AS count FROM ${this.table}`);
    const existingIds = new Set();
    if (records.length > 0) {
      const [rows] = await this.pool.query(
        `SELECT student_id FROM ${this.table} WHERE student_id IN (?)`,
        [records.map((r) => r.studentId)],
      );
      for (const row of rows) existingIds.add(row.student_id);
    }
    const newCount = records.filter((r) => !existingIds.has(r.studentId)).length;
    if (Number(count) + newCount > this.config.limits.maxStudents) {
      throw new ValidationError(
        `Importing would bring the class to ${Number(count) + newCount} students; the maximum is ${this.config.limits.maxStudents}`,
      );
    }

    const hashed = [];
    for (const record of records) {
      hashed.push({ ...record, passwordHash: await hashPassword(record.password) });
    }

    let created = 0;
    let updated = 0;
    for (const record of hashed) {
      await this.pool.query(
        `INSERT INTO ${this.table} (student_id, roll, name, password_hash) VALUES (?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE roll = VALUES(roll), name = VALUES(name), password_hash = VALUES(password_hash)`,
        [record.studentId, record.roll, record.name, record.passwordHash],
      );
      await this.provision(record.studentId);
      if (existingIds.has(record.studentId)) updated += 1;
      else created += 1;
    }
    return { created, updated };
  }

  // Idempotent: makes sure the student's MySQL user, privileges and main
  // database exist. A new main database starts empty: students create their
  // own tables, and read the teacher's practical databases.
  async provision(studentId) {
    const user = mysqlUserName(studentId);
    const password = studentMysqlPassword(this.config.studentDbPasswordKey, studentId);
    await this.pool.query(
      `CREATE USER IF NOT EXISTS ?@'localhost' IDENTIFIED BY ? WITH ${RESOURCE_LIMITS}`,
      [user, password],
    );
    await this.pool.query(`ALTER USER ?@'localhost' IDENTIFIED BY ? WITH ${RESOURCE_LIMITS}`, [user, password]);
    await this.pool.query(
      `GRANT ${STUDENT_PRIVILEGES} ON ${mysql.escapeId(mainDatabasePattern(studentId))}.* TO ?@'localhost'`,
      [user],
    );
    await this.pool.query(
      `GRANT ${STUDENT_PRIVILEGES} ON ${mysql.escapeId(extraDatabasePattern(studentId))}.* TO ?@'localhost'`,
      [user],
    );
    await this.grantPracticalRead(studentId);
    await this.pool.query(
      `CREATE DATABASE IF NOT EXISTS ${mysql.escapeId(databaseName(studentId))} DEFAULT CHARACTER SET utf8mb4`,
    );
  }

  // One wildcard grant covers every practical database, including ones the
  // teacher creates later, so nothing has to change when a new one is added.
  async grantPracticalRead(studentId) {
    await this.pool.query(
      `GRANT ${PRACTICAL_READ_PRIVILEGES} ON ${mysql.escapeId(PRACTICAL_DATABASE_PATTERN)}.* TO ?@'localhost'`,
      [mysqlUserName(studentId)],
    );
  }

  // Run at startup. Creates the MySQL account that runs the teacher's SQL
  // (full rights on prac_* databases only) and makes sure every existing
  // student can read the practical databases, so an upgraded server needs no
  // manual step.
  async ensurePracticalAccess({ logger = console } = {}) {
    const password = teacherMysqlPassword(this.config.studentDbPasswordKey);
    try {
      await this.pool.query(
        `CREATE USER IF NOT EXISTS ?@'localhost' IDENTIFIED BY ? WITH ${TEACHER_RESOURCE_LIMITS}`,
        [TEACHER_MYSQL_USER, password],
      );
      await this.pool.query(`ALTER USER ?@'localhost' IDENTIFIED BY ? WITH ${TEACHER_RESOURCE_LIMITS}`, [
        TEACHER_MYSQL_USER,
        password,
      ]);
      await this.pool.query(
        `GRANT ${STUDENT_PRIVILEGES} ON ${mysql.escapeId(PRACTICAL_DATABASE_PATTERN)}.* TO ?@'localhost'`,
        [TEACHER_MYSQL_USER],
      );
    } catch (error) {
      if (!ACCESS_DENIED_CODES.has(error.errno)) throw error;
      throw new SetupError(
        `The gateway's MySQL account cannot manage practical (prac_*) databases: ${error.sqlMessage}. ` +
          'Run infra/vm/provision.sh again to update its privileges.',
      );
    }

    const [rows] = await this.pool.query(`SELECT student_id FROM ${this.table}`);
    const failed = [];
    for (const { student_id: studentId } of rows) {
      try {
        await this.grantPracticalRead(studentId);
      } catch (error) {
        // A student row without a MySQL user cannot be fixed here; re-importing
        // that student recreates the user. Keep the gateway up for everyone else.
        if (error.errno === undefined) throw error;
        failed.push(`${studentId} (${error.sqlMessage})`);
      }
    }
    if (failed.length > 0) {
      logger.error(
        `Could not give ${failed.length} student(s) read access to practical databases: ${failed.join(', ')}. ` +
          'Re-import them from the teacher page.',
      );
    }
  }

  async practicalDatabaseNames() {
    const [rows] = await this.pool.query(
      `SELECT SCHEMA_NAME AS db FROM information_schema.SCHEMATA WHERE SCHEMA_NAME LIKE ? ORDER BY SCHEMA_NAME`,
      [PRACTICAL_DATABASE_PATTERN],
    );
    return rows.map((r) => r.db);
  }

  // Databases the student console offers in its picker.
  async databasesFor(studentId) {
    const own = (await this.studentDatabases(studentId)).sort((a, b) => {
      // The main database first, then the student's extra ones by name.
      if (a === databaseName(studentId)) return -1;
      if (b === databaseName(studentId)) return 1;
      return a.localeCompare(b);
    });
    return { own, practical: await this.practicalDatabaseNames() };
  }

  // Practical databases with their tables and exact row counts, for the
  // teacher page.
  async listPracticals() {
    const names = await this.practicalDatabaseNames();
    const [tables] = await this.pool.query(
      `SELECT TABLE_SCHEMA AS db, TABLE_NAME AS name, TABLE_TYPE AS type
         FROM information_schema.TABLES WHERE TABLE_SCHEMA LIKE ?
         ORDER BY TABLE_SCHEMA, TABLE_NAME`,
      [PRACTICAL_DATABASE_PATTERN],
    );
    const byDb = new Map(names.map((name) => [name, []]));
    for (const [index, table] of tables.entries()) {
      const entry = { name: table.name, view: table.type === 'VIEW', rows: null };
      if (!entry.view && index < MAX_LISTED_PRACTICAL_TABLES) {
        const [[{ count }]] = await this.pool.query(
          `SELECT COUNT(*) AS count FROM ${mysql.escapeId(table.db)}.${mysql.escapeId(table.name)}`,
        );
        entry.rows = Number(count);
      }
      if (!byDb.has(table.db)) byDb.set(table.db, []);
      byDb.get(table.db).push(entry);
    }
    return [...byDb].map(([name, dbTables]) => ({ name, tables: dbTables }));
  }

  async studentDatabases(studentId) {
    const [rows] = await this.pool.query(
      `SELECT SCHEMA_NAME AS db FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ? OR SCHEMA_NAME LIKE ?`,
      [databaseName(studentId), extraDatabasePattern(studentId)],
    );
    return rows.map((r) => r.db);
  }

  async storageBytes(studentId) {
    const [[row]] = await this.pool.query(
      `SELECT COALESCE(SUM(DATA_LENGTH + INDEX_LENGTH), 0) AS bytes
         FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? OR TABLE_SCHEMA LIKE ?`,
      [databaseName(studentId), extraDatabasePattern(studentId)],
    );
    return Number(row.bytes);
  }

  async killConnections(studentId) {
    await this.onStudentDisconnect(studentId);
    const [rows] = await this.pool.query('SELECT ID FROM information_schema.PROCESSLIST WHERE USER = ?', [
      mysqlUserName(studentId),
    ]);
    for (const { ID } of rows) {
      try {
        await this.pool.query('KILL CONNECTION ?', [ID]);
      } catch (error) {
        // ER_NO_SUCH_THREAD: the connection ended on its own in the meantime.
        if (error.errno !== 1094) throw error;
      }
    }
  }

  async dropDatabases(studentId) {
    for (const db of await this.studentDatabases(studentId)) {
      await this.pool.query(`DROP DATABASE IF EXISTS ${mysql.escapeId(db)}`);
    }
  }

  // Clears the student's work: drops every database they own (including ones
  // they created) and recreates their main database, empty.
  async reset(studentId) {
    if (!(await this.exists(studentId))) throw new NotFoundError(`No student with roll number ${studentId}`);
    await this.killConnections(studentId);
    await this.dropDatabases(studentId);
    await this.provision(studentId);
    await this.pool.query(`UPDATE ${this.table} SET last_reset_at = NOW() WHERE student_id = ?`, [studentId]);
  }

  async resetAll() {
    const [rows] = await this.pool.query(`SELECT student_id FROM ${this.table}`);
    for (const { student_id: studentId } of rows) await this.reset(studentId);
    return rows.length;
  }

  async remove(studentId) {
    if (!(await this.exists(studentId))) throw new NotFoundError(`No student with roll number ${studentId}`);
    await this.killConnections(studentId);
    await this.dropDatabases(studentId);
    await this.pool.query(`DROP USER IF EXISTS ?@'localhost'`, [mysqlUserName(studentId)]);
    await this.pool.query(`DELETE FROM ${this.table} WHERE student_id = ?`, [studentId]);
  }

  async getSetting(name, fallback) {
    const [rows] = await this.pool.query(`SELECT value FROM ${this.settingsTable} WHERE name = ?`, [name]);
    if (rows.length === 0) return fallback;
    const { value } = rows[0];
    return typeof value === 'string' ? JSON.parse(value) : value;
  }

  async setSetting(name, value) {
    await this.pool.query(
      `INSERT INTO ${this.settingsTable} (name, value) VALUES (?, CAST(? AS JSON))
         ON DUPLICATE KEY UPDATE value = VALUES(value)`,
      [name, JSON.stringify(value)],
    );
  }
}
