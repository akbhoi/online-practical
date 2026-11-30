-- Tables the gateway keeps in its own admin database (console_admin by
-- default). Students have no privileges on this database.
-- The gateway applies this file at startup; every statement is idempotent.

-- Classes (sections) students belong to. Practicals are started for a class.
CREATE TABLE IF NOT EXISTS classes (
  class_id   INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name       VARCHAR(50)  NOT NULL,
  created_at TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY class_name (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- student_id is the permanent internal key: it names the student's MySQL user
-- (stu_<id>) and databases (s_<id>), and never changes. The login name is
-- username, which the teacher can change. Installs made before classes
-- existed get the newer columns from migrations.js at startup.
CREATE TABLE IF NOT EXISTS students (
  student_id          VARCHAR(20)  NOT NULL PRIMARY KEY COMMENT 'Internal key, lower-cased; never changes',
  username            VARCHAR(20)  NOT NULL COMMENT 'Login name, lower-cased',
  roll                VARCHAR(20)  NOT NULL COMMENT 'Login name as the teacher typed it',
  name                VARCHAR(100) NULL COMMENT 'Asked once at first login when blank',
  class_id            INT UNSIGNED NULL,
  password_hash       VARCHAR(255) NOT NULL,
  credentials_version INT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Raised when the login changes; ends old sessions',
  created_at          TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at          TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  last_login_at       TIMESTAMP    NULL,
  last_reset_at       TIMESTAMP    NULL,
  UNIQUE KEY student_username (username),
  CONSTRAINT fk_student_class FOREIGN KEY (class_id) REFERENCES classes (class_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS settings (
  name       VARCHAR(64) NOT NULL PRIMARY KEY,
  value      JSON        NOT NULL,
  updated_at TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
