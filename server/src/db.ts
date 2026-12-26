import mysql, { type Pool } from 'mysql2/promise';
import type { AppConfig } from './config.js';

// mysql2 keeps a compiled reader for every shape of a result, 15,000 by default. One for 4,000
// columns has 250 KB, and a visitor can make as many shapes as they like.
mysql.setMaxParserCache(50);

export function createAdminPool(config: AppConfig): Pool {
  return mysql.createPool({
    host: config.DB_HOST,
    port: config.DB_PORT,
    user: config.DB_ADMIN_USER,
    password: config.SQLSCRATCHPAD_ADMIN_PASSWORD,
    connectionLimit: 10,
    waitForConnections: true,
    queueLimit: 50,
    connectTimeout: 5_000,
    charset: 'utf8mb4',
    multipleStatements: false,
    enableKeepAlive: true,
    keepAliveInitialDelay: 10_000,
  });
}

export async function checkDbHealth(pool: Pool): Promise<boolean> {
  try {
    await pool.query({ sql: 'SELECT 1', timeout: 3_000 });
    return true;
  } catch {
    return false;
  }
}
