// @vitest-environment node
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import type { StatementResult } from '@sql-scratchpad/shared';
import {
  MAX_LINK_CHARS,
  ShareLinkError,
  createShareLink,
  previewBlocks,
  readShareFragment,
  showHiddenChars,
} from './share-link';
import { changesDatabase, countStatements, mayChangeDatabase } from './sql-statement';

const BASE = 'https://sql.example/';
const KNOWN = ['empty', 'sample-library'];
const good = { v: 1, dataset: 'empty', title: 'a.sql', sql: 'SELECT 1;' };
const pack = (data: string | Buffer) => `#q=1.${gzipSync(data).toString('base64url')}`;

describe('share links', () => {
  it('brings back exactly what went in', async () => {
    const query = {
      dataset: 'sample-library',
      title: '漢字 <img src=x onerror=alert(1)>.sql',
      sql: "SELECT '😀', '\u0000', '\\\\';\r\n-- end",
      setup: 'CREATE TABLE t (id INT);\n-- Export complete\n',
    };
    const { link, length } = await createShareLink(BASE, query);
    expect(link).toMatch(/^https:\/\/sql\.example\/#q=1\.[\w-]+$/);
    expect(link!.length).toBe(length);
    expect(await readShareFragment(new URL(link!).hash, KNOWN)).toEqual({
      ...query,
      sql: query.sql.replace('\r\n', '\n'), // as the editor does
    });
  });

  it('a carriage return cannot hide a statement [WEB-001]', async () => {
    const sql = `SELECT 1; -- list${'\r'.repeat(60)}DROP TABLE Loans;`;
    const hash = pack(JSON.stringify({ ...good, sql, setup: sql }));
    const query = await readShareFragment(hash, KNOWN);
    expect(query.sql).toBe(`SELECT 1; -- list${'\n'.repeat(60)}DROP TABLE Loans;`);
    expect(countStatements(query.sql)).toBe(2);
    // The tables are loaded as they are, where a \r does not end the comment.
    expect(query.setup).toBe(sql);
    expect(showHiddenChars(sql)).toContain('list⟨U+000D⟩⟨U+000D⟩');
    expect(showHiddenChars('a\r\nb')).toBe('a\r\nb');
  });

  it('splits a preview into short blocks without losing a character', () => {
    const lines = Array.from({ length: 900 }, (_, i) => `SELECT ${i}; -- ا b 😀\n`).join('');
    const oneLine = 'א a😀'.repeat(30_000);
    for (const text of [lines, oneLine, lines + oneLine + lines, '\n', 'x', '\n\n\n']) {
      const blocks = previewBlocks(text);
      expect(blocks.join('').replaceAll('⟨same line⟩', '')).toBe(text);
      expect(Math.max(...blocks.map((b) => [...b].length))).toBeLessThanOrEqual(2011);
      expect(blocks.some((b) => /^[\udc00-\udfff]/.test(b))).toBe(false);
    }
    expect(previewBlocks(lines).every((b) => b.endsWith('\n'))).toBe(true);
    expect(previewBlocks('')).toEqual([]);
  });

  it('marks what could move SQL out of sight [WEB-005]', () => {
    const show = (text: string): string => previewBlocks(text).join('');
    expect(show(`SELECT 1;${' '.repeat(500)}DROP TABLE t;`)).toBe(
      'SELECT 1;⟨500 spaces⟩DROP TABLE t;',
    );
    expect(show(`${'\u3000\t'.repeat(100)}DROP`)).toBe('⟨200 spaces⟩DROP');
    expect(show(`SELECT 1;\n${' \n'.repeat(500)}DROP TABLE t;`)).toBe(
      'SELECT 1;\n⟨500 empty lines⟩\nDROP TABLE t;',
    );
    const normal = `CREATE TABLE t (\n${' '.repeat(40)}id INT\n);\n\n\n\n\n\nSELECT 1;`;
    expect(show(normal)).toBe(normal);
    // A cut inside of a line must not look like the start of a line.
    expect(previewBlocks(`DELETE FROM t -- ${'x'.repeat(1983)}WHERE id = 1`)[1]).toBe(
      '⟨same line⟩WHERE id = 1',
    );
    const started = performance.now();
    for (const part of [' ', '\t\n', ' '.repeat(40) + 'x', '\n', ' '.repeat(41), '\r']) {
      show(part.repeat(1_000_000 / part.length));
    }
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it('makes no link of more than 8,000 characters', async () => {
    const noise = (n: number) =>
      Array.from({ length: n }, (_, i) => ((i * 7919 + 13) ** 3 % 99991).toString(36)).join(' ');
    const long = await createShareLink(BASE, { ...good, sql: noise(9000) });
    expect(long.link).toBeNull();
    expect(long.length).toBeGreaterThan(MAX_LINK_CHARS);
    // Small as a link, but the reader would refuse to unpack it.
    const bomb = await createShareLink(BASE, { ...good, setup: 'x'.repeat(1_100_000) });
    expect(bomb.link).toBeNull();
  });

  it.each([
    ['nothing', '#q='],
    ['no version', '#q=abc'],
    ['not base64url', '#q=1.a+b/'],
    ['not gzip', '#q=1.AAAA'],
    ['cut off', pack(JSON.stringify(good)).slice(0, -12)],
    ['text after the end', pack(JSON.stringify(good)) + 'AAAA'],
    ['not JSON', pack('{')],
    ['null', pack('null')],
    ['a list', pack('[]')],
    ['not UTF-8', pack(Buffer.from([0x22, 0xff, 0x22]))],
    ['an extra field', pack(JSON.stringify({ ...good, run: true }))],
    ['a missing field', pack(JSON.stringify({ ...good, sql: undefined }))],
    ['a wrong type', pack(JSON.stringify({ ...good, setup: null }))],
    ['a long title', pack(JSON.stringify({ ...good, title: 'x'.repeat(101) }))],
    ['another version inside', pack(JSON.stringify({ ...good, v: 2 }))],
  ])('refuses a damaged link: %s', async (_, hash) => {
    const refused = expect(readShareFragment(hash, KNOWN)).rejects;
    await refused.toBeInstanceOf(ShareLinkError);
    await expect(readShareFragment(hash, KNOWN)).rejects.toThrow('damaged or incomplete');
  });

  it('says what is wrong with other links', async () => {
    const hash = pack(JSON.stringify(good));
    await expect(readShareFragment(hash.replace('1.', '3.'), KNOWN)).rejects.toThrow(
      'another version',
    );
    await expect(readShareFragment(hash.replace('1.', '2.'), KNOWN)).rejects.toThrow(
      'damaged or incomplete',
    );
    await expect(readShareFragment(hash, ['sample-library'])).rejects.toThrow('does not have');
    const bomb = pack(Buffer.alloc(200 * 1024 * 1024, 32));
    const before = process.memoryUsage().arrayBuffers;
    await expect(readShareFragment(bomb, KNOWN)).rejects.toThrow('more than 1 MB');
    expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(20 * 1024 * 1024);
  });

  it('round-trips version 2 exercise links and validates all fields strictly', async () => {
    const v2Input = {
      dataset: 'sample-library',
      title: 'ignored-secret-title.sql',
      sql: '-- starter\n',
      task: 'Return all books\u202e.',
      check: {
        salt: 'salt_123',
        columns: ['title', 'author\u200b'],
        rows: 5,
        ordered: false,
        set: 'AAAAAAAAAAAAAAAAAAAAAA',
      },
    };
    const { link } = await createShareLink(BASE, v2Input);
    expect(link).toMatch(/^https:\/\/sql\.example\/#q=2\.[\w-]+$/);
    const parsed = await readShareFragment(new URL(link!).hash, KNOWN);
    expect(parsed.title).toBe('exercise.sql');
    expect(parsed.sql).toBe('-- starter\n');
    expect(parsed.task).toContain('⟨U+202E⟩');
    expect(parsed.check?.columns[1]).toContain('⟨U+200B⟩');
    expect(parsed.check?.seq).toBeUndefined();

    // Version 1 stays byte-for-byte unchanged
    const v1 = await createShareLink(BASE, { dataset: 'empty', title: 'a.sql', sql: 'SELECT 1;' });
    expect(v1.link).toMatch(/^https:\/\/sql\.example\/#q=1\.[\w-]+$/);

    // Rejects damaged/wrong-typed/oversized v2 links
    const packV2 = (obj: unknown) => `#q=2.${gzipSync(JSON.stringify(obj)).toString('base64url')}`;
    const validObj = {
      v: 2,
      dataset: 'empty',
      title: 'exercise.sql',
      sql: '',
      task: 'Do X',
      check: {
        salt: 'abc',
        columns: ['a'],
        rows: 1,
        ordered: false,
        set: 'AAAAAAAAAAAAAAAAAAAAAA',
      },
    };
    const badCases = [
      packV2({ ...validObj, task: '   ' }),
      packV2({ ...validObj, task: 'x'.repeat(2001) }),
      packV2({ ...validObj, extraField: true }),
      packV2({ ...validObj, check: { ...validObj.check, extra: 1 } }),
      packV2({ ...validObj, check: { ...validObj.check, rows: -1 } }),
      packV2({ ...validObj, check: { ...validObj.check, rows: 1001 } }),
      packV2({ ...validObj, check: { ...validObj.check, rows: 1.5 } }),
      packV2({ ...validObj, check: { ...validObj.check, columns: [] } }),
      packV2({ ...validObj, check: { ...validObj.check, ordered: true } }),
      packV2({
        ...validObj,
        check: { ...validObj.check, ordered: false, seq: 'AAAAAAAAAAAAAAAAAAAAAA' },
      }),
      `#q=2.${'A'.repeat(MAX_LINK_CHARS)}`,
    ];
    for (const bad of badCases) {
      await expect(readShareFragment(bad, KNOWN)).rejects.toThrow('damaged or incomplete');
    }
  });

  it('shows characters that could hide SQL', () => {
    expect(showHiddenChars('a\u202Eb\u200Bc\u0007\n\t漢 👨‍👩‍👧')).toBe(
      'a⟨U+202E⟩b⟨U+200B⟩c⟨U+0007⟩\n\t漢 👨‍👩‍👧',
    );
    expect(showHiddenChars('\u{e0041}\u00ad\u3164\u2028\u2800')).toBe(
      '⟨U+E0041⟩⟨U+00AD⟩⟨U+3164⟩⟨U+2028⟩⟨U+2800⟩',
    );
    // They make a second name that looks like the first [WEB-009].
    expect(showHiddenChars('Loa\u200Dns Loans\uFE0F می\u200Cخواهم ❤\uFE0F')).toBe(
      'Loa⟨U+200D⟩ns Loans⟨U+FE0F⟩ می\u200Cخواهم ❤\uFE0F',
    );
  });

  it('counts statements and knows which ones change the database', () => {
    expect(countStatements('-- only a comment')).toBe(0);
    expect(countStatements("SELECT ';'; /* ; */ SELECT 2\n")).toBe(2);
    expect(countStatements('DELIMITER //\nCREATE TRIGGER t BEGIN a; b; END//\nDELIMITER ;')).toBe(
      1,
    );
    const changes = (sql: string, kind: StatementResult['kind'] = 'ok') =>
      changesDatabase([{ index: 0, sql, startLine: 1, kind, durationMs: 1 }]);
    for (const sql of [
      'INSERT INTO t VALUES (1)',
      '/* x */ drop table t',
      'CALL p()',
      'EXECUTE s',
      'BEGIN NOT ATOMIC CREATE TABLE t (id INT); END',
      'ANALYZE UPDATE t SET a = 1',
      'SET STATEMENT max_statement_time = 1 FOR DELETE FROM t',
      'SET /* c */ STATEMENT max_statement_time = 1 FOR DELETE FROM t',
    ]) {
      expect(changes(sql), sql).toBe(true);
    }
    expect(mayChangeDatabase('SELECT 1; INSERT INTO t VALUES (1);')).toBe(true);
    expect(mayChangeDatabase("SET @a = 1; -- DROP TABLE t\nSELECT 'DROP TABLE t';")).toBe(false);
    // One of these can fail after it has changed something.
    expect(changes('INSERT INTO t VALUES (1)', 'error')).toBe(false);
    expect(changes('CALL p()', 'error')).toBe(true);
    expect(changes('BEGIN NOT ATOMIC DELETE FROM t; SIGNAL SQLSTATE "45000"; END', 'error')).toBe(
      true,
    );
    for (const sql of [
      'SELECT 1',
      'set @a = 1',
      'BEGIN',
      'begin work -- now',
      'START TRANSACTION',
      'ANALYZE TABLE t',
      'ANALYZE FORMAT=JSON SELECT 1',
      'WITH x AS (SELECT 1) SELECT * FROM x',
    ]) {
      expect(changes(sql), sql).toBe(false);
    }
  });
});
