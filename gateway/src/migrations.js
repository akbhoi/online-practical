import mysql from 'mysql2/promise';

// Brings an admin database created by an older gateway up to the current
// shape. The schema files only CREATE TABLE IF NOT EXISTS, so tables made
// before classes existed need their new columns added here. MySQL 8 has no
// ADD COLUMN IF NOT EXISTS, so each step checks information_schema first;
// every step is safe to run again, including after a crash half way through.
//
// Existing students keep their login: their username becomes their old roll
// number (which was also their key), they get no class, and a blank name is
// asked for at their next login. Past practicals become "all classes".

async function columnInfo(pool, database, table, column) {
  const [rows] = await pool.query(
    `SELECT IS_NULLABLE AS nullable, COLUMN_TYPE AS type FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    [database, table, column],
  );
  return rows[0] ?? null;
}

async function indexExists(pool, database, table, index) {
  const [rows] = await pool.query(
    `SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1`,
    [database, table, index],
  );
  return rows.length > 0;
}

async function foreignKeyExists(pool, database, table, name) {
  const [rows] = await pool.query(
    `SELECT 1 FROM information_schema.TABLE_CONSTRAINTS
      WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND CONSTRAINT_NAME = ? AND CONSTRAINT_TYPE = 'FOREIGN KEY'`,
    [database, table, name],
  );
  return rows.length > 0;
}

async function migrateStudents(pool, database, logger) {
  const table = `${mysql.escapeId(database)}.students`;
  const username = await columnInfo(pool, database, 'students', 'username');
  if (!username) {
    logger.log('Migrating students: adding usernames (each existing student keeps their roll number as username)');
    await pool.query(`ALTER TABLE ${table} ADD COLUMN username VARCHAR(20) NULL COMMENT 'Login name, lower-cased' AFTER student_id`);
  }
  await pool.query(`UPDATE ${table} SET username = student_id WHERE username IS NULL`);
  if (!username || username.nullable === 'YES') {
    await pool.query(`ALTER TABLE ${table} MODIFY username VARCHAR(20) NOT NULL COMMENT 'Login name, lower-cased'`);
  }
  if (!(await indexExists(pool, database, 'students', 'student_username'))) {
    await pool.query(`ALTER TABLE ${table} ADD UNIQUE KEY student_username (username)`);
  }

  if (!(await columnInfo(pool, database, 'students', 'class_id'))) {
    logger.log('Migrating students: adding classes (existing students start with no class)');
    await pool.query(`ALTER TABLE ${table} ADD COLUMN class_id INT UNSIGNED NULL AFTER name`);
  }
  if (!(await foreignKeyExists(pool, database, 'students', 'fk_student_class'))) {
    await pool.query(
      `ALTER TABLE ${table} ADD CONSTRAINT fk_student_class FOREIGN KEY (class_id)
         REFERENCES ${mysql.escapeId(database)}.classes (class_id)`,
    );
  }

  if (!(await columnInfo(pool, database, 'students', 'credentials_version'))) {
    await pool.query(
      `ALTER TABLE ${table} ADD COLUMN credentials_version INT UNSIGNED NOT NULL DEFAULT 0
         COMMENT 'Raised when the login changes; ends old sessions' AFTER password_hash`,
    );
  }
}

async function migrateSessions(pool, database, logger) {
  const table = `${mysql.escapeId(database)}.practical_sessions`;
  if (!(await columnInfo(pool, database, 'practical_sessions', 'class_id'))) {
    logger.log('Migrating practicals: adding classes (past practicals count as "all classes")');
    await pool.query(`ALTER TABLE ${table} ADD COLUMN class_id INT UNSIGNED NULL AFTER worksheet_id`);
  }
  if (!(await columnInfo(pool, database, 'practical_sessions', 'class_name'))) {
    await pool.query(
      `ALTER TABLE ${table} ADD COLUMN class_name VARCHAR(50) NULL
         COMMENT 'Name of the class when the practical started' AFTER class_id`,
    );
  }
  if (!(await columnInfo(pool, database, 'practical_sessions', 'running_class'))) {
    await pool.query(
      `ALTER TABLE ${table} ADD COLUMN running_class INT UNSIGNED
         AS (IF(ended_at IS NULL, COALESCE(class_id, 0), NULL)) STORED AFTER running`,
    );
  }
  if (!(await indexExists(pool, database, 'practical_sessions', 'one_running_per_class'))) {
    await pool.query(`ALTER TABLE ${table} ADD UNIQUE KEY one_running_per_class (running_class)`);
  }
  if (!(await indexExists(pool, database, 'practical_sessions', 'session_running'))) {
    await pool.query(`ALTER TABLE ${table} ADD KEY session_running (running)`);
  }
  // Pausing was replaced by stopping, which can be resumed too: a practical
  // that was paused becomes one stopped at that time.
  if (await columnInfo(pool, database, 'practical_sessions', 'paused_at')) {
    logger.log('Migrating practicals: paused practicals become stopped ones, which can be resumed');
    await pool.query(`UPDATE ${table} SET ended_at = paused_at WHERE ended_at IS NULL AND paused_at IS NOT NULL`);
    await pool.query(`ALTER TABLE ${table} DROP COLUMN paused_at`);
  }
  // The old key allowed one running practical in the whole school.
  if (await indexExists(pool, database, 'practical_sessions', 'one_running')) {
    await pool.query(`ALTER TABLE ${table} DROP INDEX one_running`);
  }
}

// Worksheet questions where students change tables (DDL and DML): a kind
// column (existing questions are SELECT questions) and an optional starting
// database (NULL: students start from an empty database). Then Java
// questions: a third kind, with test inputs, how outputs are compared and
// starter code.
async function migrateQuestions(pool, database, logger) {
  const table = `${mysql.escapeId(database)}.worksheet_questions`;
  if (!(await columnInfo(pool, database, 'worksheet_questions', 'kind'))) {
    logger.log('Migrating worksheets: adding questions where students change tables');
    await pool.query(
      `ALTER TABLE ${table} ADD COLUMN kind ENUM('select', 'change') NOT NULL DEFAULT 'select'
         COMMENT 'select: one SELECT is checked; change: students change tables' AFTER position`,
    );
  }
  const [[kindColumn]] = await pool.query(
    `SELECT COLUMN_TYPE AS type FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'worksheet_questions' AND COLUMN_NAME = 'kind'`,
    [database],
  );
  if (!String(kindColumn.type).includes("'java'")) {
    logger.log('Migrating worksheets: adding Java questions');
    await pool.query(
      `ALTER TABLE ${table} MODIFY kind ENUM('select', 'change', 'java') NOT NULL DEFAULT 'select'
         COMMENT 'select: one SELECT is checked; change: students change tables; java: a Java program'`,
    );
  }
  if (!(await columnInfo(pool, database, 'worksheet_questions', 'output_match'))) {
    await pool.query(
      `ALTER TABLE ${table} ADD COLUMN output_match ENUM('exact', 'last-line') NULL
         COMMENT 'java: how outputs are compared' AFTER reference_summary`,
    );
  }
  if (!(await columnInfo(pool, database, 'worksheet_questions', 'test_inputs'))) {
    await pool.query(
      `ALTER TABLE ${table} ADD COLUMN test_inputs JSON NULL
         COMMENT 'java: the inputs the program is run on' AFTER output_match`,
    );
  }
  if (!(await columnInfo(pool, database, 'worksheet_questions', 'starter_code'))) {
    await pool.query(
      `ALTER TABLE ${table} ADD COLUMN starter_code TEXT NULL
         COMMENT 'java: what the student Java box starts with' AFTER test_inputs`,
    );
  }
  const practicalDb = await columnInfo(pool, database, 'worksheet_questions', 'practical_db');
  if (practicalDb && practicalDb.nullable === 'NO') {
    await pool.query(
      `ALTER TABLE ${table} MODIFY practical_db VARCHAR(64) NULL
         COMMENT 'prac_* database the answer runs in (or starts from); NULL: empty'`,
    );
  }
}

// Java and Python runs go into the same history as queries, marked by
// language.
async function migrateQueryLog(pool, database, logger) {
  const table = `${mysql.escapeId(database)}.query_log`;
  const definition = `ENUM('sql', 'java', 'python') NOT NULL DEFAULT 'sql'
         COMMENT 'java, python: sql_text holds a program'`;
  const language = await columnInfo(pool, database, 'query_log', 'language');
  if (!language) {
    logger.log('Migrating query history: adding Java and Python runs');
    await pool.query(`ALTER TABLE ${table} ADD COLUMN language ${definition} AFTER ran_at`);
  } else if (!String(language.type).includes("'python'")) {
    logger.log('Migrating query history: adding Python runs');
    await pool.query(`ALTER TABLE ${table} MODIFY language ${definition}`);
  }
}

// Runs after admin-schema.sql and progress-schema.sql have been applied.
export async function migrateAdminDatabase(pool, database, { logger = console } = {}) {
  await migrateStudents(pool, database, logger);
  await migrateSessions(pool, database, logger);
  await migrateQuestions(pool, database, logger);
  await migrateQueryLog(pool, database, logger);
}
