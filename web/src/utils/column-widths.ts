import type { ColumnMeta } from '@sql-scratchpad/shared';

export const MIN_COL_CHARS = 8;
export const MAX_COL_CHARS = 60;
export const SAMPLE_ROWS = 100;
const MAX_EXPANDED_CHARS = 240;
const CELL_PAD_PX = 22;
const ROW_NUM_WIDTH_PX = 48;

function measureCellChars(val: unknown): number {
  if (val === null || val === undefined) return 4; // "NULL"
  if (val === '') return 5; // "empty"
  const raw = typeof val === 'object' ? JSON.stringify(val) : String(val);
  const nl = raw.indexOf('\n');
  return nl >= 0 ? nl : raw.length;
}

/**
 * Computes deterministic pixel column widths from headers and the first 100 rows.
 * Each column gets 8..60 characters; spare container width goes first to truncated columns.
 */
export function computeColumnWidths(
  columns: ColumnMeta[],
  rows: unknown[][],
  containerWidthPx: number,
  charWidthPx = 7.6,
): number[] {
  if (columns.length === 0) return [];
  const limit = Math.min(rows.length, SAMPLE_ROWS);

  const rawChars = columns.map((c) => Math.max(MIN_COL_CHARS, c.name.length + 2));
  for (let r = 0; r < limit; r++) {
    const row = rows[r];
    if (!row) continue;
    for (let c = 0; c < columns.length; c++) {
      const len = measureCellChars(row[c]);
      if (len > rawChars[c]!) rawChars[c] = len;
    }
  }

  const baseChars = rawChars.map((n) => Math.min(Math.max(n, MIN_COL_CHARS), MAX_COL_CHARS));
  const widths = baseChars.map((ch) => Math.round(ch * charWidthPx + CELL_PAD_PX));

  const avail = Math.max(0, containerWidthPx - ROW_NUM_WIDTH_PX - 4);
  const total = widths.reduce((s, w) => s + w, 0);
  let spare = avail - total;

  if (spare > 0) {
    // First give spare width to columns that were cut above MAX_COL_CHARS.
    const needs = rawChars.map((n) =>
      n > MAX_COL_CHARS
        ? Math.round((Math.min(n, MAX_EXPANDED_CHARS) - MAX_COL_CHARS) * charWidthPx)
        : 0,
    );
    const totalNeed = needs.reduce((s, x) => s + x, 0);
    if (totalNeed > 0) {
      const grant = Math.min(spare, totalNeed);
      for (let i = 0; i < widths.length; i++) {
        if (needs[i]! > 0) {
          const add = Math.floor((grant * needs[i]!) / totalNeed);
          widths[i] = widths[i]! + add;
          spare -= add;
        }
      }
    }
    // If spare still remains, distribute evenly so the grid fills its container cleanly.
    if (spare > 0 && widths.length > 0) {
      const each = Math.floor(spare / widths.length);
      let rem = spare - each * widths.length;
      for (let i = 0; i < widths.length; i++) {
        widths[i] = widths[i]! + each + (rem > 0 ? 1 : 0);
        if (rem > 0) rem -= 1;
      }
    }
  }

  return widths;
}
