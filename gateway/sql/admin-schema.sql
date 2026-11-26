-- Tables the gateway keeps in its own admin database (console_admin by
-- default). Students have no privileges on this database.
-- The gateway applies this file at startup; every statement is idempotent.

CREATE TABLE IF NOT EXISTS students (
  student_id    VARCHAR(20)  NOT NULL PRIMARY KEY COMMENT 'Roll number, lower-cased',
  roll          VARCHAR(20)  NOT NULL COMMENT 'Roll number as the teacher typed it',
  name          VARCHAR(100) NULL,
  password_hash VARCHAR(255) NOT NULL,
  created_at    TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at    TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  last_login_at TIMESTAMP    NULL,
  last_reset_at TIMESTAMP    NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS settings (
  name       VARCHAR(64) NOT NULL PRIMARY KEY,
  value      JSON        NOT NULL,
  updated_at TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
