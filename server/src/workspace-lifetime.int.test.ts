import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import type { RowDataPacket } from 'mysql2/promise';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { ExecResponse, SchemaTree } from '@sql-scratchpad/shared';
import { buildApp, loadConfig, type AppContext } from './index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: resolve(__dirname, '..', '..', '.env'), quiet: true });

const GRACE_MS = 400;
const page = (n: number): string => n.toString(16).padStart(32, '0');
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

interface Ws {
  wsId: string;
  database: string;
  cookie: string;
}

// A reload looks like "leave" followed by "arrive", so leaving must not drop anything at once.
describe('workspace lifetime across reloads and tabs (real MariaDB 11.4)', () => {
  let ctx: AppContext;
  let open: Ws[] = [];

  async function create(
    pageId?: string,
    ip = '198.51.100.10',
    app: AppContext = ctx,
  ): Promise<{ status: number; ws: Ws }> {
    const res = await app.app.inject({
      method: 'POST',
      url: '/api/workspaces',
      remoteAddress: ip,
      headers: pageId ? { 'x-page-id': pageId } : {},
      payload: { dataset: 'empty' },
    });
    const body = JSON.parse(res.body) as { wsId: string; database: string };
    const c = res.cookies.find((x) => x.name === 'sqlsp_ws');
    const ws = { wsId: body.wsId, database: body.database, cookie: `sqlsp_ws=${c?.value}` };
    if (res.statusCode === 201 && app === ctx) open.push(ws);
    return { status: res.statusCode, ws };
  }

  async function schema(
    ws: Ws,
    pageId?: string,
    app: AppContext = ctx,
  ): Promise<{ status: number; tree: SchemaTree }> {
    const res = await app.app.inject({
      method: 'GET',
      url: `/api/workspaces/${ws.wsId}/schema`,
      headers: { cookie: ws.cookie, ...(pageId ? { 'x-page-id': pageId } : {}) },
    });
    return { status: res.statusCode, tree: JSON.parse(res.body) as SchemaTree };
  }

  function leave(ws: Ws, pageId?: string, app: AppContext = ctx) {
    return app.app.inject({
      method: 'POST',
      url: `/api/workspaces/${ws.wsId}/close`,
      headers: { cookie: ws.cookie, 'content-type': 'text/plain;charset=UTF-8' },
      payload: pageId ?? '',
    });
  }

  async function exec(ws: Ws, sql: string, pageId?: string): Promise<ExecResponse> {
    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/workspaces/${ws.wsId}/exec`,
      headers: { cookie: ws.cookie, ...(pageId ? { 'x-page-id': pageId } : {}) },
      payload: { sql, session: 'A', stopOnError: true },
    });
    expect(res.statusCode, res.body).toBe(200);
    return JSON.parse(res.body) as ExecResponse;
  }

  async function remains(database: string): Promise<{ databases: number; users: number }> {
    const [schemas] = await ctx.adminPool.query<RowDataPacket[]>(
      'SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?',
      [database],
    );
    const [users] = await ctx.adminPool.query<RowDataPacket[]>(
      'SELECT User FROM mysql.user WHERE User = ?',
      [database],
    );
    return { databases: schemas.length, users: users.length };
  }

  beforeAll(async () => {
    const config = loadConfig({
      ...process.env,
      LOG_LEVEL: 'silent',
      WORKSPACE_CLOSE_GRACE_MS: String(GRACE_MS),
    });
    ctx = await buildApp({ config, enableRateLimit: false });
  });

  afterEach(async () => {
    for (const ws of open) {
      await ctx.app.inject({
        method: 'DELETE',
        url: `/api/workspaces/${ws.wsId}`,
        headers: { cookie: ws.cookie },
      });
    }
    open = [];
  });

  afterAll(async () => {
    const [schemas] = await ctx.adminPool.query<RowDataPacket[]>(
      "SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME LIKE 'ws\\_%'",
    );
    await ctx.app.close();
    expect(schemas).toEqual([]);
  });

  it('a reload keeps tables, the open transaction and the cookie', async () => {
    const { ws } = await create(page(1));
    await exec(ws, 'CREATE TABLE my_work (id INT PRIMARY KEY);', page(1));
    const tx = await exec(ws, 'START TRANSACTION; INSERT INTO my_work VALUES (1);', page(1));
    expect(tx.txOpen).toBe(true);

    const left = await leave(ws, page(1));
    expect(left.statusCode).toBe(200);
    expect(left.headers['set-cookie']).toBeUndefined();

    const back = await schema(ws, page(2));
    expect(back.status, 'the workspace is still there after a reload').toBe(200);
    expect(back.tree.tables.map((t) => t.name)).toEqual(['my_work']);
    expect(back.tree.txOpen).toBe(true);

    await sleep(GRACE_MS + 200);
    expect((await exec(ws, 'SELECT COUNT(*) FROM my_work;', page(2))).results[0]?.rows).toEqual([
      [1],
    ]);
    await exec(ws, 'COMMIT;', page(2));
    expect((await schema(ws, page(2))).tree.txOpen).toBe(false);
  });

  it('a leave beacon that arrives after the new page has connected changes nothing', async () => {
    const { ws } = await create(page(1));
    expect((await schema(ws, page(2))).status).toBe(200);
    expect((await leave(ws, page(1))).statusCode).toBe(200);
    await sleep(GRACE_MS + 200);
    expect((await schema(ws, page(2))).status, 'the open page keeps its workspace').toBe(200);
  });

  it('closing one of two tabs keeps the workspace of the other', async () => {
    const { ws } = await create(page(1));
    await schema(ws, page(2));
    await leave(ws, page(2));
    await sleep(GRACE_MS + 200);
    expect((await schema(ws, page(1))).status, 'the other tab keeps its workspace').toBe(200);
  });

  it('after the last page has left, database and user are gone when the grace time ends', async () => {
    const { ws } = await create(page(1));
    await leave(ws, page(1));
    expect(await remains(ws.database), 'nothing is dropped at once').toEqual({
      databases: 1,
      users: 1,
    });
    await sleep(GRACE_MS + 400);
    expect(await remains(ws.database)).toEqual({ databases: 0, users: 0 });
    expect((await schema(ws, page(1))).status).toBe(404);
  });

  it('a beacon without a page id (an old page during a deploy) also gets the grace time', async () => {
    const { ws } = await create();
    await leave(ws);
    expect((await schema(ws)).status, 'no immediate drop').toBe(200);
    // The request above came from a page that is alive, so the normal lifetime is back.
    await sleep(GRACE_MS + 200);
    expect((await schema(ws)).status).toBe(200);
    await leave(ws);
    await sleep(GRACE_MS + 400);
    expect((await schema(ws)).status).toBe(404);
  });

  it('ten reloads in a row, in either order of leave and arrive, create no second workspace', async () => {
    const { ws } = await create(page(1));
    for (let i = 1; i <= 10; i += 1) {
      const arrive = () => schema(ws, page(i + 1));
      if (i % 2 === 0) {
        await leave(ws, page(i));
        expect((await arrive()).status, `reload ${i}`).toBe(200);
      } else {
        expect((await arrive()).status, `reload ${i}`).toBe(200);
        await leave(ws, page(i));
      }
    }
    expect(ctx.workspaceManager.getWorkspaceCount()).toBe(1);
    expect(ctx.workspaceManager.getWorkspace(ws.wsId).openPages.size).toBe(1);
  });

  it('keeps at most 64 page ids and ignores malformed ones', async () => {
    const { ws } = await create(page(1));
    for (let i = 2; i <= 68; i += 1) await schema(ws, page(i));
    for (const bad of ['x', 'g'.repeat(32), 'a'.repeat(33), '../'.repeat(10)])
      await schema(ws, bad);
    const pages = [...ctx.workspaceManager.getWorkspace(ws.wsId).openPages];
    expect(pages).toEqual(Array.from({ length: 64 }, (_, i) => page(i + 5)));
  });

  it('with more pages than it can count, the workspace keeps its normal lifetime', async () => {
    const { ws } = await create(page(1));
    for (let i = 2; i <= 65; i += 1) await schema(ws, page(i));
    for (let i = 2; i <= 65; i += 1) await leave(ws, page(i));
    await sleep(GRACE_MS + 200);
    expect((await schema(ws, page(1))).status, 'page 1 was open all the time').toBe(200);
  });

  it('LOGIC-204: twenty tabs that were all closed do not keep the place', async () => {
    const { ws } = await create(page(1));
    for (let i = 2; i <= 20; i += 1) await schema(ws, page(i));
    for (let i = 1; i <= 20; i += 1) await leave(ws, page(i));
    expect(ctx.workspaceManager.getWorkspace(ws.wsId).leftAt).not.toBeNull();
  });

  it('visitor number 41 gets the slot of the workspace that was left first, never one in use', async () => {
    const mine: Ws[] = [];
    for (let i = 0; i < 40; i += 1) mine.push((await create(page(i + 1))).ws);
    expect((await create(page(41))).status, 'all forty are in use').toBe(429);

    await leave(mine[3]!, page(4));
    await leave(mine[1]!, page(2));
    expect((await create(page(41))).status, 'a slot in grace is free to take').toBe(201);
    expect((await schema(mine[3]!, page(4))).status, 'left first, so it went first').toBe(404);
    expect((await schema(mine[1]!, page(2))).status, 'left later, so it stayed').toBe(200);
    expect((await create(page(42))).status, 'nothing is in grace any more').toBe(429);
  });

  it('another visitor cannot take a per-visitor slot, and the server-wide cap frees grace slots too', async () => {
    const config = loadConfig({
      ...process.env,
      LOG_LEVEL: 'silent',
      MAX_WORKSPACES: '2',
      WORKSPACE_CLOSE_GRACE_MS: '60000',
    });
    const small = await buildApp({ config, adminPool: ctx.adminPool, enableRateLimit: false });
    try {
      const a = (await create(page(1), '198.51.100.21', small)).ws;
      const b = (await create(page(2), '198.51.100.22', small)).ws;
      expect((await create(page(3), '198.51.100.23', small)).status).toBe(503);
      await leave(b, page(2), small);
      expect((await create(page(3), '198.51.100.23', small)).status).toBe(201);
      expect((await schema(a, page(1), small)).status, 'in use, untouched').toBe(200);
      expect((await schema(b, page(2), small)).status).toBe(404);
    } finally {
      await small.workspaceManager.closeAllWorkspaces(true);
      await small.app.close();
    }
  });

  it('a visitor who reloads before the answer leaves no workspace with the long lifetime', async () => {
    const baseUrl = await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    const abort = new AbortController();
    const wm = ctx.workspaceManager;
    const createWorkspace = wm.createWorkspace.bind(wm);
    wm.createWorkspace = async (...args) => {
      const created = await createWorkspace(...args);
      abort.abort();
      await sleep(50);
      return created;
    };
    try {
      const answer = fetch(`${baseUrl}/api/workspaces`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-page-id': page(1) },
        body: '{"dataset":"empty"}',
        signal: abort.signal,
      });
      await expect(answer).rejects.toThrow(/abort/);
      expect(wm.getWorkspaceCount()).toBe(1);
      await sleep(GRACE_MS + 300);
      expect(wm.getWorkspaceCount()).toBe(0);
    } finally {
      wm.createWorkspace = createWorkspace;
    }
  });

  it('page ids and grace time never extend the absolute lifetime', async () => {
    const { ws } = await create(page(1));
    const entry = ctx.workspaceManager.getWorkspace(ws.wsId);
    entry.absoluteExpiresAt = Date.now() + 300;
    await leave(ws, page(1));
    await schema(ws, page(2));
    expect(entry.expiresAt).toBeLessThanOrEqual(entry.absoluteExpiresAt);
    await sleep(350);
    expect((await schema(ws, page(2))).status).toBe(404);
    await expect.poll(() => remains(ws.database)).toEqual({ databases: 0, users: 0 });
  });

  it('an import that finishes after the page has left does not bring the long lifetime back', async () => {
    const { ws } = await create(page(1));
    const running = ctx.app.inject({
      method: 'POST',
      url: `/api/workspaces/${ws.wsId}/import`,
      headers: { cookie: ws.cookie, 'x-page-id': page(1) },
      payload: { sql: 'SELECT SLEEP(0.3);', mode: 'append' },
    });
    await sleep(100);
    await leave(ws, page(1));
    expect((await running).statusCode).toBe(200);
    const entry = ctx.workspaceManager.getWorkspace(ws.wsId);
    expect(entry.expiresAt - Date.now()).toBeLessThanOrEqual(GRACE_MS);
  });
});
