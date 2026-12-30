import { afterEach, describe, expect, it, vi } from 'vitest';
import { saveSqlFile, toSqlFileName } from './sql-file';

afterEach(() => {
  Reflect.deleteProperty(window, 'showSaveFilePicker');
});

describe('saveSqlFile', () => {
  it('does not append a second extension when the name ends in .SQL', async () => {
    const showSaveFilePicker = vi.fn().mockResolvedValue({
      createWritable: vi.fn().mockResolvedValue({
        write: vi.fn(),
        close: vi.fn(),
      }),
    });
    Object.defineProperty(window, 'showSaveFilePicker', {
      configurable: true,
      value: showSaveFilePicker,
    });

    await saveSqlFile('REPORT.SQL', 'SELECT 1;');

    expect(showSaveFilePicker).toHaveBeenCalledWith(
      expect.objectContaining({ suggestedName: 'REPORT.SQL' }),
    );
  });
});

describe('toSqlFileName', () => {
  it.each([
    ['homework_3', 'homework_3.sql'],
    ['REPORT.SQL', 'REPORT.SQL'],
    ['Week 2/Task: 1?', 'Week 2_Task_ 1_.sql'],
    ['漢字 名前', '漢字 名前.sql'],
    ['a\nb', 'a_b.sql'],
    ['.. foo', 'foo.sql'],
    ['..hidden.SQL', 'hidden.SQL'],
  ])('normalizes %s to %s', (raw, expected) => {
    expect(toSqlFileName(raw, 'old.sql')).toBe(expected);
  });

  it.each(['..', '   ', '.sql', '..sql', '.   .sql'])(
    'keeps the previous name when %j becomes empty',
    (raw) => {
      expect(toSqlFileName(raw, 'old.sql')).toBe('old.sql');
    },
  );

  it('limits the complete filename to 100 UTF-16 code units without splitting surrogate pairs', () => {
    const name = toSqlFileName('a'.repeat(140), 'old.sql');

    expect(name).toHaveLength(100);
    expect(name).toBe(`${'a'.repeat(96)}.sql`);

    const astral = toSqlFileName(`a${'🧪'.repeat(60)}`, 'old.sql');
    expect(astral.length).toBeLessThanOrEqual(100);
    expect(astral).toBe(`a${'🧪'.repeat(47)}.sql`);
    expect(astral).not.toMatch(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
    );
  });
});
