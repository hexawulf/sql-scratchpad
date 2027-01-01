import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import type { FastifyBaseLogger } from 'fastify';
import type mysqlCore from 'mysql2';
import mysql, { type Connection, type Pool, type RowDataPacket } from 'mysql2/promise';
import type { AppConfig } from './config.js';
import { isRowTooLarge, VISITOR_CONNECTION } from './db.js';
import { ApiError } from './errors.js';
import { onRawConnectionFailure } from './exec-engine.js';
import type { IpHasher } from './logger.js';
import { escapeIdent, type WorkspaceEntry, type WorkspaceManager } from './workspace-manager.js';

const MAX_CONCURRENT_EXPORTS = 2;
const RETRY_AFTER_SEC = 5;
/** One INSERT stays far below max_allowed_packet (4 MB). */
const INSERT_MAX_ROWS = 1000;
const INSERT_MAX_BYTES = 512 * 1024;
/** SQL text that one SELECT may add to memory before it is sent. */
const BATCH_BYTES = 512 * 1024;
const BATCH_MAX_ROWS = 50_000;
const FIRST_BATCH_ROWS = 16;
const ER_VIEW_INVALID = 1356;
const ER_STATEMENT_TIMEOUT = 1969;
const ER_TOO_MANY_USER_CONNECTIONS = 1203;
const ER_USER_LIMIT_REACHED = 1226;

/** The last line of a complete file. The client keeps nothing that does not end with it. */
const EXPORT_END = '-- Export complete';

/** Keeps a 0 in an AUTO_INCREMENT column, and accepts zero dates. */
const DATA_MODE = 'NO_AUTO_VALUE_ON_ZERO';

const HEADER = `-- SQL Scratchpad export (MariaDB)
-- Tables with their current rows, sequences, functions, procedures, views and triggers.

SET @sqlsp_client = @@character_set_client, @sqlsp_results = @@character_set_results, @sqlsp_collation = @@collation_connection, @sqlsp_mode = @@sql_mode, @sqlsp_zone = @@time_zone, @sqlsp_fk = @@foreign_key_checks, @sqlsp_unique = @@unique_checks, @sqlsp_check = @@check_constraint_checks;
SET NAMES utf8mb4;
SET time_zone = '+00:00', foreign_key_checks = 0, unique_checks = 0, check_constraint_checks = 0;
SET sql_mode = '${DATA_MODE}';
`;
const FOOTER = `
SET character_set_client = @sqlsp_client, character_set_results = @sqlsp_results, collation_connection = @sqlsp_collation;
SET sql_mode = @sqlsp_mode, time_zone = @sqlsp_zone, foreign_key_checks = @sqlsp_fk, unique_checks = @sqlsp_unique, check_constraint_checks = @sqlsp_check;
${EXPORT_END}
`;

const NUMERIC_TYPES = new Set(
  'tinyint smallint mediumint int bigint decimal double year'.split(' '),
);
const BINARY_TYPES = new Set(
  (
    'binary varbinary tinyblob blob mediumblob longblob bit ' +
    'geometry point linestring polygon multipoint multilinestring multipolygon geometrycollection'
  ).split(' '),
);

interface TableRow extends RowDataPacket {
  name: string;
  type: string;
}
interface ColumnRow extends RowDataPacket {
  name: string;
  type: string;
}
interface RoutineRow extends RowDataPacket {
  name: string;
  type: 'FUNCTION' | 'PROCEDURE' | 'PACKAGE' | 'PACKAGE BODY';
}
type Literal = (raw: Buffer) => string;

const NEEDS_ESCAPE_RE = /[\0\n\r\x1a'\\]/; // eslint-disable-line no-control-regex
const ESCAPE_RE = /[\0\n\r\x1a'\\]/g; // eslint-disable-line no-control-regex
const ESCAPES: Record<string, string> = {
  '\0': '\\0',
  '\n': '\\n',
  '\r': '\\r',
  '\x1a': '\\Z',
  "'": "\\'",
  '\\': '\\\\',
};

function textLiteral(raw: Buffer): string {
  const s = raw.toString('utf8');
  return NEEDS_ESCAPE_RE.test(s) ? `'${s.replace(ESCAPE_RE, (c) => ESCAPES[c]!)}'` : `'${s}'`;
}
const numberLiteral: Literal = (raw) => raw.toString('latin1');
const binaryLiteral: Literal = (raw) => (raw.length === 0 ? "''" : `0x${raw.toString('hex')}`);

function literalFor(type: string): Literal {
  // FLOAT is read as DOUBLE (see tableRows), so it is a number too.
  if (NUMERIC_TYPES.has(type) || type === 'float') return numberLiteral;
  return BINARY_TYPES.has(type) ? binaryLiteral : textLiteral;
}

/** The first DEFINER belongs to the workspace user, who does not exist anywhere else. */
function withoutDefiner(ddl: string): string {
  const user = '(?:`(?:[^`]|``)*`|"(?:[^"]|"")*")'; // double quotes in the mode ANSI_QUOTES
  return ddl
    .replace(new RegExp(`^(CREATE\\s+(?:\\w+=\\w+\\s+)*)DEFINER=${user}@${user}\\s+`, 'i'), '$1')
    .replace(/^(CREATE\s+(?:\w+=\w+\s+)*)SQL SECURITY DEFINER\s+/i, '$1');
}

/** Bodies of triggers and routines are free text: use a delimiter that does not occur in it. */
function delimited(ddl: string): string {
  let delimiter = '$$';
  // From the text and not random, so that the same data gives the same file.
  for (let i = 0; ddl.includes(delimiter); i += 1) {
    const hash = createHash('sha256').update(`${i} ${ddl}`).digest('hex');
    delimiter = `$${hash.slice(0, 10)}$`;
  }
  return `DELIMITER ${delimiter}\n${ddl}\n${delimiter}\nDELIMITER ;\n`;
}

class ExportStopped extends Error {}

/**
 * Writes one workspace as a .sql file that loads here and in the mariadb client.
 *
 * It runs as the workspace's own user on a connection of its own, in a read-only snapshot.
 * MAX_STATEMENT_TIME (5 s) also counts the time a SELECT waits for a slow reader, so no SELECT
 * is ever left open while the visitor downloads: each one fills at most BATCH_BYTES of memory,
 * and the next one starts when that was sent. USE INDEX () reads in table order, which stays
 * the same inside the snapshot, so a position is enough to continue, with or without a key.
 */
export class ExportEngine {
  private active = 0;
  private readonly activeClients = new Set<string>();

  constructor(
    private readonly wm: WorkspaceManager,
    private readonly adminPool: Pool,
    private readonly config: AppConfig,
    private readonly logger: FastifyBaseLogger,
    private readonly ipHasher: IpHasher,
  ) {}

  /** `client`: who asks, if one visitor may only have one export at a time. */
  async start(
    wsId: string,
    client?: string,
  ): Promise<{ file: Readable; cancel: () => Promise<void> }> {
    const ws = this.wm.getWorkspace(wsId);
    if (ws.teardownActive) {
      throw new ApiError(409, 'WORKSPACE_BUSY', 'Workspace is currently resetting', 1);
    }
    if (ws.activeExport || (client && this.activeClients.has(client))) {
      const message = 'Another export of yours is still running.';
      throw new ApiError(429, 'EXPORT_CONCURRENCY_LIMIT', message, RETRY_AFTER_SEC);
    }
    if (this.active >= MAX_CONCURRENT_EXPORTS) {
      const message = 'Server is busy with other exports. Please retry in a few seconds.';
      throw new ApiError(503, 'EXPORT_BUSY', message, RETRY_AFTER_SEC);
    }

    const stop = new AbortController();
    const stats = { tables: 0, rows: 0, bytes: 0, complete: false };
    const startedAt = Date.now();
    let conn: Connection | undefined;
    /** After a restart of the database, the thread id can belong to anybody. */
    let lost = false;
    let finished: Promise<void> | undefined;
    const finish = (): Promise<void> => {
      finished ??= (async () => {
        clearTimeout(timer);
        stop.abort(new ExportStopped('the export was cancelled'));
        if (conn) {
          // A statement may still be running, and the workspace may be waiting to be dropped.
          if (!lost) {
            await this.adminPool.query(`KILL CONNECTION ${conn.threadId}`).catch(() => {});
          }
          conn.destroy();
        }
        this.active -= 1;
        if (client) this.activeClients.delete(client);
        ws.activeExport = null;
        this.logger.info(
          {
            event: 'workspace.export',
            wsIdHash: this.ipHasher.tokenHash(wsId),
            durationMs: Date.now() - startedAt,
            ...stats,
          },
          'Export ended',
        );
      })();
      return finished;
    };
    const timer = setTimeout(() => {
      const seconds = Math.round(this.config.EXPORT_TIMEOUT_MS / 1000);
      stop.abort(new ExportStopped(`it took longer than ${seconds} seconds`));
    }, this.config.EXPORT_TIMEOUT_MS);

    this.active += 1;
    if (client) this.activeClients.add(client);
    ws.activeExport = { cancel: finish };
    try {
      conn = await mysql.createConnection({
        host: this.config.DB_HOST,
        port: this.config.DB_PORT,
        user: ws.dbUser,
        password: ws.password,
        database: ws.database,
        charset: 'utf8mb4',
        multipleStatements: false,
        ...VISITOR_CONNECTION,
      });
      // Without a listener, a lost connection between two statements would end the process.
      conn.on('error', () => (lost = true));
      conn.on('end', () => (lost = true));
      const isolation = 'SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ';
      await conn.query(isolation);
      await conn.query("SET time_zone = '+00:00', sql_mode = '', max_statement_time = 5");
      await conn.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
      stop.signal.throwIfAborted();
    } catch (err) {
      await finish();
      conn?.destroy(); // cancelled while it was being opened
      const errno = (err as { errno?: number }).errno;
      if (errno === ER_TOO_MANY_USER_CONNECTIONS || errno === ER_USER_LIMIT_REACHED) {
        const message = 'The previous export is still ending. Please retry in a few seconds.';
        throw new ApiError(503, 'EXPORT_BUSY', message, RETRY_AFTER_SEC);
      }
      if (err instanceof ExportStopped) {
        throw new ApiError(409, 'WORKSPACE_BUSY', 'Workspace is currently resetting', 1);
      }
      throw err;
    }

    const dump = new WorkspaceDump(conn, ws, stop.signal, stats, finish);
    const stream = Readable.from(dump.parts(), { objectMode: false, highWaterMark: 64 * 1024 });
    stream.once('close', () => void finish());
    // A visitor who has stopped reading would keep a stopped export open for ever.
    const closeUnread = (): void => {
      if (!stats.complete) setTimeout(() => stream.destroy(), 2000).unref();
    };
    stop.signal.addEventListener('abort', closeUnread, { once: true });
    return { file: stream, cancel: finish };
  }
}

class WorkspaceDump {
  private mode = DATA_MODE;

  constructor(
    private readonly conn: Connection,
    private readonly ws: WorkspaceEntry,
    private readonly signal: AbortSignal,
    private readonly stats: { tables: number; rows: number; bytes: number; complete: boolean },
    private readonly finish: () => Promise<void>,
  ) {}

  async *parts(): AsyncGenerator<Buffer> {
    let end = FOOTER;
    try {
      for await (const part of this.statements()) {
        const chunk = Buffer.from(part, 'utf8');
        this.stats.bytes += chunk.length;
        yield chunk;
        this.signal.throwIfAborted();
      }
      this.stats.complete = true;
    } catch (err) {
      // The status line is long gone, so the file itself has to say that it is not complete.
      let reason = 'the database changed or did not answer';
      if (err instanceof ExportStopped) reason = err.message;
      else if (isRowTooLarge(err)) reason = 'a row is larger than 5 MB';
      else if ((err as { errno?: number }).errno === ER_STATEMENT_TIMEOUT) {
        reason = 'a table is locked, or reading it took longer than 5 seconds';
      }
      end = `\n-- Export failed: ${reason}\n`;
    }
    // Before the last line, so a visitor who has the whole file can start the next export.
    await this.finish();
    yield Buffer.from(end);
  }

  private async *statements(): AsyncGenerator<string> {
    yield HEADER;
    const objects = await this.query<TableRow>(
      `SELECT TABLE_NAME AS name, TABLE_TYPE AS type FROM information_schema.TABLES
       WHERE TABLE_SCHEMA = DATABASE() ORDER BY BINARY TABLE_NAME`,
    );
    const named = (...types: string[]): string[] =>
      objects.filter((o) => types.includes(o.type)).map((o) => o.name);

    for (const name of named('SEQUENCE')) yield await this.sequence(name);
    // The data can refer to later tables, because foreign_key_checks is off.
    for (const name of named('BASE TABLE', 'SYSTEM VERSIONED')) {
      await this.query('SAVEPOINT one_table');
      yield `\n${this.withoutWorkspace(await this.showCreate('TABLE', name))};\n`;
      yield* this.tableRows(name);
      // Lets go of the table, so ALTER TABLE does not have to wait for the whole download.
      await this.query('ROLLBACK TO SAVEPOINT one_table');
      this.stats.tables += 1;
    }
    yield* this.routines(); // before the views, which can call functions
    yield* this.views(named('VIEW'));
    yield* this.triggers(); // after the data, or they would fire
  }

  private async sequence(name: string): Promise<string> {
    const ddl = this.withoutWorkspace(await this.showCreate('SEQUENCE', name));
    const id = escapeIdent(name);
    const [state] = await this.query<RowDataPacket & { next: string }>(
      `SELECT CAST(next_not_cached_value AS CHAR) AS next FROM ${id}`,
    );
    return `\n${ddl};\nDO SETVAL(${id}, ${state!.next}, 0);\n`;
  }

  private async *tableRows(name: string): AsyncGenerator<string> {
    const columns = await this.query<ColumnRow>(
      `SELECT COLUMN_NAME AS name, DATA_TYPE AS type FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND IS_GENERATED = 'NEVER'
         AND COALESCE(GENERATION_EXPRESSION, '') = ''
       ORDER BY ORDINAL_POSITION`,
      [name],
    );
    const literals = columns.map((c) => literalFor(c.type));
    // As text, a FLOAT is rounded to 6 digits. As DOUBLE it comes back as the same FLOAT.
    const selected = columns.map((c) =>
      c.type === 'float' ? `CAST(${escapeIdent(c.name)} AS DOUBLE)` : escapeIdent(c.name),
    );
    const names = columns.map((c) => escapeIdent(c.name)).join(', ');
    if (columns.length === 0) {
      // Every column is generated. Each row is still there: INSERT INTO t () VALUES (), ()
      selected.push('1');
      literals.push(() => '');
    }
    const insert = `INSERT INTO ${escapeIdent(name)} (${names}) VALUES\n`;
    const select = `SELECT ${selected.join(', ')} FROM ${escapeIdent(name)} USE INDEX ()`;

    let limit = FIRST_BATCH_ROWS; // until the size of a row is known
    for (let offset = 0; ;) {
      const batch = await this.batch(`${select} LIMIT ${limit} OFFSET ${offset}`, literals);
      yield insertStatements(insert, batch.rows);
      offset += batch.rows.length;
      this.stats.rows += batch.rows.length;
      if (batch.received < limit && batch.rows.length === batch.received) return;
      const average = Math.max(1, batch.bytes / batch.rows.length);
      limit = Math.min(BATCH_MAX_ROWS, Math.max(1, Math.floor(BATCH_BYTES / average)));
    }
  }

  /** Reads one SELECT to its end. Rows beyond BATCH_BYTES are dropped and read again later. */
  private batch(
    sql: string,
    literals: Literal[],
  ): Promise<{ rows: string[]; bytes: number; received: number }> {
    return this.untilStopped(
      new Promise((resolve, reject) => {
        const out = { rows: [] as string[], bytes: 0, received: 0 };
        const raw = (this.conn as unknown as { connection: mysqlCore.Connection }).connection;
        const query = raw.query({ sql, rowsAsArray: true, typeCast: (field) => field.buffer() });
        query.on('result', (row) => {
          out.received += 1;
          if (out.bytes >= BATCH_BYTES) return;
          const values = row as unknown as (Buffer | null)[];
          const text = `(${values.map((v, i) => (v === null ? 'NULL' : literals[i]!(v))).join(', ')})`;
          out.rows.push(text);
          out.bytes += text.length;
        });
        const detach = onRawConnectionFailure(raw, reject);
        query.on('error', (err) => {
          detach();
          reject(err);
        });
        query.on('end', () => {
          detach();
          resolve(out);
        });
      }),
    );
  }

  private async *routines(): AsyncGenerator<string> {
    const routines = await this.query<RoutineRow>(
      `SELECT ROUTINE_NAME AS name, ROUTINE_TYPE AS type FROM information_schema.ROUTINES
       WHERE ROUTINE_SCHEMA = DATABASE() ORDER BY ROUTINE_TYPE, BINARY ROUTINE_NAME`,
    );
    for (const { type, name } of routines) yield await this.program(type, name);
  }

  private async *triggers(): AsyncGenerator<string> {
    const triggers = await this.query<RowDataPacket & { name: string }>(
      `SELECT TRIGGER_NAME AS name FROM information_schema.TRIGGERS
       WHERE TRIGGER_SCHEMA = DATABASE()
       ORDER BY BINARY EVENT_OBJECT_TABLE, ACTION_TIMING, EVENT_MANIPULATION, ACTION_ORDER`,
    );
    for (const { name } of triggers) yield await this.program('TRIGGER', name);
  }

  /** A routine or trigger keeps the sql_mode it was written with. */
  private async program(type: string, name: string): Promise<string> {
    const [row] = await this.query(`SHOW CREATE ${type} ${escapeIdent(name)}`);
    const ddl = Object.entries(row!).find(([key]) => /^(Create |SQL Original)/i.test(key))?.[1];
    if (typeof ddl !== 'string') throw new Error('No definition');
    const own = new RegExp(`[\`"]?\\b${this.ws.database}\\b[\`"]?\\s*\\.\\s*`, 'g');
    return this.useMode(String(row!.sql_mode)) + delimited(withoutDefiner(ddl).replace(own, ''));
  }

  private useMode(mode: string): string {
    if (mode === this.mode) return '\n';
    this.mode = mode;
    return `\nSET sql_mode = '${mode}';\n`;
  }

  /** A view comes after the views it reads. A broken one cannot be created anywhere. */
  private async *views(names: string[]): AsyncGenerator<string> {
    const ddl = new Map<string, string>();
    let broken = 0;
    yield this.useMode(DATA_MODE);
    for (const name of names) {
      try {
        await this.query(`SELECT 1 FROM ${escapeIdent(name)} LIMIT 0`);
        ddl.set(name, await this.showCreate('VIEW', name));
      } catch (err) {
        if ((err as { errno?: number }).errno !== ER_VIEW_INVALID) throw err;
        broken += 1;
      }
    }
    if (broken > 0) {
      yield `\n-- ${broken} view(s) left out: they read a table or column that does not exist.\n`;
    }
    // The server stores a view with every table it reads as `database`.`table`.
    const reads = await this.query<RowDataPacket & { name: string; body: string }>(
      `SELECT TABLE_NAME AS name, VIEW_DEFINITION AS body FROM information_schema.VIEWS
       WHERE TABLE_SCHEMA = DATABASE()`,
    );
    const bodies = new Map(reads.map(({ name, body }) => [name, body]));
    const database = escapeIdent(this.ws.database);
    const written = new Set<string>();
    const write = function* (this: WorkspaceDump, name: string): Generator<string> {
      if (written.has(name)) return;
      written.add(name);
      const body = bodies.get(name) ?? '';
      for (const other of ddl.keys()) {
        if (body.includes(`${database}.${escapeIdent(other)}`)) yield* write.call(this, other);
      }
      yield `\n${this.withoutWorkspace(withoutDefiner(ddl.get(name)!))};\n`;
    };
    for (const name of ddl.keys()) yield* write.call(this, name);
  }

  private async showCreate(type: 'TABLE' | 'SEQUENCE' | 'VIEW', name: string): Promise<string> {
    const [row] = await this.query(`SHOW CREATE ${type} ${escapeIdent(name)}`);
    return String(row![type === 'VIEW' ? 'Create View' : 'Create Table']);
  }

  private withoutWorkspace(ddl: string): string {
    return ddl.replaceAll(`${escapeIdent(this.ws.database)}.`, '');
  }

  private async query<T extends RowDataPacket>(sql: string, values: string[] = []): Promise<T[]> {
    const [rows] = await this.untilStopped(this.conn.query<T[]>(sql, values));
    return rows;
  }

  /** mysql2 does not settle a running query when its connection is destroyed. */
  private untilStopped<T>(work: Promise<T>): Promise<T> {
    const { signal } = this;
    return new Promise<T>((resolve, reject) => {
      const stopped = (): void => reject(signal.reason as Error);
      if (signal.aborted) return stopped();
      signal.addEventListener('abort', stopped, { once: true });
      work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stopped));
    });
  }
}

function insertStatements(insert: string, rows: string[]): string {
  let out = '';
  let count = 0;
  let bytes = 0;
  for (const row of rows) {
    const size = Buffer.byteLength(row) + 2;
    if (count === 0 || count === INSERT_MAX_ROWS || bytes + size > INSERT_MAX_BYTES) {
      out += (count === 0 ? '' : ';\n') + insert + row;
      count = 0;
      bytes = Buffer.byteLength(insert);
    } else {
      out += `,\n${row}`;
    }
    count += 1;
    bytes += size;
  }
  return out === '' ? '' : `${out};\n`;
}
