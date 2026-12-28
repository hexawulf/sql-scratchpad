import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import { classifyForExplain, isSingleReadOnlyQuery } from './explain-prefix';
import { formatPlanSummary, parseMariaDbPlan, type PlanTableStep } from './explain-plan';
import PlanPanel from '../components/PlanPanel.vue';

const FIXTURES_DIR = resolve(import.meta.dirname, '__fixtures__/plans');

function countJsonTableNames(node: unknown): number {
  if (Array.isArray(node)) return node.reduce((s, x) => s + countJsonTableNames(x), 0);
  if (node && typeof node === 'object') {
    const obj = node as Record<string, unknown>;
    let total = typeof obj.table_name === 'string' ? 1 : 0;
    for (const v of Object.values(obj)) total += countJsonTableNames(v);
    return total;
  }
  return 0;
}

describe('WP4 explain prefix classification', () => {
  it('classifies SELECT, WITH, DML, passthrough, comments, parens, multi-statement, conditional comments, and DDL', () => {
    // ANALYZE FORMAT=JSON for SELECT / WITH ... SELECT
    expect(classifyForExplain('SELECT * FROM Students')).toMatchObject({
      kind: 'analyze',
      sql: 'ANALYZE FORMAT=JSON SELECT * FROM Students',
    });
    expect(classifyForExplain('  select 1;  ')).toMatchObject({
      kind: 'analyze',
      sql: 'ANALYZE FORMAT=JSON select 1',
    });
    expect(
      classifyForExplain('-- leading comment\n/* block */ # hash\n(SELECT 1) UNION (SELECT 2)'),
    ).toMatchObject({
      kind: 'analyze',
      sql: 'ANALYZE FORMAT=JSON (SELECT 1) UNION (SELECT 2)',
    });
    expect(
      classifyForExplain(
        'WITH RECURSIVE p AS (SELECT 1 AS n UNION ALL SELECT n+1 FROM p WHERE n < 3) SELECT * FROM p',
      ),
    ).toMatchObject({ kind: 'analyze' });
    expect(isSingleReadOnlyQuery('SELECT 1')).toBe(true);
    expect(isSingleReadOnlyQuery('WITH a AS (SELECT 1) SELECT * FROM a')).toBe(true);

    // EXPLAIN FORMAT=JSON (never executed!) for DML
    for (const dml of [
      'DELETE FROM Enrolments WHERE score < 40',
      'UPDATE Students SET last_name = "X" WHERE student_id = 1',
      "INSERT INTO Departments VALUES (9, 'Art', 'West')",
      "REPLACE INTO Departments VALUES (1, 'CS', 'North')",
      'WITH t AS (SELECT 1 AS id) DELETE FROM Students WHERE student_id IN (SELECT id FROM t)',
    ]) {
      expect(classifyForExplain(dml), dml).toMatchObject({
        kind: 'explain',
        sql: expect.stringMatching(/^EXPLAIN FORMAT=JSON /),
      });
      expect(isSingleReadOnlyQuery(dml), dml).toBe(false);
    }

    // Already EXPLAIN or ANALYZE -> passthrough
    expect(classifyForExplain('EXPLAIN SELECT * FROM Students')).toMatchObject({
      kind: 'passthrough',
    });
    expect(classifyForExplain('analyze format=json select 1')).toMatchObject({
      kind: 'passthrough',
    });

    // Two statements -> refused
    expect(classifyForExplain('SELECT 1; SELECT 2;')).toMatchObject({
      kind: 'refused',
      reason: 'Explain works on one statement at a time.',
    });

    // Conditional comments -> refused
    expect(classifyForExplain('/*!50000 SELECT */ 1')).toMatchObject({ kind: 'refused' });
    expect(classifyForExplain('SELECT /*M!100000 1 */ 2')).toMatchObject({ kind: 'refused' });

    // MariaDB has no plan for these: the app says what they do
    for (const ddl of [
      'CREATE TABLE t (id INT)',
      'DROP TABLE Students',
      'ALTER TABLE Students ADD COLUMN x INT',
      'SHOW TABLES',
      'SET @x = 1',
    ]) {
      expect(classifyForExplain(ddl), ddl).toEqual({ kind: 'describe', sql: ddl });
      expect(isSingleReadOnlyQuery(ddl), ddl).toBe(false);
    }
    expect(classifyForExplain('   -- only comment')).toEqual({
      kind: 'refused',
      reason: 'There is no statement to explain.',
    });
  });
});

describe('WP4 MariaDB 11.4 plan fixtures (all 15)', () => {
  const files = readdirSync(FIXTURES_DIR)
    .filter((f) => f.endsWith('.json'))
    .sort();

  it('has all 15 fixtures', () => {
    expect(files).toHaveLength(15);
  });

  for (const file of files) {
    it(`parses and renders ${file} cleanly with exact table count and no NaN/undefined/null/ws_`, () => {
      const raw = readFileSync(resolve(FIXTURES_DIR, file), 'utf8');
      const expectedTables = countJsonTableNames(JSON.parse(raw));
      const plan = parseMariaDbPlan(raw);
      const tableSteps = plan.steps.filter((s): s is PlanTableStep => s.kind === 'table');

      expect(tableSteps).toHaveLength(expectedTables);
      const summary = formatPlanSummary(plan);
      expect(summary).not.toMatch(/\b(?:NaN|undefined|null)\b/);
      expect(summary).not.toContain('ws_');

      const wrapper = mount(PlanPanel, { props: { plan } });
      const text = wrapper.text();
      expect(text).not.toMatch(/\b(?:NaN|undefined|null)\b/);
      expect(text).not.toContain('ws_');
      expect(wrapper.findAll('[data-testid="plan-table-step"]')).toHaveLength(expectedTables);
    });
  }

  it('handles MariaDB plan traps accurately (r_rows*r_loops, pk-lookup, row cap, delete estimate, full-scan hint)', () => {
    // join3: 173.25 * 20 = 3,465
    const join3 = parseMariaDbPlan(readFileSync(resolve(FIXTURES_DIR, 'join3.json'), 'utf8'));
    const eStep = join3.steps.find(
      (s): s is PlanTableStep => s.kind === 'table' && s.table === 'e',
    );
    expect(eStep?.rowsRead).toBe(3465);

    // pk-lookup: r_rows null, r_loops 0 -> 1 row (not 0 or NaN)
    const pk = parseMariaDbPlan(readFileSync(resolve(FIXTURES_DIR, 'pk-lookup.json'), 'utf8'));
    const sStep = pk.steps.find((s): s is PlanTableStep => s.kind === 'table');
    expect(sStep?.rowsRead).toBe(1);
    expect(sStep?.sentence).toBe('finds one row by key');

    // big-scan: stopped at 1,000 rows
    const big = parseMariaDbPlan(readFileSync(resolve(FIXTURES_DIR, 'big-scan.json'), 'utf8'));
    expect(big.stoppedAtRowCap).toBe(true);
    expect(formatPlanSummary(big)).toContain('stopped after 1,000 rows, as Run does');

    // explain-delete: estimated, not executed
    const del = parseMariaDbPlan(
      readFileSync(resolve(FIXTURES_DIR, 'explain-delete.json'), 'utf8'),
    );
    expect(del.estimated).toBe(true);
    expect(formatPlanSummary(del)).toContain('Estimated');

    // full-scan: 1,000 rows, 4.3% filtered -> hint with stripped condition
    const full = parseMariaDbPlan(readFileSync(resolve(FIXTURES_DIR, 'full-scan.json'), 'utf8'));
    const stu = full.steps.find((s): s is PlanTableStep => s.kind === 'table');
    expect(stu?.hint?.message).toContain('Only 4 % of the rows were needed.');
    expect(stu?.hint?.condition).toBe("Students.last_name = 'Okafor'");

    // const & impossible
    const c = parseMariaDbPlan(readFileSync(resolve(FIXTURES_DIR, 'const.json'), 'utf8'));
    expect(formatPlanSummary(c)).toContain('No tables used');
    const imp = parseMariaDbPlan(readFileSync(resolve(FIXTURES_DIR, 'impossible.json'), 'utf8'));
    expect(formatPlanSummary(imp)).toContain('Impossible WHERE');
  });
});
