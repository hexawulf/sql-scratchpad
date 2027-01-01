import { connect, type Socket } from 'node:net';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import type { RowDataPacket } from 'mysql2/promise';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ExecResponse, ImportResponse } from '@sql-scratchpad/shared';
import { buildApp, loadConfig, type AppContext } from './index.js';

// Live-MariaDB regressions for fixes from the 2026-11-25 audit that were only
// covered by unit tests with a mocked engine: INJECTION-004 (denylist bypasses),
// AUTHZ-004 (advisory locks, global metadata), AUTHZ-006 (DATA/INDEX DIRECTORY),
// API-001 (/exec wall-clock budget) and LOGIC-002 (concurrent create burst).
// The second part covers the audit of 2026-12-27.

const __dirname = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: resolve(__dirname, '..', '..', '.env'), quiet: true });

const CLIENT_IP = '203.0.113.71';
const BURST_IP = '203.0.113.72';
const LOCK_NAME = 'sqlsp_audit_regression_lock';

describe('audit regressions against real MariaDB 11.4', () => {
  let ctx: AppContext;
  const created = new Map<string, { ip: string; cookie?: string }>();

  function cookieHeader(wsId: string): Record<string, string> {
    const c = created.get(wsId)?.cookie;
    return c ? { cookie: c } : {};
  }

  async function createWs(dataset = 'empty', remoteAddress = CLIENT_IP) {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/workspaces',
      remoteAddress,
      payload: { dataset },
    });
    if (res.statusCode === 201) {
      const body = JSON.parse(res.body) as { wsId: string; database: string };
      const c = res.cookies.find((x) => x.name === 'sqlsp_ws');
      created.set(body.wsId, {
        ip: remoteAddress,
        cookie: c ? `${c.name}=${c.value}` : undefined,
      });
      return { status: res.statusCode, ...body };
    }
    return { status: res.statusCode, wsId: '', database: '' };
  }

  async function exec(wsId: string, sql: string, stopOnError = true): Promise<ExecResponse> {
    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/workspaces/${wsId}/exec`,
      remoteAddress: CLIENT_IP,
      headers: cookieHeader(wsId),
      payload: { sql, session: 'A', stopOnError },
    });
    expect(res.statusCode, res.body).toBe(200);
    return JSON.parse(res.body) as ExecResponse;
  }

  async function lockHolder(): Promise<unknown> {
    const [rows] = await ctx.adminPool.query<RowDataPacket[]>('SELECT IS_USED_LOCK(?) AS holder', [
      LOCK_NAME,
    ]);
    return rows[0]?.holder ?? null;
  }

  beforeAll(async () => {
    const config = loadConfig({
      ...process.env,
      LOG_LEVEL: 'silent',
      TRUST_PROXY: '',
      EXEC_TIMEOUT_MS: '3000',
    });
    ctx = await buildApp({ config, enableRateLimit: false });
  });

  afterEach(async () => {
    for (const [wsId, meta] of [...created]) {
      created.delete(wsId);
      await ctx.app.inject({
        method: 'DELETE',
        url: `/api/workspaces/${wsId}`,
        remoteAddress: meta.ip,
        headers: meta.cookie ? { cookie: meta.cookie } : {},
      });
    }
  });

  afterAll(async () => {
    await ctx.app.close();
  });

  it('INJECTION-004 / AUTHZ-004: denylist bypasses are refused on /exec and nothing runs', async () => {
    const ws = await createWs();
    const cases = [
      `SELECT \`a'\`, GET_LOCK('${LOCK_NAME}', 0), \`'b\``,
      `SELECT \`x/*\`, GET_LOCK('${LOCK_NAME}', 0), \`*/y\``,
      `SELECT /*M!100000 GET_LOCK('${LOCK_NAME}', 0) */ 1`,
      `PREPARE s FROM 'SELECT GET_LOCK(''${LOCK_NAME}'', 0)'`,
      `EXECUTE IMMEDIATE 'SELECT GET_LOCK(''${LOCK_NAME}'', 0)'`,
      `SELECT GET_LOCK('${LOCK_NAME}', 0)`,
      `SELECT IS_USED_LOCK('${LOCK_NAME}')`,
      'SELECT RELEASE_ALL_LOCKS()',
      'SHOW GLOBAL STATUS',
      'SHOW GLOBAL VARIABLES',
      'SELECT * FROM information_schema.GLOBAL_VARIABLES',
      'SELECT * FROM information_schema.PLUGINS',
      'SET @@PERSIST.max_connections = 999',
    ];
    for (const sql of cases) {
      const body = await exec(ws.wsId, sql);
      expect(body.results[0]?.error?.code, sql).toBe('PLAYGROUND_DENIED');
    }
    expect(await lockHolder()).toBeNull();

    // NO_BACKSLASH_ESCAPES: a trailing backslash must not hide a denied call
    await exec(
      ws.wsId,
      "SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',NO_BACKSLASH_ESCAPES')",
    );
    const nbe = await exec(ws.wsId, `SELECT '\\', GET_LOCK('${LOCK_NAME}', 0), ''`);
    expect(nbe.results[0]?.error?.code).toBe('PLAYGROUND_DENIED');
    expect(await lockHolder()).toBeNull();

    // Session-scoped metadata stays available
    const session = await exec(ws.wsId, "SHOW SESSION VARIABLES LIKE 'max_statement_time'");
    expect(session.results[0]?.kind).toBe('rows');
  });

  it('AUTHZ-006: DATA/INDEX DIRECTORY tables are refused on /exec and /import', async () => {
    const ws = await createWs();
    for (const sql of [
      "CREATE TABLE dd (id INT) DATA DIRECTORY = '/tmp'",
      "CREATE TABLE di (id INT) INDEX DIRECTORY = '/tmp'",
    ]) {
      const body = await exec(ws.wsId, sql);
      expect(body.results[0]?.error?.code, sql).toBe('PLAYGROUND_DENIED');
    }

    const imp = await ctx.app.inject({
      method: 'POST',
      url: `/api/workspaces/${ws.wsId}/import`,
      remoteAddress: CLIENT_IP,
      headers: cookieHeader(ws.wsId),
      payload: {
        mode: 'append',
        sql: "CREATE TABLE ok_before (id INT);\nCREATE TABLE dd2 (id INT) DATA DIRECTORY = '/tmp';\n",
      },
    });
    expect(imp.statusCode, imp.body).toBe(200);
    const body = JSON.parse(imp.body) as ImportResponse;
    expect(body.ok).toBe(false);
    expect(body.error?.code).toBe('PLAYGROUND_DENIED');
    expect(body.error?.startLine).toBe(2);

    const tables = await exec(ws.wsId, 'SHOW TABLES');
    const names = (tables.results[0]?.rows ?? []).map((r) => String(r[0]));
    expect(names).toEqual(['ok_before']);
  });

  it('INJECTION-004 on /import: a GET_LOCK hidden in a conditional comment is refused', async () => {
    const ws = await createWs();
    const imp = await ctx.app.inject({
      method: 'POST',
      url: `/api/workspaces/${ws.wsId}/import`,
      remoteAddress: CLIENT_IP,
      headers: cookieHeader(ws.wsId),
      payload: { mode: 'append', sql: `/*!50003 SELECT GET_LOCK('${LOCK_NAME}', 0) */;\n` },
    });
    expect(imp.statusCode, imp.body).toBe(200);
    const body = JSON.parse(imp.body) as ImportResponse;
    expect(body.error?.code).toBe('PLAYGROUND_DENIED');
    expect(await lockHolder()).toBeNull();
  });

  it('API-001: a batch of slow statements stops at the /exec wall-clock budget', async () => {
    const ws = await createWs();
    const started = Date.now();
    const body = await exec(
      ws.wsId,
      'SELECT SLEEP(2) AS a; SELECT SLEEP(2) AS b; SELECT SLEEP(2) AS c; SELECT 1 AS d;',
      false,
    );
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(4500);
    const codes = body.results.map((r) => r.error?.code ?? r.kind);
    expect(codes[0]).toBe('rows');
    expect(codes).toContain('EXEC_TIMEOUT');
    expect(body.results.some((r) => r.error === undefined && r.sql.includes('SELECT 1 AS d'))).toBe(
      false,
    );

    // The pinned session is usable again right away
    const after = await exec(ws.wsId, 'SELECT 42 AS ok');
    expect(after.results[0]?.rows).toEqual([[42]]);
  });

  it('LOGIC-002: a burst of parallel creates cannot exceed the per-IP live-workspace cap', async () => {
    const results = await Promise.all(
      Array.from({ length: 44 }, () => createWs('empty', BURST_IP)),
    );
    const statuses = results.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 201)).toHaveLength(40);
    expect(statuses.filter((s) => s === 429)).toHaveLength(4);
  });

  describe('audit of 2026-12-27', () => {
    const MB = 1024 * 1024;

    it('GAP-001: warnings count as part of the answer, and there are at most 64 for a statement', async () => {
      const ws = await createWs();
      const body = await exec(
        ws.wsId,
        `SET SESSION max_error_count = 65535, sql_mode = '';
         CREATE TABLE t (a TINYINT);
         ${'INSERT INTO t SELECT seq FROM seq_1000_to_9000;'.repeat(3)}`,
      );
      expect(body.results.map((r) => r.warnings?.length ?? 0)).toEqual([0, 0, 64, 64, 64]);
      expect(JSON.stringify(body).length).toBeLessThan(0.1 * MB);
    });

    it('GAP-002: column names count as part of the answer, and later statements still run', async () => {
      const ws = await createWs();
      const columns = Array.from({ length: 900 }, (_, i) => `${'c'.repeat(40)}${i} TINYINT`);
      const body = await exec(
        ws.wsId,
        `CREATE TABLE w (${columns.join(',')}) ENGINE=Aria; INSERT INTO w () VALUES ();
         ${'SELECT * FROM w a, w b, w c, w d;'.repeat(40)}
         CREATE TABLE later (id INT); SELECT 1 AS ok;`,
      );
      expect(JSON.stringify(body).length).toBeLessThan(5.5 * MB);
      expect(body.results.filter((r) => r.kind === 'error')).toEqual([]);
      expect(body.results[2]).toMatchObject({ rowCount: 1, truncated: false });
      expect(body.results[41]).toMatchObject({ columns: [], rows: [], truncated: true });
      const tables = await exec(ws.wsId, 'SHOW TABLES');
      expect(tables.results[0]!.rows).toEqual([['later'], ['w']]);
    });

    it('GAP-003: the driver keeps no reader for the results of a visitor', async () => {
      const ws = await createWs();
      const columns = Array.from({ length: 37 }, (_, i) => `c${i} INT`);
      const make = vi.spyOn(globalThis, 'Function'); // makes the readers
      try {
        await exec(
          ws.wsId,
          `CREATE TABLE t (${columns.join(',')}); INSERT INTO t () VALUES (); SELECT * FROM t;`,
        );
        const file = await ctx.app.inject({
          url: `/api/workspaces/${ws.wsId}/export`,
          headers: cookieHeader(ws.wsId),
        });
        expect(file.body).toContain('Export complete');
        const made = make.mock.calls.map((args) => args.join('\n'));
        expect(made.filter((code) => code.includes('new Array(37)'))).toEqual([]);
      } finally {
        make.mockRestore();
      }
    });

    it('GAP-003: the columns of a finished result of CALL are not kept', async () => {
      const ws = await createWs();
      const loop = 'WHILE n > 0 DO SELECT 1 AS a, 2 AS b; SET n = n - 1; END WHILE';
      await exec(ws.wsId, `DELIMITER //\nCREATE PROCEDURE many(n INT) BEGIN ${loop}; END//`);
      const { conn } = ctx.workspaceManager.getWorkspace(ws.wsId)!.sessions.A!;
      const raw = (conn as unknown as { connection: { query: (o: unknown) => unknown } })
        .connection;
      const query = vi.spyOn(raw, 'query');
      const kept = () => {
        const call = query.mock.calls.findIndex(([o]) => /CALL/.test((o as { sql: string }).sql));
        const sent = query.mock.results[call]!.value as { _fields: (unknown[] | undefined)[] };
        query.mockClear();
        return [sent._fields.length, sent._fields.filter((f) => f?.length).length];
      };
      const body = await exec(ws.wsId, 'CALL many(30);');
      expect(body.results[0]).toMatchObject({ rows: [[1, 2]], rowCount: 1 });
      expect(kept()).toEqual([31, 0]);
      const res = await ctx.app.inject({
        method: 'POST',
        url: `/api/workspaces/${ws.wsId}/import`,
        headers: cookieHeader(ws.wsId),
        payload: { sql: 'CALL many(30);', mode: 'append' },
      });
      expect(res.statusCode, res.body).toBe(200);
      expect(kept()).toEqual([31, 0]);
    });

    it('LOGIC-101: an import whose visitor leaves gives its place back when it ends', async () => {
      const url = await ctx.app.listen({ port: 0, host: '127.0.0.1' });
      const ws = await createWs();
      const send = (sql: string, signal?: AbortSignal) =>
        fetch(`${url}/api/workspaces/${ws.wsId}/import`, {
          method: 'POST',
          headers: { ...cookieHeader(ws.wsId), 'content-type': 'application/json' },
          body: JSON.stringify({ sql, mode: 'append' }),
          signal,
        });
      const leave = new AbortController();
      const left = send('SELECT SLEEP(1);', leave.signal).catch((err: Error) => err.name);
      await new Promise((r) => setTimeout(r, 300));
      leave.abort();
      expect(await left).toBe('AbortError');
      await new Promise((r) => setTimeout(r, 200));
      expect((await send('SELECT 1;')).status, 'the first import is still running').toBe(429);
      await expect.poll(async () => (await send('SELECT 1;')).status, { timeout: 4000 }).toBe(200);
    });

    it('API-002: one visitor cannot take both places for an export', async () => {
      const config = loadConfig({ ...process.env, LOG_LEVEL: 'silent', TRUST_PROXY: '127.0.0.1' });
      const limited = await buildApp({ config, adminPool: ctx.adminPool });
      try {
        const url = await limited.app.listen({ port: 0, host: '127.0.0.1' });
        const visitor = async (ip: string) => {
          const headers = { 'x-forwarded-for': ip, 'content-type': 'application/json' };
          const res = await fetch(`${url}/api/workspaces`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ dataset: 'empty' }),
          });
          const { wsId } = (await res.json()) as { wsId: string };
          const cookie = res.headers.get('set-cookie')!.split(';')[0]!;
          const at = (path: string, init?: RequestInit) =>
            fetch(`${url}/api/workspaces/${wsId}${path}`, {
              ...init,
              headers: { ...headers, cookie },
            });
          const sql = `CREATE TABLE big (id INT PRIMARY KEY, b VARCHAR(10000));
            INSERT INTO big SELECT seq, REPEAT('x', 10000) FROM seq_1_to_3000;`;
          await at('/exec', { method: 'POST', body: JSON.stringify({ sql }) });
          return () => at('/export');
        };
        const [first, second] = [await visitor('203.0.113.80'), await visitor('203.0.113.80')];
        const other = await visitor('203.0.113.81');
        const unread = await first();
        expect(unread.status).toBe(200);
        expect((await second()).status).toBe(429);
        const theirs = await other();
        expect(theirs.status).toBe(200);
        await Promise.all([unread.body!.cancel(), theirs.body!.cancel()]);
        await expect.poll(async () => (await second()).status).toBe(200);
      } finally {
        await limited.workspaceManager.closeAllWorkspaces(true);
        await limited.app.close();
      }
    });

    it('GAP-005: a row of more than 5 MB is refused before it is read', async () => {
      const ws = await createWs();
      const row = (n: number) => `SELECT ${Array(n).fill("REPEAT('x', 1500000)").join(', ')};`;
      const [small] = (await exec(ws.wsId, row(3))).results;
      expect(small).toMatchObject({ kind: 'rows', rowCount: 1 });
      const [large] = (await exec(ws.wsId, row(4))).results;
      expect(large).toMatchObject({ kind: 'error', error: { code: 'ROW_TOO_LARGE' } });
      const next = await exec(ws.wsId, 'SELECT 1;');
      expect(next).toMatchObject({ sessionReplaced: true, results: [{ rows: [[1]] }] });

      const blobs = [1, 2, 3, 4].map((n) => `b${n} LONGBLOB`).join(', ');
      const values = Array(4).fill("REPEAT('x', 1500000)").join(', ');
      await exec(ws.wsId, `CREATE TABLE big (${blobs}); INSERT INTO big SELECT ${values};`);
      const file = await ctx.app.inject({
        url: `/api/workspaces/${ws.wsId}/export`,
        headers: cookieHeader(ws.wsId),
      });
      expect(file.body).toMatch(/\n-- Export failed: a row is larger than 5 MB\n$/);
    });

    it('GAP-004: a table list that is too large is refused, and the rest still works', async () => {
      const ws = await createWs();
      const list = () =>
        ctx.app.inject({
          url: `/api/workspaces/${ws.wsId}/schema`,
          headers: cookieHeader(ws.wsId),
        });
      const columns = Array.from({ length: 1000 }, (_, i) => `${'c'.repeat(40)}${i} TINYINT`);
      const copies = Array.from({ length: 15 }, (_, i) => `CREATE TABLE t${i} LIKE t;`);
      await exec(ws.wsId, `CREATE TABLE t (${columns.join(',')}) ENGINE=Aria; ${copies.join('')}`);
      const refused = await list();
      expect(refused.statusCode).toBe(422);
      expect(JSON.parse(refused.body)).toMatchObject({ error: { code: 'SCHEMA_TOO_LARGE' } });
      await exec(ws.wsId, `DROP TABLE ${copies.slice(3).map((_, i) => `t${i}`)};`);
      const read = await list();
      expect(read.statusCode).toBe(200);
      expect((JSON.parse(read.body) as { tables: unknown[] }).tables).toHaveLength(4);
    });

    it('GAP-002: the answers of a visitor count together, also while they are made', async () => {
      const config = loadConfig({ ...process.env, LOG_LEVEL: 'silent', TRUST_PROXY: '127.0.0.1' });
      const limited = await buildApp({ config, adminPool: ctx.adminPool });
      try {
        const url = await limited.app.listen({ port: 0, host: '127.0.0.1' });
        const answers = async (ip: string) => {
          const headers = { 'x-forwarded-for': ip, 'content-type': 'application/json' };
          const spaces = await Promise.all(
            [1, 2].map(async () => {
              const body = '{"dataset":"empty"}';
              const res = await fetch(`${url}/api/workspaces`, { method: 'POST', headers, body });
              const cookie = res.headers.get('set-cookie')!.split(';')[0]!;
              return { cookie, id: ((await res.json()) as { wsId: string }).wsId };
            }),
          );
          // The pause keeps all four open at the same time. One that was read gives its memory back.
          const sql = "SELECT REPEAT('x',5000) FROM seq_1_to_900; SELECT SLEEP(1);";
          const sent = spaces.flatMap(({ id, cookie }) =>
            ['A', 'B'].map(async (session) => {
              const res = await fetch(`${url}/api/workspaces/${id}/exec`, {
                method: 'POST',
                headers: { ...headers, cookie },
                body: JSON.stringify({ sql, session }),
              });
              return { status: res.status, bytes: (await res.text()).length };
            }),
          );
          return Promise.all(sent);
        };
        const four = await answers('203.0.113.95');
        expect(four.map((a) => a.status)).toEqual([200, 200, 200, 200]);
        expect(four.reduce((sum, a) => sum + a.bytes, 0)).toBeLessThan(10.1 * MB);
      } finally {
        await limited.workspaceManager.closeAllWorkspaces(true);
        await limited.app.close();
      }
    });

    it('CONTAINERS-101: large answers that nobody reads are limited for each visitor', async () => {
      const config = loadConfig({ ...process.env, LOG_LEVEL: 'silent', TRUST_PROXY: '127.0.0.1' });
      const limited = await buildApp({ config, adminPool: ctx.adminPool });
      const sockets: Socket[] = [];
      try {
        const url = new URL(await limited.app.listen({ port: 0, host: '127.0.0.1' }));
        const headers = { 'x-forwarded-for': '203.0.113.90', 'content-type': 'application/json' };
        const created = await fetch(new URL('/api/workspaces', url), {
          method: 'POST',
          headers,
          body: '{"dataset":"empty"}',
        });
        const { wsId } = (await created.json()) as { wsId: string };
        const cookie = created.headers.get('set-cookie')!.split(';')[0]!;
        const target = `/api/workspaces/${wsId}/exec`;
        const body = JSON.stringify({ sql: "SELECT REPEAT('x',50000) FROM seq_1_to_90;" });
        const normal = async () => {
          const res = await fetch(new URL(target, url), {
            method: 'POST',
            headers: { ...headers, cookie },
            body: '{"sql":"SELECT 1;"}',
          });
          return res.status === 200
            ? 200
            : ((await res.json()) as { error: { code: string } }).error.code;
        };
        // Sends a request and never reads the answer.
        for (let i = 0; i < 3; i += 1) {
          const socket = connect(Number(url.port), url.hostname);
          sockets.push(socket.pause());
          socket.on('error', () => {});
          socket.write(
            `POST ${target} HTTP/1.1\r\nHost: ${url.host}\r\nCookie: ${cookie}\r\n` +
              'X-Forwarded-For: 203.0.113.90\r\nContent-Type: application/json\r\n' +
              `Content-Length: ${body.length}\r\n\r\n${body}`,
          );
          await new Promise((r) => setTimeout(r, 700));
        }
        expect(await normal()).toBe('ANSWERS_UNREAD');
        for (const socket of sockets) socket.destroy();
        await expect.poll(normal).toBe(200);
      } finally {
        for (const socket of sockets) socket.destroy();
        await limited.workspaceManager.closeAllWorkspaces(true);
        await limited.app.close();
      }
    });

    describe('several visitors on one server', () => {
      let limited: AppContext;
      const visit = async (ip: string) => {
        const res = await limited.app.inject({
          method: 'POST',
          url: '/api/workspaces',
          remoteAddress: ip,
          payload: { dataset: 'empty' },
        });
        const { wsId } = JSON.parse(res.body) as { wsId: string };
        const cookie = `sqlsp_ws=${res.cookies[0]!.value}`;
        return async (sql: string, session = 'A', stopOnError = true) => {
          const answer = await limited.app.inject({
            method: 'POST',
            url: `/api/workspaces/${wsId}/exec`,
            remoteAddress: ip,
            headers: { cookie },
            payload: { sql, session, stopOnError },
          });
          expect(answer.statusCode, answer.body).toBe(200);
          return (JSON.parse(answer.body) as ExecResponse).results;
        };
      };

      beforeAll(async () => {
        const env = { ...process.env, LOG_LEVEL: 'silent', RESPONSE_CAP_BYTES: '200000' };
        limited = await buildApp({ config: loadConfig(env), adminPool: ctx.adminPool });
      });
      afterAll(async () => {
        await limited.workspaceManager.closeAllWorkspaces(true);
        await limited.app.close();
      });

      it('OPAUDIT-A1: when large answers of others fill the memory, nobody gets a silent empty result', async () => {
        const normal = await visit('203.0.113.120');
        const crowd = await Promise.all([1, 2, 3].map((n) => visit(`203.0.113.${120 + n}`)));
        const large = `SELECT REPEAT('x', 1000) FROM seq_1_to_170; SELECT REPEAT('x', 50) FROM seq_1_to_500;
          SELECT 1 FROM seq_1_to_900; SELECT SLEEP(3);`;
        const held = crowd.flatMap((run) => [run(large, 'A', false), run(large, 'B', false)]);
        await new Promise((r) => setTimeout(r, 1000));
        try {
          const [count, rows] = await normal(
            `SELECT COUNT(*) FROM seq_1_to_7; SELECT REPEAT('y', 1000) FROM seq_1_to_180;`,
          );
          expect(count).toMatchObject({ rows: [[7]], truncated: false });
          expect(rows).toMatchObject({ kind: 'rows', truncated: true });
          expect(rows!.rowCount).toBeGreaterThan(10);
          expect(rows!.warnings?.[0]?.message).toContain('other large results');
          const [one] = await normal("SELECT REPEAT('z', 150000)");
          expect(one).toMatchObject({ kind: 'error', error: { code: 'SERVER_BUSY' } });
        } finally {
          await Promise.all(held);
        }
        expect((await normal("SELECT REPEAT('z', 150000)"))[0]).toMatchObject({ rowCount: 1 });
      });

      it('GAP-005: at most 4 batches of one visitor run at the same time, the others wait', async () => {
        const runs = await Promise.all([1, 2, 3].map(() => visit('203.0.113.130')));
        const other = await visit('203.0.113.131');
        const started = performance.now();
        const ends = runs.flatMap((run) =>
          ['A', 'B'].map(async (session) => {
            const [slept] = await run('SELECT SLEEP(1)', session);
            expect(slept).toMatchObject({ rows: [[0]] });
            return performance.now() - started;
          }),
        );
        await new Promise((r) => setTimeout(r, 200));
        const before = performance.now();
        await other('SELECT 1');
        expect(performance.now() - before, 'another visitor does not wait').toBeLessThan(500);
        const times = await Promise.all(ends);
        expect(times.filter((ms) => ms < 1900)).toHaveLength(4);
      });
    });

    it('INJECTION-002: no quoting and no version comment gets a server-wide lock', async () => {
      const ws = await createWs();
      const call = `GET_LOCK('${LOCK_NAME}', 0)`;
      const cases = [
        call.replace('GET_LOCK', '`GET_LOCK`'),
        call.replace('GET_LOCK', '"GET_LOCK"'),
        ...['/*!999999', '/*!80000', '/*M!999999', '/*!110414', '/*!110415'].flatMap((v) => [
          `1 ${v} ' */, ${call} /* ' */`,
          `1 ${v} /* */ ' */, ${call} /* ' */`,
          `1 ${v} , ${call} */`,
        ]),
      ];
      for (const mode of ['', 'ANSI_QUOTES', 'NO_BACKSLASH_ESCAPES', 'ANSI_QUOTES,IGNORE_SPACE']) {
        await exec(ws.wsId, `SET SESSION sql_mode = '${mode}'`);
        for (const sql of cases) {
          await exec(ws.wsId, `SELECT ${sql}`);
          expect(await lockHolder(), `${mode}: ${sql}`).toBeNull();
        }
      }
    });

    it('INJECTION-003: a routine full of dollar signs is exported at once, and loads again', async () => {
      const ws = await createWs();
      const body = `/* $$ ${'$'.repeat(200_000)} */`;
      const made = await exec(
        ws.wsId,
        `CREATE FUNCTION f() RETURNS INT DETERMINISTIC RETURN ${body} 7;`,
      );
      expect(made.results[0]!.kind).toBe('ok');
      const started = performance.now();
      const file = await ctx.app.inject({
        method: 'GET',
        url: `/api/workspaces/${ws.wsId}/export`,
        headers: cookieHeader(ws.wsId),
      });
      expect(performance.now() - started).toBeLessThan(1000);
      const load = await ctx.app.inject({
        method: 'POST',
        url: `/api/workspaces/${ws.wsId}/import`,
        headers: cookieHeader(ws.wsId),
        payload: { sql: file.body, mode: 'fresh' },
      });
      expect(JSON.parse(load.body)).toMatchObject({ ok: true });
      expect((await exec(ws.wsId, 'SELECT f()')).results[0]!.rows).toEqual([[7]]);
    });

    it('LOGIC-102: a script that is not allowed does not empty the database first', async () => {
      const ws = await createWs();
      await exec(ws.wsId, 'CREATE TABLE keep (id INT); INSERT INTO keep VALUES (1), (2);');
      const load = async (sql: string): Promise<ImportResponse> => {
        const res = await ctx.app.inject({
          method: 'POST',
          url: `/api/workspaces/${ws.wsId}/import`,
          headers: cookieHeader(ws.wsId),
          payload: { sql, mode: 'fresh' },
        });
        return JSON.parse(res.body) as ImportResponse;
      };
      const refused = await load('CREATE TABLE fresh (id INT);\nGRANT ALL ON *.* TO x;');
      expect(refused).toMatchObject({
        ok: false,
        statementsRun: 0,
        error: { code: 'PLAYGROUND_DENIED', index: 1, startLine: 2, alreadyApplied: false },
      });
      expect(refused.note).toContain('your database is unchanged');
      expect((await exec(ws.wsId, 'SELECT COUNT(*) FROM keep')).results[0]!.rows).toEqual([[2]]);
      expect(await load('CREATE TABLE fresh (id INT);')).toMatchObject({ ok: true });
      expect((await exec(ws.wsId, 'SHOW TABLES')).results[0]!.rows).toEqual([['fresh']]);
    });
  });

  describe('audit of 2027-01-01', () => {
    it('INJECTION-301: no statement outlives the wall-clock limit, whatever the session says', async () => {
      const ws = await createWs();
      const endless = `DELIMITER $
CREATE PROCEDURE endless() BEGIN
  DECLARE CONTINUE HANDLER FOR SQLEXCEPTION BEGIN END;
  WHILE 1 DO SET @a = 1; END WHILE;
END$`;
      await exec(ws.wsId, endless);
      for (const sql of [
        'SET SESSION max_statement_time = 0; SELECT SLEEP(20); SELECT 1',
        'SET STATEMENT max_statement_time = 0 FOR SELECT SLEEP(20); SELECT 1',
        'SET SESSION max_statement_time = 0; CALL endless(); SELECT 1',
      ]) {
        const t0 = Date.now();
        const { results } = await exec(ws.wsId, sql);
        expect(Date.now() - t0, sql).toBeLessThan(6000);
        // 1969: near the end of the time, the app sets max_statement_time again before a statement.
        const { code, errno } = results.at(-1)!.error!;
        expect(code === 'EXEC_TIMEOUT' || errno === 1969, sql).toBe(true);
      }
      // The session is still there and works.
      const after = await exec(ws.wsId, 'SELECT 7');
      expect([after.sessionReplaced, after.results[0]?.rows]).toEqual([undefined, [[7]]]);
    }, 30_000);

    it('LOGIC-202: a statement in a # comment does not run', async () => {
      const ws = await createWs();
      const sql = 'CREATE TABLE t (a INT); SELECT 1 # ; DROP TABLE t\n + 1; SELECT COUNT(*) FROM t';
      const { results } = await exec(ws.wsId, sql);
      expect(results.map((r) => r.rows?.[0]?.[0] ?? r.kind)).toEqual(['ok', 2, 0]);
    });
  });
});
