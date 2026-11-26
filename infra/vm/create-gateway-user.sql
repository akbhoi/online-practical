-- Creates the MySQL account the query gateway uses. Run as root:
--   mysql --init-command="SET @gateway_password='...'" < create-gateway-user.sql
-- provision.sh does this with a generated password.
--
-- The account can manage only student databases (names starting with s_), the
-- teacher's practical databases (names starting with prac_) and its own admin
-- database. GRANT OPTION lets it give students read access to practical
-- databases and the console_teacher account write access to them. It cannot read the mysql system schema or any other
-- database. CONNECTION_ADMIN and PROCESS let it find and stop a student's
-- runaway query.

SET @create_user = CONCAT(
  'CREATE USER IF NOT EXISTS ''console_gateway''@''localhost'' IDENTIFIED BY ', QUOTE(@gateway_password));
PREPARE stmt FROM @create_user;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @alter_user = CONCAT(
  'ALTER USER ''console_gateway''@''localhost'' IDENTIFIED BY ', QUOTE(@gateway_password));
PREPARE stmt FROM @alter_user;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- The server-wide max_user_connections (3, meant for students) would also
-- apply to this account; give it its own, larger limit for its pool.
ALTER USER 'console_gateway'@'localhost' WITH MAX_USER_CONNECTIONS 20;

GRANT ALL PRIVILEGES ON `s\_%`.* TO 'console_gateway'@'localhost' WITH GRANT OPTION;
GRANT ALL PRIVILEGES ON `prac\_%`.* TO 'console_gateway'@'localhost' WITH GRANT OPTION;
GRANT ALL PRIVILEGES ON `console\_admin`.* TO 'console_gateway'@'localhost';
GRANT CREATE USER, PROCESS, CONNECTION_ADMIN ON *.* TO 'console_gateway'@'localhost';
