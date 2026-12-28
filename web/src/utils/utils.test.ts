import { describe, expect, it } from 'vitest';
import type { StatementResult } from '@sql-scratchpad/shared';
import {
  classifySqlScriptForImport,
  containsDdlStatement,
  extractStatementAtCursor,
  isQueryOnlyScript,
  splitStatementsWithOffsets,
} from './sql-statement';
import {
  formatApiErrorForUser,
  formatDurationHuman,
  formatRowCount,
  formatStatementStatusLines,
} from './status-format';
import { ApiHttpError } from '../engines/mariadb';
import { formatCellText, isNumericColumnType, toMarkdownTable, toTsv } from './export-grid';
import {
  STORAGE_KEY,
  buildAutocommitSql,
  buildIsolationSql,
  buildOnlyFullGroupBySql,
  buildSafeUpdatesSql,
  buildStrictModeSql,
  createDefaultSettings,
  loadPersistedState,
  savePersistedState,
} from './storage';

describe('sql-statement utilities', () => {
  it('extracts the statement under the cursor respecting quotes and comments', () => {
    const script = [
      '-- first query',
      "SELECT 'a;b' AS s FROM Books;",
      'SELECT title FROM Books WHERE price > 30.00;',
    ].join('\n');

    const chunks = splitStatementsWithOffsets(script);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]?.startLine).toBe(2);
    expect(chunks[1]?.startLine).toBe(3);

    const secondOffset = script.indexOf('price');
    const extracted = extractStatementAtCursor(script, secondOffset);
    expect(extracted?.sql).toBe('SELECT title FROM Books WHERE price > 30.00;');
    expect(extracted?.startLine).toBe(3);
  });

  it('detects DDL statements and ignores failed statements', () => {
    const okDdl: StatementResult = {
      index: 0,
      sql: '-- create view\nCREATE VIEW v AS SELECT 1;',
      startLine: 2,
      kind: 'ok',
      affectedRows: 0,
      durationMs: 2,
    };
    const errDdl: StatementResult = { ...okDdl, kind: 'error' };
    const selectOnly: StatementResult = { ...okDdl, sql: 'SELECT * FROM Books;' };

    expect(containsDdlStatement([okDdl])).toBe(true);
    expect(containsDdlStatement([errDdl])).toBe(false);
    expect(containsDdlStatement([selectOnly])).toBe(false);
  });

  it('finds the line of each statement, fast enough for a very long script', () => {
    const script = '-- c\nSELECT 1; SELECT 2;\n\n/* a\nb */ SELECT 3;\n'.repeat(12_000);
    const chunks = splitStatementsWithOffsets(script);
    expect(chunks).toHaveLength(36_000);
    expect(chunks.slice(0, 4).map((c) => c.startLine)).toEqual([2, 2, 5, 7]);
    expect(chunks.at(-1)!.startLine).toBe(5 + 11_999 * 5);
  });

  it('handles UTF-8 BOM in splitStatementsWithOffsets', () => {
    const script = '\uFEFF-- header\r\nSELECT 1;\r\nSELECT 2;';
    const chunks = splitStatementsWithOffsets(script);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]?.sql).toBe('SELECT 1;');
    expect(chunks[0]?.startLine).toBe(2);
    expect(chunks[1]?.sql).toBe('SELECT 2;');
    expect(chunks[1]?.startLine).toBe(3);
  });

  it('detects query-only scripts (SELECT, WITH...SELECT, SHOW, EXPLAIN, DESCRIBE, comments) vs DDL/DML scripts', () => {
    const queryOnlySamples = [
      '-- 1 -- lesson script\n-- select all rows\nSELECT *\nFROM Country;\nSELECT DISTINCT continent FROM Country;',
      '\uFEFF-- CRLF + BOM\r\nSHOW TABLES;\r\nEXPLAIN SELECT 1;\r\nDESCRIBE Country;\r\nDESC Country;',
      'WITH cte AS (SELECT 1 AS n) SELECT * FROM cte;',
      'WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 5) SELECT * FROM seq;',
      '(SELECT 1) UNION (SELECT 2);',
      'USE world;\n/*!40101 SET NAMES utf8mb4 */;\nSELECT * FROM Country;',
      '-- comments only\n/* block comment */\n# hash comment',
      '   \n\r\n  ',
    ];
    for (const sql of queryOnlySamples) {
      expect(isQueryOnlyScript(sql), sql).toBe(true);
    }

    const mutatingSamples = [
      'CREATE TABLE items (id INT PRIMARY KEY);',
      'INSERT INTO items VALUES (1);',
      'UPDATE items SET id = 2 WHERE id = 1;',
      'DELETE FROM items WHERE id = 2;',
      'DROP TABLE IF EXISTS items;',
      'ALTER TABLE items ADD COLUMN name VARCHAR(40);',
      'CREATE TABLE items (id INT);\nSELECT * FROM items;',
      '/*!50001 CREATE VIEW v AS SELECT 1 */;',
      'DELIMITER //\nCREATE TRIGGER t BEFORE INSERT ON x FOR EACH ROW BEGIN SET NEW.a = 1; END //\nDELIMITER ;',
      'WITH doomed AS (SELECT 1 AS id) DELETE FROM items WHERE id IN (SELECT id FROM doomed);',
    ];
    for (const sql of mutatingSamples) {
      expect(isQueryOnlyScript(sql), sql).toBe(false);
    }

    const emptyMeta = classifySqlScriptForImport('-- only comments\n');
    expect(emptyMeta).toEqual({ statementCount: 0, isQueryOnly: true, isEmpty: true });
  });

  it('handles ReDoS-adversarial conditional comments and trailing semicolons in linear time [INJECTION-001]', () => {
    const spacesPayload = `/*!40101${' '.repeat(10_000)}SELECT 1`;
    const semisPayload = `DELIMITER //\nSELECT 1${';'.repeat(20_000)}x //\nDELIMITER ;`;
    const t0 = performance.now();
    expect(isQueryOnlyScript(spacesPayload)).toBe(true);
    expect(isQueryOnlyScript(semisPayload)).toBe(true);
    expect(performance.now() - t0).toBeLessThan(250);
  });

  it('caps custom DELIMITER length to avoid quadratic CPU exhaustion [INJECTION-003]', () => {
    const longDelim = 'A'.repeat(4000) + 'B';
    const payload = `DELIMITER ${longDelim}\n${'A'.repeat(16_000)};\nSELECT 1;`;
    const t0 = performance.now();
    expect(isQueryOnlyScript(payload)).toBe(false);
    expect(performance.now() - t0).toBeLessThan(250);
  });
});

describe('status-format (status log wording)', () => {
  it('formats row result in the exact status log wording', () => {
    const res: StatementResult = {
      index: 0,
      sql: 'SELECT * FROM Books;',
      startLine: 1,
      kind: 'rows',
      rowCount: 12,
      durationMs: 50.26,
    };
    const date = new Date(2026, 10, 19, 10, 48, 53);
    const lines = formatStatementStatusLines(res, date);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.message).toBe('[10:48:53] 12 rows in 50 ms');

    expect(formatDurationHuman(1.52)).toBe('1.5 ms');
    expect(formatDurationHuman(2.0)).toBe('2 ms');
    expect(formatDurationHuman(999)).toBe('999 ms');
    expect(formatDurationHuman(2400)).toBe('2.4 s');
    expect(formatRowCount(1)).toBe('1 row');
    expect(formatRowCount(15)).toBe('15 rows');

    const okLines = formatStatementStatusLines(
      {
        index: 0,
        sql: 'UPDATE t SET a=1',
        startLine: 1,
        kind: 'ok',
        affectedRows: 3,
        durationMs: 2,
      },
      date,
    );
    expect(okLines[0]?.message).toBe('[10:48:53] 3 rows changed in 2 ms');
  });

  it('formats errors with errno/SQLSTATE and appends warnings', () => {
    const res: StatementResult = {
      index: 0,
      sql: 'DELETE FROM Authors WHERE author_id = 1;',
      startLine: 1,
      kind: 'error',
      error: {
        code: 'ER_ROW_IS_REFERENCED_2',
        errno: 1451,
        sqlState: '23000',
        message: 'Cannot delete or update a parent row',
      },
      warnings: [{ level: 'Warning', code: 1265, message: 'Data truncated' }],
      durationMs: 4,
    };
    const date = new Date(2026, 10, 19, 9, 5, 1);
    const lines = formatStatementStatusLines(res, date);
    expect(lines).toHaveLength(2);
    expect(lines[0]?.level).toBe('error');
    expect(lines[0]?.message).toBe(
      '[09:05:01] ERROR 1451 (23000): Cannot delete or update a parent row',
    );
    expect(lines[1]?.level).toBe('warning');
    expect(lines[1]?.message).toBe('[09:05:01] Warning 1265: Data truncated');
  });

  it('formats 429 and 503 ApiHttpError messages cleanly without appending minutes to PER_IP_WORKSPACE_LIMIT or DB_RESTARTING', () => {
    const capErr = new ApiHttpError(
      429,
      'PER_IP_WORKSPACE_LIMIT',
      '40 people on your network are already using SQL Scratchpad. A place becomes free about 2 minutes after someone closes the page.',
      7200,
    );
    expect(formatApiErrorForUser(capErr)).toEqual({
      message:
        '40 people on your network are already using SQL Scratchpad. A place becomes free about 2 minutes after someone closes the page.',
      isRateLimitOrCapacity: true,
    });

    const restartErr = new ApiHttpError(
      503,
      'DB_RESTARTING',
      'The database is restarting. Your tables are kept. Try again in a few seconds.',
      3,
    );
    expect(formatApiErrorForUser(restartErr)).toEqual({
      message: 'The database is restarting. Your tables are kept. Try again in a few seconds.',
      isRateLimitOrCapacity: true,
    });

    const shortErr = new ApiHttpError(429, 'RATE_LIMITED', 'Rate limit exceeded', 45);
    expect(formatApiErrorForUser(shortErr)).toEqual({
      message: 'Rate limit exceeded. Please try again in 45 seconds.',
      isRateLimitOrCapacity: true,
    });

    const busyErr = new ApiHttpError(
      503,
      'WORKSPACE_LIMIT_REACHED',
      'SQL Scratchpad is busy, try again in a few minutes',
    );
    expect(formatApiErrorForUser(busyErr)).toEqual({
      message: 'SQL Scratchpad is busy, try again in a few minutes',
      isRateLimitOrCapacity: true,
    });

    const genericErr = new Error('Network down');
    expect(formatApiErrorForUser(genericErr)).toEqual({
      message: 'Network down',
      isRateLimitOrCapacity: false,
    });
  });
});

describe('export-grid utilities', () => {
  it('detects numeric column types and formats TSV and Markdown', () => {
    const cols = [
      { name: 'genre', type: 'VARCHAR' },
      { name: 'book_count', type: 'LONGLONG' },
    ];
    const rows = [
      ['Fiction', 3],
      ['Science', null],
    ];
    expect(isNumericColumnType('DECIMAL(6,2)')).toBe(true);
    expect(isNumericColumnType('VARCHAR')).toBe(false);
    expect(formatCellText(null)).toBe('NULL');
    expect(toTsv(cols, rows)).toBe('genre\tbook_count\nFiction\t3\nScience\tNULL');
    expect(toMarkdownTable(cols, rows)).toBe(
      '| genre | book_count |\n| --- | ---: |\n| Fiction | 3 |\n| Science | NULL |',
    );
  });

  it('neutralises spreadsheet formulas in TSV and escapes Markdown/HTML metacharacters [WEB-004]', () => {
    const cols = [
      { name: '=HDR', type: 'VARCHAR' },
      { name: 'val', type: 'VARCHAR' },
      { name: 'num', type: 'INT' },
    ];
    const rows = [
      ['=1+1', '+SUM(A1)', -42],
      ['-cmd', '@calc', '-3.14'],
      ['\r=evil\rline', '"quoted"', 0],
    ];
    const tsv = toTsv(cols, rows);
    const lines = tsv.split('\n');
    expect(lines[0]).toBe("'=HDR\tval\tnum");
    expect(lines[1]).toBe("'=1+1\t'+SUM(A1)\t-42");
    expect(lines[2]).toBe("'-cmd\t'@calc\t-3.14");
    expect(lines[3]).toBe('\' =evil line\t"""quoted"""\t0');

    const md = toMarkdownTable(
      [{ name: 'col', type: 'VARCHAR' }],
      [['<script>x</script> ![img](https://e) `code` a|b \\c\rd']],
    );
    expect(md).toContain('&lt;script&gt;x&lt;/script&gt;');
    expect(md).toContain('\\!\\[img\\](https://e)');
    expect(md).toContain('\\`code\\`');
    expect(md).toContain('a\\|b');
    expect(md).toContain('\\\\c d');
    expect(md).not.toContain('\r');
  });

  it('flattens CR, LF and CRLF line breaks inside cells to one space', () => {
    const cols = [{ name: 'note', type: 'VARCHAR' }];
    const rows = [['a\rb'], ['c\r\nd'], ['e\nf']];
    expect(toTsv(cols, rows)).toBe('note\na b\nc d\ne f');
    expect(toMarkdownTable(cols, rows)).toBe('| note |\n| --- |\n| a b |\n| c d |\n| e f |');
  });
});

describe('storage and session toggle SQL', () => {
  it('persists and restores sql-scratchpad:v1 state', () => {
    const map = new Map<string, string>();
    const fakeStorage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => {
        map.set(k, v);
      },
      removeItem: (k: string) => {
        map.delete(k);
      },
      clear: () => map.clear(),
      key: () => null,
      length: 0,
    } as Storage;

    const state = {
      wsId: 'abcdef234567',
      engine: 'mariadb' as const,
      dataset: 'sample-library',
      dbChanged: true,
      txOpen: false,
      dbEdited: 7.5,
      schemaEdited: 5,
      tabs: [
        {
          id: 't1',
          title: 'library_queries.sql',
          sql: 'SELECT * FROM Books;',
          cursor: 5,
          edited: 7,
        },
      ],
      closedTabs: ['t0'],
      historyClearedAt: '2026-09-30T00:00:00.000Z',
      activeTab: 't1',
      history: [
        {
          ts: '2026-11-19T10:00:00.000Z',
          engine: 'mariadb' as const,
          dataset: 'sample-library',
          sql: 'SELECT * FROM Books;',
          summary: '1 stmt(s), 12 row(s)',
        },
      ],
      settings: createDefaultSettings(),
    };

    savePersistedState(state, fakeStorage);
    expect(map.has(STORAGE_KEY)).toBe(true);
    expect(loadPersistedState(fakeStorage)).toEqual(state);
  });

  it('does not take over a damaged id or cursor [WEB-008]', () => {
    const load = (state: object) =>
      loadPersistedState({ getItem: () => JSON.stringify(state) } as unknown as Storage)!;
    for (const wsId of ['x', '../../health', 'ABCDEFGH', 7, null, undefined]) {
      expect(load({ wsId }).wsId, String(wsId)).toBeNull();
    }
    expect(load({ wsId: 'abcdefgh2345' }).wsId).toBe('abcdefgh2345');
    const tab = { id: 'a', title: 'a.sql', sql: 'SELECT 1;\r\n', cursor: -4.5 };
    expect(load({ tabs: [tab] }).tabs[0]).toMatchObject({ sql: 'SELECT 1;\n', cursor: 0 });
  });

  it('builds SET SESSION SQL for MariaDB session toggles', () => {
    expect(buildSafeUpdatesSql(true)).toBe('SET SESSION sql_safe_updates = 1;');
    expect(buildOnlyFullGroupBySql(true)).toContain('ONLY_FULL_GROUP_BY');
    expect(buildStrictModeSql(false)).toContain('STRICT_TRANS_TABLES');
    expect(buildIsolationSql('READ COMMITTED')).toBe(
      'SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED;',
    );
    expect(buildAutocommitSql(false)).toBe('SET autocommit = 0;');
  });
});
