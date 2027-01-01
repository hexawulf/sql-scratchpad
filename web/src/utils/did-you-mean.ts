import { endsDashes } from './sql-statement';
import type { SchemaTree } from '@sql-scratchpad/shared';

export interface DidYouMeanSuggestion {
  typo: string;
  suggestion: string;
  canReplace: boolean;
}

const WS_PREFIX_RE = /`?ws_[a-z0-9_]+`?\./gi;

/** Removes internal workspace schema prefixes (`ws_….`) from displayed error text. */
export function stripWorkspacePrefix(message: string): string {
  return message.replace(WS_PREFIX_RE, '');
}

/** Unicode-aware Levenshtein distance (counts code points, including umlauts). */
export function levenshtein(a: string, b: string): number {
  const s = [...a];
  const t = [...b];
  const m = s.length;
  const n = t.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  let curr = new Array<number>(n + 1);
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const si = s[i - 1]!;
    for (let j = 1; j <= n; j++) {
      const cost = si === t[j - 1]! ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n]!;
}

function extractTypo(
  errno: number | undefined,
  message: string,
): { kind: 'table' | 'column'; typo: string } | null {
  if (errno === 1146) {
    const m = /Table '(?:[^'.]+\.)?([^']+)' doesn't exist/i.exec(message);
    if (!m?.[1]) return null;
    return { kind: 'table', typo: m[1].replace(/^`|`$/g, '') };
  }
  if (errno === 1054) {
    const m = /Unknown column '([^']+)'/i.exec(message);
    if (!m?.[1]) return null;
    const raw = m[1].replace(/^`|`$/g, '');
    const dot = raw.lastIndexOf('.');
    const name = dot >= 0 ? raw.slice(dot + 1) : raw;
    return name ? { kind: 'column', typo: name.replace(/^`|`$/g, '') } : null;
  }
  return null;
}

interface IdentSpan {
  start: number;
  end: number;
  quoted: boolean;
}

const IDENT_CHAR_RE = /[\p{L}\p{N}_$]/u;

/** Finds all identifier occurrences matching `target` (outside SQL strings & comments). */
export function findIdentifierSpans(sql: string, target: string): IdentSpan[] {
  const spans: IdentSpan[] = [];
  const want = target.toLocaleLowerCase();
  const n = sql.length;
  let i = 0;

  while (i < n) {
    const ch = sql[i]!;
    const next = i + 1 < n ? sql[i + 1]! : '';

    // -- comment
    if (ch === '-' && next === '-' && endsDashes(sql[i + 2])) {
      i += 2;
      while (i < n && sql[i] !== '\n') i += 1;
      continue;
    }
    // # comment
    if (ch === '#') {
      i += 1;
      while (i < n && sql[i] !== '\n') i += 1;
      continue;
    }
    // /* ... */ comment
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(sql[i] === '*' && i + 1 < n && sql[i + 1] === '/')) i += 1;
      i = Math.min(n, i + 2);
      continue;
    }
    // String literal
    if (ch === "'" || ch === '"') {
      const q = ch;
      i += 1;
      while (i < n) {
        if (sql[i] === '\\' && i + 1 < n) {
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
    // Backticked identifier
    if (ch === '`') {
      const start = i;
      i += 1;
      let inner = '';
      while (i < n) {
        if (sql[i] === '`') {
          if (sql[i + 1] === '`') {
            inner += '`';
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        inner += sql[i]!;
        i += 1;
      }
      if (inner.toLocaleLowerCase() === want) {
        spans.push({ start, end: i, quoted: true });
      }
      continue;
    }
    // Bare identifier (Unicode-aware for umlauts, etc.)
    if (IDENT_CHAR_RE.test(ch)) {
      const start = i;
      while (i < n && IDENT_CHAR_RE.test(sql[i]!)) i += 1;
      const word = sql.slice(start, i);
      if (word.toLocaleLowerCase() === want) {
        spans.push({ start, end: i, quoted: false });
      }
      continue;
    }
    i += 1;
  }

  return spans;
}

function formatReplacement(name: string, wasQuoted: boolean): string {
  const needsQuotes = wasQuoted || !/^[\p{L}_][\p{L}\p{N}_$]*$/u.test(name);
  if (!needsQuotes) return name;
  return `\`${name.replaceAll('`', '``')}\``;
}

/** Replaces the typo in SQL only when it appears exactly once as an identifier. */
export function replaceTypoOnce(sql: string, typo: string, suggestion: string): string | null {
  const spans = findIdentifierSpans(sql, typo);
  if (spans.length !== 1) return null;
  const span = spans[0]!;
  return `${sql.slice(0, span.start)}${formatReplacement(suggestion, span.quoted)}${sql.slice(span.end)}`;
}

/** Replaces the typo in the statement that failed. Returns null if the text does not hold it. */
export function replaceTypoInStatement(
  text: string,
  statement: string,
  typo: string,
  suggestion: string,
): string | null {
  const at = statement ? text.indexOf(statement) : -1;
  const fixed = at < 0 ? null : replaceTypoOnce(statement, typo, suggestion);
  return fixed === null ? null : text.slice(0, at) + fixed + text.slice(at + statement.length);
}

/** Finds the closest matching table or column name for MariaDB errors 1146 / 1054. */
export function findDidYouMean(
  errno: number | undefined,
  message: string,
  sql: string,
  schema: SchemaTree | null,
): DidYouMeanSuggestion | null {
  if (!schema) return null;
  const parsed = extractTypo(errno, message);
  if (!parsed || !parsed.typo) return null;

  const { kind, typo } = parsed;
  const maxDist = [...typo].length <= 4 ? 1 : 2;
  const candidates: string[] = [];
  if (kind === 'table') {
    for (const t of schema.tables) candidates.push(t.name);
    for (const v of schema.views) candidates.push(v.name);
  } else {
    const seen = new Set<string>();
    for (const t of schema.tables) {
      for (const c of t.columns) {
        if (!seen.has(c.name)) {
          seen.add(c.name);
          candidates.push(c.name);
        }
      }
    }
  }

  const typoLower = typo.toLocaleLowerCase();
  let best: { name: string; ciDist: number; exactDist: number } | null = null;
  for (const name of candidates) {
    const nameLower = name.toLocaleLowerCase();
    // Exact identical name (same case) is not a typo suggestion
    if (name === typo) continue;
    const ciDist = levenshtein(typoLower, nameLower);
    if (ciDist > maxDist) continue;
    const exactDist = levenshtein(typo, name);
    if (
      !best ||
      ciDist < best.ciDist ||
      (ciDist === best.ciDist && exactDist < best.exactDist) ||
      (ciDist === best.ciDist && exactDist === best.exactDist && name.localeCompare(best.name) < 0)
    ) {
      best = { name, ciDist, exactDist };
    }
  }

  if (!best) return null;
  const spans = findIdentifierSpans(sql, typo);
  return {
    typo,
    suggestion: best.name,
    canReplace: spans.length === 1,
  };
}
