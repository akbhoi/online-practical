-- Progress tracking tables in the gateway's admin database (console_admin by
-- default): worksheets, practical sessions, students' worksheet answers and
-- the query history. Students have no privileges on this database.
-- The gateway applies this file at startup after admin-schema.sql; every
-- statement is idempotent.
--
-- Size: a 90 minute practical with 40 students running about 150 queries each
-- adds roughly 6,000 history rows, about 2-3 MB with indexes. Old history is
-- purged automatically after the retention period set on the teacher page.

CREATE TABLE IF NOT EXISTS worksheets (
  worksheet_id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  title        VARCHAR(200) NOT NULL,
  created_at   TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at   TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS worksheet_questions (
  question_id       INT UNSIGNED      NOT NULL AUTO_INCREMENT PRIMARY KEY,
  worksheet_id      INT UNSIGNED      NOT NULL,
  position          SMALLINT UNSIGNED NOT NULL COMMENT 'Question number, from 1',
  kind              ENUM('select', 'change', 'java') NOT NULL DEFAULT 'select'
                    COMMENT 'select: one SELECT is checked; change: students change tables; java: a Java program',
  prompt            VARCHAR(1000)     NOT NULL,
  practical_db      VARCHAR(64)       NULL COMMENT 'prac_* database the answer runs in (or starts from); NULL: empty',
  reference_sql     TEXT              NOT NULL COMMENT 'The answer: SQL, or for java the teacher program',
  order_matters     BOOLEAN           NOT NULL DEFAULT FALSE,
  reference_summary JSON              NULL COMMENT 'Shape and hashes of the reference result; java: expected outputs',
  output_match      ENUM('exact', 'last-line') NULL COMMENT 'java: how outputs are compared',
  test_inputs       JSON              NULL COMMENT 'java: the inputs the program is run on',
  starter_code      TEXT              NULL COMMENT 'java: what the student Java box starts with',
  KEY worksheet_position (worksheet_id, position),
  CONSTRAINT fk_question_worksheet FOREIGN KEY (worksheet_id)
    REFERENCES worksheets (worksheet_id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS practical_sessions (
  session_id   INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  title        VARCHAR(200) NOT NULL,
  worksheet_id INT UNSIGNED NULL,
  -- The class the practical is for; NULL means every student. No foreign
  -- key: deleting a class later keeps its past practicals, under class_name.
  class_id     INT UNSIGNED NULL,
  class_name   VARCHAR(50)  NULL COMMENT 'Name of the class when the practical started',
  started_at   TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ended_at     TIMESTAMP    NULL,
  paused_at    TIMESTAMP    NULL COMMENT 'Set while the teacher has paused the practical',
  running      TINYINT      AS (IF(ended_at IS NULL, 1, NULL)) STORED,
  -- The class (0 for every student) while the session runs, NULL after it
  -- ends: the unique key allows one running practical per class.
  running_class INT UNSIGNED AS (IF(ended_at IS NULL, COALESCE(class_id, 0), NULL)) STORED,
  KEY session_running (running),
  UNIQUE KEY one_running_per_class (running_class),
  CONSTRAINT fk_session_worksheet FOREIGN KEY (worksheet_id)
    REFERENCES worksheets (worksheet_id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS worksheet_answers (
  session_id   INT UNSIGNED      NOT NULL,
  question_id  INT UNSIGNED      NOT NULL,
  student_id   VARCHAR(20)       NOT NULL,
  sql_text     VARCHAR(4000)     NOT NULL COMMENT 'Latest answer the student submitted',
  status       ENUM('correct', 'wrong', 'error') NOT NULL,
  reason       VARCHAR(255)      NULL COMMENT 'Why it is wrong, for the teacher only',
  attempts     SMALLINT UNSIGNED NOT NULL DEFAULT 1,
  submitted_at TIMESTAMP         NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (session_id, question_id, student_id),
  KEY answer_student (student_id),
  KEY answer_question (question_id),
  CONSTRAINT fk_answer_session FOREIGN KEY (session_id)
    REFERENCES practical_sessions (session_id) ON DELETE CASCADE,
  CONSTRAINT fk_answer_question FOREIGN KEY (question_id)
    REFERENCES worksheet_questions (question_id) ON DELETE CASCADE,
  CONSTRAINT fk_answer_student FOREIGN KEY (student_id)
    REFERENCES students (student_id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS query_log (
  log_id        BIGINT UNSIGNED   NOT NULL AUTO_INCREMENT PRIMARY KEY,
  student_id    VARCHAR(20)       NOT NULL,
  session_id    INT UNSIGNED      NULL COMMENT 'Practical running at the time, if any',
  question_id   INT UNSIGNED      NULL COMMENT 'Set when the query was a worksheet answer',
  ran_at        TIMESTAMP(3)      NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  language      ENUM('sql', 'java', 'python') NOT NULL DEFAULT 'sql' COMMENT 'java, python: sql_text holds a program',
  database_name VARCHAR(64)       NULL,
  sql_text      VARCHAR(2000)     NOT NULL COMMENT 'Cut to 2000 characters',
  statements    SMALLINT UNSIGNED NOT NULL,
  outcome       ENUM('ok', 'error') NOT NULL,
  error_message VARCHAR(255)      NULL,
  KEY log_student_time (student_id, ran_at),
  KEY log_session_student (session_id, student_id),
  KEY log_time (ran_at),
  CONSTRAINT fk_log_student FOREIGN KEY (student_id)
    REFERENCES students (student_id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
