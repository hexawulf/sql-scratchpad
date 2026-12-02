import { describe, expect, it } from 'vitest';
import { formatSql } from './sql-format';

describe('formatSql (lazy formatter chunk)', () => {
  it('formats MariaDB SQL with upper-case keywords and 2-space indent', () => {
    expect(formatSql('select book_id,title from Books where book_id=101')).toBe(
      ['SELECT', '  book_id,', '  title', 'FROM', '  Books', 'WHERE', '  book_id = 101'].join('\n'),
    );
  });

  it('keeps MariaDB-specific syntax intact', () => {
    const out = formatSql('select `a` from t limit 1 offset 2');
    expect(out).toContain('`a`');
    expect(out).toMatch(/LIMIT\s+1\s+OFFSET\s+2/);
  });
});
