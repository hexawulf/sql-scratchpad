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
  returnedRows: number;
  totalTimeMs: number | null;
  maxStepRows: number;
  steps: PlanStep[];
  rawJson: string;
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

/** Parses MariaDB 11.4 ANALYZE/EXPLAIN FORMAT=JSON output into readable plan steps. */
export function parseMariaDbPlan(rawJson: string): ParsedPlan {
  const root = JSON.parse(rawJson) as Obj;
  const steps: PlanStep[] = [];
  let hasRealMetrics = false;
  let stoppedAtRowCap = false;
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
    if (hasReal) hasRealMetrics = true;

    let rowsRead: number;
    if (hasReal) {
      if (rRows === null && (rLoops === 0 || rLoops === null)) {
        rowsRead = accessType === 'const' || accessType === 'system' ? 1 : Math.round(estRows);
      } else {
        rowsRead = Math.round((rRows ?? 0) * Math.max(1, rLoops ?? 1));
      }
    } else {
      rowsRead = Math.round(estRows * Math.max(1, estLoops));
    }

    const rFiltered = asNum(t.r_filtered);
    const estFiltered = asNum(t.filtered);
    const filteredPct = hasReal
      ? (rFiltered ?? (accessType === 'const' || accessType === 'system' ? 100 : null))
      : estFiltered;
    const rowsReturned =
      filteredPct !== null ? Math.round((rowsRead * filteredPct) / 100) : rowsRead;

    const hitCap = hasReal && rRows === 1001 && estRows > 1001;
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
      sentence: accessSentence(accessType, key),
      rowsRead,
      rowsReturned,
      estimated: !hasReal,
      stoppedAtRowCap: hitCap,
      filteredPct,
      ...(condition ? { condition } : {}),
      ...(key ? { key } : {}),
      ...(ref && ref.length > 0 ? { ref } : {}),
      ...(hint ? { hint } : {}),
    });

    if (isObj(t.materialized)) walk(t.materialized);
    if (Array.isArray(t.attached_subqueries)) {
      for (const sub of t.attached_subqueries) walkSubquery(sub);
    }
  }

  function walkSubquery(node: unknown): void {
    if (!isObj(node)) return;
    const detail = isObj(node.subquery_cache) ? 'cached subquery' : 'subquery';
    steps.push({ kind: 'op', label: 'Runs subquery', detail, estimated: !hasRealMetrics });
    walk(node);
  }

  function walk(node: unknown): void {
    if (!isObj(node)) return;

    if (isObj(node.query_block)) {
      walk(node.query_block);
      return;
    }
    if (isObj(node.subquery_cache)) {
      walk(node.subquery_cache);
      return;
    }

    if (isObj(node.window_functions_computation)) {
      const wf = node.window_functions_computation;
      if (isObj(wf.temporary_table)) walk(wf.temporary_table);
      if (Array.isArray(wf.sorts)) {
        for (const s of wf.sorts) walk(s);
      }
      steps.push({
        kind: 'op',
        label: 'Computes window function',
        estimated: !hasRealMetrics,
      });
    }

    if (isObj(node.temporary_table)) {
      walk(node.temporary_table);
      steps.push({
        kind: 'op',
        label: 'Uses temporary table',
        estimated: !hasRealMetrics,
      });
    }

    if (isObj(node.filesort)) {
      const fs = node.filesort;
      if (isObj(fs.temporary_table)) walk(fs.temporary_table);
      if (Array.isArray(fs.nested_loop)) {
        for (const item of fs.nested_loop) walk(item);
      }
      const sortKey = typeof fs.sort_key === 'string' ? stripWsPrefix(fs.sort_key) : undefined;
      const outRows = asNum(fs.r_output_rows);
      if (asNum(fs.r_limit) === 1001 && outRows !== null && outRows >= 1001) {
        stoppedAtRowCap = true;
      }
      steps.push({
        kind: 'op',
        label: 'Sorts rows',
        ...(sortKey ? { detail: sortKey } : {}),
        ...(outRows !== null ? { rows: Math.round(outRows) } : {}),
        estimated: outRows === null,
      });
    }

    if (isObj(node['block-nl-join'])) {
      const bnj = node['block-nl-join'];
      if (isObj(bnj.table)) addTable(bnj.table);
      steps.push({
        kind: 'op',
        label: 'Joins without an index',
        detail: 'block nested loop',
        estimated: !hasRealMetrics,
      });
    }

    if (isObj(node.table)) addTable(node.table);

    if (Array.isArray(node.nested_loop)) {
      for (const item of node.nested_loop) walk(item);
    }

    if (isObj(node.union_result)) {
      addTable(node.union_result);
      if (Array.isArray(node.union_result.query_specifications)) {
        for (const q of node.union_result.query_specifications) walk(q);
      }
    }

    if (isObj(node.recursive_union)) {
      addTable(node.recursive_union);
      if (Array.isArray(node.recursive_union.query_specifications)) {
        for (const q of node.recursive_union.query_specifications) walk(q);
      }
    }

    for (const key of ['subqueries', 'select_list_subqueries', 'having_subqueries'] as const) {
      const arr = node[key];
      if (Array.isArray(arr)) {
        for (const sub of arr) walkSubquery(sub);
      }
    }
  }

  walk(root);

  const tableSteps = steps.filter((s): s is PlanTableStep => s.kind === 'table');
  const totalRowsRead = tableSteps.reduce((sum, s) => sum + s.rowsRead, 0);
  const maxStepRows = Math.max(1, ...tableSteps.map((s) => s.rowsRead));
  const lastTable = tableSteps.at(-1);
  const sortStep = [...steps]
    .reverse()
    .find((s): s is PlanOpStep => s.kind === 'op' && s.rows !== undefined);
  const returnedRows = sortStep?.rows ?? lastTable?.rowsReturned ?? 0;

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
    returnedRows,
    totalTimeMs,
    maxStepRows,
    steps,
    rawJson,
  };
}

export function formatPlanTime(ms: number): string {
  if (ms < 1000) return `${ms < 10 ? ms.toFixed(1) : Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

export function formatPlanSummary(plan: ParsedPlan): string {
  if (plan.message && plan.steps.length === 0) {
    return plan.totalTimeMs !== null
      ? `${plan.message} · ${formatPlanTime(plan.totalTimeMs)}`
      : plan.message;
  }
  const readStr = plan.totalRowsRead.toLocaleString('en-US');
  const retStr = plan.returnedRows.toLocaleString('en-US');
  if (plan.estimated) {
    return `Estimated: reads ${readStr} rows (not executed)`;
  }
  const parts = [`Reads ${readStr} rows to return ${retStr}`];
  if (plan.totalTimeMs !== null) parts.push(formatPlanTime(plan.totalTimeMs));
  if (plan.stoppedAtRowCap) parts.push('stopped after 1,000 rows, as Run does');
  return parts.join(' · ');
}
