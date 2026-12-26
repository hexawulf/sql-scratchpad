import type { EventEmitter } from 'node:events';
import mysql, { type Pool } from 'mysql2/promise';
import type { AppConfig } from './config.js';

/**
 * For connections that run the SQL of a visitor. mysql2 compiles a reader for every shape of a result
 * and keeps it. One for 4,000 columns has 250 KB, and a visitor can make as many shapes as they like.
 * A limit on its cache does not help, because shapes with the same hash share one place.
 * A row above `maxAllowedPacket` ends the connection when its length arrives, before the row is read.
 */
export const VISITOR_CONNECTION = { disableEval: true, maxAllowedPacket: 5 * 1024 * 1024 } as const;

export const isRowTooLarge = (err: unknown): boolean =>
  (err as { code?: string }).code === 'ER_NET_PACKET_TOO_LARGE' &&
  (err as { fatal?: boolean }).fatal === true;

/** One CALL can return hundreds of results. mysql2 keeps the columns of all of them until the end. */
export function dropFinishedColumns(query: EventEmitter): void {
  let last: unknown[] | undefined;
  query.on('fields', (fields: unknown[] | undefined) => {
    if (last) last.length = 0;
    last = fields;
  });
}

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
