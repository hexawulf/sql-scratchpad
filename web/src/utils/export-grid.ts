import type { ColumnMeta } from '@sql-scratchpad/shared';

const NUMERIC_TYPE_RE =
  /^(TINY|SHORT|LONG|LONGLONG|INT|INT24|TINYINT|SMALLINT|MEDIUMINT|BIGINT|DECIMAL|NEWDECIMAL|NUMERIC|FLOAT|DOUBLE|REAL|BIT|YEAR)\b/i;

export function isNumericColumnType(type: string): boolean {
  return NUMERIC_TYPE_RE.test(type.trim());
}

export function isNumericValue(value: unknown): boolean {
  if (typeof value === 'number' || typeof value === 'bigint') return true;
  if (typeof value === 'string' && value.trim() !== '') {
    return /^-?\d+(\.\d+)?$/.test(value.trim());
  }
  return false;
}

const DECIMAL_RE = /^(-?)0*(\d*)(?:\.(\d*?)0*)?$/;

/** Compares by all digits: BIGINT and DECIMAL values can have more than a number can hold. */
export function compareNumeric(a: unknown, b: unknown): number {
  const x = DECIMAL_RE.exec(String(a).trim());
  const y = DECIMAL_RE.exec(String(b).trim());
  if (!x || !y) return Number(a) - Number(b); // 1e+30
  const [, xSign, xInt = '', xFrac = ''] = x;
  const [, ySign, yInt = '', yFrac = ''] = y;
  const xZero = xInt + xFrac === '';
  const yZero = yInt + yFrac === '';
  const sign = (s: string | undefined, zero: boolean): number => (zero ? 0 : s ? -1 : 1);
  const xs = sign(xSign, xZero);
  const ys = sign(ySign, yZero);
  if (xs !== ys) return xs - ys;
  const size =
    xInt.length - yInt.length ||
    (xInt > yInt ? 1 : xInt < yInt ? -1 : 0) ||
    (xFrac > yFrac ? 1 : xFrac < yFrac ? -1 : 0);
  return size * xs;
}

export function formatCellText(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

const FORMULA_PREFIX_RE = /^[=+\-@]/;

function escapeTsvCell(value: unknown): string {
  const raw = formatCellText(value);
  const hadLeadingControl = raw.startsWith('\t') || raw.startsWith('\r');
  let safe = raw.replace(/\t/g, ' ').replace(/\r\n|\r|\n/g, ' ');
  if (!isNumericValue(value) && (hadLeadingControl || FORMULA_PREFIX_RE.test(safe.trimStart()))) {
    safe = `'${safe}`;
  }
  if (safe.startsWith('"')) {
    safe = `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function toTsv(columns: ColumnMeta[], rows: unknown[][]): string {
  const header = columns.map((c) => escapeTsvCell(c.name)).join('\t');
  const body = rows.map((row) => columns.map((_, idx) => escapeTsvCell(row[idx])).join('\t'));
  return [header, ...body].join('\n');
}

function escapeMdCell(value: unknown): string {
  return formatCellText(value)
    .replace(/\r\n|\r|\n/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/([|`[\]!])/g, '\\$1')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function toMarkdownTable(columns: ColumnMeta[], rows: unknown[][]): string {
  if (columns.length === 0) return '';
  const header = `| ${columns.map((c) => escapeMdCell(c.name)).join(' | ')} |`;
  const sep = `| ${columns.map((c) => (isNumericColumnType(c.type) ? '---:' : '---')).join(' | ')} |`;
  const body = rows.map(
    (row) => `| ${columns.map((_, idx) => escapeMdCell(row[idx])).join(' | ')} |`,
  );
  return [header, sep, ...body].join('\n');
}
