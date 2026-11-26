import { readFile } from 'node:fs/promises';
import mysql from 'mysql2/promise';

const SCHEMA_FILE = new URL('../sql/admin-schema.sql', import.meta.url);
const SEED_FILE = new URL('../sql/seed.sql', import.meta.url);

// Pool of connections as the gateway's own MySQL account. It creates student
// users and databases, reads the admin tables, and kills runaway queries.
export function createAdminPool(mysqlConfig) {
  return mysql.createPool({
    socketPath: mysqlConfig.socketPath,
    user: mysqlConfig.adminUser,
    password: mysqlConfig.adminPassword,
    connectionLimit: 6,
    waitForConnections: true,
    queueLimit: 100,
    multipleStatements: false,
    charset: 'utf8mb4',
    dateStrings: true,
  });
}

// One short-lived connection that may run several statements at once. It is
// used only for the trusted schema and seed files that ship with the gateway.
export async function withScriptConnection(mysqlConfig, database, fn) {
  const connection = await mysql.createConnection({
    socketPath: mysqlConfig.socketPath,
    user: mysqlConfig.adminUser,
    password: mysqlConfig.adminPassword,
    database,
    multipleStatements: true,
    charset: 'utf8mb4',
  });
  try {
    return await fn(connection);
  } finally {
    await connection.end();
  }
}

export async function ensureAdminSchema(mysqlConfig) {
  const schemaSql = await readFile(SCHEMA_FILE, 'utf8');
  const bootstrap = await mysql.createConnection({
    socketPath: mysqlConfig.socketPath,
    user: mysqlConfig.adminUser,
    password: mysqlConfig.adminPassword,
    charset: 'utf8mb4',
  });
  try {
    await bootstrap.query(
      `CREATE DATABASE IF NOT EXISTS ${mysql.escapeId(mysqlConfig.adminDatabase)} DEFAULT CHARACTER SET utf8mb4`,
    );
  } finally {
    await bootstrap.end();
  }
  await withScriptConnection(mysqlConfig, mysqlConfig.adminDatabase, (c) => c.query(schemaSql));
}

let seedSqlPromise;
export function loadSeedSql() {
  seedSqlPromise ??= readFile(SEED_FILE, 'utf8');
  return seedSqlPromise;
}
