import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { classifyForExplain } from './explain-prefix';
import { formatPlanSummary, parseMariaDbPlan } from './explain-plan';

interface PlanShape {
  name: string;
  sql: string;
  rowsRead: number | null;
  /** Rows of the result, or null when a plan does not tell them. */
  returned: number | null;
  plan: unknown;
}

const shapes = JSON.parse(
  readFileSync(resolve(__dirname, '__fixtures__/plan-shapes.json'), 'utf8'),
) as PlanShape[];

function countTables(node: unknown): number {
  if (!node || typeof node !== 'object') return 0;
  const own = !Array.isArray(node) && 'table_name' in node ? 1 : 0;
  return Object.values(node).reduce<number>((sum, child) => sum + countTables(child), own);
}

describe('plans of ordinary queries (MariaDB 11.4)', () => {
  it.each(shapes)('$name: every table, and only true numbers', (shape) => {
    const plan = parseMariaDbPlan(JSON.stringify(shape.plan), shape.sql);
    expect(plan.steps.filter((s) => s.kind === 'table')).toHaveLength(countTables(shape.plan));
    expect(plan.estimated).toBe(shape.sql.startsWith('DELETE'));
    if (shape.rowsRead !== null) expect(plan.totalRowsRead).toBe(shape.rowsRead);
    expect(plan.returnedRows).toBe(shape.returned);
    expect(formatPlanSummary(plan)).not.toMatch(/\b1 rows\b|NaN|null|undefined|ws_/);
  });

  it('says "at least" when MariaDB does not count a lookup', () => {
    const shape = shapes.find((s) => s.name === 'not in')!;
    const plan = parseMariaDbPlan(JSON.stringify(shape.plan), shape.sql);
    expect(formatPlanSummary(plan)).toMatch(/^Reads at least 20 rows/);
  });
});

describe('Explain never changes data', () => {
  it.each([
    'ANALYZE DELETE FROM Enrolments WHERE score < 50',
    'analyze format=json update Students set last_name = "x"',
    'ANALYZE /* c */ INSERT INTO Departments VALUES (9, "a", "b")',
    'ANALYZE FORMAT = JSON REPLACE INTO Departments VALUES (1, "a", "b")',
    'ANALYZE WITH a AS (SELECT 1 x) DELETE FROM Students WHERE student_id IN (SELECT x FROM a)',
  ])('refuses %s', (sql) => {
    expect(classifyForExplain(sql)).toMatchObject({
      kind: 'refused',
      reason: expect.stringContaining('ANALYZE runs the statement'),
    });
  });

  it.each(['ANALYZE SELECT 1', 'ANALYZE FORMAT=JSON SELECT 1', 'ANALYZE TABLE Students'])(
    'runs %s as it is',
    (sql) => expect(classifyForExplain(sql)).toEqual({ kind: 'passthrough', sql }),
  );

  it.each([
    "WITH a AS (SELECT 1 x -- it's one :)\n) SELECT * FROM a",
    'WITH a AS (SELECT 1 x /* ( " */) SELECT * FROM a',
    '( /* first */ SELECT 1) UNION (SELECT 2)',
  ])('accepts comments inside brackets: %s', (sql) => {
    expect(classifyForExplain(sql).kind).toBe('analyze');
  });
});
