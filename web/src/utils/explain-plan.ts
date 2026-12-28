import type { StatementDescription } from './explain-describe';

export interface PlanTableStep {
  kind: 'table';
  table: string;
  accessType: string;
  sentence: string;
  rowsRead: number;
  rowsReturned: number;
  estimated: boolean;
  stoppedAtRowCap: boolean;
  filteredPct: number | null;
  condition?: string;
  key?: string;
  ref?: string[];
  hint?: { message: string; condition?: string };
  /** The table only gets rows, for example with INSERT ... VALUES. */
  writeOnly?: true;
}

export interface PlanOpStep {
  kind: 'op';
  label: string;
  detail?: string;
  rows?: number;
  estimated: boolean;
}

export type PlanStep = PlanTableStep | PlanOpStep;

export interface ParsedPlan {
  estimated: boolean;
  stoppedAtRowCap: boolean;
  message?: string;
  totalRowsRead: number;
  /** MariaDB did lookups that it does not count, so the total is a lower limit. */
  uncounted: boolean;
  /** Rows of the result, or null when the plan does not tell them. */
  returnedRows: number | null;
  totalTimeMs: number | null;
  maxStepRows: number;
  steps: PlanStep[];
  /** Empty if MariaDB did not make a plan. */
  rawJson: string;
  /** What the statement does, for a statement without a plan of its own. */
  description?: StatementDescription;
}

const WS_PREFIX_RE = /\bws_[0-9a-f]+\./gi;

export function stripWsPrefix(text: string): string {
  return text.replace(WS_PREFIX_RE, '');
}

function accessSentence(accessType: string, key?: string): string {
  switch (accessType) {
    case 'const':
    case 'system':
    case 'eq_ref':
      return 'finds one row by key';
    case 'ref':
      return key ? `finds rows by index ${key}` : 'finds rows by index';
    case 'range':
      return key ? `reads a part of index ${key}` : 'reads a part of an index';
    case 'index':
      return 'reads the whole index';
    case 'ALL':
      return 'reads the whole table';
    case 'index_subquery':
    case 'unique_subquery':
      return key ? `looks up values in index ${key}` : 'looks up values in an index';
    default:
      return accessType || 'reads rows';
  }
}

function asNum(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

type Obj = Record<string, unknown>;
function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const LITERAL_OR_COMMENT_RE =
  /'(?:[^'\\]|\\.|'')*'|"(?:[^"\\]|\\.|"")*"|`(?:[^`]|``)*`|\/\*.*?\*\/|(?:--\s|#)[^\n]*/gs;
const CHANGES_ROW_COUNT_RE =
  /\b(?:GROUP|DISTINCT|DISTINCTROW|HAVING|LIMIT|FETCH|UNION|EXCEPT|INTERSECT|OVER|LEFT|RIGHT|WITH)\b|\b(?:COUNT|SUM|AVG|MIN|MAX|GROUP_CONCAT|STD\w*|VAR\w*|BIT_\w+|JSON_ARRAYAGG|JSON_OBJECTAGG)\s*\(/i;

/** True if the rows that leave the last join step are the rows of the result. */
function isPlainQuery(sql: string): boolean {
  const code = sql.replace(LITERAL_OR_COMMENT_RE, ' ');
  return !CHANGES_ROW_COUNT_RE.test(code) && (code.match(/\bSELECT\b/gi) ?? []).length === 1;
}

/** Run stops after this many rows. MariaDB reads one more to know that there are more. */
const ROW_CAP = 1000;

/** Rows of the result, only where the plan is sure to tell them. */
function resultRows(block: unknown, sql: string, tables: PlanTableStep[]): number | null {
  if (!isObj(block)) return null;
  if (isObj(block.filesort)) {
    const { r_limit: limit, r_output_rows: out } = block.filesort;
    return asNum(limit) === ROW_CAP + 1 && asNum(out) !== null
      ? Math.min(ROW_CAP, Math.round(asNum(out)!))
      : null;
  }
  if (!isPlainQuery(sql) || !Array.isArray(block.nested_loop)) return null;
  const last: unknown = block.nested_loop.at(-1);
  if (!isObj(last)) return null;
  const sorted = isObj(last.read_sorted_file) ? asNum(last.read_sorted_file.r_rows) : null;
  if (sorted !== null) return Math.min(ROW_CAP, Math.round(sorted));
  const lastTable = tables.at(-1);
  if (!lastTable || !isObj(last.table) || last.table.table_name !== lastTable.table) return null;
  return Math.min(ROW_CAP, lastTable.rowsReturned);
}

const OP_LABELS: Record<string, { label: string; detail?: string }> = {
  window_functions_computation: { label: 'Computes window function' },
  temporary_table: { label: 'Uses temporary table' },
  'block-nl-join': { label: 'Joins without an index', detail: 'block nested loop' },
  duplicates_removal: { label: 'Removes duplicates' },
};
const SUBQUERY_KEYS = new Set([
  'subqueries',
  'select_list_subqueries',
  'having_subqueries',
  'attached_subqueries',
]);

/**
 * Parses MariaDB 11.4 ANALYZE/EXPLAIN FORMAT=JSON output into readable plan steps.
 * It visits every node, also of a kind that it does not know, so that no table is left out.
 */
export function parseMariaDbPlan(rawJson: string, sql = ''): ParsedPlan {
  const root = JSON.parse(rawJson) as Obj;
  const steps: PlanStep[] = [];
  const hasRealMetrics = /"r_(?:rows|loops)":/.test(rawJson);
  let stoppedAtRowCap = false;
  let uncounted = false;
  let message: string | undefined;

  function addTable(t: Obj): void {
    if (typeof t.message === 'string' && !t.table_name) {
      message ??= stripWsPrefix(t.message);
      return;
    }
    if (typeof t.table_name !== 'string') return;

    const accessType = typeof t.access_type === 'string' ? t.access_type : '';
    const key = typeof t.key === 'string' ? t.key : undefined;
    const estRows = asNum(t.rows) ?? 0;
    const estLoops = asNum(t.loops) ?? 1;
    const rRows = asNum(t.r_rows);
    const rLoops = asNum(t.r_loops);
    const hasReal = 'r_rows' in t || 'r_loops' in t;
    const writeOnly = !hasReal && !accessType && !('rows' in t);

    let sentence = writeOnly ? 'gets the new rows' : accessSentence(accessType, key);
    let rowsRead: number;
    if (!hasReal) {
      rowsRead = Math.round(estRows * Math.max(1, estLoops));
    } else if (rRows === null || rLoops === 0) {
      // A const table is read before the query runs. MariaDB does not count subquery lookups.
      // All other tables without a loop were not read.
      const isConst = accessType === 'const' || accessType === 'system';
      rowsRead = isConst ? 1 : 0;
      if (accessType.endsWith('_subquery')) {
        uncounted = true;
        sentence += ' (not counted)';
      } else if (!isConst) {
        sentence = 'not read, no row got this far';
      }
    } else {
      rowsRead = Math.round(rRows * Math.max(1, rLoops ?? 1));
    }

    const rFiltered = asNum(t.r_filtered);
    const estFiltered = asNum(t.filtered);
    const filteredPct = hasReal
      ? (rFiltered ?? (accessType === 'const' || accessType === 'system' ? 100 : null))
      : estFiltered;
    const rowsReturned =
      filteredPct !== null ? Math.round((rowsRead * filteredPct) / 100) : rowsRead;

    const hitCap = hasReal && rRows === ROW_CAP + 1 && estRows > ROW_CAP + 1;
    if (hitCap) stoppedAtRowCap = true;

    const condition =
      typeof t.attached_condition === 'string' ? stripWsPrefix(t.attached_condition) : undefined;
    const ref = Array.isArray(t.ref)
      ? t.ref.filter((x): x is string => typeof x === 'string').map(stripWsPrefix)
      : undefined;

    let hint: PlanTableStep['hint'];
    if (accessType === 'ALL' && rowsRead >= 500 && filteredPct !== null && filteredPct < 20) {
      hint = {
        message: `Only ${Math.round(filteredPct)} % of the rows were needed. An index on the column in the condition can help.`,
        ...(condition ? { condition } : {}),
      };
    }

    steps.push({
      kind: 'table',
      table: t.table_name,
      accessType,
      sentence,
      rowsRead,
      rowsReturned,
      estimated: !hasReal,
      stoppedAtRowCap: hitCap,
      filteredPct,
      ...(condition ? { condition } : {}),
      ...(key ? { key } : {}),
      ...(ref && ref.length > 0 ? { ref } : {}),
      ...(hint ? { hint } : {}),
      ...(writeOnly ? { writeOnly } : {}),
    });
  }

  function addSort(fs: Obj): void {
    const sortKey = typeof fs.sort_key === 'string' ? stripWsPrefix(fs.sort_key) : undefined;
    const outRows = asNum(fs.r_output_rows);
    const limit = asNum(fs.r_limit);
    if (limit === ROW_CAP + 1 && outRows !== null && outRows > ROW_CAP) stoppedAtRowCap = true;
    const shown =
      outRows === null
        ? null
        : Math.min(outRows, limit === ROW_CAP + 1 ? ROW_CAP : (limit ?? outRows));
    steps.push({
      kind: 'op',
      label: 'Sorts rows',
      ...(sortKey ? { detail: sortKey } : {}),
      ...(shown !== null ? { rows: Math.round(shown) } : {}),
      estimated: outRows === null,
    });
  }

  function walk(node: unknown, parentKey = ''): void {
    if (Array.isArray(node)) {
      for (const item of node) {
        if (SUBQUERY_KEYS.has(parentKey) && isObj(item)) {
          const detail = isObj(item.subquery_cache) ? 'cached subquery' : 'subquery';
          steps.push({ kind: 'op', label: 'Runs subquery', detail, estimated: !hasRealMetrics });
        }
        walk(item);
      }
      return;
    }
    if (!isObj(node)) return;
    if (parentKey === 'table' || typeof node.table_name === 'string') addTable(node);

    // The rows of a temporary table are there before they are sorted. Subqueries come last.
    const rank = (k: string): number =>
      k === 'temporary_table' ? 0 : SUBQUERY_KEYS.has(k) ? 2 : 1;
    for (const key of Object.keys(node).sort((a, b) => rank(a) - rank(b))) {
      const child = node[key];
      if (typeof child !== 'object' || child === null) continue;
      walk(child, key);
      if (key === 'filesort' && isObj(child)) addSort(child);
      const op = OP_LABELS[key];
      // Sorting and window functions always use one: it says nothing there.
      const implied =
        key === 'temporary_table' &&
        (parentKey === 'filesort' || parentKey === 'window_functions_computation');
      if (op && !implied) steps.push({ kind: 'op', ...op, estimated: !hasRealMetrics });
    }
  }

  walk(root);

  const tableSteps = steps.filter((s): s is PlanTableStep => s.kind === 'table');
  const totalRowsRead = tableSteps.reduce((sum, s) => sum + s.rowsRead, 0);
  const maxStepRows = Math.max(1, ...tableSteps.map((s) => s.rowsRead));

  const optMs = isObj(root.query_optimization)
    ? asNum(root.query_optimization.r_total_time_ms)
    : null;
  const qbMs = isObj(root.query_block) ? asNum(root.query_block.r_total_time_ms) : null;
  const totalTimeMs = qbMs !== null ? qbMs + (optMs ?? 0) : optMs !== null ? optMs : null;

  return {
    estimated: !hasRealMetrics,
    stoppedAtRowCap,
    ...(message ? { message } : {}),
    totalRowsRead,
    uncounted,
    returnedRows: hasRealMetrics ? resultRows(root.query_block, sql, tableSteps) : null,
    totalTimeMs,
    maxStepRows,
    steps,
    rawJson,
  };
}

/** The plan view of a statement that MariaDB has no plan for. */
export function describedPlan(description: StatementDescription): ParsedPlan {
  return {
    estimated: true,
    stoppedAtRowCap: false,
    totalRowsRead: 0,
    uncounted: false,
    returnedRows: null,
    totalTimeMs: null,
    maxStepRows: 1,
    steps: [],
    rawJson: '',
    description,
  };
}

export function formatPlanTime(ms: number): string {
  if (ms < 1000) return `${ms < 10 ? ms.toFixed(1) : Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

export function formatPlanSummary(plan: ParsedPlan): string {
  if (plan.description) return plan.description.title;
  const [only] = plan.steps;
  if (plan.steps.length === 1 && only?.kind === 'table' && only.writeOnly) {
    return `Writes new rows to ${only.table} and reads no table`;
  }
  if (plan.message && plan.steps.length === 0) {
    return plan.totalTimeMs !== null
      ? `${plan.message} · ${formatPlanTime(plan.totalTimeMs)}`
      : plan.message;
  }
  const read = `${plan.totalRowsRead.toLocaleString('en-US')} ${plan.totalRowsRead === 1 ? 'row' : 'rows'}`;
  if (plan.estimated) return `Estimated: reads ${read} (not executed)`;
  const returned =
    plan.returnedRows === null ? '' : ` to return ${plan.returnedRows.toLocaleString('en-US')}`;
  const parts = [`Reads ${plan.uncounted ? 'at least ' : ''}${read}${returned}`];
  if (plan.totalTimeMs !== null) parts.push(formatPlanTime(plan.totalTimeMs));
  if (plan.stoppedAtRowCap) parts.push('stopped after 1,000 rows, as Run does');
  return parts.join(' · ');
}
