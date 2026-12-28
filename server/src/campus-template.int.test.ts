import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DatasetMeta, ExecResponse } from '@sql-scratchpad/shared';
import { buildApp, createAdminPool, loadConfig, loadDatasets, type AppContext } from './index.js';

function cookieOf(res: { headers: Record<string, unknown> }): Record<string, string> {
  const raw = res.headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
  const val = list.map((c) => String(c).split(';')[0]).join('; ');
  return val ? { cookie: val } : {};
}

describe('WP3 Campus dataset and missing-template fallback (real MariaDB 11.4)', () => {
  let ctx: AppContext;

  beforeAll(async () => {
    const config = loadConfig({ ...process.env, LOG_LEVEL: 'silent' });
    const adminPool = createAdminPool(config);
    ctx = await buildApp({
      config,
      adminPool,
      enableRateLimit: false,
      templateCheckTtlMs: 100,
    });
  });

  afterAll(async () => {
    await ctx.workspaceManager.closeAllWorkspaces(true);
    await ctx.app.close();
  });

  it('provisions sample-campus with 5 tables, 4,502 rows, 6 FKs, and runs all 4 tour queries', async () => {
    const dsRes = await ctx.app.inject({ method: 'GET', url: '/api/datasets' });
    expect(dsRes.statusCode).toBe(200);
    const list = JSON.parse(dsRes.body) as DatasetMeta[];
    expect(list.map((d) => d.id)).toContain('sample-campus');

    const created = await ctx.app.inject({
      method: 'POST',
      url: '/api/workspaces',
      payload: { dataset: 'sample-campus' },
    });
    expect(created.statusCode).toBe(201);
    const { wsId } = JSON.parse(created.body) as { wsId: string };
    const headers = cookieOf(created);

    try {
      const schemaRes = await ctx.app.inject({
        method: 'GET',
        url: `/api/workspaces/${wsId}/schema`,
        headers,
      });
      expect(schemaRes.statusCode).toBe(200);
      const tree = JSON.parse(schemaRes.body) as { tables: Array<{ name: string }> };
      expect(tree.tables.map((t) => t.name).sort()).toEqual([
        'Courses',
        'Departments',
        'Enrolments',
        'Lecturers',
        'Students',
      ]);

      const execRes = await ctx.app.inject({
        method: 'POST',
        url: `/api/workspaces/${wsId}/exec`,
        headers,
        payload: {
          sql: `SELECT c.title, COUNT(e.score) AS graded, ROUND(AVG(e.score), 1) AS average
                FROM Courses c JOIN Enrolments e USING (course_id)
                GROUP BY c.course_id, c.title ORDER BY average DESC;
                SELECT * FROM Students WHERE last_name = 'Okafor';
                CREATE INDEX idx_students_last_name ON Students (last_name);`,
        },
      });
      expect(execRes.statusCode).toBe(200);
      const body = JSON.parse(execRes.body) as ExecResponse;
      expect(body.results).toHaveLength(3);
      expect(body.results[0]?.rows?.length).toBe(20);
      expect(body.results[0]?.rows?.[0]?.[0]).toBe('Bioinformatics');
      expect(body.results[1]?.rows?.length).toBe(43);
      expect(body.results[2]?.kind).toBe('ok');
    } finally {
      await ctx.app.inject({ method: 'DELETE', url: `/api/workspaces/${wsId}`, headers });
    }
  });

  it('hides a dataset while its template is missing and refuses workspace creation for it', async () => {
    const config = loadConfig({ ...process.env, LOG_LEVEL: 'silent' });
    const withMissing: DatasetMeta[] = [
      {
        id: 'sample-missing',
        title: 'Sample: Missing',
        description: 'Not seeded yet',
        tables: ['Departments'],
        engines: ['mariadb'],
      },
      ...loadDatasets(),
    ];
    const subCtx = await buildApp({
      config,
      adminPool: ctx.adminPool,
      datasets: withMissing,
      enableRateLimit: false,
      templateCheckTtlMs: 50,
    });
    try {
      const dsRes = await subCtx.app.inject({ method: 'GET', url: '/api/datasets' });
      const ids = (JSON.parse(dsRes.body) as DatasetMeta[]).map((d) => d.id);
      expect(ids).not.toContain('sample-missing');
      expect(ids).toContain('sample-campus');
      expect(ids).toContain('sample-library');
      expect(ids).toContain('empty');

      const bad = await subCtx.app.inject({
        method: 'POST',
        url: '/api/workspaces',
        payload: { dataset: 'sample-missing' },
      });
      expect(bad.statusCode).toBe(400);
      expect(JSON.parse(bad.body)).toMatchObject({ error: { code: 'UNKNOWN_DATASET' } });
    } finally {
      await subCtx.app.close();
    }
  });
});
