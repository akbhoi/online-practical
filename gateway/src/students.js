import mysql from 'mysql2/promise';
import { loadSeedSql, withScriptConnection } from './admin-db.js';
import {
  databaseName,
  extraDatabasePattern,
  mainDatabasePattern,
  mysqlUserName,
  ValidationError,
} from './identity.js';
import { hashPassword, studentMysqlPassword } from './passwords.js';

// Privileges a student gets on their own databases. Nothing server-wide:
// no FILE, PROCESS, SUPER, GRANT OPTION, or access to any other database.
const STUDENT_PRIVILEGES = [
  'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'CREATE', 'DROP', 'ALTER', 'INDEX',
  'CREATE VIEW', 'SHOW VIEW', 'REFERENCES', 'CREATE TEMPORARY TABLES', 'LOCK TABLES',
].join(', ');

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
  // a MySQL user and a freshly seeded database; existing students keep their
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
  // database exist. Seeds the main database only when it is newly created.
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
    const db = databaseName(studentId);
    const [rows] = await this.pool.query(
      'SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?',
      [db],
    );
    if (rows.length === 0) await this.createSeededDatabase(studentId);
  }

  async createSeededDatabase(studentId) {
    const db = databaseName(studentId);
    await this.pool.query(`CREATE DATABASE ${mysql.escapeId(db)} DEFAULT CHARACTER SET utf8mb4`);
    const seedSql = await loadSeedSql();
    await withScriptConnection(this.config.mysql, db, (c) => c.query(seedSql));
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

  // Puts the student's work back to the seed dataset: drops every database
  // they own (including ones they created) and recreates the seeded one.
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
