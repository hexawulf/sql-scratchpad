import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import type {
  SchemaColumn,
  SchemaForeignKey,
  SchemaIndex,
  SchemaTable,
  SchemaTree,
  SchemaView,
} from '@sql-scratchpad/shared';
import { ApiError } from './errors.js';

interface BaseTableRow extends RowDataPacket {
  TABLE_NAME: string;
}

interface ColumnRow extends RowDataPacket {
  TABLE_NAME: string;
  COLUMN_NAME: string;
  COLUMN_TYPE: string;
  IS_NULLABLE: string;
  COLUMN_KEY: string;
  COLUMN_DEFAULT: string | null;
  EXTRA: string;
}

interface StatRow extends RowDataPacket {
  TABLE_NAME: string;
  INDEX_NAME: string;
  COLUMN_NAME: string;
  NON_UNIQUE: number;
}

interface FkRow extends RowDataPacket {
  TABLE_NAME: string;
  CONSTRAINT_NAME: string;
  COLUMN_NAME: string;
  REFERENCED_TABLE_NAME: string;
  REFERENCED_COLUMN_NAME: string;
  DELETE_RULE: string;
  UPDATE_RULE: string;
}

interface TriggerRow extends RowDataPacket {
  EVENT_OBJECT_TABLE: string;
  TRIGGER_NAME: string;
}

interface ViewRow extends RowDataPacket {
  TABLE_NAME: string;
  VIEW_DEFINITION: string | null;
}

/** What information_schema knows; the route adds the session state. */
export type SchemaObjects = Omit<SchemaTree, 'txOpen'>;

function normalizeColumnKey(key: string): SchemaColumn['key'] {
  if (key === 'PRI' || key === 'UNI' || key === 'MUL') return key;
  return '';
}

const MAX_CONCURRENT_INTROSPECTIONS = 3;
const MAX_WAIT_MS = 2000;
/** About 10,000 columns. Reading a list takes many times its size in memory. */
const MAX_LIST_BYTES = 2 * 1024 * 1024;
const TABLES_PER_CHECK = 10;

export const schemaBusy = (): ApiError =>
  new ApiError(503, 'SCHEMA_BUSY', 'The server is busy reading table lists.', 2);

let activeIntrospections = 0;
const waiting: Array<() => void> = [];
const inFlight = new Map<string, Promise<SchemaObjects>>();

/** Resolves when one of the slots is free. Visitors are served in the order they came. */
async function takeSlot(): Promise<void> {
  if (activeIntrospections < MAX_CONCURRENT_INTROSPECTIONS) {
    activeIntrospections += 1;
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const next = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      waiting.splice(waiting.indexOf(next), 1);
      reject(schemaBusy());
    }, MAX_WAIT_MS);
    waiting.push(next);
  });
}

function releaseSlot(): void {
  const next = waiting.shift();
  if (next)
    next(); // takes over the slot
  else activeIntrospections -= 1;
}

/**
 * Empty tables take no storage, so only this limits how many names a visitor can make. It looks at a few
 * tables at a time: for 500,000 columns at once the database itself has not enough memory.
 */
async function checkListSize(conn: Pick<Pool, 'query'>, database: string): Promise<void> {
  let bytes = 0;
  const add = async (parts: string[], values: string[]): Promise<void> => {
    const [rows] = await conn.query<(RowDataPacket & { bytes: string | null })[]>(
      `SELECT SUM(n) AS bytes FROM (${parts.join(' UNION ALL ')}) AS parts`,
      values,
    );
    bytes += Number(rows[0]?.bytes ?? 0);
    if (bytes <= MAX_LIST_BYTES) return;
    const message = 'Your database has too many tables and columns to list them here.';
    throw new ApiError(422, 'SCHEMA_TOO_LARGE', message);
  };
  await add(
    [
      'SELECT SUM(80 + LENGTH(TABLE_NAME)) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?',
      'SELECT SUM(LENGTH(TRIGGER_NAME)) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ?',
      'SELECT SUM(LENGTH(VIEW_DEFINITION)) FROM information_schema.VIEWS WHERE TABLE_SCHEMA = ?',
    ],
    [database, database, database],
  );
  const [tables] = await conn.query<BaseTableRow[]>(
    'SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?',
    [database],
  );
  const perTable = [
    `SELECT SUM(100 + LENGTH(COLUMN_NAME) + LENGTH(COLUMN_TYPE) + IFNULL(LENGTH(COLUMN_DEFAULT), 0)) AS n
     FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
    `SELECT SUM(50 + LENGTH(INDEX_NAME) + LENGTH(COLUMN_NAME))
     FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
    `SELECT SUM(100 + LENGTH(CONSTRAINT_NAME) + 2 * LENGTH(COLUMN_NAME))
     FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
  ];
  for (let i = 0; i < tables.length; i += TABLES_PER_CHECK) {
    const some = tables.slice(i, i + TABLES_PER_CHECK);
    await add(
      some.flatMap(() => perTable),
      some.flatMap((table) => perTable.flatMap(() => [database, table.TABLE_NAME])),
    );
  }
}

async function runIntrospectionOnSingleConnection(
  adminPool: Pool,
  database: string,
): Promise<SchemaObjects> {
  const conn: PoolConnection | null =
    typeof adminPool.getConnection === 'function' ? await adminPool.getConnection() : null;
  const queryable = conn ?? adminPool;
  try {
    await checkListSize(queryable, database);
    const [tableRows] = await queryable.query<BaseTableRow[]>(
      `SELECT TABLE_NAME
       FROM information_schema.TABLES
       WHERE TABLE_SCHEMA = ? AND TABLE_TYPE IN ('BASE TABLE', 'SYSTEM VERSIONED')
       ORDER BY TABLE_NAME`,
      [database],
    );
    const [colRows] = await queryable.query<ColumnRow[]>(
      `SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY, COLUMN_DEFAULT, EXTRA
       FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = ?
       ORDER BY TABLE_NAME, ORDINAL_POSITION`,
      [database],
    );
    const [statRows] = await queryable.query<StatRow[]>(
      `SELECT TABLE_NAME, INDEX_NAME, COLUMN_NAME, NON_UNIQUE
       FROM information_schema.STATISTICS
       WHERE TABLE_SCHEMA = ?
       ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`,
      [database],
    );
    const [fkRows] = await queryable.query<FkRow[]>(
      `SELECT kcu.TABLE_NAME,
              kcu.CONSTRAINT_NAME,
              kcu.COLUMN_NAME,
              kcu.REFERENCED_TABLE_NAME,
              kcu.REFERENCED_COLUMN_NAME,
              rc.DELETE_RULE,
              rc.UPDATE_RULE
       FROM information_schema.KEY_COLUMN_USAGE kcu
       JOIN information_schema.REFERENTIAL_CONSTRAINTS rc
         ON rc.CONSTRAINT_SCHEMA = kcu.TABLE_SCHEMA
        AND rc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME
        AND rc.TABLE_NAME = kcu.TABLE_NAME
       WHERE kcu.TABLE_SCHEMA = ?
         AND kcu.REFERENCED_TABLE_NAME IS NOT NULL
       ORDER BY kcu.TABLE_NAME, kcu.CONSTRAINT_NAME, kcu.ORDINAL_POSITION`,
      [database],
    );
    const [trigRows] = await queryable.query<TriggerRow[]>(
      `SELECT EVENT_OBJECT_TABLE, TRIGGER_NAME
       FROM information_schema.TRIGGERS
       WHERE EVENT_OBJECT_SCHEMA = ?
       ORDER BY EVENT_OBJECT_TABLE, TRIGGER_NAME`,
      [database],
    );
    const [viewRows] = await queryable.query<ViewRow[]>(
      `SELECT TABLE_NAME, VIEW_DEFINITION
       FROM information_schema.VIEWS
       WHERE TABLE_SCHEMA = ?
       ORDER BY TABLE_NAME`,
      [database],
    );

    const tableMap = new Map<string, SchemaTable>();
    for (const t of tableRows) {
      tableMap.set(t.TABLE_NAME, {
        name: t.TABLE_NAME,
        columns: [],
        indexes: [],
        foreignKeys: [],
        triggers: [],
      });
    }

    for (const c of colRows) {
      const tbl = tableMap.get(c.TABLE_NAME);
      if (!tbl) continue;
      tbl.columns.push({
        name: c.COLUMN_NAME,
        type: c.COLUMN_TYPE,
        nullable: c.IS_NULLABLE === 'YES',
        key: normalizeColumnKey(c.COLUMN_KEY),
        default: c.COLUMN_DEFAULT,
        extra: c.EXTRA,
      });
    }

    const indexGroups = new Map<string, Map<string, SchemaIndex>>();
    for (const s of statRows) {
      if (!tableMap.has(s.TABLE_NAME)) continue;
      let byIdx = indexGroups.get(s.TABLE_NAME);
      if (!byIdx) {
        byIdx = new Map();
        indexGroups.set(s.TABLE_NAME, byIdx);
      }
      let idx = byIdx.get(s.INDEX_NAME);
      if (!idx) {
        idx = {
          name: s.INDEX_NAME,
          columns: [],
          unique: Number(s.NON_UNIQUE) === 0,
        };
        byIdx.set(s.INDEX_NAME, idx);
      }
      idx.columns.push(s.COLUMN_NAME);
    }
    for (const [tblName, byIdx] of indexGroups.entries()) {
      const tbl = tableMap.get(tblName);
      if (tbl) tbl.indexes.push(...byIdx.values());
    }

    const fkGroups = new Map<string, Map<string, SchemaForeignKey>>();
    for (const f of fkRows) {
      if (!tableMap.has(f.TABLE_NAME)) continue;
      let byFk = fkGroups.get(f.TABLE_NAME);
      if (!byFk) {
        byFk = new Map();
        fkGroups.set(f.TABLE_NAME, byFk);
      }
      let fk = byFk.get(f.CONSTRAINT_NAME);
      if (!fk) {
        fk = {
          name: f.CONSTRAINT_NAME,
          columns: [],
          refTable: f.REFERENCED_TABLE_NAME,
          refColumns: [],
          onDelete: f.DELETE_RULE,
          onUpdate: f.UPDATE_RULE,
        };
        byFk.set(f.CONSTRAINT_NAME, fk);
      }
      fk.columns.push(f.COLUMN_NAME);
      fk.refColumns.push(f.REFERENCED_COLUMN_NAME);
    }
    for (const [tblName, byFk] of fkGroups.entries()) {
      const tbl = tableMap.get(tblName);
      if (tbl) tbl.foreignKeys.push(...byFk.values());
    }

    for (const tr of trigRows) {
      const tbl = tableMap.get(tr.EVENT_OBJECT_TABLE);
      if (tbl) tbl.triggers.push(tr.TRIGGER_NAME);
    }

    const views: SchemaView[] = viewRows.map((v) => ({
      name: v.TABLE_NAME,
      ...(v.VIEW_DEFINITION ? { definition: v.VIEW_DEFINITION } : {}),
    }));

    return {
      database,
      engine: 'mariadb',
      tables: [...tableMap.values()],
      views,
    };
  } catch (err) {
    // The list needs more than --max-session-mem-used.
    if ((err as { errno?: number }).errno !== 1290) throw err;
    const message = 'Your database needs too much memory to list its tables here.';
    throw new ApiError(422, 'SCHEMA_TOO_LARGE', message);
  } finally {
    conn?.release();
  }
}

/** Requests for the same database share one read, but not across a reset (`version`). */
export function introspectWorkspaceSchema(
  adminPool: Pool,
  database: string,
  version = 0,
): Promise<SchemaObjects> {
  const key = `${database}:${version}`;
  const existing = inFlight.get(key);
  if (existing) return existing;

  const read = async (): Promise<SchemaObjects> => {
    await takeSlot();
    try {
      return await runIntrospectionOnSingleConnection(adminPool, database);
    } finally {
      releaseSlot();
    }
  };
  const promise = read().finally(() => inFlight.delete(key));
  inFlight.set(key, promise);
  return promise;
}
