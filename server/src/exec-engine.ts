import type { EventEmitter } from 'node:events';
import { splitQuery, mysqlSplitterOptions } from 'dbgate-query-splitter';

interface RichSplitItem {
  text: string;
  trimStart: { position: number; line: number; column: number };
  trimEnd: { position: number };
}
import type { Connection, FieldPacket, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type {
  ColumnMeta,
  ExecRequest,
  ExecResponse,
  SessionSettings,
  StatementResult,
  StatementWarning,
} from '@sql-scratchpad/shared';
import type { FastifyBaseLogger } from 'fastify';
import { AnswerMemory, jsonBytes, type Answer } from './answer-memory.js';
import type { AppConfig } from './config.js';
import { dropFinishedColumns, isRowTooLarge } from './db.js';
import { ApiError, dbRestartingError, isDbRestartError } from './errors.js';
import type { IpHasher } from './logger.js';
import type { WorkspaceManager } from './workspace-manager.js';

export interface SplitStatement {
  sql: string;
  startLine: number;
}

/** The start of a comment that MariaDB runs, for every version or from one version on. */
const VERSION_COMMENT_RE = /\/\*(M?)!(\d{5,6})?/y;
const UNKNOWN_VERSION = ' \0VERSION ';

/** Undefined for 11.4.1 to 11.4.99, which depends on the patch level of the server. */
function serverRuns(version: number, onlyMariaDb: boolean): boolean | undefined {
  // MariaDB leaves out what is meant for MySQL 5.7 to 9.
  if (!onlyMariaDb && version >= 50700 && version <= 99999) return false;
  if (version > 110400 && version <= 110499) return undefined;
  return version <= 110400;
}

/**
 * MariaDB reads -- as a comment only before a space, a control character or the end. \s would also
 * accept U+00A0 and others, and then GET_LOCK behind 1--<U+00A0>a looked like a part of a comment.
 */
export function endsDashes(ch: string | undefined): boolean {
  return ch === undefined || ch <= ' ' || ch === '\x7f';
}

/** Joins often: a script of nothing but short comments would make millions of small strings. */
class TextBuilder {
  private text = '';
  private pieces: string[] = [];

  push(...pieces: string[]): void {
    this.pieces.push(...pieces);
    if (this.pieces.length >= 10_000) this.flush();
  }

  flush(): string {
    this.text += this.pieces.join('');
    this.pieces = [];
    return this.text;
  }
}

/**
 * Strip SQL comments and string literals (replacing them with spaces) for safe denylist inspection.
 * With `ansiQuotes`, "x" is a name and not a string.
 */
export function stripCommentsAndLiterals(
  sql: string,
  backslashEscapes = true,
  ansiQuotes = false,
): string {
  const parts = new TextBuilder();
  let segStart = 0;
  let i = 0;
  const n = sql.length;

  const flushUpTo = (end: number): void => {
    if (end > segStart) {
      parts.push(sql.slice(segStart, end));
    }
  };

  while (i < n) {
    const ch = sql[i]!;
    const next = i + 1 < n ? sql[i + 1] : '';

    // Single-line -- comment
    if (ch === '-' && next === '-' && endsDashes(sql[i + 2])) {
      flushUpTo(i);
      i += 2;
      while (i < n && sql[i] !== '\n') i += 1;
      parts.push(' ');
      segStart = i;
      continue;
    }

    // Single-line # comment (MySQL/MariaDB)
    if (ch === '#') {
      flushUpTo(i);
      i += 1;
      while (i < n && sql[i] !== '\n') i += 1;
      parts.push(' ');
      segStart = i;
      continue;
    }

    // Block comment /* ... */ (keep executable /*! ... */ and MariaDB /*M! ... */ inspectable)
    if (ch === '/' && next === '*') {
      flushUpTo(i);
      VERSION_COMMENT_RE.lastIndex = i;
      const versioned = VERSION_COMMENT_RE.exec(sql);
      if (versioned) {
        i += versioned[0].length;
        const runs = serverRuns(Number(versioned[2] ?? 0), versioned[1] === 'M');
        parts.push(runs === undefined ? UNKNOWN_VERSION : ' ');
        // What the server runs stays inspectable. The rest is a comment, with one more inside.
        for (let depth = runs === false ? 1 : 0; depth > 0 && i < n;) {
          if (sql.startsWith('*/', i)) depth -= 1;
          else if (depth === 1 && sql.startsWith('/*', i)) depth += 1;
          else i -= 1;
          i += 2;
        }
        segStart = i;
        continue;
      }
      i += 2;
      while (i < n && !(sql[i] === '*' && i + 1 < n && sql[i + 1] === '/')) {
        i += 1;
      }
      i += 2;
      parts.push(' ');
      segStart = i;
      continue;
    }

    // Closing of conditional comment
    if (ch === '*' && next === '/') {
      flushUpTo(i);
      i += 2;
      parts.push(' ');
      segStart = i;
      continue;
    }

    // Backtick-quoted identifier (`` doubles literal backtick; backslash is NOT an escape)
    if (ch === '`' || (ansiQuotes && ch === '"')) {
      flushUpTo(i);
      const start = i + 1;
      i += 1;
      while (i < n) {
        if (sql[i] === ch) {
          if (i + 1 < n && sql[i + 1] === ch) {
            i += 2;
            continue;
          }
          break;
        }
        i += 1;
      }
      const inner = sql.slice(start, i);
      if (i < n && sql[i] === ch) i += 1;
      // Preserve simple alphanumeric identifiers (needed for `USE \`db\`` check); neutralize complex ones
      parts.push(/^[A-Za-z0-9_$-]+$/.test(inner) ? `\`${inner}\`` : ' ');
      segStart = i;
      continue;
    }

    // Single-quoted or double-quoted string literal
    if (ch === "'" || ch === '"') {
      flushUpTo(i);
      const quote = ch;
      i += 1;
      while (i < n) {
        if (backslashEscapes && sql[i] === '\\' && i + 1 < n) {
          i += 2;
          continue;
        }
        if (sql[i] === quote) {
          if (i + 1 < n && sql[i + 1] === quote) {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      parts.push(' ');
      segStart = i;
      continue;
    }

    i += 1;
  }

  flushUpTo(n);
  return parts.flush();
}

/**
 * Strip leading whitespace (including UTF-8 BOM) and non-conditional comments
 * (`--`, `#`, `/* ... *\/`) while preserving executable conditional comments
 * (`/*! ... *\/`) and counting the exact number of skipped newlines.
 */
function stripLeadingNonConditionalComments(sql: string): {
  sql: string;
  skippedNewlines: number;
} {
  let i = 0;
  let skippedNewlines = 0;
  const n = sql.length;

  while (i < n) {
    while (i < n && /\s/.test(sql[i]!)) {
      if (sql[i] === '\n') skippedNewlines += 1;
      i += 1;
    }
    if (i >= n) break;

    const ch = sql[i]!;
    const next = i + 1 < n ? sql[i + 1] : '';

    if (ch === '-' && next === '-' && endsDashes(sql[i + 2])) {
      i += 2;
      while (i < n && sql[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '#') {
      i += 1;
      while (i < n && sql[i] !== '\n') i += 1;
      continue;
    }
    if (
      ch === '/' &&
      next === '*' &&
      sql[i + 2] !== '!' &&
      !(sql[i + 2] === 'M' && sql[i + 3] === '!')
    ) {
      i += 2;
      while (i < n && !(sql[i] === '*' && i + 1 < n && sql[i + 1] === '/')) {
        if (sql[i] === '\n') skippedNewlines += 1;
        i += 1;
      }
      i += 2;
      continue;
    }

    break;
  }

  return { sql: sql.slice(i).trim(), skippedNewlines };
}

const MAX_DELIMITER_LENGTH = 16;

/** The same line as in dbgate-query-splitter. */
const DELIMITER_LINE_RE = /DELIMITER[ \t]+([^\n]+)/iy;

/**
 * One pass over a script with the rules of dbgate-query-splitter, before the splitter gets it.
 * The splitter keeps an object for every piece, so there must not be more than the server can hold.
 *
 * It also does not know # comments, and takes the -- in 5--3 for one: it would run what stands behind
 * a ; in a comment. So it gets the returned text, where # comments are blank and such a - is replaced. Every position
 * in it is the same as in the original.
 */
function checkScript(sql: string, maxStatements = Infinity): string {
  const n = sql.length;
  let delimiter = ';';
  let i = 0;
  let statements = 0;
  let onlyComments = 0;
  let hasToken = false;
  let hasComment = false;
  let dataOnLine = false;
  const masked = new TextBuilder();
  let copied = 0;
  const mask = (end: number, replacement: string): void => {
    masked.push(sql.slice(copied, end), replacement);
    copied = end + replacement.length;
  };

  const endPiece = (): void => {
    if (hasToken) statements += 1;
    else if (hasComment) onlyComments += 1;
    hasToken = false;
    hasComment = false;
    if (statements > maxStatements || onlyComments > maxStatements) {
      throw new ApiError(
        400,
        'TOO_MANY_STATEMENTS',
        `Script exceeds the limit of ${maxStatements} statements.`,
      );
    }
  };

  while (i < n) {
    const ch = sql[i]!;
    if (ch === "'" || ch === '"' || ch === '`') {
      i += 1;
      while (i < n && sql[i] !== ch) i += ch !== '`' && sql[i] === '\\' ? 2 : 1;
      i += 1;
      hasToken = dataOnLine = true;
    } else if (ch === delimiter[0] && sql.startsWith(delimiter, i)) {
      endPiece();
      i += delimiter.length;
    } else if (ch === '#') {
      const newline = sql.indexOf('\n', i);
      const close = newline === -1 ? n : newline;
      mask(i, ' '.repeat(close - i));
      i = close;
      hasComment = true;
    } else if (ch === '-' && sql[i + 1] === '-' && !endsDashes(sql[i + 2])) {
      // Two minus signs, as in 5--3. For the splitter, every -- is a comment.
      mask(i, '\x01');
      i += 1;
      hasToken = dataOnLine = true;
    } else if (ch === '\n') {
      dataOnLine = false;
      i += 1;
    } else if (ch === ' ' || ch === '\t' || ch === '\r') {
      i += 1;
    } else if ((ch === '-' && sql[i + 1] === '-') || (ch === '/' && sql[i + 1] === '*')) {
      if (sql.startsWith('/*!', i) || sql.startsWith('/*M!', i)) hasToken = true;
      const close = ch === '-' ? sql.indexOf('\n', i) : sql.indexOf('*/', i + 2) + 2;
      i = close < i + 2 ? n : close;
      hasComment = dataOnLine = true;
    } else {
      DELIMITER_LINE_RE.lastIndex = i;
      const line = dataOnLine ? null : DELIMITER_LINE_RE.exec(sql);
      if (line) {
        endPiece();
        delimiter = checkDelimiter(line[1]!.trim());
        i += line[0].length;
      } else {
        hasToken = dataOnLine = true;
        i += 1;
      }
    }
  }
  endPiece();
  masked.push(sql.slice(copied));
  return masked.flush();
}

function checkDelimiter(delimiter: string): string {
  if (delimiter.length > MAX_DELIMITER_LENGTH) {
    throw new ApiError(
      400,
      'INVALID_DELIMITER',
      `DELIMITER exceeds maximum allowed length of ${MAX_DELIMITER_LENGTH} characters`,
    );
  }
  // eslint-disable-next-line no-control-regex
  if (/[\0-\x1f\x7f]/.test(delimiter)) {
    throw new ApiError(400, 'INVALID_DELIMITER', 'DELIMITER must not contain control characters');
  }
  return delimiter;
}

export function splitMariaDbStatements(sql: string, maxStatements?: number): SplitStatement[] {
  // Strip UTF-8 BOM before splitting so dbgate-query-splitter does not treat it
  // as a data token on line 1 (which would break line-1 DELIMITER directives).
  const normalized = sql.charCodeAt(0) === 0xfeff ? sql.slice(1) : sql;
  const items = splitQuery(checkScript(normalized, maxStatements), {
    ...mysqlSplitterOptions,
    returnRichInfo: true,
  }) as RichSplitItem[];

  const result: SplitStatement[] = [];
  for (const item of items) {
    const text = normalized.slice(item.trimStart.position, item.trimEnd.position);
    const { sql: cleanedSql, skippedNewlines } = stripLeadingNonConditionalComments(text);
    if (!cleanedSql) continue;

    // Skip pure-comment chunks
    const stripped = stripCommentsAndLiterals(cleanedSql).trim();
    if (!stripped) continue;

    const startLine = item.trimStart.line + 1 + skippedNewlines;
    result.push({ sql: cleanedSql, startLine });
  }
  return result;
}

/** `quoted`: the rule also has to find names in quotes. */
type DenylistRule = { id: string; message: string; quoted?: boolean } & (
  { pattern: RegExp } | { test: (cleaned: string) => boolean }
);

/** A call of one of these functions, also as `name`(…), but not a table with that name. */
const callOf = (names: string): RegExp =>
  new RegExp(
    `\\b(?:${names})\\s*\\(|(?<!\\b(?:TABLE|EXISTS|INTO|REFERENCES|VIEW|INDEX|KEY)\\s+)\`(?:${names})\`\\s*\\(`,
    'i',
  );

const DENYLIST_RULES: DenylistRule[] = [
  {
    id: 'grant',
    pattern: /\bGRANT\b/i,
    message:
      'Not available in the playground: GRANT is disabled (workspace privileges are managed automatically).',
  },
  {
    id: 'revoke',
    pattern: /\bREVOKE\b/i,
    message:
      'Not available in the playground: REVOKE is disabled (workspace privileges are managed automatically).',
  },
  {
    id: 'user_mgmt',
    pattern: /\b(?:CREATE\s+(?:OR\s+REPLACE\s+)?|DROP\s+|ALTER\s+|RENAME\s+)USER\b/i,
    message: 'Not available in the playground: user management statements are disabled.',
  },
  {
    id: 'set_global',
    pattern: /\bSET\s+(?:GLOBAL|PERSIST|PERSIST_ONLY)\b|@@(?:GLOBAL|PERSIST|PERSIST_ONLY)\./i,
    message:
      'Not available in the playground: modifying global server variables is disabled. Use SET SESSION instead.',
  },
  {
    id: 'set_password',
    pattern: /\bSET\s+PASSWORD\b/i,
    message: 'Not available in the playground: SET PASSWORD is disabled.',
  },
  {
    id: 'plugin',
    pattern: /\b(?:UN)?INSTALL\s+(?:PLUGIN|SONAME|COMPONENT)\b/i,
    message: 'Not available in the playground: plugin management is disabled.',
  },
  {
    id: 'udf_soname',
    test: (cleaned) =>
      /\bSONAME\b/i.test(cleaned) &&
      /\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:AGGREGATE\s+)?FUNCTION\b/i.test(cleaned),
    message: 'Not available in the playground: native UDF loading (SONAME) is disabled.',
  },
  {
    id: 'shutdown',
    pattern: /\bSHUTDOWN\b/i,
    message: 'Not available in the playground: SHUTDOWN is disabled.',
  },
  {
    id: 'load_data',
    pattern: /\bLOAD\s+(?:DATA|XML)\b/i,
    message: 'Not available in the playground: LOAD DATA / LOAD XML is disabled.',
  },
  {
    id: 'outfile',
    pattern: /\bINTO\s+(?:OUTFILE|DUMPFILE)\b/i,
    message:
      'Not available in the playground: writing server files via INTO OUTFILE / DUMPFILE is disabled.',
  },
  {
    id: 'benchmark',
    pattern: callOf('BENCHMARK'),
    quoted: true,
    message: 'Not available in the playground: BENCHMARK() is disabled.',
  },
  {
    id: 'dynamic_sql',
    pattern: /\b(?:PREPARE\s+\S+\s+FROM|EXECUTE\s+IMMEDIATE)\b/i,
    message:
      'Not available in the playground: dynamic SQL (PREPARE / EXECUTE IMMEDIATE) is disabled.',
  },
  {
    id: 'advisory_lock',
    pattern: callOf('GET_LOCK|RELEASE_LOCK|RELEASE_ALL_LOCKS|IS_FREE_LOCK|IS_USED_LOCK'),
    quoted: true,
    message: 'Not available in the playground: server-global advisory lock functions are disabled.',
  },
  {
    id: 'global_metadata',
    pattern: /\bSHOW\s+GLOBAL\s+(?:STATUS|VARIABLES)\b/i,
    message:
      'Not available in the playground: SHOW GLOBAL STATUS/VARIABLES is disabled. Use SHOW SESSION instead.',
  },
  {
    id: 'global_information_schema',
    pattern:
      /\binformation_schema`?\s*\.\s*`?(?:GLOBAL_STATUS|GLOBAL_VARIABLES|PLUGINS|ALL_PLUGINS)\b/i,
    quoted: true,
    message:
      'Not available in the playground: global server metadata tables in information_schema are disabled.',
  },
  {
    id: 'data_directory',
    pattern: /\b(?:DATA|INDEX)\s+DIRECTORY\b/i,
    message: 'Not available in the playground: DATA DIRECTORY / INDEX DIRECTORY is disabled.',
  },
  {
    id: 'version_comment',
    test: (cleaned) => cleaned.includes(UNKNOWN_VERSION),
    message:
      'Not available in the playground: comments for a patch level of MariaDB 11.4 (/*!1104xx … */).',
  },
];

function checkCleanedDenylist(
  cleaned: string,
  workspaceDb: string,
): { ruleId: string; message: string } | null {
  for (const rule of DENYLIST_RULES) {
    const matched = 'pattern' in rule ? rule.pattern.test(cleaned) : rule.test(cleaned);
    if (matched) {
      return { ruleId: rule.id, message: rule.message };
    }
  }

  // Check USE <other_db>
  const useMatch = /^\s*USE\s+(`[^`]+`|[A-Za-z0-9_$]+)/i.exec(cleaned);
  if (useMatch) {
    const rawTarget = useMatch[1]!.replace(/^`|`$/g, '');
    if (rawTarget.toLowerCase() !== workspaceDb.toLowerCase()) {
      return {
        ruleId: 'cross_db_use',
        message: `Not available in the playground: USE ${rawTarget} is blocked (workspaces are isolated to ${workspaceDb}).`,
      };
    }
  }

  return null;
}

export function checkDenylistDetail(
  sql: string,
  workspaceDb: string,
): { ruleId: string; message: string } | null {
  // The sql_mode decides whether \\ escapes and whether "x" is a name, so look at every reading.
  for (const backslashEscapes of sql.includes('\\') ? [true, false] : [true]) {
    const hit = checkCleanedDenylist(stripCommentsAndLiterals(sql, backslashEscapes), workspaceDb);
    if (hit) return hit;
    if (!sql.includes('"')) continue;
    const names = stripCommentsAndLiterals(sql, backslashEscapes, true);
    const rule = DENYLIST_RULES.find((r) => r.quoted && 'pattern' in r && r.pattern.test(names));
    if (rule) return { ruleId: rule.id, message: rule.message };
  }

  return null;
}

export function checkDenylist(sql: string, workspaceDb: string): string | null {
  return checkDenylistDetail(sql, workspaceDb)?.message ?? null;
}

// MariaDB / MySQL wire protocol field type codes (mysql2 Types)
const MYSQL_TYPE_NAMES: Record<number, string> = {
  0: 'DECIMAL',
  1: 'TINYINT',
  2: 'SMALLINT',
  3: 'INT',
  4: 'FLOAT',
  5: 'DOUBLE',
  6: 'NULL',
  7: 'TIMESTAMP',
  8: 'BIGINT',
  9: 'MEDIUMINT',
  10: 'DATE',
  11: 'TIME',
  12: 'DATETIME',
  13: 'YEAR',
  14: 'DATE',
  15: 'VARCHAR',
  16: 'BIT',
  245: 'JSON',
  246: 'DECIMAL',
  247: 'ENUM',
  248: 'SET',
  249: 'TINYBLOB',
  250: 'MEDIUMBLOB',
  251: 'LONGBLOB',
  252: 'BLOB',
  253: 'VARCHAR',
  254: 'CHAR',
  255: 'GEOMETRY',
};

const BINARY_CHARSET = 63;

export function formatColumnType(field: FieldPacket): string {
  const code = field.columnType ?? 253;
  const isBinary = field.characterSet === BINARY_CHARSET;

  if (code === 252) return isBinary ? 'BLOB' : 'TEXT';
  if (code === 249) return isBinary ? 'TINYBLOB' : 'TINYTEXT';
  if (code === 250) return isBinary ? 'MEDIUMBLOB' : 'MEDIUMTEXT';
  if (code === 251) return isBinary ? 'LONGBLOB' : 'LONGTEXT';
  if (code === 253) return isBinary ? 'VARBINARY' : 'VARCHAR';
  if (code === 254) return isBinary ? 'BINARY' : 'CHAR';

  return MYSQL_TYPE_NAMES[code] ?? `TYPE_${code}`;
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const CONTROL_CHARS_RE = /[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/; // eslint-disable-line no-control-regex

function toHex(val: Buffer): string {
  return `0x${val.toString('hex').toUpperCase()}`;
}

/** MariaDB also marks ordinary text as binary, so only what is not readable becomes 0x… */
function binaryToText(val: Buffer): string {
  try {
    const text = utf8Decoder.decode(val);
    if (!CONTROL_CHARS_RE.test(text)) return text;
  } catch {
    // Not UTF-8
  }
  return toHex(val);
}

function normalizeCellValue(val: unknown, type?: string): unknown {
  if (val === null || val === undefined) return null;
  if (typeof val === 'bigint') {
    const asNum = Number(val);
    return Number.isSafeInteger(asNum) ? asNum : val.toString();
  }
  if (Buffer.isBuffer(val)) {
    // b'01000001' is the number 65, not the letter A.
    return type === 'BIT' ? toHex(val) : binaryToText(val);
  }
  return val;
}

export function isConnectionLostError(err: { code?: string; fatal?: boolean }): boolean {
  if (err.fatal) return true;
  return (
    err.code === 'PROTOCOL_CONNECTION_LOST' ||
    err.code === 'ECONNRESET' ||
    err.code === 'EPIPE' ||
    err.code === 'PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR'
  );
}

interface WarningRow extends RowDataPacket {
  Level: string;
  Code: number;
  Message: string;
}

interface RawCallbackQuery extends EventEmitter {
  on(event: 'fields', listener: (fields: FieldPacket[] | undefined) => void): this;
  on(event: 'result', listener: (row: unknown[] | ResultSetHeader) => void): this;
  on(event: 'error', listener: (err: Error) => void): this;
  on(event: 'end', listener: () => void): this;
}

interface RawCallbackConnection {
  query(options: { sql: string; rowsAsArray: true }): RawCallbackQuery;
}

/**
 * mysql2 routes fatal socket errors (EPIPE, ECONNRESET, server-side close after an
 * oversized packet) to the *connection* emitter, not to a raw query emitter that was
 * started without a callback. Without this guard a streaming query promise never
 * settles when the connection dies mid-statement, pinning the request (and any
 * concurrency slot it holds) forever. Returns a cleanup function.
 */
export function onRawConnectionFailure(rawConn: unknown, onFail: (err: Error) => void): () => void {
  const emitter = rawConn as Partial<EventEmitter> | null;
  if (
    !emitter ||
    typeof emitter.on !== 'function' ||
    typeof emitter.removeListener !== 'function'
  ) {
    return () => {};
  }
  const onError = (err: Error): void => {
    onFail(err);
  };
  const onEnd = (): void => {
    onFail(
      Object.assign(new Error('Connection closed during query'), {
        code: 'PROTOCOL_CONNECTION_LOST',
      }),
    );
  };
  emitter.on('error', onError);
  emitter.on('end', onEnd);
  return () => {
    emitter.removeListener!('error', onError);
    emitter.removeListener!('end', onEnd);
  };
}

/**
 * Stops a statement that still runs at the deadline. The limit of 5 s is a session variable, which
 * the visitor can switch off. Repeats the KILL, because the first one can fail or come too early.
 * The returned function must be awaited, or a KILL on its way could hit the next statement.
 */
export function killAtDeadline(
  deadlineMs: number,
  kill: () => Promise<void>,
): { stop: () => Promise<void>; fired: () => boolean } {
  let inFlight: Promise<void> | undefined;
  let stopped = false;
  const fire = (): void => {
    inFlight = Promise.resolve()
      .then(kill)
      .catch(() => {})
      .then(() => {
        if (!stopped) timer = setTimeout(fire, 1000);
      });
  };
  let timer = setTimeout(fire, Math.max(1, deadlineMs - Date.now()));
  return {
    fired: () => inFlight !== undefined,
    stop: async () => {
      stopped = true;
      clearTimeout(timer);
      await inFlight;
    },
  };
}

interface StreamedQueryResult {
  /** Only for a statement that returned no rows. */
  header?: ResultSetHeader;
  rowSets: number;
  columns: ColumnMeta[];
  rows: unknown[][];
  truncated: boolean;
  /** Cut off because of the other answers that are held at the moment, not because of its own size. */
  crowded: boolean;
  killedOnTruncate: boolean;
}

function executeStreamingQuery(
  conn: Connection,
  sql: string,
  rowCap: number,
  answer: Answer,
  onKillQuery: () => Promise<void>,
): Promise<StreamedQueryResult> {
  return new Promise<StreamedQueryResult>((resolve, reject) => {
    const rawConn = (conn as unknown as { connection: RawCallbackConnection }).connection;
    const query = rawConn.query({ sql, rowsAsArray: true });
    dropFinishedColumns(query);
    let settled = false;
    /** CALL can return more than one. The first is shown. */
    let rowSets = 0;
    let columns: ColumnMeta[] = [];
    const rows: unknown[][] = [];
    let truncated = false;
    let crowded = false;
    let droppedRows = 0;
    let header: ResultSetHeader | undefined;
    /** The next statement must wait for this, or the KILL could hit it. */
    let killed: Promise<void> | undefined;
    const detachConnGuard = onRawConnectionFailure(rawConn, (err) => {
      if (settled) return;
      settled = true;
      detachConnGuard();
      const message =
        'A row of this result is larger than 5 MB. The session was closed, and the next query starts a new one.';
      reject(
        isRowTooLarge(err)
          ? Object.assign(new Error(message), { code: 'ROW_TOO_LARGE', fatal: true })
          : err,
      );
    });

    const triggerKillOnce = (): void => {
      killed ??= onKillQuery();
    };

    const finishOk = (): void => {
      if (settled) return;
      settled = true;
      detachConnGuard();
      if (rowSets === 0) header ??= { affectedRows: 0, warningStatus: 0 } as ResultSetHeader;
      const result = {
        ...(rowSets === 0 ? { header } : {}),
        rowSets,
        columns,
        rows,
        truncated,
        crowded,
        killedOnTruncate: killed !== undefined,
      };
      resolve(killed ? killed.then(() => result) : result);
    };

    query.on('fields', (fields) => {
      if (Array.isArray(fields)) {
        rowSets += 1;
        if (rowSets > 1) return;
        const all = fields.map((f) => ({ name: f.name, type: formatColumnType(f) }));
        if (!answer.take(jsonBytes(all), all.length)) {
          truncated = true;
          crowded = answer.crowded;
          triggerKillOnce();
          return;
        }
        columns = all;
      }
    });

    query.on('result', (rowOrHeader) => {
      if (!Array.isArray(rowOrHeader)) {
        header = rowOrHeader as ResultSetHeader;
        return;
      }
      if (rowSets > 1) return;
      if (truncated) {
        droppedRows += 1;
        if (droppedRows >= 8) {
          triggerKillOnce();
        }
        return;
      }
      if (rows.length >= rowCap) {
        truncated = true;
        droppedRows += 1;
        return;
      }
      const normalized = (rowOrHeader as unknown[]).map((val, c) =>
        normalizeCellValue(val, columns[c]?.type),
      );
      if (!answer.take(jsonBytes(normalized), normalized.length)) {
        truncated = true;
        crowded = answer.crowded;
        triggerKillOnce();
        return;
      }
      rows.push(normalized);
    });

    query.on('error', (err) => {
      if (settled) return;
      const mysqlErr = err as { errno?: number };
      // If we triggered KILL QUERY because the response cap was exceeded,
      // ER_QUERY_INTERRUPTED (1317) is the expected termination of the truncated stream.
      if (killed && truncated && mysqlErr.errno === 1317) {
        finishOk();
        return;
      }
      settled = true;
      detachConnGuard();
      reject(err);
    });

    query.on('end', finishOk);
  });
}

interface SchemaBytesRow extends RowDataPacket {
  bytes: number | string | null;
}

async function queryWorkspaceSizeBytes(conn: Connection): Promise<number> {
  try {
    const [rows] = await conn.query<SchemaBytesRow[]>(
      'SELECT COALESCE(SUM(data_length + index_length), 0) AS bytes FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()',
    );
    return Number(rows[0]?.bytes ?? 0) || 0;
  } catch {
    return 0;
  }
}

/** A new connection starts with the defaults of the server, not with what the panel shows. */
async function applySessionSettings(conn: Connection, settings: SessionSettings): Promise<void> {
  const [[row]] = await conn.query<RowDataPacket[]>('SELECT @@sql_mode AS sql_mode');
  const modes = new Set(String(row!.sql_mode).split(',').filter(Boolean));
  for (const [mode, on] of [
    ['STRICT_TRANS_TABLES', settings.strict],
    ['ONLY_FULL_GROUP_BY', settings.onlyFullGroupBy],
  ] as const) {
    if (on) modes.add(mode);
    else modes.delete(mode);
  }
  await conn.query(
    'SET SESSION sql_mode = ?, sql_safe_updates = ?, autocommit = ?, transaction_isolation = ?',
    [
      [...modes].join(','),
      Number(settings.safeUpdates),
      Number(settings.autocommit),
      settings.isolation.replace(' ', '-'),
    ],
  );
}

export class ExecEngine {
  constructor(
    private readonly workspaceManager: WorkspaceManager,
    private readonly config: AppConfig,
    private readonly logger?: FastifyBaseLogger,
    private readonly ipHasher?: IpHasher,
  ) {}

  async execute(
    wsId: string,
    req: ExecRequest,
    answer = new AnswerMemory(this.config.RESPONSE_CAP_BYTES).open(),
  ): Promise<ExecResponse> {
    const ws = this.workspaceManager.getWorkspace(wsId);
    this.workspaceManager.touchWorkspace(ws);

    const session = await this.workspaceManager.acquireSession(ws, req.session);
    let connectionBroken = false;
    let maxStmtTimeLowered = false;
    const results: StatementResult[] = [];

    try {
      const statements = splitMariaDbStatements(req.sql, this.config.EXEC_MAX_STATEMENTS);
      if (statements.length > this.config.EXEC_MAX_STATEMENTS) {
        throw new ApiError(
          400,
          'TOO_MANY_STATEMENTS',
          `Batch contains ${statements.length} statements, exceeding the limit of ${this.config.EXEC_MAX_STATEMENTS}.`,
        );
      }

      const initialBytes = await queryWorkspaceSizeBytes(session.conn);
      if (initialBytes > this.config.MAX_WORKSPACE_BYTES) {
        throw new ApiError(
          507,
          'WORKSPACE_STORAGE_LIMIT',
          'Workspace storage limit exceeded. Reset the workspace to continue.',
        );
      }

      if (req.settings && !session.settingsApplied) {
        await applySessionSettings(session.conn, req.settings);
        session.settingsApplied = true;
      }

      const deadlineMs = Date.now() + this.config.EXEC_TIMEOUT_MS;

      const timeoutError = {
        code: 'EXEC_TIMEOUT',
        message: `Execution exceeded wall-clock limit of ${Math.round(this.config.EXEC_TIMEOUT_MS / 1000)} s`,
      };
      const killQuery = (): Promise<void> =>
        this.workspaceManager.killSessionQuery(ws.wsId, req.session).catch(() => {});

      for (let i = 0; i < statements.length; i += 1) {
        const stmt = statements[i]!;
        const t0 = process.hrtime.bigint();
        const at = { index: i, sql: stmt.sql, startLine: stmt.startLine };
        const elapsedMs = (): number =>
          Math.round((Number(process.hrtime.bigint() - t0) / 1e6) * 1000) / 1000;
        const fail = (error: StatementResult['error'], durationMs = 0): void => {
          results.push({ ...at, kind: 'error', error, durationMs });
        };

        if (i > 0 && i % 25 === 0) {
          const currentBytes = await queryWorkspaceSizeBytes(session.conn);
          if (currentBytes > this.config.MAX_WORKSPACE_BYTES) {
            fail({
              code: 'WORKSPACE_STORAGE_LIMIT',
              message: 'Workspace storage limit exceeded. Reset the workspace to continue.',
            });
            break;
          }
        }

        if (this.workspaceManager.isSessionAbortRequested(ws, req.session)) {
          fail({
            code: 'ER_QUERY_INTERRUPTED',
            errno: 1317,
            message: 'Query execution was interrupted',
          });
          break;
        }

        const remainingMs = deadlineMs - Date.now();
        if (remainingMs <= 0) {
          fail(timeoutError);
          break;
        }

        const denied = checkDenylistDetail(stmt.sql, ws.database);
        if (denied) {
          this.logger?.warn(
            {
              event: 'playground.denied',
              ruleId: denied.ruleId,
              wsIdHash: this.ipHasher?.tokenHash(ws.wsId),
              session: req.session,
            },
            'Statement blocked by playground denylist',
          );
          fail(
            {
              code: 'PLAYGROUND_DENIED',
              message: denied.message,
            },
            elapsedMs(),
          );
          if (req.stopOnError) break;
          continue;
        }

        const watchdog = killAtDeadline(deadlineMs, killQuery);
        try {
          const remainingSec = remainingMs / 1000;
          if (remainingSec < 5) {
            const cappedSec = Math.max(0.1, Number(remainingSec.toFixed(3)));
            await session.conn.query(`SET SESSION max_statement_time = ${cappedSec}`);
            maxStmtTimeLowered = true;
          }
          const { header, ...streamed } = await executeStreamingQuery(
            session.conn,
            stmt.sql,
            this.config.ROW_CAP,
            answer,
            killQuery,
          );
          await watchdog.stop();
          const durationMs = elapsedMs();
          if (streamed.crowded && streamed.rows.length === 0) {
            // Without this, the visitor would see an empty result, which is a wrong one.
            const message =
              'There is no room for this result at the moment, because other large results are still on their way. Please try again in a few seconds.';
            fail({ code: 'SERVER_BUSY', message }, durationMs);
            if (req.stopOnError) break;
            continue;
          }
          const warnings =
            streamed.killedOnTruncate || (header && !header.warningStatus)
              ? []
              : await this.fetchWarnings(session.conn);
          if (!answer.take(jsonBytes(warnings))) warnings.length = 0;
          if (streamed.crowded) {
            warnings.push({
              level: 'Note',
              code: 0,
              message:
                'This result was cut off early, because other large results are still on their way. Try again in a few seconds.',
            });
          }
          if (streamed.rowSets > 1) {
            warnings.push({
              level: 'Note',
              code: 0,
              message: `This statement returned ${streamed.rowSets} results. Only the first one is shown.`,
            });
          }
          const result: StatementResult = header
            ? { ...at, kind: 'ok', affectedRows: header.affectedRows, durationMs }
            : {
                ...at,
                kind: 'rows',
                columns: streamed.columns,
                rows: streamed.rows,
                rowCount: streamed.rows.length,
                truncated: streamed.truncated,
                durationMs,
              };
          if (header?.insertId) result.insertId = header.insertId;
          if (warnings.length > 0) result.warnings = warnings;
          results.push(result);
        } catch (err) {
          await watchdog.stop();
          const mysqlErr = err as {
            code?: string;
            errno?: number;
            sqlState?: string;
            sqlMessage?: string;
            message?: string;
            fatal?: boolean;
          };
          if (
            watchdog.fired() &&
            mysqlErr.errno === 1317 &&
            !this.workspaceManager.isSessionAbortRequested(ws, req.session)
          ) {
            fail(timeoutError, elapsedMs());
            break;
          }

          if (isConnectionLostError(mysqlErr) || isDbRestartError(mysqlErr)) {
            connectionBroken = true;
            if (
              isDbRestartError(mysqlErr) &&
              !this.workspaceManager.isSessionAbortRequested(ws, req.session)
            ) {
              throw dbRestartingError(true);
            }
          }

          fail(
            {
              code: mysqlErr.code ?? 'SQL_ERROR',
              errno: mysqlErr.errno,
              sqlState: mysqlErr.sqlState,
              message: mysqlErr.sqlMessage ?? mysqlErr.message ?? 'SQL execution error',
            },
            elapsedMs(),
          );

          if (req.stopOnError || connectionBroken) {
            break;
          }
        }
      }

      let txOpen = false;
      if (!connectionBroken && !this.workspaceManager.isSessionAbortRequested(ws, req.session)) {
        try {
          const [txRows] = await session.conn.query<RowDataPacket[]>(
            'SELECT @@in_transaction AS in_tx',
          );
          txOpen = Number(txRows[0]?.in_tx ?? 0) === 1;
          session.txOpen = txOpen;
        } catch {
          connectionBroken = true;
        }
      }

      const response: ExecResponse = { results, txOpen };
      if (session.replaced) response.sessionReplaced = true;
      session.replaced = false;
      return response;
    } finally {
      if (
        maxStmtTimeLowered &&
        !connectionBroken &&
        !this.workspaceManager.isSessionAbortRequested(ws, req.session)
      ) {
        try {
          await session.conn.query('SET SESSION max_statement_time = 5');
        } catch {
          connectionBroken = true;
        }
      }
      this.workspaceManager.releaseSession(ws, req.session, session);
      if (connectionBroken) {
        if (ws.sessions[req.session] === session) {
          delete ws.sessions[req.session];
        }
        await session.conn.end().catch(() => {
          session.conn.destroy();
        });
      }
    }
  }

  private async fetchWarnings(conn: Connection): Promise<StatementWarning[]> {
    try {
      // 64 is the default of max_error_count, which a visitor can raise to 65,535.
      const [rows] = await conn.query<WarningRow[]>('SHOW WARNINGS LIMIT 64');
      return rows.map((r) => ({
        level: r.Level,
        code: Number(r.Code),
        message: r.Message,
      }));
    } catch {
      return [];
    }
  }
}
