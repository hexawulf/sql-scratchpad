import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import type { RowDataPacket } from 'mysql2/promise';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { ExecResponse, ImportResponse } from '@sql-scratchpad/shared';
import { buildApp, loadConfig, type AppContext } from './index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: resolve(__dirname, '..', '..', '.env'), quiet: true });

interface Ws {
  wsId: string;
  database: string;
  cookie: string;
}

// Everything that has a way of getting lost on the way through a .sql file.
const FIXTURE = String.raw`
CREATE TABLE zero_id (id INT AUTO_INCREMENT PRIMARY KEY, v VARCHAR(20));
SET sql_mode = 'NO_AUTO_VALUE_ON_ZERO';
INSERT INTO zero_id VALUES (0, 'zero'), (7, 'seven');
SET sql_mode = DEFAULT;
CREATE TABLE versioned (id INT PRIMARY KEY, v INT) WITH SYSTEM VERSIONING;
INSERT INTO versioned VALUES (1, 10), (2, 20);
UPDATE versioned SET v = 11 WHERE id = 1;
CREATE SEQUENCE ticket START WITH 100 INCREMENT BY 5;
SELECT NEXTVAL(ticket), NEXTVAL(ticket);
CREATE TABLE uses_seq (id BIGINT DEFAULT NEXTVAL(ticket) PRIMARY KEY, v INT);
INSERT INTO uses_seq (v) VALUES (1), (2);
CREATE TABLE hen (id INT PRIMARY KEY, egg_id INT);
CREATE TABLE egg (id INT PRIMARY KEY, hen_id INT, FOREIGN KEY (hen_id) REFERENCES hen (id));
ALTER TABLE hen ADD CONSTRAINT hen_egg FOREIGN KEY (egg_id) REFERENCES egg (id);
INSERT INTO hen VALUES (1, NULL); INSERT INTO egg VALUES (5, 1); UPDATE hen SET egg_id = 5;
CREATE TABLE empty_one (id INT PRIMARY KEY, note TEXT);
CREATE TABLE texts (id INT PRIMARY KEY, a VARCHAR(200), b TEXT CHARACTER SET latin1);
INSERT INTO texts VALUES (1, '', NULL), (2, NULL, ''), (3, 'O''Reilly \\ back;slash\nnew -- line /* c */ 漢字 😀 \0 \Z %_ $$', 'é "q"'), (4, 'NULL', 'x\r\ny');
SET sql_mode = '';
CREATE TABLE dates (id INT PRIMARY KEY, d DATE DEFAULT '0000-00-00', dt DATETIME(6), ts TIMESTAMP(3) NULL, t TIME(2), y YEAR);
INSERT INTO dates VALUES (1, '0000-00-00', '0000-00-00 00:00:00', NULL, '-838:59:59.99', 0), (2, '2024-02-29', '2026-12-26 01:02:03.123456', '2026-07-01 12:00:00.123', '12:00:00.5', 2026), (3, '2026-02-00', NULL, NULL, NULL, NULL);
SET sql_mode = DEFAULT;
CREATE TABLE shapes (id INT PRIMARY KEY, g GEOMETRY, p POINT);
INSERT INTO shapes VALUES (1, ST_GeomFromText('POLYGON((0 0,4 0,4 4,0 0))'), POINT(1.5, -2)), (2, NULL, ST_GeomFromText('POINT(1 2)', 4326));
CREATE TABLE numbers (id BIGINT UNSIGNED PRIMARY KEY, f FLOAT, d DOUBLE, n DECIMAL(30,10), b BIT(12), t TINYINT(1));
INSERT INTO numbers VALUES (18446744073709551615, 1.2345678, 0.1, -12345678901234567890.0123456789, b'101010101010', -5), (0, 3.4e38, 2.2250738585072014e-308, 0, 0, 0), (9007199254740993, -0.3333333333, 1e300, 1, 1, NULL);
CREATE TABLE bytes_ (id INT PRIMARY KEY, b VARBINARY(20), l LONGBLOB, fixed BINARY(4), u UUID, ip INET6, j JSON, e ENUM('a','it''s'), s SET('x','y'));
INSERT INTO bytes_ VALUES (1, x'FF00FE41', '', x'01', '123e4567-e89b-12d3-a456-426655440000', '::1', '{"a":"\\"q\\""}', 'it''s', 'x,y'), (2, '', NULL, NULL, NULL, NULL, '[]', 'a', '');
CREATE TABLE generated (id INT PRIMARY KEY, twice INT AS (id * 2) STORED, thrice INT AS (id * 3) VIRTUAL, hidden_ INT INVISIBLE DEFAULT 4, CHECK (id > 0));
INSERT INTO generated (id, hidden_) VALUES (1, 9), (2, 8);
SET check_constraint_checks = 0; INSERT INTO generated (id) VALUES (-1); SET check_constraint_checks = 1;
CREATE TABLE no_key (v INT, w VARCHAR(5)); INSERT INTO no_key VALUES (3, 'c'), (1, 'a'), (3, 'c'), (2, NULL);
CREATE TABLE ${'`'}odd ${'``'} name
; DROP TABLE no_key; -- x${'`'} (${'`'}a ${'``'} b
c${'`'} INT PRIMARY KEY, ${'`'}select${'`'} TEXT);
INSERT INTO ${'`'}odd ${'``'} name
; DROP TABLE no_key; -- x${'`'} VALUES (1, 'one');
CREATE VIEW z_base AS SELECT id, v FROM zero_id;
CREATE VIEW a_top AS SELECT id FROM z_base WHERE id > 1;
CREATE SQL SECURITY INVOKER VIEW m_view AS SELECT 'DEFINER=x@y' AS txt, COUNT(*) AS n FROM a_top;
CREATE TABLE sales (amount INT);
CREATE VIEW daily AS SELECT SUM(amount) AS totals FROM sales;
CREATE VIEW totals AS SELECT * FROM daily;
CREATE TABLE gone (id INT); CREATE VIEW broken AS SELECT id FROM gone; DROP TABLE gone;
CREATE TABLE audit (id INT AUTO_INCREMENT PRIMARY KEY, what VARCHAR(40));
`;
const PROGRAMS = String.raw`DELIMITER //
CREATE TRIGGER second_ AFTER INSERT ON no_key FOR EACH ROW INSERT INTO audit (what) VALUES ('second')//
CREATE TRIGGER first_ AFTER INSERT ON no_key FOR EACH ROW PRECEDES second_ BEGIN INSERT INTO audit (what) VALUES ('first; $$'); END -- ends with a comment
//
CREATE FUNCTION plus_one(n INT) RETURNS INT DETERMINISTIC RETURN n + 1//
CREATE PROCEDURE count_(OUT n INT) COMMENT 'it''s' BEGIN DECLARE x INT DEFAULT 0; SELECT COUNT(*) INTO n FROM no_key; END//
SET sql_mode = 'ANSI_QUOTES'//
CREATE PROCEDURE quoted_() SELECT "id" FROM "zero_id"//
SET sql_mode = DEFAULT//
CREATE VIEW calls AS SELECT plus_one(id) AS next FROM zero_id//
DELIMITER ;`;

describe('export of a workspace (real MariaDB 11.4)', () => {
  let ctx: AppContext;
  let open: Ws[] = [];

  async function create(dataset = 'empty', app: AppContext = ctx): Promise<Ws> {
    const res = await app.app.inject({
      method: 'POST',
      url: '/api/workspaces',
      payload: { dataset },
    });
    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body) as Ws;
    const ws = { ...body, cookie: `sqlsp_ws=${res.cookies[0]!.value}` };
    if (app === ctx) open.push(ws);
    return ws;
  }

  function call(ws: Ws, method: 'GET' | 'POST' | 'DELETE', path: string, payload?: object) {
    return ctx.app.inject({
      method,
      url: `/api/workspaces/${ws.wsId}${path}`,
      headers: { cookie: ws.cookie },
      ...(payload ? { payload } : {}),
    });
  }

  async function exec(ws: Ws, sql: string): Promise<ExecResponse> {
    const res = await call(ws, 'POST', '/exec', { sql, session: 'A', stopOnError: true });
    const body = JSON.parse(res.body) as ExecResponse;
    expect(body.results.filter((r) => r.kind === 'error')).toEqual([]);
    return body;
  }

  async function load(ws: Ws, sql: string): Promise<ImportResponse> {
    const res = await call(ws, 'POST', '/import', { sql, mode: 'fresh' });
    const body = JSON.parse(res.body) as ImportResponse;
    expect(body.error ?? null, JSON.stringify(body)).toBeNull();
    expect(body.ok).toBe(true);
    return body;
  }

  /** Without the system-versioned table: its checksum covers the hidden times of each row. */
  async function checksums(ws: Ws): Promise<Record<string, unknown>> {
    const [tables] = await ctx.adminPool.query<RowDataPacket[]>(
      `SELECT TABLE_NAME AS name FROM information_schema.TABLES
       WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE'`,
      [ws.database],
    );
    const out: Record<string, unknown> = {};
    for (const { name } of tables) {
      const id = `\`${ws.database}\`.\`${String(name).replaceAll('`', '``')}\``;
      const [rows] = await ctx.adminPool.query<RowDataPacket[]>(`CHECKSUM TABLE ${id}`);
      out[name as string] = rows[0]!.Checksum;
    }
    return out;
  }

  beforeAll(async () => {
    ctx = await buildApp({
      config: loadConfig({ ...process.env, LOG_LEVEL: 'silent' }),
      enableRateLimit: false,
    });
  });
  afterEach(async () => {
    for (const ws of open) await call(ws, 'DELETE', '');
    open = [];
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  it('a table with only generated columns keeps its rows', async () => {
    const source = await create();
    await exec(
      source,
      'CREATE TABLE g (a INT AS (1) STORED, b INT AS (2) VIRTUAL); INSERT INTO g () VALUES (), (), (); CREATE TABLE t (id INT); INSERT INTO t VALUES (5);',
    );
    const file = (await call(source, 'GET', '/export')).body;
    const copy = await create();
    await load(copy, file);
    const rows = await exec(copy, 'SELECT a, b FROM g; SELECT id FROM t;');
    expect(rows.results.map((r) => r.rows)).toEqual([
      [
        [1, 2],
        [1, 2],
        [1, 2],
      ],
      [[5]],
    ]);
    expect((await call(copy, 'GET', '/export')).body).toBe(file);
  });

  it('round trip: export, import, export again gives the same file and the same data', async () => {
    const source = await create('sample-library');
    await exec(source, FIXTURE);
    await exec(source, PROGRAMS);
    const first = await call(source, 'GET', '/export');
    expect(first.statusCode, first.body.slice(0, 300)).toBe(200);
    expect(first.headers['content-type']).toBe('application/sql; charset=utf-8');
    expect(first.headers['content-disposition']).toContain('attachment');
    expect(first.body.trimEnd().split('\n').at(-1)).toBe('-- Export complete');
    expect(first.body).toContain('-- 1 view(s) left out');

    // Nothing that ties the file to this workspace or this server.
    expect(first.body).not.toContain(source.database);
    expect(first.body.replaceAll("'DEFINER=x@y'", '')).not.toMatch(/DEFINER/i);
    expect(first.body).not.toMatch(/^\s*(CREATE DATABASE|USE) /im);

    const copy = await create('empty');
    const report = await load(copy, first.body);
    expect(report.skipped).toEqual([]);
    const second = await call(copy, 'GET', '/export');
    expect(second.body.replace(/\n-- 1 view.*\n/, '')).toBe(
      first.body.replace(/\n-- 1 view.*\n/, ''),
    );
    const sums = await checksums(source);
    expect(Object.keys(sums)).toHaveLength(20);
    expect(await checksums(copy)).toEqual(sums);

    // The copy works: sequence position, trigger order, routine, view on a view.
    const used = await exec(
      copy,
      `INSERT INTO uses_seq (v) VALUES (3); INSERT INTO no_key VALUES (9, 'z');
       SELECT MAX(id) FROM uses_seq; SELECT GROUP_CONCAT(what ORDER BY id) FROM audit;
       CALL count_(@n); SELECT @n; SELECT * FROM a_top; SELECT * FROM calls;`,
    );
    const rows = used.results.filter((r) => r.kind === 'rows').map((r) => r.rows);
    // Like after a server restart, a sequence continues after the values that were cached.
    expect(rows).toEqual([[[5100]], [['first; $$,second']], [[5]], [[7]], [[1], [8]]]);
    // The import leaves the session as it was.
    const mode = await exec(copy, 'SELECT @@sql_mode LIKE "%STRICT_TRANS%", @@foreign_key_checks;');
    expect(mode.results[0]!.rows).toEqual([[1, 1]]);
  });

  it('large tables of every shape come out whole, in INSERTs of at most 1,000 rows or 512 KB', async () => {
    const ws = await create();
    await exec(
      ws,
      `CREATE TABLE narrow (a TINYINT); INSERT INTO narrow SELECT seq % 100 FROM seq_1_to_120000;
       CREATE TABLE wide (id INT PRIMARY KEY, body TEXT); INSERT INTO wide SELECT seq, REPEAT('漢', 1 + (seq * 37) % 3000) FROM seq_1_to_2000;
       CREATE TABLE blobs (id INT PRIMARY KEY, b LONGBLOB); INSERT INTO blobs SELECT seq, REPEAT('b', 700000) FROM seq_1_to_8;`,
    );
    const { body } = await call(ws, 'GET', '/export');
    expect(body).toMatch(/-- Export complete\n$/);
    for (const part of body.split(/;\n/)) {
      if (!part.startsWith('INSERT')) continue;
      const lines = part.split('\n').length - 1;
      expect(lines).toBeLessThanOrEqual(1000);
      if (lines > 1) expect(Buffer.byteLength(part)).toBeLessThanOrEqual(512 * 1024);
    }
    const count = (table: string) =>
      body
        .split(/;\n/)
        .filter((p) => p.startsWith(`INSERT INTO \`${table}\``))
        .reduce((n, p) => n + p.split('\n').length - 1, 0);
    expect([count('narrow'), count('wide'), count('blobs')]).toEqual([120000, 2000, 8]);
  });

  it('leaves out what is not committed, and does not wait for it', async () => {
    const ws = await create();
    await exec(ws, 'CREATE TABLE t (id INT PRIMARY KEY); INSERT INTO t VALUES (1);');
    await exec(ws, 'START TRANSACTION; INSERT INTO t VALUES (2);');
    const { body } = await call(ws, 'GET', '/export');
    expect(body).toContain('(1);');
    expect(body).not.toContain('(2)');
    expect(body).toMatch(/-- Export complete\n$/);
    expect(await exec(ws, 'SELECT COUNT(*) FROM t;')).toMatchObject({ txOpen: true });
  });

  it('says why when a table is locked', async () => {
    const ws = await create();
    await exec(ws, 'CREATE TABLE t (id INT); LOCK TABLES t WRITE;');
    const { body } = await call(ws, 'GET', '/export');
    expect(body).toMatch(/\n-- Export failed: a table is locked, or .* longer than 5 seconds\n$/);
  });

  it('a visitor who has the whole file can export again at once', async () => {
    const ws = await create('sample-library');
    const url = `${await ctx.app.listen({ port: 0, host: '127.0.0.1' })}/api/workspaces/${ws.wsId}/export`;
    for (let i = 0; i < 25; i += 1) {
      const res = await fetch(url, { headers: { cookie: ws.cookie } });
      expect(res.status, `export ${i}`).toBe(200);
      expect(await res.text()).toMatch(/-- Export complete\n$/);
    }
  });

  it('a stranger gets the same 404 as for a workspace that does not exist', async () => {
    const mine = await create();
    const other = await create();
    const url = `/api/workspaces/${mine.wsId}/export`;
    const unknown = await ctx.app.inject({ url: `/api/workspaces/${'a'.repeat(26)}/export` });
    for (const headers of [{}, { cookie: other.cookie }, { cookie: 'sqlsp_ws=AAAA' }]) {
      const res = await ctx.app.inject({ url, headers });
      expect(res.statusCode).toBe(404);
      expect(res.body).toBe(unknown.body);
    }
  });

  describe('with a visitor who reads slowly', () => {
    let baseUrl: string;
    let big: Ws;

    const exporting = (ws: Ws, app: AppContext = ctx): boolean =>
      app.workspaceManager.getWorkspace(ws.wsId).activeExport !== null;

    async function download(ws: Ws) {
      const abort = new AbortController();
      const res = await fetch(`${baseUrl}/api/workspaces/${ws.wsId}/export`, {
        headers: { cookie: ws.cookie },
        signal: abort.signal,
      });
      return { res, abort };
    }

    beforeAll(async () => {
      baseUrl = ctx.app.listeningOrigin;
    });
    async function createBig(): Promise<Ws> {
      const ws = await create();
      await exec(
        ws,
        `CREATE TABLE big (id INT PRIMARY KEY, b VARCHAR(10000));
         INSERT INTO big SELECT seq, REPEAT('x', 10000) FROM seq_1_to_3000;`,
      );
      return ws;
    }

    it('one export per workspace, two on the server; a cancelled one frees slot and connection', async () => {
      big = await createBig();
      const [second, third] = [await createBig(), await create()];
      const a = await download(big);
      expect(a.res.status).toBe(200);
      const again = await call(big, 'GET', '/export');
      expect(again.statusCode).toBe(429);
      expect(again.headers['retry-after']).toBe('5');
      const b = await download(second);
      expect(b.res.status).toBe(200);
      const full = await call(third, 'GET', '/export');
      expect(full.statusCode).toBe(503);
      expect(JSON.parse(full.body)).toMatchObject({ error: { code: 'EXPORT_BUSY' } });

      // The sessions A and B still work next to the export.
      const altered = await exec(big, 'SELECT COUNT(*) FROM big; CREATE TABLE extra (id INT);');
      expect(altered.results[0]!.rows).toEqual([[3000]]);
      await call(big, 'POST', '/exec', { sql: 'SELECT 1;', session: 'B', stopOnError: true });

      a.abort.abort();
      b.abort.abort();
      await expect.poll(() => exporting(big) || exporting(second)).toBe(false);
      expect((await call(third, 'GET', '/export')).body).toMatch(/-- Export complete\n$/);
      // A, B and one export are all that MAX_USER_CONNECTIONS (3) allows. So a connection that
      // a cancelled download leaves behind makes the next export fail.
      for (let i = 0; i < 3; i += 1) {
        const c = await download(big);
        expect(c.res.status, `download ${i}`).toBe(200);
        c.abort.abort();
        await expect.poll(() => exporting(big)).toBe(false);
      }
      expect((await call(big, 'GET', '/export')).body).toMatch(/-- Export complete\n$/);
    });

    it('a reset or delete does not wait for the download, and the file says it is not complete', async () => {
      const ws = await createBig();
      const { res } = await download(ws);
      const reset = await call(ws, 'POST', '/reset', { dataset: 'empty' });
      expect(reset.statusCode, reset.body).toBe(200);
      const text = await res.text();
      expect(text).toMatch(/\n-- Export failed: the export was cancelled\n$/);
      expect(text).not.toContain('-- Export complete');
      expect((await call(ws, 'GET', '/export')).body).toMatch(/-- Export complete\n$/);

      const again = await createBig();
      const other = await download(again);
      expect((await call(again, 'DELETE', '')).statusCode).toBe(200);
      expect(await other.res.text()).not.toContain('-- Export complete');
    });

    it('stops at the time limit, also when the visitor has stopped reading', async () => {
      const config = loadConfig({
        ...process.env,
        LOG_LEVEL: 'silent',
        EXPORT_TIMEOUT_MS: '300',
      });
      const short = await buildApp({ config, adminPool: ctx.adminPool, enableRateLimit: false });
      try {
        const url = await short.app.listen({ port: 0, host: '127.0.0.1' });
        const ws = await create('empty', short);
        const run = (sql: string) =>
          short.app.inject({
            method: 'POST',
            url: `/api/workspaces/${ws.wsId}/exec`,
            headers: { cookie: ws.cookie },
            payload: { sql, session: 'A', stopOnError: true },
          });
        await run(`CREATE TABLE big (id INT PRIMARY KEY, b VARCHAR(10000));
          INSERT INTO big SELECT seq, REPEAT('x', 10000) FROM seq_1_to_3000;`);
        const target = `${url}/api/workspaces/${ws.wsId}/export`;
        const res = await fetch(target, { headers: { cookie: ws.cookie } });
        await expect.poll(() => exporting(ws, short), { timeout: 4000 }).toBe(false);
        const text = await res.text().catch(() => 'connection closed');
        expect(text).not.toContain('-- Export complete');
        const next = await fetch(target, { headers: { cookie: ws.cookie } });
        expect(next.status, 'the slot is free again').toBe(200);
        await next.body?.cancel();
      } finally {
        await short.workspaceManager.closeAllWorkspaces(true);
        await short.app.close();
      }
    });
  });
});
