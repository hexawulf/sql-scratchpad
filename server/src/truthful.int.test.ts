import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import type { RowDataPacket } from 'mysql2/promise';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { ExecResponse, SchemaTree, SessionSettings } from '@sql-scratchpad/shared';
import { buildApp, loadConfig, type AppContext } from './index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: resolve(__dirname, '..', '..', '.env'), quiet: true });

interface Ws {
  wsId: string;
  database: string;
  cookie: string;
}

const PANEL: SessionSettings = {
  safeUpdates: true,
  onlyFullGroupBy: true,
  strict: false,
  isolation: 'READ COMMITTED',
  autocommit: false,
};

describe('what the visitor sees is what the server has (real MariaDB 11.4)', () => {
  let ctx: AppContext;
  let open: Ws[] = [];

  function call(ws: Ws, method: 'GET' | 'POST' | 'DELETE', path: string, payload?: object) {
    return ctx.app.inject({
      method,
      url: `/api/workspaces/${ws.wsId}${path}`,
      headers: { cookie: ws.cookie },
      ...(payload ? { payload } : {}),
    });
  }

  async function create(dataset = 'empty'): Promise<Ws> {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/workspaces',
      payload: { dataset },
    });
    expect(res.statusCode).toBe(201);
    const ws = {
      ...(JSON.parse(res.body) as Ws),
      cookie: `sqlsp_ws=${res.cookies[0]!.value}`,
    };
    open.push(ws);
    return ws;
  }

  async function exec(ws: Ws, sql: string, settings?: SessionSettings): Promise<ExecResponse> {
    const res = await call(ws, 'POST', '/exec', { sql, ...(settings ? { settings } : {}) });
    expect(res.statusCode, res.body).toBe(200);
    return JSON.parse(res.body) as ExecResponse;
  }

  /** The connection goes away without the visitor doing anything, as after ten idle minutes. */
  async function loseConnection(ws: Ws): Promise<void> {
    const session = ctx.workspaceManager.getWorkspace(ws.wsId).sessions.A!;
    await ctx.adminPool.query(`KILL CONNECTION ${session.threadId}`);
  }

  beforeAll(async () => {
    const config = { ...loadConfig(), LOADTEST_ALLOW_IPS: '127.0.0.1' };
    ctx = await buildApp({ config, enableRateLimit: false });
  });

  afterEach(async () => {
    for (const ws of open) await call(ws, 'DELETE', '');
    open = [];
  });

  afterAll(async () => {
    await ctx.app.close();
  });

  it('Safe Update Mode still protects after a reset', async () => {
    const ws = await create('sample-library');
    await exec(ws, 'SELECT 1', PANEL);
    await call(ws, 'POST', '/reset', { dataset: 'sample-library' });
    const res = await exec(ws, 'DELETE FROM Loans;', PANEL);
    expect(res.results[0]).toMatchObject({ kind: 'error', error: { errno: 1175 } });
    expect(res.sessionReplaced).toBeUndefined(); // the visitor asked for the reset
  });

  it('a lost connection gets the settings again, and the visitor is told once', async () => {
    const ws = await create('sample-library');
    expect((await exec(ws, 'SET @mine = 1', PANEL)).sessionReplaced).toBeUndefined();
    await loseConnection(ws);
    const res = await exec(ws, 'DELETE FROM Loans;', PANEL);
    expect(res.results[0]).toMatchObject({ kind: 'error', error: { errno: 1175 } });
    expect(res.sessionReplaced).toBe(true);
    expect((await exec(ws, 'SELECT 1', PANEL)).sessionReplaced).toBeUndefined();
  });

  it('all five settings reach a new connection, and a manual SET SESSION survives', async () => {
    const ws = await create();
    const sql =
      'SELECT @@sql_safe_updates, @@autocommit, @@transaction_isolation, @@max_statement_time, @@sql_mode';
    const [safe, autocommit, isolation, limit, mode] = (await exec(ws, sql, PANEL)).results[0]!
      .rows![0]!;
    expect([safe, autocommit, isolation, Number(limit)]).toEqual([1, 0, 'READ-COMMITTED', 5]);
    expect(String(mode).split(',')).toContain('ONLY_FULL_GROUP_BY');
    expect(String(mode).split(',')).toContain('ERROR_FOR_DIVISION_BY_ZERO');
    expect(String(mode).split(',')).not.toContain('STRICT_TRANS_TABLES');

    await exec(ws, 'SET SESSION sql_safe_updates = 0', PANEL);
    const after = await exec(ws, 'SELECT @@sql_safe_updates', PANEL);
    expect(after.results[0]!.rows).toEqual([[0]]);
  });

  it('refuses settings that are not on the list', async () => {
    const ws = await create();
    for (const settings of [
      { ...PANEL, isolation: "SERIALIZABLE'; DROP" },
      { ...PANEL, safeUpdates: 'x' },
      { safeUpdates: true },
      'x',
    ]) {
      const res = await call(ws, 'POST', '/exec', { sql: 'SELECT 1', settings });
      expect(res.statusCode, JSON.stringify(settings)).toBe(400);
    }
    // No one can use the settings to lift the time limit.
    await exec(ws, 'SELECT 1', { ...PANEL, max_statement_time: 0 } as SessionSettings);
    const limit = await exec(ws, 'SELECT @@max_statement_time');
    expect(Number(limit.results[0]!.rows![0]![0])).toBe(5);
  });

  it('large integers keep all their digits', async () => {
    const ws = await create();
    const res = await exec(
      ws,
      `SELECT 9007199254740993, 18446744073709551615, -9007199254740993, 9007199254740991, 5;
       CREATE TABLE big (id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY, v INT) AUTO_INCREMENT = 9007199254740993;
       INSERT INTO big (v) VALUES (1);`,
    );
    expect(res.results[0]!.rows).toEqual([
      ['9007199254740993', '18446744073709551615', '-9007199254740993', 9007199254740991, 5],
    ]);
    expect(String(res.results[2]!.insertId)).toBe('9007199254740993');
  });

  it('binary values are readable text or 0x…', async () => {
    const ws = await create();
    const res = await exec(
      ws,
      `SELECT UNHEX('FF00FE41'), x'00', CAST('漢字 😀' AS BINARY), CAST('a\\tb\\n' AS BINARY), x'', NULL, x'EFBBBF41', CONCAT('id-', 5);
       CREATE TABLE bits (b BIT(12), c BINARY(4)); INSERT INTO bits VALUES (65, 'ab'); SELECT * FROM bits;`,
    );
    expect(res.results[0]!.rows).toEqual([
      ['0xFF00FE41', '0x00', '漢字 😀', 'a\tb\n', '', null, '\uFEFFA', 'id-5'],
    ]);
    expect(res.results[3]!.rows).toEqual([['0x0041', '0x61620000']]);
  });

  it('a table list from before a reset is not handed out after it', async () => {
    const ws = await create('sample-library');
    const pool = ctx.adminPool;
    const getConnection = pool.getConnection;
    let reset: Promise<unknown> | undefined;
    pool.getConnection = async () => {
      pool.getConnection = getConnection;
      const conn = await pool.getConnection();
      const query = conn.query;
      conn.query = (async (sql: string, values: string[]) => {
        const rows = await query.call(conn, { sql, values });
        if (sql.includes('information_schema.VIEWS')) {
          conn.query = query;
          reset = call(ws, 'POST', '/reset', { dataset: 'empty' }).then((r) => r.statusCode);
          expect(await reset).toBe(200);
        }
        return rows;
      }) as typeof conn.query;
      return conn;
    };
    const tree = JSON.parse((await call(ws, 'GET', '/schema')).body) as SchemaTree;
    expect(reset).toBeDefined();
    expect(tree.tables.map((t) => t.name)).toEqual([]);
  });

  it('fifteen visitors at once all get their tables, versioned ones too', async () => {
    const spaces = [];
    for (let i = 0; i < 15; i += 1) spaces.push(await create());
    await exec(spaces[0]!, 'CREATE TABLE v (id INT) WITH SYSTEM VERSIONING');
    const all = await Promise.all(spaces.map((ws) => call(ws, 'GET', '/schema')));
    expect(all.map((r) => r.statusCode)).toEqual(spaces.map(() => 200));
    expect((JSON.parse(all[0]!.body) as SchemaTree).tables.map((t) => t.name)).toEqual(['v']);
    const [left] = await ctx.adminPool.query<RowDataPacket[]>('SELECT 1 AS ok');
    expect(left[0]!.ok).toBe(1);
  });

  it('shows the rows that a procedure returns, and says when there are more results', async () => {
    const ws = await create();
    await exec(
      ws,
      `CREATE PROCEDURE one() SELECT 1 AS a, 'x' AS b;
       DELIMITER //
       CREATE PROCEDURE two() BEGIN SELECT 1 AS a UNION SELECT 2; SELECT 'second' AS other, 5 AS n; END//
       DELIMITER ;`,
    );
    const { results } = await exec(ws, 'CALL one(); CALL two(); SELECT 3;');
    expect(results.map((r) => r.rows)).toEqual([[[1, 'x']], [[1], [2]], [[3]]]);
    expect(results.map((r) => r.columns!.map((c) => c.name))).toEqual([['a', 'b'], ['a'], ['3']]);
    expect(results[0]!.warnings).toBeUndefined();
    expect(results[1]!.warnings).toMatchObject([
      { message: 'This statement returned 2 results. Only the first one is shown.' },
    ]);
  });
});
