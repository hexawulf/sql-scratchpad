import { describe, expect, it } from 'vitest';
import type { ColumnMeta, SchemaTree } from '@sql-scratchpad/shared';
import { computeColumnWidths, MAX_COL_CHARS, MIN_COL_CHARS } from './column-widths';
import {
  findDidYouMean,
  replaceTypoInStatement,
  replaceTypoOnce,
  stripWorkspacePrefix,
} from './did-you-mean';

describe('WP7 column widths', () => {
  const cols: ColumnMeta[] = [
    { name: 'id', type: 'LONG' },
    { name: 'title', type: 'VAR_STRING' },
    { name: 'notes', type: 'VAR_STRING' },
  ];

  it('measures header and first 100 rows within 8..60 chars and is deterministic', () => {
    const rows = Array.from({ length: 150 }, (_, i) => [
      i + 1,
      'Short',
      i === 120 ? 'x'.repeat(200) : 'medium text here',
    ]);
    const w1 = computeColumnWidths(cols, rows, 400, 8);
    const w2 = computeColumnWidths(cols, rows, 400, 8);
    expect(w1).toEqual(w2);
    // Row 120 (past first 100 rows) did not bloat column 2
    expect(w1[2]!).toBeLessThan(Math.round(MAX_COL_CHARS * 8 + 22));
    // Minimum width respects 8 chars
    expect(w1[0]!).toBeGreaterThanOrEqual(Math.round(MIN_COL_CHARS * 8 + 22));
  });

  it('gives spare width first to columns cut above 60 chars', () => {
    const rows = [[1, 'ok', 'a'.repeat(120)]];
    const tight = computeColumnWidths(cols, rows, 400, 8);
    const wide = computeColumnWidths(cols, rows, 1200, 8);
    // Truncated column 'notes' gets significantly more width than short 'id'
    expect(wide[2]! - tight[2]!).toBeGreaterThan(wide[0]! - tight[0]!);
  });
});

describe('WP7 did-you-mean and workspace prefix stripping', () => {
  const schema: SchemaTree = {
    database: 'ws_abcdef',
    engine: 'mariadb',
    views: [],
    txOpen: false,
    tables: [
      {
        name: 'Books',
        columns: [
          { name: 'book_id', type: 'int', nullable: false, key: 'PRI', default: null, extra: '' },
          {
            name: 'title',
            type: 'varchar(100)',
            nullable: false,
            key: '',
            default: null,
            extra: '',
          },
          { name: 'Bücher_Nr', type: 'int', nullable: true, key: '', default: null, extra: '' },
        ],
        indexes: [],
        foreignKeys: [],
        triggers: [],
      },
      {
        name: 'Übungen',
        columns: [
          { name: 'id', type: 'int', nullable: false, key: 'PRI', default: null, extra: '' },
          { name: 'name', type: 'varchar(50)', nullable: false, key: '', default: null, extra: '' },
        ],
        indexes: [],
        foreignKeys: [],
        triggers: [],
      },
    ],
  };

  it('strips ws_ prefix from error messages', () => {
    expect(stripWorkspacePrefix("Table 'ws_c1a0a36bc3bf.Studnets' doesn't exist")).toBe(
      "Table 'Studnets' doesn't exist",
    );
    expect(stripWorkspacePrefix('Table `ws_123456`.Books')).toBe('Table Books');
  });

  it('suggests nearest table with capitals, backticks, and umlauts', () => {
    const s1 = findDidYouMean(
      1146,
      "Table 'ws_abc.Boks' doesn't exist",
      'SELECT * FROM Boks;',
      schema,
    );
    expect(s1).toEqual({ typo: 'Boks', suggestion: 'Books', canReplace: true });
    expect(replaceTypoOnce('SELECT * FROM Boks;', 'Boks', 'Books')).toBe('SELECT * FROM Books;');

    const s2 = findDidYouMean(
      1146,
      "Table 'ws_abc.Übunge' doesn't exist",
      'SELECT * FROM `Übunge`;',
      schema,
    );
    expect(s2).toEqual({ typo: 'Übunge', suggestion: 'Übungen', canReplace: true });
    expect(replaceTypoOnce('SELECT * FROM `Übunge`;', 'Übunge', 'Übungen')).toBe(
      'SELECT * FROM `Übungen`;',
    );
  });

  it('suggests column with umlauts and enforces distance <= 1 for short names (<= 4 chars)', () => {
    const col = findDidYouMean(
      1054,
      "Unknown column 'Bücher_N' in 'field list'",
      'SELECT Bücher_N FROM Books;',
      schema,
    );
    expect(col).toEqual({ typo: 'Bücher_N', suggestion: 'Bücher_Nr', canReplace: true });

    // Short name (<= 4 chars): distance 2 must NOT match 'name'
    const shortFar = findDidYouMean(
      1054,
      "Unknown column 'nxyz' in 'field list'",
      'SELECT nxyz FROM Übungen;',
      schema,
    );
    expect(shortFar).toBeNull();

    // Short name distance 1 DOES match 'name'
    const shortNear = findDidYouMean(
      1054,
      "Unknown column 'nme' in 'field list'",
      'SELECT nme FROM Übungen;',
      schema,
    );
    expect(shortNear).toEqual({ typo: 'nme', suggestion: 'name', canReplace: true });
  });

  it('sets canReplace=false when typo appears more than once, and returns null when no match exists', () => {
    const dup = findDidYouMean(
      1146,
      "Table 'ws_abc.Boks' doesn't exist",
      'SELECT * FROM Boks JOIN Boks b2;',
      schema,
    );
    expect(dup).toEqual({ typo: 'Boks', suggestion: 'Books', canReplace: false });
    expect(replaceTypoOnce('SELECT * FROM Boks JOIN Boks b2;', 'Boks', 'Books')).toBeNull();

    const none = findDidYouMean(
      1146,
      "Table 'ws_abc.CompletelyDifferent' doesn't exist",
      'SELECT * FROM CompletelyDifferent;',
      schema,
    );
    expect(none).toBeNull();
  });
});

describe('replaceTypoInStatement', () => {
  const failed = 'SELECT * FROM Studnets';

  it('fixes the statement that failed and leaves the rest of the tab', () => {
    const text = '-- Studnets\nSELECT 1 AS Studnets;\nSELECT * FROM Studnets;\n';
    expect(replaceTypoInStatement(text, failed, 'Studnets', 'Students')).toBe(
      '-- Studnets\nSELECT 1 AS Studnets;\nSELECT * FROM Students;\n',
    );
  });

  it('returns null when the statement is not in the text', () => {
    expect(
      replaceTypoInStatement('SELECT 1 AS Studnets', failed, 'Studnets', 'Students'),
    ).toBeNull();
    expect(replaceTypoInStatement('SELECT 1', '', 'Studnets', 'Students')).toBeNull();
  });
});
