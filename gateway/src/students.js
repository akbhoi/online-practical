import mysql from 'mysql2/promise';
import {
  databaseName,
  extraDatabasePattern,
  mainDatabasePattern,
  mysqlUserName,
  normalizeClassName,
  normalizeStudentName,
  normalizeUsername,
  PRACTICAL_DATABASE_PATTERN,
  TEACHER_MYSQL_USER,
  ValidationError,
} from './identity.js';
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from './csv.js';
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

export class ConflictError extends Error {
  constructor(message) {
    super(message);
    this.status = 409;
  }
}

// ER_DUP_ENTRY: a unique key (username, class name) is already taken.
const DUPLICATE_KEY = 1062;
// ER_ROW_IS_REFERENCED_2: a class still has students.
const ROW_REFERENCED = 1451;

function validPassword(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
    throw new ValidationError(`Password must be ${MIN_PASSWORD_LENGTH} to ${MAX_PASSWORD_LENGTH} characters`);
  }
  return password;
}

// A class id from a request: a positive whole number, or null for "no class".
export function classIdOrNull(value, field = 'classId') {
  if (value === null) return null;
  if (!Number.isSafeInteger(value) || value < 1) throw new ValidationError(`${field} must be a class id or null`);
  return value;
}

export class StudentStore {
  constructor({ pool, config, onStudentDisconnect }) {
    this.pool = pool;
    this.config = config;
    this.table = `${mysql.escapeId(config.mysql.adminDatabase)}.students`;
    this.settingsTable = `${mysql.escapeId(config.mysql.adminDatabase)}.settings`;
    this.classesTable = `${mysql.escapeId(config.mysql.adminDatabase)}.classes`;
    // Called before a student's databases are reset or dropped so the query
    // runner can close that student's open session.
    this.onStudentDisconnect = onStudentDisconnect;
  }

  async findForLogin(username) {
    const [rows] = await this.pool.query(
      `SELECT student_id, password_hash FROM ${this.table} WHERE username = ?`,
      [username],
    );
    return rows[0] ?? null;
  }

  // Internal key of the student with this username, for requests that name a
  // student by username (pages made before usernames could change).
  async idForUsername(username) {
    const [rows] = await this.pool.query(`SELECT student_id FROM ${this.table} WHERE username = ?`, [username]);
    if (rows.length === 0) throw new NotFoundError(`No student with username ${username}`);
    return rows[0].student_id;
  }

  async exists(studentId) {
    const [rows] = await this.pool.query(`SELECT 1 FROM ${this.table} WHERE student_id = ?`, [studentId]);
    return rows.length > 0;
  }

  // What a logged-in student's session needs, fresh from the database, so a
  // name or class the teacher changes shows on the student's next request.
  async profile(studentId) {
    const [rows] = await this.pool.query(
      `SELECT s.student_id, s.roll, s.name, s.class_id, s.credentials_version, c.name AS class_name
         FROM ${this.table} s LEFT JOIN ${this.classesTable} c ON c.class_id = s.class_id
        WHERE s.student_id = ?`,
      [studentId],
    );
    if (rows.length === 0) return null;
    const row = rows[0];
    return {
      studentId: row.student_id,
      username: row.roll,
      name: row.name,
      classId: row.class_id,
      className: row.class_name,
      credentialsVersion: Number(row.credentials_version),
      database: databaseName(row.student_id),
    };
  }

  async recordLogin(studentId) {
    await this.pool.query(`UPDATE ${this.table} SET last_login_at = NOW() WHERE student_id = ?`, [studentId]);
  }

  async list() {
    const [students] = await this.pool.query(
      `SELECT s.student_id, s.roll, s.name, s.class_id, c.name AS class_name, s.created_at, s.last_login_at,
              s.last_reset_at
         FROM ${this.table} s LEFT JOIN ${this.classesTable} c ON c.class_id = s.class_id
        ORDER BY LENGTH(s.username), s.username`,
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
      studentId: s.student_id,
      // roll is kept for older pages; it is the username as typed.
      roll: s.roll,
      username: s.roll,
      name: s.name,
      classId: s.class_id,
      className: s.class_name,
      database: databaseName(s.student_id),
      createdAt: s.created_at,
      lastLoginAt: s.last_login_at,
      lastResetAt: s.last_reset_at,
      storageBytes: usage.get(s.student_id)?.bytes ?? 0,
    }));
  }

  // The internal key for a new student: their username, unless an earlier
  // student who was renamed still holds it as their key.
  async freeStudentId(username) {
    const [rows] = await this.pool.query(
      `SELECT student_id FROM ${this.table} WHERE student_id = ? OR student_id LIKE ?`,
      [username, `${username.slice(0, 16)}%`],
    );
    const taken = new Set(rows.map((r) => r.student_id));
    if (!taken.has(username)) return username;
    for (let n = 2; n < 10000; n += 1) {
      const candidate = `${username.slice(0, 20 - String(n).length)}${n}`;
      if (!taken.has(candidate)) return candidate;
    }
    throw new ConflictError(`Could not find a free internal key for username ${username}`);
  }

  // Creates or updates students from a validated CSV import. New students get
  // a MySQL user and an empty database. Existing students (matched by
  // username) keep their data; a password, name or class in the file
  // replaces theirs, and a blank one leaves it as it is. Classes named in the
  // file are created if they do not exist yet.
  async importStudents(records) {
    const existing = new Map();
    if (records.length > 0) {
      const [rows] = await this.pool.query(
        `SELECT student_id, username FROM ${this.table} WHERE username IN (?)`,
        [records.map((r) => r.username)],
      );
      for (const row of rows) existing.set(row.username, row.student_id);
    }
    const problems = records
      .filter((r) => r.password === null && !existing.has(r.username))
      .map((r) => `Line ${r.line}: ${r.display} is a new student, so a password is needed`);
    if (problems.length > 0) {
      const error = new ValidationError('The CSV file has problems; nothing was imported');
      error.details = problems;
      throw error;
    }
    const [[{ count }]] = await this.pool.query(`SELECT COUNT(*) AS count FROM ${this.table}`);
    const newCount = records.filter((r) => !existing.has(r.username)).length;
    if (Number(count) + newCount > this.config.limits.maxStudents) {
      throw new ValidationError(
        `Importing would bring the console to ${Number(count) + newCount} students; the maximum is ${this.config.limits.maxStudents}`,
      );
    }

    const classNames = [...new Set(records.map((r) => r.className).filter((name) => name !== null))];
    const { ids: classIds, created: classesCreated } = await this.ensureClasses(classNames);

    const hashed = [];
    for (const record of records) {
      hashed.push({ ...record, passwordHash: record.password === null ? null : await hashPassword(record.password) });
    }

    let created = 0;
    let updated = 0;
    for (const record of hashed) {
      const classId = record.className === null ? null : classIds.get(record.className.toLowerCase());
      const studentId = existing.get(record.username);
      if (studentId === undefined) {
        const newId = await this.freeStudentId(record.username);
        await this.pool.query(
          `INSERT INTO ${this.table} (student_id, username, roll, name, class_id, password_hash) VALUES (?, ?, ?, ?, ?, ?)`,
          [newId, record.username, record.display, record.name, classId, record.passwordHash],
        );
        await this.provision(newId);
        created += 1;
        continue;
      }
      // A new password ends the student's current login sessions.
      await this.pool.query(
        `UPDATE ${this.table}
            SET roll = ?,
                name = COALESCE(?, name),
                class_id = IF(?, ?, class_id),
                password_hash = COALESCE(?, password_hash),
                credentials_version = credentials_version + IF(? IS NULL, 0, 1)
          WHERE student_id = ?`,
        [
          record.display,
          record.name,
          record.className !== null,
          classId ?? null,
          record.passwordHash,
          record.passwordHash,
          studentId,
        ],
      );
      await this.provision(studentId);
      updated += 1;
    }
    return { created, updated, classesCreated };
  }

  // Teacher edit of one student. Only the fields given change: username,
  // password, name (null clears it, and the student is asked again at their
  // next login) and classId (null: no class). A new username or password
  // logs the student out everywhere.
  async updateStudent(studentId, changes) {
    if (typeof changes !== 'object' || changes === null) throw new ValidationError('changes are required');
    if (!(await this.exists(studentId))) throw new NotFoundError('That student no longer exists');
    const sets = [];
    const params = [];
    let loginChanged = false;
    if (changes.username !== undefined) {
      const login = normalizeUsername(changes.username);
      const [[current]] = await this.pool.query(`SELECT username FROM ${this.table} WHERE student_id = ?`, [studentId]);
      sets.push('username = ?', 'roll = ?');
      params.push(login.username, login.display);
      if (current.username !== login.username) loginChanged = true;
    }
    if (changes.password !== undefined) {
      sets.push('password_hash = ?');
      params.push(await hashPassword(validPassword(changes.password)));
      loginChanged = true;
    }
    if (changes.name !== undefined) {
      sets.push('name = ?');
      params.push(changes.name === null ? null : normalizeStudentName(changes.name));
    }
    if (changes.classId !== undefined) {
      const classId = classIdOrNull(changes.classId);
      if (classId !== null) await this.getClass(classId);
      sets.push('class_id = ?');
      params.push(classId);
    }
    if (sets.length === 0) throw new ValidationError('Nothing to change');
    if (loginChanged) sets.push('credentials_version = credentials_version + 1');
    try {
      await this.pool.query(`UPDATE ${this.table} SET ${sets.join(', ')} WHERE student_id = ?`, [...params, studentId]);
    } catch (error) {
      if (error.errno === DUPLICATE_KEY) throw new ConflictError('Another student already has that username');
      throw error;
    }
    return (await this.list()).find((s) => s.studentId === studentId);
  }

  // A student's own name, typed at their first login. It can be set only
  // while blank: after that only the teacher can change it.
  async setOwnName(studentId, value) {
    const name = normalizeStudentName(value, { strict: true });
    const [result] = await this.pool.query(
      `UPDATE ${this.table} SET name = ? WHERE student_id = ? AND (name IS NULL OR name = '')`,
      [name, studentId],
    );
    if (result.affectedRows === 0) {
      if (!(await this.exists(studentId))) throw new NotFoundError('Your account no longer exists.');
      throw new ConflictError('Your name is already saved. Ask your teacher if it needs to change.');
    }
  }

  // ---------------------------------------------------------------- classes

  async listClasses() {
    const [rows] = await this.pool.query(
      `SELECT c.class_id, c.name, COUNT(s.student_id) AS students
         FROM ${this.classesTable} c LEFT JOIN ${this.table} s ON s.class_id = c.class_id
        GROUP BY c.class_id ORDER BY c.name`,
    );
    const [[{ unassigned }]] = await this.pool.query(
      `SELECT COUNT(*) AS unassigned FROM ${this.table} WHERE class_id IS NULL`,
    );
    return {
      classes: rows.map((r) => ({ id: r.class_id, name: r.name, students: Number(r.students) })),
      unassigned: Number(unassigned),
    };
  }

  async getClass(classId) {
    const [rows] = await this.pool.query(`SELECT class_id, name FROM ${this.classesTable} WHERE class_id = ?`, [classId]);
    if (rows.length === 0) throw new NotFoundError('That class no longer exists');
    return { id: rows[0].class_id, name: rows[0].name };
  }

  // Creates a class (id null) or renames one.
  async saveClass(classId, value) {
    const name = normalizeClassName(value);
    try {
      if (classId === null) {
        const [result] = await this.pool.query(`INSERT INTO ${this.classesTable} (name) VALUES (?)`, [name]);
        return this.getClass(result.insertId);
      }
      const [result] = await this.pool.query(`UPDATE ${this.classesTable} SET name = ? WHERE class_id = ?`, [name, classId]);
      if (result.affectedRows === 0) throw new NotFoundError('That class no longer exists');
      return this.getClass(classId);
    } catch (error) {
      if (error.errno === DUPLICATE_KEY) throw new ConflictError(`There is already a class called ${name}`);
      throw error;
    }
  }

  // Only an empty class can be deleted, so no student loses their class by
  // accident. Its past practicals keep the class name.
  async deleteClass(classId) {
    try {
      const [result] = await this.pool.query(`DELETE FROM ${this.classesTable} WHERE class_id = ?`, [classId]);
      if (result.affectedRows === 0) throw new NotFoundError('That class no longer exists');
    } catch (error) {
      if (error.errno === ROW_REFERENCED) {
        throw new ConflictError('The class still has students. Move or delete them first.');
      }
      throw error;
    }
  }

  // Ids of the named classes (keyed by lower-cased name), creating the ones
  // that do not exist.
  async ensureClasses(names) {
    const ids = new Map();
    let created = 0;
    if (names.length === 0) return { ids, created };
    const [rows] = await this.pool.query(`SELECT class_id, name FROM ${this.classesTable} WHERE name IN (?)`, [names]);
    for (const row of rows) ids.set(row.name.toLowerCase(), row.class_id);
    for (const name of names) {
      if (ids.has(name.toLowerCase())) continue;
      try {
        const [result] = await this.pool.query(`INSERT INTO ${this.classesTable} (name) VALUES (?)`, [name]);
        ids.set(name.toLowerCase(), result.insertId);
        created += 1;
      } catch (error) {
        // The collation also ignores accents, so "Ä" can match an existing "A".
        if (error.errno !== DUPLICATE_KEY) throw error;
        const [[row]] = await this.pool.query(`SELECT class_id FROM ${this.classesTable} WHERE name = ?`, [name]);
        ids.set(name.toLowerCase(), row.class_id);
      }
    }
    return { ids, created };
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
    if (!(await this.exists(studentId))) throw new NotFoundError('That student no longer exists');
    await this.killConnections(studentId);
    await this.dropDatabases(studentId);
    await this.provision(studentId);
    await this.pool.query(`UPDATE ${this.table} SET last_reset_at = NOW() WHERE student_id = ?`, [studentId]);
  }

  // Makes the account ready for a new student with the same username and
  // password: everyone logged in with it is logged out, the name is cleared
  // (the new student is asked for theirs) and the databases are emptied.
  async startAfresh(studentId) {
    await this.pool.query(
      `UPDATE ${this.table}
          SET name = NULL, last_login_at = NULL, credentials_version = credentials_version + 1
        WHERE student_id = ?`,
      [studentId],
    );
    await this.reset(studentId);
  }

  // Resets every student, or only those of one class (classId null: the
  // students with no class).
  async resetAll({ classId } = {}) {
    const [rows] = classId === undefined
      ? await this.pool.query(`SELECT student_id FROM ${this.table}`)
      : await this.pool.query(`SELECT student_id FROM ${this.table} WHERE class_id <=> ?`, [classId]);
    for (const { student_id: studentId } of rows) await this.reset(studentId);
    return rows.length;
  }

  async remove(studentId) {
    if (!(await this.exists(studentId))) throw new NotFoundError('That student no longer exists');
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
