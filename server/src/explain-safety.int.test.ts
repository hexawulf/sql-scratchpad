import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ExecResponse } from '@sql-scratchpad/shared';
import { buildApp, createAdminPool, loadConfig, type AppContext } from './index.js';

function cookieOf(res: { headers: Record<string, unknown> }): Record<string, string> {
  const raw = res.headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
  const val = list.map((c) => String(c).split(';')[0]).join('; ');
  return val ? { cookie: val } : {};
}

describe('WP4 Explain safety on DML (real MariaDB 11.4)', () => {
  let ctx: AppContext;

  beforeAll(async () => {
    const config = loadConfig({ ...process.env, LOG_LEVEL: 'silent' });
    const adminPool = createAdminPool(config);
    ctx = await buildApp({ config, adminPool, enableRateLimit: false });
  });

  afterAll(async () => {
    await ctx.workspaceManager.closeAllWorkspaces(true);
    await ctx.app.close();
  });

  it('EXPLAIN FORMAT=JSON on DELETE, UPDATE, INSERT and REPLACE changes no rows and no CHECKSUM TABLE', async () => {
    const created = await ctx.app.inject({
      method: 'POST',
      url: '/api/workspaces',
      payload: { dataset: 'sample-campus' },
    });
    expect(created.statusCode).toBe(201);
    const { wsId } = JSON.parse(created.body) as { wsId: string };
    const headers = cookieOf(created);

    const exec = async (sql: string): Promise<ExecResponse> => {
      const r = await ctx.app.inject({
        method: 'POST',
        url: `/api/workspaces/${wsId}/exec`,
        headers,
        payload: { sql },
      });
      expect(r.statusCode).toBe(200);
      return JSON.parse(r.body) as ExecResponse;
    };

    const snapshot = async () => {
      const res = await exec(
        'SELECT COUNT(*) FROM Departments; SELECT COUNT(*) FROM Enrolments; CHECKSUM TABLE Departments, Enrolments;',
      );
      return {
        deptCount: res.results[0]?.rows?.[0]?.[0],
        enrolCount: res.results[1]?.rows?.[0]?.[0],
        checksums: res.results[2]?.rows,
      };
    };

    try {
      const before = await snapshot();
      expect(before.deptCount).toBe(5);
      expect(before.enrolCount).toBe(3465);

      for (const sql of [
        'EXPLAIN FORMAT=JSON DELETE FROM Enrolments WHERE score < 50',
        "EXPLAIN FORMAT=JSON UPDATE Departments SET building = 'Changed' WHERE department_id = 1",
        "EXPLAIN FORMAT=JSON INSERT INTO Departments VALUES (99, 'Temp', 'East')",
        "EXPLAIN FORMAT=JSON REPLACE INTO Departments VALUES (1, 'Replaced', 'West')",
      ]) {
        const res = await exec(sql);
        expect(res.results[0]?.kind, sql).toBe('rows');
        expect(typeof res.results[0]?.rows?.[0]?.[0], sql).toBe('string');
        const parsed = JSON.parse(String(res.results[0]?.rows?.[0]?.[0])) as {
          query_block?: unknown;
        };
        expect(parsed.query_block, sql).toBeDefined();
      }

      const after = await snapshot();
      expect(after).toEqual(before);
    } finally {
      await ctx.app.inject({ method: 'DELETE', url: `/api/workspaces/${wsId}`, headers });
    }
  });
});
