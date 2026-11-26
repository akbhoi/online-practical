// Reads and validates the gateway's configuration from environment variables.
// Every required value is checked at startup so a misconfigured VM fails fast
// instead of failing on the first student query.

const MIN_SECRET_LENGTH = 32;

function required(env, name) {
  const value = env[name];
  if (value === undefined || value.trim() === '') {
    throw new Error(`Missing required environment variable ${name}`);
  }
  return value.trim();
}

function secret(env, name) {
  const value = required(env, name);
  if (value.length < MIN_SECRET_LENGTH) {
    throw new Error(`${name} must be at least ${MIN_SECRET_LENGTH} characters long`);
  }
  return value;
}

function integer(env, name, fallback, { min, max }) {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`${name} must be a whole number, got "${raw}"`);
  }
  const value = Number(raw.trim());
  if (value < min || value > max) {
    throw new Error(`${name} must be between ${min} and ${max}, got ${value}`);
  }
  return value;
}

export function loadConfig(env = process.env) {
  const teacherPasswordHash = required(env, 'TEACHER_PASSWORD_HASH');
  if (!teacherPasswordHash.startsWith('scrypt$')) {
    throw new Error('TEACHER_PASSWORD_HASH must be generated with "npm run hash-password"');
  }

  const socketPath = env.MYSQL_SOCKET?.trim() || '/var/run/mysqld/mysqld.sock';

  return Object.freeze({
    listenHost: env.GATEWAY_LISTEN_HOST?.trim() || '127.0.0.1',
    listenPort: integer(env, 'GATEWAY_PORT', 8080, { min: 1, max: 65535 }),
    sharedSecret: secret(env, 'GATEWAY_SHARED_SECRET'),
    studentDbPasswordKey: secret(env, 'STUDENT_DB_PASSWORD_KEY'),
    teacherPasswordHash,
    // File touched on console activity, read by the VM's idle power-off.
    activityFile: env.ACTIVITY_FILE?.trim() || null,
    mysql: Object.freeze({
      socketPath,
      adminUser: required(env, 'MYSQL_ADMIN_USER'),
      adminPassword: required(env, 'MYSQL_ADMIN_PASSWORD'),
      adminDatabase: env.MYSQL_ADMIN_DATABASE?.trim() || 'console_admin',
    }),
    limits: Object.freeze({
      queryTimeoutMs: integer(env, 'QUERY_TIMEOUT_MS', 10000, { min: 1000, max: 120000 }),
      maxRows: integer(env, 'MAX_ROWS', 500, { min: 10, max: 10000 }),
      maxSqlLength: integer(env, 'MAX_SQL_LENGTH', 20000, { min: 100, max: 200000 }),
      maxStatements: integer(env, 'MAX_STATEMENTS', 25, { min: 1, max: 200 }),
      dbQuotaBytes: integer(env, 'DB_QUOTA_MB', 20, { min: 1, max: 10240 }) * 1024 * 1024,
      idleConnectionMs: integer(env, 'IDLE_CONNECTION_MS', 600000, { min: 10000, max: 86400000 }),
      queriesPerMinute: integer(env, 'QUERIES_PER_MINUTE', 60, { min: 1, max: 10000 }),
      maxStudents: integer(env, 'MAX_STUDENTS', 200, { min: 1, max: 5000 }),
    }),
  });
}
