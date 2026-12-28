import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  fingerprintResult,
  judgeExerciseResult,
  type ExecResponse,
  type StatementResult,
} from '@sql-scratchpad/shared';
import { buildApp, createAdminPool, loadConfig, type AppContext } from './index.js';

/**
 * WP5b: runs all 22 equivalence/mismatch pairs from author-evidence/check-pairs.mjs
 * plus 10 additional edge-case pairs against real MariaDB 11.4 via /api/workspaces/:wsId/exec.
 */
describe('WP5b exercise result checker against real MariaDB 11.4', () => {
  let ctx: AppContext;
  let wsId = '';
  let cookie = '';

  beforeAll(async () => {
    const config = loadConfig({
      ...process.env,
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
    });
    const adminPool = createAdminPool(config);
    ctx = await buildApp({ config, adminPool, enableRateLimit: false });

    const created = await ctx.app.inject({
      method: 'POST',
      url: '/api/workspaces',
      payload: { dataset: 'sample-campus' },
    });
    expect(created.statusCode).toBe(201);
    wsId = created.json<{ wsId: string }>().wsId;
    cookie = created.cookies
      .map((c: { name: string; value: string }) => `${c.name}=${c.value}`)
      .join('; ');

    const setupSql = `
      CREATE TABLE t (
        a DECIMAL(30,10),
        b DOUBLE,
        c VARCHAR(20),
        d DATE,
        e BIGINT
      );
      INSERT INTO t VALUES
        (1.5, 1.5, 'x', '2025-01-10', 9007199254740993),
        (NULL, NULL, '', '2025-01-11', 9007199254740992),
        (2, 2, NULL, '2025-01-12', -5);
    `;
    const setupRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/workspaces/${wsId}/exec`,
      headers: { cookie },
      payload: { sql: setupSql, session: 'A', stopOnError: true },
    });
    expect(setupRes.statusCode).toBe(200);
    const body = setupRes.json<ExecResponse>();
    expect(body.results.every((r: StatementResult) => r.kind !== 'error')).toBe(true);
  });

  afterAll(async () => {
    await ctx.workspaceManager.closeAllWorkspaces(true);
    await ctx.app.close();
  });

  async function runQuery(sql: string) {
    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/workspaces/${wsId}/exec`,
      headers: { cookie },
      payload: { sql, session: 'A', stopOnError: true },
    });
    expect(res.statusCode).toBe(200);
    const last = res.json<ExecResponse>().results.at(-1);
    expect(last?.kind, `query failed: ${sql} -> ${last?.error?.message}`).toBe('rows');
    return last!;
  }

  const ok = 'Correct.';

  // All 22 author pairs + 10 own pairs (32 total)
  const pairs: Array<[string, string, string, string, boolean?]> = [
    // --- 22 pairs from check-pairs.mjs ---
    [
      '01 join / subquery',
      'SELECT title FROM Courses WHERE lecturer_id IN (SELECT lecturer_id FROM Lecturers WHERE department_id=1)',
      'SELECT c.title FROM Lecturers l JOIN Courses c USING (lecturer_id) WHERE l.department_id=1 ORDER BY 1',
      ok,
    ],
    [
      '02 average, decimal / double',
      'SELECT course_id, AVG(score) FROM Enrolments GROUP BY 1',
      'SELECT course_id, SUM(score)*1e0/COUNT(score) x FROM Enrolments GROUP BY 1',
      ok,
    ],
    [
      '03 rounded / with more zeros',
      'SELECT ROUND(AVG(score),1) FROM Enrolments',
      'SELECT CAST(ROUND(AVG(score),1) AS DECIMAL(10,6)) FROM Enrolments',
      ok,
    ],
    [
      '04 rounded / not rounded',
      'SELECT ROUND(AVG(score),1) FROM Enrolments',
      'SELECT AVG(score) FROM Enrolments',
      'The number of rows',
    ],
    [
      '05 year as number / as text',
      'SELECT DISTINCT YEAR(d) FROM t',
      "SELECT DISTINCT DATE_FORMAT(d,'%Y') FROM t",
      ok,
    ],
    ['06 date / date and time', 'SELECT d FROM t', 'SELECT CAST(d AS DATETIME) FROM t', ok],
    [
      '07 true as 1',
      "SELECT student_id, last_name='Okafor' FROM Students WHERE student_id<20",
      "SELECT student_id, CASE WHEN last_name='Okafor' THEN 1 ELSE 0 END FROM Students WHERE student_id<20",
      ok,
    ],
    [
      '08 large integers differ in the last digit',
      'SELECT e FROM t WHERE e>0',
      'SELECT 9007199254740992 UNION ALL SELECT 9007199254740992',
      'The number of rows',
    ],
    [
      '09 NULL is not empty',
      'SELECT c FROM t',
      "SELECT COALESCE(c,'') FROM t",
      'The number of rows',
    ],
    [
      '10 NULL is not the word',
      'SELECT c FROM t',
      "SELECT COALESCE(c,'NULL') FROM t",
      'The number of rows',
    ],
    [
      '11 duplicates count',
      'SELECT DISTINCT building FROM Departments',
      'SELECT building FROM Departments',
      'Your result has 5 rows, expected 4',
    ],
    [
      '12 columns swapped',
      'SELECT first_name, last_name FROM Students LIMIT 5',
      'SELECT last_name, first_name FROM Students LIMIT 5',
      'The number of rows',
    ],
    [
      '13 a column too many',
      'SELECT title FROM Courses',
      'SELECT course_id, title FROM Courses',
      'Your result has 2 columns, expected 1',
    ],
    [
      '14 order wrong, and it matters',
      'SELECT title FROM Courses ORDER BY title',
      'SELECT title FROM Courses ORDER BY title DESC',
      'The rows are right',
      true,
    ],
    [
      '15 order wrong, no matter',
      'SELECT title FROM Courses ORDER BY title',
      'SELECT title FROM Courses ORDER BY title DESC',
      ok,
    ],
    [
      '16 LEFT JOIN / JOIN',
      'SELECT c.title, COUNT(p.course_id) FROM Courses c LEFT JOIN Courses p ON p.prerequisite_id=c.course_id GROUP BY c.course_id',
      'SELECT c.title, COUNT(p.course_id) FROM Courses c JOIN Courses p ON p.prerequisite_id=c.course_id GROUP BY c.course_id',
      'Your result has',
    ],
    [
      '17 no rows',
      'SELECT * FROM Courses WHERE 1=0',
      'SELECT * FROM Courses WHERE course_id>99',
      ok,
    ],
    ['18 cells cannot run together', "SELECT 'a,b','c'", "SELECT 'a','b,c'", 'The number of rows'],
    ['19 leading zero is text', "SELECT '007'", 'SELECT 7', 'The number of rows'],
    ['20 very large double', 'SELECT 1e30', 'SELECT CAST(1e30 AS DOUBLE)', ok],
    ['21 minus zero', 'SELECT 0', 'SELECT -0.0e0', ok],
    ['22 very large double / decimal', 'SELECT 1e20', 'SELECT 100000000000000000000', ok],

    // --- 10 additional pairs ---
    [
      '23 COALESCE vs IFNULL equivalence',
      'SELECT student_id, course_id, COALESCE(score, -1) FROM Enrolments WHERE course_id = 1',
      'SELECT student_id, course_id, IFNULL(score, -1) AS s FROM Enrolments WHERE course_id = 1',
      ok,
    ],
    [
      '24 COUNT(*) vs COUNT(1) vs COUNT(pk)',
      'SELECT department_id, COUNT(*) FROM Students GROUP BY department_id',
      'SELECT department_id, COUNT(student_id) FROM Students GROUP BY department_id',
      ok,
    ],
    [
      '25 CTE vs derived table subquery',
      'WITH d AS (SELECT department_id, COUNT(*) AS n FROM Students GROUP BY department_id) SELECT department_id, n FROM d WHERE n > 100',
      'SELECT sub.department_id, sub.n FROM (SELECT department_id, COUNT(*) AS n FROM Students GROUP BY department_id) sub WHERE sub.n > 100',
      ok,
    ],
    [
      '26 HAVING vs outer WHERE on grouped subquery',
      'SELECT course_id, COUNT(*) AS cnt FROM Enrolments GROUP BY course_id HAVING COUNT(*) > 150',
      'SELECT course_id, cnt FROM (SELECT course_id, COUNT(*) AS cnt FROM Enrolments GROUP BY course_id) x WHERE cnt > 150',
      ok,
    ],
    [
      '27 IN list vs OR chain',
      'SELECT course_id, title FROM Courses WHERE credits IN (3, 6)',
      'SELECT course_id, title FROM Courses WHERE credits = 3 OR credits = 6',
      ok,
    ],
    ['28 Unicode NFC vs NFD string equivalence', "SELECT 'café'", "SELECT 'cafe\u0301'", ok],
    [
      '29 duplicate multiplicity differs with same row count',
      'SELECT 1 UNION ALL SELECT 1 UNION ALL SELECT 2',
      'SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 2',
      'The number of rows',
    ],
    [
      '30 negative BIGINT precision differs in last digit',
      'SELECT -9007199254740993',
      'SELECT -9007199254740992',
      'The number of rows',
    ],
    [
      '31 DATE vs DATETIME(6) at midnight',
      "SELECT CAST('2025-01-10' AS DATE)",
      "SELECT CAST('2025-01-10 00:00:00.000000' AS DATETIME(6))",
      ok,
    ],
    [
      '32 window function vs correlated subquery',
      'SELECT c.title, (SELECT MAX(e.score) FROM Enrolments e WHERE e.course_id = c.course_id) FROM Courses c',
      'SELECT DISTINCT c.title, MAX(e.score) OVER (PARTITION BY c.course_id) FROM Courses c LEFT JOIN Enrolments e ON e.course_id = c.course_id',
      ok,
    ],
  ];

  it.each(pairs)('pair %s', async (_name, solSql, ansSql, expectedPrefix, ordered = false) => {
    const [sol, ans] = [await runQuery(solSql), await runQuery(ansSql)];
    const want = await fingerprintResult(sol.columns!, sol.rows ?? [], 'test-salt');
    const got = await fingerprintResult(ans.columns!, ans.rows ?? [], 'test-salt');
    const v = judgeExerciseResult(
      { cols: want.cols, rows: want.rows, set: want.set, ...(ordered ? { seq: want.seq } : {}) },
      got,
      ordered,
    );
    expect(
      v.message.startsWith(expectedPrefix),
      `got "${v.message}", expected prefix "${expectedPrefix}"`,
    ).toBe(true);
  });

  it('fingerprints 1,000 rows quickly', async () => {
    const big = await runQuery('SELECT * FROM Students');
    expect(big.rows?.length).toBe(1000);
    const t0 = performance.now();
    await fingerprintResult(big.columns!, big.rows ?? [], 'perf-salt');
    expect(performance.now() - t0).toBeLessThan(150);
  });
});
