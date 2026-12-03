import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import type { RowDataPacket } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, loadConfig, type AppContext } from './index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: resolve(__dirname, '..', '..', '.env'), quiet: true });

// AUTHZ-001: every :wsId route requires the sqlsp_ws ownership cookie issued at creation.
// A missing, wrong, or foreign cookie must return EXACTLY the same 404 as an unknown wsId.
describe('workspace ownership cookie enforcement against real MariaDB 11.4 (AUTHZ-001)', () => {
  let ctx: AppContext;
  const toClean: Array<{ wsId: string; cookie: string }> = [];

  function cookieOf(res: { cookies: Array<{ name: string; value: string }> }): string {
    const c = res.cookies.find((x) => x.name === 'sqlsp_ws');
    if (!c) throw new Error('expected a sqlsp_ws Set-Cookie on workspace creation');
    return `${c.name}=${c.value}`;
  }

  async function createWs(
    dataset = 'sample-library',
  ): Promise<{ wsId: string; database: string; cookie: string }> {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/workspaces',
      payload: { dataset },
    });
    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body) as { wsId: string; database: string };
    const cookie = cookieOf(res);
    toClean.push({ wsId: body.wsId, cookie });
    return { ...body, cookie };
  }

  beforeAll(async () => {
    // LOADTEST_ALLOW_IPS exempts loopback from the per-IP 6-workspace cap so the 7-route
    // matrix (which creates many workspaces from one IP) is not throttled; this is the
    // documented local-test escape (see AGENTS.md) and does not change cookie behaviour.
    const config = loadConfig({
      ...process.env,
      LOG_LEVEL: 'silent',
      LOADTEST_ALLOW_IPS: '127.0.0.1',
    });
    ctx = await buildApp({ config, enableRateLimit: false });
  });

  afterAll(async () => {
    for (const { wsId, cookie } of toClean) {
      await ctx.app.inject({
        method: 'DELETE',
        url: `/api/workspaces/${wsId}`,
        headers: { cookie },
      });
    }
    const [schemas] = await ctx.adminPool.query<RowDataPacket[]>(
      "SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME LIKE 'ws\\_%'",
    );
    const [users] = await ctx.adminPool.query<RowDataPacket[]>(
      "SELECT User FROM mysql.user WHERE User LIKE 'ws\\_%'",
    );
    await ctx.app.close();
    expect(schemas).toEqual([]);
    expect(users).toEqual([]);
  });

  it('sets an HttpOnly; SameSite=Strict; Path=/api/workspaces/<wsId> cookie on create (no Secure over plain HTTP)', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/workspaces',
      payload: { dataset: 'empty' },
    });
    expect(res.statusCode).toBe(201);
    const raw = res.headers['set-cookie'];
    const setCookie = Array.isArray(raw) ? raw.join('\n') : String(raw);
    expect(setCookie).toContain('sqlsp_ws=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    // app.inject requests are plain HTTP -> no Secure attribute
    expect(setCookie).not.toContain('Secure');

    const wsId = (JSON.parse(res.body) as { wsId: string }).wsId;
    // One cookie per workspace, scoped to its own path, so a second workspace in the same
    // browser (a second tab) never overwrites this one's cookie.
    expect(setCookie).toContain(`Path=/api/workspaces/${wsId};`);
    toClean.push({ wsId, cookie: cookieOf(res) });
  });

  it('sets Secure when the request is HTTPS (X-Forwarded-Proto behind TRUST_PROXY)', async () => {
    const httpsCfg = loadConfig({ ...process.env, LOG_LEVEL: 'silent', TRUST_PROXY: '127.0.0.1' });
    const httpsCtx = await buildApp({ config: httpsCfg, enableRateLimit: false });
    try {
      const res = await httpsCtx.app.inject({
        method: 'POST',
        url: '/api/workspaces',
        remoteAddress: '127.0.0.1',
        headers: { 'x-forwarded-proto': 'https' },
        payload: { dataset: 'empty' },
      });
      expect(res.statusCode).toBe(201);
      const raw = res.headers['set-cookie'];
      const setCookie = Array.isArray(raw) ? raw.join('\n') : String(raw);
      expect(setCookie).toContain('Secure');
      const wsId = (JSON.parse(res.body) as { wsId: string }).wsId;
      await httpsCtx.app.inject({
        method: 'DELETE',
        url: `/api/workspaces/${wsId}`,
        headers: { cookie: cookieOf(res) },
      });
    } finally {
      await httpsCtx.app.close();
    }
  });

  // The seven workspace routes. `build` returns the request minus the cookie header.
  interface InjectOpts {
    method: string;
    url: string;
    payload?: unknown;
  }
  type RouteCase = {
    name: string;
    build: (wsId: string) => InjectOpts;
    okStatus: number;
  };

  function routeCases(): RouteCase[] {
    return [
      {
        name: 'exec',
        okStatus: 200,
        build: (id) => ({
          method: 'POST',
          url: `/api/workspaces/${id}/exec`,
          payload: { sql: 'SELECT 1;', session: 'A', stopOnError: true },
        }),
      },
      {
        name: 'import',
        okStatus: 200,
        build: (id) => ({
          method: 'POST',
          url: `/api/workspaces/${id}/import`,
          payload: { sql: 'CREATE TABLE cookie_probe (id INT PRIMARY KEY);', mode: 'append' },
        }),
      },
      {
        name: 'schema',
        okStatus: 200,
        build: (id) => ({ method: 'GET', url: `/api/workspaces/${id}/schema` }),
      },
      {
        name: 'reset',
        okStatus: 200,
        build: (id) => ({
          method: 'POST',
          url: `/api/workspaces/${id}/reset`,
          payload: { dataset: 'empty' },
        }),
      },
      {
        name: 'kill',
        okStatus: 200,
        build: (id) => ({ method: 'POST', url: `/api/workspaces/${id}/sessions/A/kill` }),
      },
      {
        name: 'close',
        okStatus: 200,
        build: (id) => ({ method: 'POST', url: `/api/workspaces/${id}/close` }),
      },
      {
        name: 'delete',
        okStatus: 200,
        build: (id) => ({ method: 'DELETE', url: `/api/workspaces/${id}` }),
      },
    ];
  }

  it('returns the SAME 404 for missing, wrong, and foreign cookies on all 7 routes (no oracle)', async () => {
    // A known unknown-wsId 404 (valid base32 id that was never created) is the reference body.
    const unknownRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/workspaces/aaaaaaaaaaaaaaaaaaaaaaaaaa/schema',
    });
    expect(unknownRes.statusCode).toBe(404);
    const referenceBody = unknownRes.body;
    expect(JSON.parse(referenceBody)).toEqual({
      error: { code: 'WORKSPACE_NOT_FOUND', message: 'Workspace not found or expired' },
    });

    // A second workspace supplies a valid-but-foreign cookie.
    const foreign = await createWs('empty');

    for (const rc of routeCases()) {
      // Fresh workspace per route so a successful mutating call does not disturb the others.
      const own = await createWs('sample-library');

      // 1. No cookie -> 404, body byte-identical to the unknown-wsId 404.
      const noCookie = await ctx.app.inject(rc.build(own.wsId) as never);
      expect(noCookie.statusCode, `${rc.name} no-cookie status`).toBe(404);
      expect(noCookie.body, `${rc.name} no-cookie body`).toBe(referenceBody);

      // 2. Wrong cookie (garbage value) -> identical 404.
      const wrong = await ctx.app.inject({
        ...rc.build(own.wsId),
        headers: { cookie: 'sqlsp_ws=not-a-valid-signature' },
      } as never);
      expect(wrong.statusCode, `${rc.name} wrong-cookie status`).toBe(404);
      expect(wrong.body, `${rc.name} wrong-cookie body`).toBe(referenceBody);

      // 3. Another workspace's cookie -> identical 404.
      const other = await ctx.app.inject({
        ...rc.build(own.wsId),
        headers: { cookie: foreign.cookie },
      } as never);
      expect(other.statusCode, `${rc.name} foreign-cookie status`).toBe(404);
      expect(other.body, `${rc.name} foreign-cookie body`).toBe(referenceBody);

      // 4. Own cookie -> the route works.
      const ok = await ctx.app.inject({
        ...rc.build(own.wsId),
        headers: { cookie: own.cookie },
      } as never);
      expect(ok.statusCode, `${rc.name} own-cookie status: ${ok.body}`).toBe(rc.okStatus);
    }
  });

  it('closes via a beacon-style empty/text-plain POST when the owner cookie is present', async () => {
    const ws = await createWs('empty');
    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/workspaces/${ws.wsId}/close`,
      headers: { cookie: ws.cookie, 'content-type': 'text/plain;charset=UTF-8' },
      payload: '',
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ ok: true });
    // The response expires exactly this workspace's cookie, so cookies do not pile up.
    expect(String(res.headers['set-cookie'])).toContain(
      `sqlsp_ws=; Path=/api/workspaces/${ws.wsId}; HttpOnly; SameSite=Strict; Max-Age=0`,
    );
    // Workspace is gone now; a second close with the same cookie is the unknown-wsId 404.
    const again = await ctx.app.inject({
      method: 'POST',
      url: `/api/workspaces/${ws.wsId}/close`,
      headers: { cookie: ws.cookie },
    });
    expect(again.statusCode).toBe(404);
  });

  it('DELETE expires the workspace cookie too', async () => {
    const ws = await createWs('empty');
    const res = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/workspaces/${ws.wsId}`,
      headers: { cookie: ws.cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(String(res.headers['set-cookie'])).toContain(
      `sqlsp_ws=; Path=/api/workspaces/${ws.wsId}; HttpOnly; SameSite=Strict; Max-Age=0`,
    );
  });
});
