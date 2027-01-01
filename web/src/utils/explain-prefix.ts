/**
 * As in sql-statement.ts. An import of that file from this one, which loads later, would make one
 * more file for the start of the page.
 */
function endsDashes(ch: string | undefined): boolean {
  return ch === undefined || ch <= ' ' || ch === '\x7f';
}

export type ExplainDecision =
  | { kind: 'analyze'; sql: string; normalized: string }
  | { kind: 'explain'; sql: string; normalized: string }
  | { kind: 'passthrough'; sql: string }
  /** MariaDB has no plan for it, so the app says what it does. */
  | { kind: 'describe'; sql: string }
  | { kind: 'refused'; reason: string };

/**
 * Splits SQL into top-level semicolon-delimited statements while ignoring strings,
 * backtick identifiers, and comments. Detects executable conditional comments anywhere.
 */
function scanStatements(raw: string): {
  statements: string[];
  hasConditionalComment: boolean;
  hasDelimiterLine: boolean;
} {
  const statements: string[] = [];
  let hasConditionalComment = false;
  let hasDelimiterLine = false;
  /** Only blanks since the last line start: here the server reads a DELIMITER line. */
  let atLineStart = true;
  let start = 0;
  let i = 0;
  const n = raw.length;

  while (i < n) {
    const ch = raw[i]!;
    const next = i + 1 < n ? raw[i + 1]! : '';

    if (atLineStart && /^DELIMITER[ \t]/i.test(raw.slice(i, i + 10))) hasDelimiterLine = true;
    atLineStart = ch === '\n' || (atLineStart && /\s|\uFEFF/.test(ch));

    // Single-line -- comment
    if (ch === '-' && next === '-' && endsDashes(raw[i + 2])) {
      i += 2;
      while (i < n && raw[i] !== '\n') i += 1;
      continue;
    }

    // Single-line # comment
    if (ch === '#') {
      i += 1;
      while (i < n && raw[i] !== '\n') i += 1;
      continue;
    }

    // Block comment /* ... */ or conditional /*! ... */ / /*M! ... */
    if (ch === '/' && next === '*') {
      if (raw[i + 2] === '!' || (raw[i + 2] === 'M' && raw[i + 3] === '!')) {
        hasConditionalComment = true;
      }
      i += 2;
      while (i < n && !(raw[i] === '*' && i + 1 < n && raw[i + 1] === '/')) i += 1;
      i = Math.min(n, i + 2);
      continue;
    }

    // Backtick identifier
    if (ch === '`') {
      i += 1;
      while (i < n) {
        if (raw[i] === '`') {
          if (raw[i + 1] === '`') {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    // Single or double-quoted string
    if (ch === "'" || ch === '"') {
      const q = ch;
      i += 1;
      while (i < n) {
        if (raw[i] === '\\' && i + 1 < n) {
          i += 2;
          continue;
        }
        if (raw[i] === q) {
          if (raw[i + 1] === q) {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (ch === ';') {
      const piece = raw.slice(start, i);
      if (stripLeadingComments(piece).length > 0) statements.push(piece.trim());
      start = i + 1;
    }
    i += 1;
  }

  const tail = raw.slice(start);
  if (stripLeadingComments(tail).length > 0) statements.push(tail.trim());
  return { statements, hasConditionalComment, hasDelimiterLine };
}

/** Strips leading BOM, whitespace, and non-conditional comments (--, #, /* ... *\/). */
export function stripLeadingComments(raw: string): string {
  let i = raw.charCodeAt(0) === 0xfeff ? 1 : 0;
  const n = raw.length;
  while (i < n) {
    while (i < n && /\s/.test(raw[i]!)) i += 1;
    if (i >= n) break;
    const ch = raw[i]!;
    const next = i + 1 < n ? raw[i + 1]! : '';
    if (ch === '-' && next === '-' && endsDashes(raw[i + 2])) {
      i += 2;
      while (i < n && raw[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '#') {
      i += 1;
      while (i < n && raw[i] !== '\n') i += 1;
      continue;
    }
    if (
      ch === '/' &&
      next === '*' &&
      raw[i + 2] !== '!' &&
      !(raw[i + 2] === 'M' && raw[i + 3] === '!')
    ) {
      i += 2;
      while (i < n && !(raw[i] === '*' && i + 1 < n && raw[i + 1] === '/')) i += 1;
      i = Math.min(n, i + 2);
      continue;
    }
    break;
  }
  return raw.slice(i).trim();
}

/** Finds the main statement keyword after WITH [RECURSIVE] cte(...) AS (...), ... */
function keywordAfterWith(sql: string): string | null {
  let i = 4; // after 'WITH'
  const n = sql.length;

  const skipWsAndComments = (): void => {
    while (i < n) {
      if (/\s/.test(sql[i]!)) {
        i += 1;
      } else if (sql[i] === '-' && sql[i + 1] === '-' && endsDashes(sql[i + 2])) {
        i += 2;
        while (i < n && sql[i] !== '\n') i += 1;
      } else if (sql[i] === '#') {
        i += 1;
        while (i < n && sql[i] !== '\n') i += 1;
      } else if (sql[i] === '/' && sql[i + 1] === '*') {
        i += 2;
        while (i < n && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1;
        i = Math.min(n, i + 2);
      } else {
        break;
      }
    }
  };

  const skipBalancedParens = (): boolean => {
    if (sql[i] !== '(') return false;
    let depth = 0;
    while (i < n) {
      // A comment can hold a quote or a bracket.
      skipWsAndComments();
      if (i >= n) break;
      const ch = sql[i]!;
      if (ch === "'" || ch === '"' || ch === '`') {
        const q = ch;
        i += 1;
        while (i < n) {
          if (q !== '`' && sql[i] === '\\' && i + 1 < n) {
            i += 2;
            continue;
          }
          if (sql[i] === q) {
            if (sql[i + 1] === q) {
              i += 2;
              continue;
            }
            i += 1;
            break;
          }
          i += 1;
        }
        continue;
      }
      if (ch === '(') depth += 1;
      else if (ch === ')') {
        depth -= 1;
        if (depth === 0) {
          i += 1;
          return true;
        }
      }
      i += 1;
    }
    return false;
  };

  const readWord = (): string => {
    skipWsAndComments();
    if (sql[i] === '`') {
      const s = i;
      i += 1;
      while (i < n) {
        if (sql[i] === '`') {
          if (sql[i + 1] === '`') {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      return sql.slice(s, i);
    }
    const m = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(sql.slice(i));
    if (!m) return '';
    i += m[0].length;
    return m[0];
  };

  skipWsAndComments();
  const maybeRecursive = /^RECURSIVE\b/i.exec(sql.slice(i));
  if (maybeRecursive) i += maybeRecursive[0].length;

  for (;;) {
    // CTE name
    const name = readWord();
    if (!name) return null;
    skipWsAndComments();
    // Optional column list (col1, col2)
    if (sql[i] === '(') {
      if (!skipBalancedParens()) return null;
      skipWsAndComments();
    }
    // AS
    const asWord = readWord();
    if (asWord.toUpperCase() !== 'AS') return null;
    skipWsAndComments();
    // Optional NOT MATERIALIZED / MATERIALIZED
    const ahead = /^(?:NOT\s+)?MATERIALIZED\b/i.exec(sql.slice(i));
    if (ahead) {
      i += ahead[0].length;
      skipWsAndComments();
    }
    // CTE body (...)
    if (!skipBalancedParens()) return null;
    skipWsAndComments();
    if (sql[i] === ',') {
      i += 1;
      continue;
    }
    // Main statement keyword (possibly preceded by '(')
    while (sql[i] === '(') {
      i += 1;
      skipWsAndComments();
    }
    const main = readWord();
    return main ? main.toUpperCase() : null;
  }
}

const ROUTINE_RE =
  /^CREATE\s+(?:OR\s+REPLACE\s+)?(?:DEFINER\s*=\s*\S+\s+)?(?:AGGREGATE\s+)?(?:PROCEDURE|FUNCTION|TRIGGER|EVENT)\b/i;
const EXPLAIN_PREFIX_RE = /^(?:EXTENDED\b|PARTITIONS\b|FORMAT\s*=\s*\w+)\s*/i;
const NO_PLAN_RE = /^(?:CREATE|ALTER|DROP|TRUNCATE|RENAME)\s/i;

/**
 * Decides how Explain should run a SQL fragment (and whether a query is a single
 * read-only SELECT/WITH for WP5b exercise links).
 */
export function classifyForExplain(rawSql: string, afterAnalyze = false): ExplainDecision {
  const { statements, hasConditionalComment, hasDelimiterLine } = scanStatements(rawSql);
  if (hasConditionalComment) {
    return { kind: 'refused', reason: 'Explain does not support conditional comments.' };
  }
  if (statements.length === 0) {
    return { kind: 'refused', reason: 'There is no statement to explain.' };
  }
  // The body of a procedure or trigger has its own semicolons.
  const start = stripLeadingComments(rawSql).replace(/^DELIMITER[ \t]+\S+\s*/i, '');
  if (ROUTINE_RE.test(start)) return { kind: 'describe', sql: start };
  // After a DELIMITER line, the server finds statements that this scan does not see.
  if (statements.length > 1 || hasDelimiterLine) {
    return { kind: 'refused', reason: 'Explain works on one statement at a time.' };
  }

  const cleaned = stripLeadingComments(statements[0]!);
  if (!cleaned) {
    return { kind: 'refused', reason: 'There is no statement to explain.' };
  }

  // Skip leading opening parentheses (e.g. `(SELECT 1) UNION (SELECT 2)`)
  let inner = cleaned;
  while (inner.startsWith('(')) inner = stripLeadingComments(inner.slice(1));
  const kwMatch = /^([A-Za-z]+)/.exec(inner);
  const keyword = kwMatch?.[1]?.toUpperCase() ?? '';
  const normalized = cleaned.replace(/\s+/g, ' ').trim();

  if (keyword === 'EXPLAIN' || keyword === 'DESCRIBE' || keyword === 'DESC') {
    const rest = stripLeadingComments(inner.slice(keyword.length)).replace(EXPLAIN_PREFIX_RE, '');
    // MariaDB answers EXPLAIN CREATE TABLE with a syntax error.
    return NO_PLAN_RE.test(rest)
      ? { kind: 'describe', sql: rest }
      : { kind: 'passthrough', sql: cleaned };
  }
  if (keyword === 'ANALYZE') {
    // ANALYZE runs the statement. Explain must never change data.
    let rest = stripLeadingComments(inner.slice(keyword.length));
    if (/^(?:(?:LOCAL|NO_WRITE_TO_BINLOG)\s+)?TABLE\b/i.test(rest)) {
      return { kind: 'passthrough', sql: cleaned };
    }
    const runs: ExplainDecision = {
      kind: 'refused',
      reason: 'ANALYZE runs the statement. Remove ANALYZE to see the plan, or press Run.',
    };
    if (afterAnalyze) return runs;
    const format = /^FORMAT\s*=\s*\w+/i.exec(rest);
    if (format) rest = rest.slice(format[0].length);
    return classifyForExplain(rest, true).kind === 'analyze'
      ? { kind: 'passthrough', sql: cleaned }
      : runs;
  }
  if (keyword === 'SELECT') {
    return { kind: 'analyze', sql: `ANALYZE FORMAT=JSON ${cleaned}`, normalized };
  }
  if (keyword === 'WITH') {
    const mainKw = keywordAfterWith(inner);
    if (mainKw === 'INSERT' || mainKw === 'UPDATE' || mainKw === 'DELETE' || mainKw === 'REPLACE') {
      return { kind: 'explain', sql: `EXPLAIN FORMAT=JSON ${cleaned}`, normalized };
    }
    if (mainKw === 'SELECT' || mainKw === 'VALUES' || mainKw === 'TABLE') {
      return { kind: 'analyze', sql: `ANALYZE FORMAT=JSON ${cleaned}`, normalized };
    }
    return { kind: 'refused', reason: 'Explain does not know this statement after WITH.' };
  }
  if (
    keyword === 'INSERT' ||
    keyword === 'UPDATE' ||
    keyword === 'DELETE' ||
    keyword === 'REPLACE'
  ) {
    return { kind: 'explain', sql: `EXPLAIN FORMAT=JSON ${cleaned}`, normalized };
  }

  return { kind: 'describe', sql: cleaned };
}

/** True only when rawSql is a single SELECT or WITH ... SELECT statement (used by WP5b). */
export function isSingleReadOnlyQuery(rawSql: string): boolean {
  return classifyForExplain(rawSql).kind === 'analyze';
}
