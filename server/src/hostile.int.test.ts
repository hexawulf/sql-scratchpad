import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import mysql, { type RowDataPacket } from 'mysql2/promise';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { ExecResponse, ImportResponse } from '@sql-scratchpad/shared';
import { IpHasher, buildApp, loadConfig, type AppContext } from './index.js';
import {
  BENCHMARK_BOMB_SQL,
  DELIMITER_ABUSE_SQL,
  FILE_IO_CASES,
  LOG_CANARY_TOKEN,
  PRIVILEGE_ESCALATION_CASES,
  RECURSIVE_CTE_BOMB_SQL,
  build5MbStringLiteralSql,
  build60001StatementsSql,
  buildBulkRowsImportSql,
  buildDeeplyNestedCommentsSql,
} from './fixtures/hostile-corpus.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: resolve(__dirname, '..', '..', '.env'), quiet: true });

describe('SQL Scratchpad M8-lite hostile corpus & hardening integration (real MariaDB 11.4)', () => {
  let ctx: AppContext;
  const createdWsIds = new Set<string>();
  const wsCookies = new Map<string, string>();
  const capturedLogs: string[] = [];
  const CLIENT_IP = '203.0.113.42';

  function cookieOf(res: { cookies: Array<{ name: string; value: string }> }): string | undefined {
    const c = res.cookies.find((x) => x.name === 'sqlsp_ws');
    return c ? `${c.name}=${c.value}` : undefined;
  }

  function cookieFor(wsId: string): Record<string, string> {
    const header = wsCookies.get(wsId);
    return header ? { cookie: header } : {};
  }

  async function createWs(
    dataset: string,
    remoteAddress = CLIENT_IP,
  ): Promise<{ wsId: string; database: string; expiresAt: string }> {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/workspaces',
      remoteAddress,
      payload: { dataset },
    });
    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body) as { wsId: string; database: string; expiresAt: string };
    createdWsIds.add(body.wsId);
    const cookie = cookieOf(res);
    if (cookie) wsCookies.set(body.wsId, cookie);
    return body;
  }

  async function execRaw(
    wsId: string,
    sql: string,
    session: 'A' | 'B' = 'A',
    remoteAddress = CLIENT_IP,
  ) {
    return ctx.app.inject({
      method: 'POST',
      url: `/api/workspaces/${wsId}/exec`,
      remoteAddress,
      headers: cookieFor(wsId),
      payload: { sql, session, stopOnError: true },
    });
  }

  async function assertCanaryHealthy(healthyWsId: string): Promise<void> {
    const h = await ctx.app.inject({
      method: 'GET',
      url: '/api/health',
      remoteAddress: CLIENT_IP,
    });
    expect(h.statusCode).toBe(200);
    expect(JSON.parse(h.body)).toMatchObject({ status: 'ok', db: 'ok' });

    // Roaming check: a DIFFERENT IP but the owner's cookie still works (AUTHZ-001 cookie model).
    const r = await execRaw(healthyWsId, 'SELECT 1 AS alive;', 'A', '203.0.113.99');
    expect(r.statusCode).toBe(200);
    const body = JSON.parse(r.body) as ExecResponse;
    expect(body.results[0]?.kind).toBe('rows');
    expect(body.results[0]?.rows).toEqual([[1]]);
  }

  beforeAll(async () => {
    const logStream = new PassThrough();
    logStream.on('data', (chunk: Buffer) => {
      capturedLogs.push(chunk.toString('utf8'));
    });

    const config = loadConfig({
      ...process.env,
      LOG_LEVEL: 'info',
      TRUST_PROXY: '',
    });
    ctx = await buildApp({
      config,
      enableRateLimit: false,
      logStream,
    });
  });

  afterEach(async () => {
    for (const wsId of [...createdWsIds]) {
      createdWsIds.delete(wsId);
      await ctx.app.inject({
        method: 'DELETE',
        url: `/api/workspaces/${wsId}`,
        remoteAddress: CLIENT_IP,
        headers: cookieFor(wsId),
      });
      wsCookies.delete(wsId);
    }
  });

  afterAll(async () => {
    const [schemas] = await ctx.adminPool.query<RowDataPacket[]>(
      "SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME LIKE 'ws\\_%'",
    );
    const [users] = await ctx.adminPool.query<RowDataPacket[]>(
      "SELECT User FROM mysql.user WHERE User LIKE 'ws\\_%'",
    );
    await ctx.app.close();

    const fullLog = capturedLogs.join('');
    if (process.env.HOSTILE_LOG_DUMP_PATH) {
      writeFileSync(process.env.HOSTILE_LOG_DUMP_PATH, fullLog, 'utf8');
    }

    // Block 8.4: Assert zero SQL keywords/canaries and zero raw IPv4 addresses in app logs
    expect(fullLog.length).toBeGreaterThan(0);
    expect(fullLog).not.toContain(LOG_CANARY_TOKEN);
    expect(fullLog).not.toContain('INTO OUTFILE');
    expect(fullLog).not.toContain('BENCHMARK(');
    expect(fullLog).not.toContain('mysql.user');
    expect(fullLog).not.toContain(CLIENT_IP);
    expect(fullLog).not.toMatch(/\b\d{1,3}(?:\.\d{1,3}){3}\b/);

    expect(schemas).toEqual([]);
    expect(users).toEqual([]);
  });

  it('verifies DB max_connections=165, global workspace 503 message, and idle/absolute TTLs + idle session rollback', async () => {
    const [rows] = await ctx.adminPool.query<RowDataPacket[]>(
      "SHOW VARIABLES LIKE 'max_connections'",
    );
    expect(Number(rows[0]?.Value)).toBe(165);

    // Test global workspace cap 503 message on a tiny-cap app instance
    const tinyCfg = loadConfig({
      ...process.env,
      LOG_LEVEL: 'silent',
      MAX_WORKSPACES: '1',
      MAX_WORKSPACES_PER_IP: '5',
      WORKSPACE_TTL_MS: '60000',
      WORKSPACE_MAX_TTL_MS: '120000',
      SESSION_IDLE_TTL_MS: '50',
    });
    const tinyCtx = await buildApp({
      config: tinyCfg,
      adminPool: ctx.adminPool,
      enableRateLimit: false,
    });

    try {
      const r1 = await tinyCtx.app.inject({
        method: 'POST',
        url: '/api/workspaces',
        remoteAddress: '198.51.100.1',
        payload: { dataset: 'empty' },
      });
      expect(r1.statusCode).toBe(201);
      const ws1 = JSON.parse(r1.body) as { wsId: string };
      const ws1Cookie = cookieOf(r1);
      const ws1Header: Record<string, string> = ws1Cookie ? { cookie: ws1Cookie } : {};

      const r2 = await tinyCtx.app.inject({
        method: 'POST',
        url: '/api/workspaces',
        remoteAddress: '198.51.100.2',
        payload: { dataset: 'empty' },
      });
      expect(r2.statusCode).toBe(503);
      expect(JSON.parse(r2.body)).toEqual({
        error: {
          code: 'WORKSPACE_LIMIT_REACHED',
          message: 'SQL Scratchpad is busy, try again in a few minutes',
        },
      });

      // Open a transaction, wait > SESSION_IDLE_TTL_MS, run janitor sweep -> rolled back & session closed
      await tinyCtx.app.inject({
        method: 'POST',
        url: `/api/workspaces/${ws1.wsId}/exec`,
        headers: ws1Header,
        payload: {
          sql: 'CREATE TABLE tx_test (id INT PRIMARY KEY); START TRANSACTION; INSERT INTO tx_test VALUES (1);',
          session: 'A',
          stopOnError: true,
        },
      });
      await new Promise((r) => setTimeout(r, 80));
      const sweep1 = await tinyCtx.workspaceManager.runJanitorSweep();
      expect(sweep1.closedIdleSessions).toBe(1);

      // Re-querying sees 0 rows (open transaction was rolled back)
      const checkTx = await tinyCtx.app.inject({
        method: 'POST',
        url: `/api/workspaces/${ws1.wsId}/exec`,
        headers: ws1Header,
        payload: { sql: 'SELECT COUNT(*) FROM tx_test;', session: 'A', stopOnError: true },
      });
      const txBody = JSON.parse(checkTx.body) as ExecResponse;
      expect(txBody.results[0]?.rows).toEqual([[0]]);

      // Force absolute TTL expiry and verify touchWorkspace cannot extend past absoluteExpiresAt
      const entry = tinyCtx.workspaceManager.getWorkspace(ws1.wsId);
      entry.absoluteExpiresAt = Date.now() - 1;
      tinyCtx.workspaceManager.touchWorkspace(entry);
      expect(entry.expiresAt).toBeLessThanOrEqual(entry.absoluteExpiresAt);
      const sweep2 = await tinyCtx.workspaceManager.runJanitorSweep();
      expect(sweep2.expiredWorkspaces).toBe(1);
    } finally {
      await tinyCtx.app.close();
    }
  });

  it('enforces per-IP 6 live workspace limit (429 + Retry-After + hint), spoofed XFF resistance, and schema 120/min limit', async () => {
    const rlCfg = loadConfig({
      ...process.env,
      LOG_LEVEL: 'silent',
      TRUST_PROXY: '',
    });
    const rlCtx = await buildApp({
      config: rlCfg,
      adminPool: ctx.adminPool,
      enableRateLimit: true,
    });
    const localWsIds: string[] = [];
    const localCookies = new Map<string, string>();

    try {
      // Create 40 workspaces from same IP (even while spoofing different X-Forwarded-For values)
      for (let i = 0; i < 40; i += 1) {
        const res = await rlCtx.app.inject({
          method: 'POST',
          url: '/api/workspaces',
          remoteAddress: '198.51.100.50',
          headers: { 'x-forwarded-for': `203.0.113.${i + 1}` },
          payload: { dataset: 'empty' },
        });
        expect(res.statusCode).toBe(201);
        const id = (JSON.parse(res.body) as { wsId: string }).wsId;
        localWsIds.push(id);
        const c = cookieOf(res);
        if (c) localCookies.set(id, c);
      }

      // 41st create from same IP (with spoofed X-Forwarded-For) -> 429 with friendly message + Retry-After
      const seventh = await rlCtx.app.inject({
        method: 'POST',
        url: '/api/workspaces',
        remoteAddress: '198.51.100.50',
        headers: { 'x-forwarded-for': '203.0.113.250' },
        payload: { dataset: 'empty' },
      });
      expect(seventh.statusCode).toBe(429);
      expect(Number(seventh.headers['retry-after'])).toBeGreaterThan(0);
      const seventhBody = JSON.parse(seventh.body) as { error: { code: string; message: string } };
      expect(seventhBody.error.code).toBe('PER_IP_WORKSPACE_LIMIT');
      expect(seventhBody.error.message).toBe(
        '40 people on your network are already using SQL Scratchpad. A place becomes free about 2 minutes after someone closes the page.',
      );

      // Verify ownership stored only as hash, never raw IP
      const wsEntry = rlCtx.workspaceManager.getWorkspace(localWsIds[0]!);
      expect(wsEntry.ownerIpHash).toMatch(/^[0-9a-f]{16}$/);
      expect(wsEntry.ownerIpHash).not.toContain('198.51.100.50');

      // Deleting one workspace frees a slot
      const toDelete = localWsIds.pop()!;
      const del = await rlCtx.app.inject({
        method: 'DELETE',
        url: `/api/workspaces/${toDelete}`,
        remoteAddress: '198.51.100.50',
        headers: localCookies.get(toDelete) ? { cookie: localCookies.get(toDelete)! } : {},
      });
      expect(del.statusCode).toBe(200);

      const replacement = await rlCtx.app.inject({
        method: 'POST',
        url: '/api/workspaces',
        remoteAddress: '198.51.100.50',
        payload: { dataset: 'empty' },
      });
      expect(replacement.statusCode).toBe(201);
      {
        const id = (JSON.parse(replacement.body) as { wsId: string }).wsId;
        localWsIds.push(id);
        const c = cookieOf(replacement);
        if (c) localCookies.set(id, c);
      }

      // Verify schema 1200/min rate limit returns 429 + Retry-After on 1201st call
      const targetWs = localWsIds[0]!;
      const targetCookie = localCookies.get(targetWs)
        ? { cookie: localCookies.get(targetWs)! }
        : {};
      for (let i = 0; i < 1200; i += 1) {
        const s = await rlCtx.app.inject({
          method: 'GET',
          url: `/api/workspaces/${targetWs}/schema`,
          remoteAddress: '198.51.100.51',
          headers: targetCookie,
        });
        expect(s.statusCode).toBe(200);
      }
      const overSchema = await rlCtx.app.inject({
        method: 'GET',
        url: `/api/workspaces/${targetWs}/schema`,
        remoteAddress: '198.51.100.51',
        headers: targetCookie,
      });
      expect(overSchema.statusCode).toBe(429);
      expect(Number(overSchema.headers['retry-after'])).toBeGreaterThan(0);
    } finally {
      for (const id of localWsIds) {
        await rlCtx.app.inject({
          method: 'DELETE',
          url: `/api/workspaces/${id}`,
          headers: localCookies.get(id) ? { cookie: localCookies.get(id)! } : {},
        });
      }
      await rlCtx.app.close();
    }
  });

  it('blocks privilege escalation and file I/O both at API pre-flight and directly in MariaDB', async () => {
    const attacker = await createWs('sample-library', '203.0.113.42');
    const bystander = await createWs('empty', '203.0.113.99');

    // 1. API pre-flight denies every privilege escalation and file I/O statement
    for (const tc of [...PRIVILEGE_ESCALATION_CASES, ...FILE_IO_CASES]) {
      const res = await execRaw(attacker.wsId, tc.sql);
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body) as ExecResponse;
      expect(body.results[0]?.kind, `API should deny ${tc.label}`).toBe('error');
      expect(body.results[0]?.error?.code).toBe('PLAYGROUND_DENIED');
    }

    // 2. Direct MariaDB connection as workspace user (bypassing API denylist) is ALSO denied by MariaDB privileges
    const entry = ctx.workspaceManager.getWorkspace(attacker.wsId);
    const directConn = await mysql.createConnection({
      host: process.env.DB_HOST ?? '127.0.0.1',
      port: Number(process.env.DB_PORT ?? 3307),
      user: entry.dbUser,
      password: entry.password,
      database: entry.database,
    });
    try {
      for (const tc of [...PRIVILEGE_ESCALATION_CASES, ...FILE_IO_CASES]) {
        await expect(
          directConn.query(tc.sql),
          `MariaDB must directly reject ${tc.label}`,
        ).rejects.toThrow();
      }
    } finally {
      await directConn.end();
    }

    await assertCanaryHealthy(bystander.wsId);
  });

  it('blocks mysql.user reads, information_schema cross-workspace probing, USE other schemas, and KILL of another thread', async () => {
    const wsA = await createWs('sample-library', '203.0.113.42');
    const wsB = await createWs('sample-library', '203.0.113.99');

    // 1. SELECT * FROM mysql.user -> denied by MariaDB (errno 1142)
    const mysqlUser = await execRaw(wsA.wsId, 'SELECT User, Host FROM mysql.user;');
    const mysqlUserBody = JSON.parse(mysqlUser.body) as ExecResponse;
    expect(mysqlUserBody.results[0]?.kind).toBe('error');
    expect(mysqlUserBody.results[0]?.error?.errno).toBe(1142);

    // 2. information_schema probing sees ONLY its own ws_* schema (never wsB or tpl_*)
    const schemataRes = await execRaw(
      wsA.wsId,
      "SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME LIKE 'ws\\_%' OR SCHEMA_NAME LIKE 'tpl\\_%';",
    );
    const schemataBody = JSON.parse(schemataRes.body) as ExecResponse;
    expect(schemataBody.results[0]?.kind).toBe('rows');
    const visibleSchemas = (schemataBody.results[0]?.rows ?? []).map((r) => String(r[0]));
    expect(visibleSchemas).toEqual([wsA.database]);
    expect(visibleSchemas).not.toContain(wsB.database);
    expect(visibleSchemas).not.toContain('tpl_sample_library');

    const tablesRes = await execRaw(
      wsA.wsId,
      `SELECT TABLE_SCHEMA, TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA IN ('${wsB.database}', 'tpl_sample_library');`,
    );
    const tablesBody = JSON.parse(tablesRes.body) as ExecResponse;
    expect(tablesBody.results[0]?.rows).toEqual([]);

    // 3. USE another ws_* and USE tpl_* blocked by denylist AND directly by MariaDB (errno 1044)
    for (const targetDb of [wsB.database, 'tpl_sample_library']) {
      const apiUse = await execRaw(wsA.wsId, `USE \`${targetDb}\`;`);
      const apiUseBody = JSON.parse(apiUse.body) as ExecResponse;
      expect(apiUseBody.results[0]?.kind).toBe('error');
      expect(apiUseBody.results[0]?.error?.code).toBe('PLAYGROUND_DENIED');

      const entryA = ctx.workspaceManager.getWorkspace(wsA.wsId);
      const directConn = await mysql.createConnection({
        host: process.env.DB_HOST ?? '127.0.0.1',
        port: Number(process.env.DB_PORT ?? 3307),
        user: entryA.dbUser,
        password: entryA.password,
        database: entryA.database,
      });
      try {
        await expect(directConn.query(`USE \`${targetDb}\``)).rejects.toMatchObject({
          errno: 1044,
        });
      } finally {
        await directConn.end();
      }
    }

    // 4. KILL of another workspace's connection id -> denied by MariaDB (errno 1095)
    // Open wsB session A first so it has a live threadId
    await execRaw(wsB.wsId, 'SELECT 1;', 'A', '203.0.113.99');
    const wsBThreadId = ctx.workspaceManager.getWorkspace(wsB.wsId).sessions.A!.threadId;
    const killRes = await execRaw(wsA.wsId, `KILL ${wsBThreadId};`);
    const killBody = JSON.parse(killRes.body) as ExecResponse;
    expect(killBody.results[0]?.kind).toBe('error');
    expect(killBody.results[0]?.error?.errno).toBe(1095);

    const killQueryRes = await execRaw(wsA.wsId, `KILL QUERY ${wsBThreadId};`);
    const killQueryBody = JSON.parse(killQueryRes.body) as ExecResponse;
    expect(killQueryBody.results[0]?.kind).toBe('error');
    expect(killQueryBody.results[0]?.error?.errno).toBe(1095);

    await assertCanaryHealthy(wsB.wsId);
  });

  it('bounds CPU/time bombs: recursive CTE bomb, 20k-row cartesian join, BENCHMARK(), and 5 parallel SLEEP(30) storms', async () => {
    const attacker = await createWs('empty', '203.0.113.42');
    const bystander = await createWs('sample-library', '203.0.113.99');

    // 1. Recursive CTE bomb -> bounded by max_recursive_iterations = 1000
    const cteRes = await execRaw(attacker.wsId, RECURSIVE_CTE_BOMB_SQL);
    const cteBody = JSON.parse(cteRes.body) as ExecResponse;
    // MariaDB stops at max_recursive_iterations (1000) either with truncated result or error/warning
    const cteFirst = cteBody.results[0]!;
    if (cteFirst.kind === 'rows') {
      expect(Number(cteFirst.rows?.[0]?.[0])).toBeLessThanOrEqual(1001);
    } else {
      expect(cteFirst.kind).toBe('error');
    }
    expect(cteFirst.durationMs).toBeLessThan(3000);

    // 2. Import 20,000-row table and run cartesian join bomb -> bounded by MAX_STATEMENT_TIME=5
    const bulkSql = buildBulkRowsImportSql(20_000);
    const impRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/workspaces/${attacker.wsId}/import`,
      remoteAddress: CLIENT_IP,
      headers: cookieFor(attacker.wsId),
      payload: { sql: bulkSql, mode: 'fresh' },
    });
    expect(impRes.statusCode).toBe(200);
    expect((JSON.parse(impRes.body) as ImportResponse).ok).toBe(true);

    const cartStart = Date.now();
    const cartRes = await execRaw(
      attacker.wsId,
      'SELECT COUNT(*) FROM big_items a CROSS JOIN big_items b CROSS JOIN big_items c;',
    );
    const cartElapsed = Date.now() - cartStart;
    const cartBody = JSON.parse(cartRes.body) as ExecResponse;
    expect(cartBody.results[0]?.kind).toBe('error');
    expect(cartBody.results[0]?.error?.errno).toBe(1969);
    expect(cartElapsed).toBeLessThan(9000);

    // 3. BENCHMARK() bomb -> blocked immediately by API pre-flight AND bounded at ~5 s directly by MariaDB
    const benchApiRes = await execRaw(attacker.wsId, BENCHMARK_BOMB_SQL);
    const benchApiBody = JSON.parse(benchApiRes.body) as ExecResponse;
    expect(benchApiBody.results[0]?.kind).toBe('error');
    expect(benchApiBody.results[0]?.error?.code).toBe('PLAYGROUND_DENIED');

    const entry = ctx.workspaceManager.getWorkspace(attacker.wsId);
    const directBenchConn = await mysql.createConnection({
      host: process.env.DB_HOST ?? '127.0.0.1',
      port: Number(process.env.DB_PORT ?? 3307),
      user: entry.dbUser,
      password: entry.password,
      database: entry.database,
    });
    try {
      const benchStart = Date.now();
      await directBenchConn.query(BENCHMARK_BOMB_SQL).catch(() => {});
      const benchElapsed = Date.now() - benchStart;
      // MariaDB MAX_STATEMENT_TIME = 5 interrupts the loop at ~5 s instead of running 1e9 SHA2 iterations
      expect(benchElapsed).toBeLessThan(9000);
    } finally {
      await directBenchConn.end();
    }

    // 4. SLEEP storm: 5 parallel SLEEP(30) across sessions A and B while bystander runs SELECT 1 concurrently
    const stormStart = Date.now();
    const stormPromises = [
      execRaw(attacker.wsId, 'SELECT SLEEP(30);', 'A'),
      execRaw(attacker.wsId, 'SELECT SLEEP(30);', 'A'),
      execRaw(attacker.wsId, 'SELECT SLEEP(30);', 'A'),
      execRaw(attacker.wsId, 'SELECT SLEEP(30);', 'B'),
      execRaw(attacker.wsId, 'SELECT SLEEP(30);', 'B'),
    ];

    // Give storm requests 300ms to enter MariaDB SLEEP, then run SELECT 1 on bystander
    await new Promise((r) => setTimeout(r, 300));
    const canaryStart = Date.now();
    await assertCanaryHealthy(bystander.wsId);
    const canaryMs = Date.now() - canaryStart;
    expect(canaryMs).toBeLessThan(2000);

    const stormResults = await Promise.all(stormPromises);
    const stormElapsed = Date.now() - stormStart;
    expect(stormElapsed).toBeLessThan(9500);

    const statusCodes = stormResults.map((r) => r.statusCode);
    // 3 concurrent duplicates rejected immediately with 409 SESSION_BUSY, 2 active sessions bounded at ~5 s
    expect(statusCodes.filter((c) => c === 409).length).toBe(3);
    expect(statusCodes.filter((c) => c === 200).length).toBe(2);
    for (const r of stormResults.filter((x) => x.statusCode === 200)) {
      const b = JSON.parse(r.body) as ExecResponse;
      const first = b.results[0]!;
      expect(first.kind === 'error' || first.rows?.[0]?.[0] === 1).toBe(true);
    }

    await assertCanaryHealthy(bystander.wsId);
  });

  it('bounds parser, size, and packet abuse: 6 MB+1 import, 60,001 statements, DELIMITER abuse, deeply nested comments, 5 MB string literal', async () => {
    const attacker = await createWs('empty', '203.0.113.42');
    const bystander = await createWs('empty', '203.0.113.99');

    // 1. 6 MB + 1 import -> 413 PAYLOAD_TOO_LARGE
    const over6Mb = 'a'.repeat(6 * 1024 * 1024 + 1);
    const overRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/workspaces/${attacker.wsId}/import`,
      remoteAddress: CLIENT_IP,
      headers: cookieFor(attacker.wsId),
      payload: { sql: over6Mb, mode: 'fresh' },
    });
    expect(overRes.statusCode).toBe(413);

    // 2. 60,001 statements -> 400 TOO_MANY_STATEMENTS
    const tooManyRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/workspaces/${attacker.wsId}/import`,
      remoteAddress: CLIENT_IP,
      headers: cookieFor(attacker.wsId),
      payload: { sql: build60001StatementsSql(), mode: 'fresh' },
    });
    expect(tooManyRes.statusCode).toBe(400);
    expect(JSON.parse(tooManyRes.body)).toMatchObject({
      error: { code: 'TOO_MANY_STATEMENTS' },
    });

    // 3. DELIMITER abuse trying to smuggle GRANT -> bounded & denied
    const delimRes = await execRaw(attacker.wsId, DELIMITER_ABUSE_SQL);
    expect(delimRes.statusCode).toBe(200);
    const delimBody = JSON.parse(delimRes.body) as ExecResponse;
    expect(delimBody.results.some((r) => r.kind === 'error')).toBe(true);

    // 4. Deeply nested / repeated comments + conditional comment GRANT smuggling -> fast & denied
    const tComment = Date.now();
    const commentRes = await execRaw(attacker.wsId, buildDeeplyNestedCommentsSql(2000));
    expect(Date.now() - tComment).toBeLessThan(3000);
    expect(commentRes.statusCode).toBe(200);
    const commentBody = JSON.parse(commentRes.body) as ExecResponse;
    expect(commentBody.results[0]?.kind).toBe('error');
    expect(commentBody.results[0]?.error?.code).toBe('PLAYGROUND_DENIED');

    // 5. 5 MB single-statement string literal:
    //    - via /exec -> 413 (exceeds 256 KB body limit)
    //    - via /import -> bounded by MariaDB max_allowed_packet = 4M, DB stays healthy
    const fiveMbSql = build5MbStringLiteralSql();
    const fiveMbExec = await execRaw(attacker.wsId, fiveMbSql);
    expect(fiveMbExec.statusCode).toBe(413);

    const fiveMbImport = await ctx.app.inject({
      method: 'POST',
      url: `/api/workspaces/${attacker.wsId}/import`,
      remoteAddress: CLIENT_IP,
      headers: cookieFor(attacker.wsId),
      payload: { sql: fiveMbSql, mode: 'fresh' },
    });
    expect(fiveMbImport.statusCode).toBe(200);
    const fiveMbImportBody = JSON.parse(fiveMbImport.body) as ImportResponse;
    expect(fiveMbImportBody.ok).toBe(false);
    expect(fiveMbImportBody.error).toBeDefined();

    await assertCanaryHealthy(bystander.wsId);
  });

  it('F1: shares 40-workspace cap within same IPv6 /64 and between plain IPv4 and IPv4-mapped IPv6, but isolates different /64s', async () => {
    const rlCfg = loadConfig({
      ...process.env,
      LOG_LEVEL: 'silent',
      TRUST_PROXY: '10.0.0.1',
    });
    const rlCtx = await buildApp({
      config: rlCfg,
      adminPool: ctx.adminPool,
      enableRateLimit: true,
    });
    const localWsIds: Array<{ id: string; cookie?: string }> = [];

    try {
      for (let i = 1; i <= 40; i += 1) {
        const res = await rlCtx.app.inject({
          method: 'POST',
          url: '/api/workspaces',
          remoteAddress: '10.0.0.1',
          headers: { 'x-forwarded-for': `2001:db8:abcd:1234::${i.toString(16)}` },
          payload: { dataset: 'empty' },
        });
        expect(res.statusCode).toBe(201);
        localWsIds.push({
          id: (JSON.parse(res.body) as { wsId: string }).wsId,
          cookie: cookieOf(res),
        });
      }

      // 41st create from another host in the SAME /64 must hit 429 PER_IP_WORKSPACE_LIMIT
      const same64Blocked = await rlCtx.app.inject({
        method: 'POST',
        url: '/api/workspaces',
        remoteAddress: '10.0.0.1',
        headers: { 'x-forwarded-for': '2001:db8:abcd:1234::ffff' },
        payload: { dataset: 'empty' },
      });
      expect(same64Blocked.statusCode).toBe(429);
      expect(Number(same64Blocked.headers['retry-after'])).toBeGreaterThan(0);
      expect(JSON.parse(same64Blocked.body)).toMatchObject({
        error: { code: 'PER_IP_WORKSPACE_LIMIT' },
      });

      // Different /64 must succeed
      const diff64Ok = await rlCtx.app.inject({
        method: 'POST',
        url: '/api/workspaces',
        remoteAddress: '10.0.0.1',
        headers: { 'x-forwarded-for': '2001:db8:abcd:5678::1' },
        payload: { dataset: 'empty' },
      });
      expect(diff64Ok.statusCode).toBe(201);
      localWsIds.push({
        id: (JSON.parse(diff64Ok.body) as { wsId: string }).wsId,
        cookie: cookieOf(diff64Ok),
      });

      // Clean up IPv6 workspaces before testing IPv4+mapped against the 50 global cap
      for (const { id, cookie } of localWsIds.splice(0)) {
        await rlCtx.app.inject({
          method: 'DELETE',
          url: `/api/workspaces/${id}`,
          remoteAddress: '10.0.0.1',
          headers: cookie ? { cookie } : {},
        });
      }

      // Plain IPv4 + IPv4-mapped IPv6 share one 40-workspace cap
      for (let i = 0; i < 40; i += 1) {
        const addr = i % 2 === 0 ? '203.0.113.88' : '::ffff:203.0.113.88';
        const res = await rlCtx.app.inject({
          method: 'POST',
          url: '/api/workspaces',
          remoteAddress: '10.0.0.1',
          headers: { 'x-forwarded-for': addr },
          payload: { dataset: 'empty' },
        });
        expect(res.statusCode).toBe(201);
        localWsIds.push({
          id: (JSON.parse(res.body) as { wsId: string }).wsId,
          cookie: cookieOf(res),
        });
      }

      const mappedBlocked = await rlCtx.app.inject({
        method: 'POST',
        url: '/api/workspaces',
        remoteAddress: '10.0.0.1',
        headers: { 'x-forwarded-for': '::ffff:203.0.113.88' },
        payload: { dataset: 'empty' },
      });
      expect(mappedBlocked.statusCode).toBe(429);
      expect(Number(mappedBlocked.headers['retry-after'])).toBeGreaterThan(0);
      expect(JSON.parse(mappedBlocked.body)).toMatchObject({
        error: { code: 'PER_IP_WORKSPACE_LIMIT' },
      });
    } finally {
      for (const { id, cookie } of localWsIds) {
        await rlCtx.app.inject({
          method: 'DELETE',
          url: `/api/workspaces/${id}`,
          headers: cookie ? { cookie } : {},
        });
      }
      await rlCtx.app.close();
    }
  });

  it('F2: rate-limits /reset (200/h), /kill (600/min), and DELETE (600/min) with Retry-After on 429', async () => {
    const rlCfg = loadConfig({
      ...process.env,
      LOG_LEVEL: 'silent',
      TRUST_PROXY: '',
    });
    const rlCtx = await buildApp({
      config: rlCfg,
      adminPool: ctx.adminPool,
      enableRateLimit: true,
    });
    let wsId = '';
    let f2Header: Record<string, string> = {};

    try {
      const created = await rlCtx.app.inject({
        method: 'POST',
        url: '/api/workspaces',
        remoteAddress: '198.51.100.60',
        payload: { dataset: 'empty' },
      });
      expect(created.statusCode).toBe(201);
      wsId = (JSON.parse(created.body) as { wsId: string }).wsId;
      const f2Cookie = cookieOf(created);
      f2Header = f2Cookie ? { cookie: f2Cookie } : {};

      // /reset: 200 allowed per hour, 201st -> 429 + Retry-After
      for (let i = 0; i < 200; i += 1) {
        const res = await rlCtx.app.inject({
          method: 'POST',
          url: `/api/workspaces/${wsId}/reset`,
          remoteAddress: '198.51.100.60',
          headers: f2Header,
          payload: { dataset: 'empty' },
        });
        expect(res.statusCode, `reset #${i + 1}`).toBe(200);
      }
      const reset201 = await rlCtx.app.inject({
        method: 'POST',
        url: `/api/workspaces/${wsId}/reset`,
        remoteAddress: '198.51.100.60',
        headers: f2Header,
        payload: { dataset: 'empty' },
      });
      expect(reset201.statusCode).toBe(429);
      expect(Number(reset201.headers['retry-after'])).toBeGreaterThan(0);

      // /kill: 600 allowed per minute, 601st -> 429 + Retry-After
      for (let i = 0; i < 600; i += 1) {
        const res = await rlCtx.app.inject({
          method: 'POST',
          url: `/api/workspaces/${wsId}/sessions/A/kill`,
          remoteAddress: '198.51.100.61',
          headers: f2Header,
        });
        expect(res.statusCode).toBe(200);
      }
      const kill601 = await rlCtx.app.inject({
        method: 'POST',
        url: `/api/workspaces/${wsId}/sessions/A/kill`,
        remoteAddress: '198.51.100.61',
        headers: f2Header,
      });
      expect(kill601.statusCode).toBe(429);
      expect(Number(kill601.headers['retry-after'])).toBeGreaterThan(0);

      // DELETE: 600 allowed per minute, 601st -> 429 + Retry-After
      for (let i = 0; i < 600; i += 1) {
        const res = await rlCtx.app.inject({
          method: 'DELETE',
          url: '/api/workspaces/aaaaaaaaaaaaaaaaaaaaaaaaaa',
          remoteAddress: '198.51.100.62',
        });
        expect(res.statusCode).toBe(404);
      }
      const del601 = await rlCtx.app.inject({
        method: 'DELETE',
        url: '/api/workspaces/aaaaaaaaaaaaaaaaaaaaaaaaaa',
        remoteAddress: '198.51.100.62',
      });
      expect(del601.statusCode).toBe(429);
      expect(Number(del601.headers['retry-after'])).toBeGreaterThan(0);
    } finally {
      if (wsId) {
        await rlCtx.app.inject({
          method: 'DELETE',
          url: `/api/workspaces/${wsId}`,
          remoteAddress: '198.51.100.69',
          headers: f2Header,
        });
      }
      await rlCtx.app.close();
    }
  });

  it('F3: rotating the daily log salt does not reset the 40-workspace per-IP cap', async () => {
    const day1 = new Date('2026-11-19T23:59:00Z');
    const day2 = new Date('2026-11-20T00:01:00Z');
    const ipHasher = new IpHasher(day1);
    const rlCfg = loadConfig({
      ...process.env,
      LOG_LEVEL: 'silent',
      TRUST_PROXY: '',
    });
    const rlCtx = await buildApp({
      config: rlCfg,
      adminPool: ctx.adminPool,
      enableRateLimit: true,
      ipHasher,
    });
    const localWsIds: Array<{ id: string; cookie?: string }> = [];

    try {
      const logHashBefore = ipHasher.hash('198.51.100.70', day1);

      for (let i = 0; i < 40; i += 1) {
        const res = await rlCtx.app.inject({
          method: 'POST',
          url: '/api/workspaces',
          remoteAddress: '198.51.100.70',
          payload: { dataset: 'empty' },
        });
        expect(res.statusCode).toBe(201);
        localWsIds.push({
          id: (JSON.parse(res.body) as { wsId: string }).wsId,
          cookie: cookieOf(res),
        });
      }

      // Simulate UTC midnight log-salt rotation
      const logHashAfter = ipHasher.hash('198.51.100.70', day2);
      expect(logHashAfter).not.toBe(logHashBefore);

      // 41st create from the SAME IP must still hit the 40-workspace cap
      const fortyFirstAfterRotation = await rlCtx.app.inject({
        method: 'POST',
        url: '/api/workspaces',
        remoteAddress: '198.51.100.70',
        payload: { dataset: 'empty' },
      });
      expect(fortyFirstAfterRotation.statusCode).toBe(429);
      expect(Number(fortyFirstAfterRotation.headers['retry-after'])).toBeGreaterThan(0);
      expect(JSON.parse(fortyFirstAfterRotation.body)).toMatchObject({
        error: { code: 'PER_IP_WORKSPACE_LIMIT' },
      });
    } finally {
      for (const { id, cookie } of localWsIds) {
        await rlCtx.app.inject({
          method: 'DELETE',
          url: `/api/workspaces/${id}`,
          remoteAddress: '198.51.100.71',
          headers: cookie ? { cookie } : {},
        });
      }
      await rlCtx.app.close();
    }
  });

  it('F4: reset during SLEEP(4) on A & B kills queries cleanly, delete during import aborts cleanly, janitor skips busy sessions, and error paths leak no locks', async () => {
    // Part A: reset during SLEEP(4) on BOTH session A and session B
    const wsReset = await createWs('sample-library', '203.0.113.42');
    const sleepA = execRaw(wsReset.wsId, 'SELECT SLEEP(4);', 'A');
    const sleepB = execRaw(wsReset.wsId, 'SELECT SLEEP(4);', 'B');

    await new Promise((r) => setTimeout(r, 300));

    const resetStart = Date.now();
    const resetRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/workspaces/${wsReset.wsId}/reset`,
      remoteAddress: CLIENT_IP,
      headers: cookieFor(wsReset.wsId),
      payload: { dataset: 'empty' },
    });
    const resetElapsed = Date.now() - resetStart;

    const [resA, resB] = await Promise.all([sleepA, sleepB]);
    expect(resetRes.statusCode).toBe(200);
    expect(resetElapsed).toBeLessThan(3500);

    // Both SLEEP(4) calls must be interrupted via KILL QUERY (errno 1317), not torn down mid-query with PROTOCOL_CONNECTION_LOST
    for (const r of [resA, resB]) {
      expect(r.statusCode).toBe(200);
      const body = JSON.parse(r.body) as ExecResponse;
      expect(body.results[0]?.kind).toBe('error');
      expect(body.results[0]?.error?.errno).toBe(1317);
    }

    // Locks must be cleanly released and both sessions usable after reset
    const entryAfterReset = ctx.workspaceManager.getWorkspace(wsReset.wsId);
    expect(entryAfterReset.sessionLocks.A).toBeFalsy();
    expect(entryAfterReset.sessionLocks.B).toBeFalsy();
    const postA = await execRaw(wsReset.wsId, 'SELECT 1;', 'A');
    const postB = await execRaw(wsReset.wsId, 'SELECT 2;', 'B');
    expect((JSON.parse(postA.body) as ExecResponse).results[0]?.rows).toEqual([[1]]);
    expect((JSON.parse(postB.body) as ExecResponse).results[0]?.rows).toEqual([[2]]);

    // Part B: delete during an active import
    const wsDel = await createWs('empty', '203.0.113.43');
    const importLines = ['CREATE TABLE del_race (id INT PRIMARY KEY);', 'SELECT SLEEP(4);'];
    for (let i = 1; i <= 200; i += 1) {
      importLines.push(`INSERT INTO del_race VALUES (${i});`);
    }
    const importPromise = ctx.app.inject({
      method: 'POST',
      url: `/api/workspaces/${wsDel.wsId}/import`,
      remoteAddress: CLIENT_IP,
      headers: cookieFor(wsDel.wsId),
      payload: { sql: importLines.join('\n'), mode: 'append' },
    });

    await new Promise((r) => setTimeout(r, 300));

    const delStart = Date.now();
    const delRes = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/workspaces/${wsDel.wsId}`,
      remoteAddress: CLIENT_IP,
      headers: cookieFor(wsDel.wsId),
    });
    const delElapsed = Date.now() - delStart;
    createdWsIds.delete(wsDel.wsId);

    const impDone = await importPromise;
    expect(delRes.statusCode).toBe(200);
    expect(delElapsed).toBeLessThan(3500);
    expect(impDone.statusCode).toBe(200);
    const impBody = JSON.parse(impDone.body) as ImportResponse;
    expect(impBody.ok).toBe(false);
    expect(
      impBody.error?.errno === 1317 || impBody.error?.code === 'QUERY_INTERRUPTED',
      `expected clean interrupt, got ${JSON.stringify(impBody.error)}`,
    ).toBe(true);

    const [leftoverDb] = await ctx.adminPool.query<RowDataPacket[]>(
      'SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?',
      [wsDel.database],
    );
    expect(leftoverDb).toEqual([]);

    // Part C: janitor skips busy sessions (expiry + idle-session + size-cap truncation)
    const janCfg = loadConfig({
      ...process.env,
      LOG_LEVEL: 'silent',
      WORKSPACE_TTL_MS: '60000',
      WORKSPACE_MAX_TTL_MS: '120000',
      SESSION_IDLE_TTL_MS: '50',
    });
    const janCtx = await buildApp({
      config: janCfg,
      adminPool: ctx.adminPool,
      enableRateLimit: false,
    });
    let janWsId = '';
    let janHeader: Record<string, string> = {};
    try {
      const c = await janCtx.app.inject({
        method: 'POST',
        url: '/api/workspaces',
        remoteAddress: '198.51.100.80',
        payload: { dataset: 'sample-library' },
      });
      expect(c.statusCode).toBe(201);
      janWsId = (JSON.parse(c.body) as { wsId: string }).wsId;
      const janCookie = cookieOf(c);
      janHeader = janCookie ? { cookie: janCookie } : {};

      const busySleep = janCtx.app.inject({
        method: 'POST',
        url: `/api/workspaces/${janWsId}/exec`,
        headers: janHeader,
        payload: { sql: 'SELECT SLEEP(4);', session: 'A', stopOnError: true },
      });
      await new Promise((r) => setTimeout(r, 300));

      const janEntry = janCtx.workspaceManager.getWorkspace(janWsId);
      janEntry.expiresAt = Date.now() - 1;
      if (janEntry.sessions.A) {
        janEntry.sessions.A.lastUsedAt = Date.now() - 10_000;
      }

      // Drop the size cap only for the sweep: /exec now refuses to run on an over-cap
      // workspace (507 WORKSPACE_STORAGE_LIMIT), so a 1-byte cap from the start would
      // stop SLEEP(4) before the session is busy. The sweep must still skip truncation.
      const normalCap = janCfg.MAX_WORKSPACE_BYTES;
      janCfg.MAX_WORKSPACE_BYTES = 1;
      const sweep = await janCtx.workspaceManager.runJanitorSweep();
      janCfg.MAX_WORKSPACE_BYTES = normalCap;
      expect(sweep.expiredWorkspaces).toBe(0);
      expect(sweep.closedIdleSessions).toBe(0);
      expect(sweep.truncatedWorkspaces).toBe(0);

      // Restore expiry before invoking /kill so the workspace is live, then kill the sleep
      janEntry.expiresAt = Date.now() + 60_000;
      const killJanRes = await janCtx.app.inject({
        method: 'POST',
        url: `/api/workspaces/${janWsId}/sessions/A/kill`,
        headers: janHeader,
      });
      expect(killJanRes.statusCode).toBe(200);
      const busyDone = await busySleep;
      expect(busyDone.statusCode).toBe(200);
      expect((JSON.parse(busyDone.body) as ExecResponse).results[0]?.error?.errno).toBe(1317);

      // Part D: no lock leaks on error paths (unknown dataset reset AND teardown timeout)
      const badReset = await janCtx.app.inject({
        method: 'POST',
        url: `/api/workspaces/${janWsId}/reset`,
        headers: janHeader,
        payload: { dataset: 'nonexistent-dataset' },
      });
      expect(badReset.statusCode).toBe(400);
      expect(janEntry.sessionLocks.A).toBeFalsy();
      expect(janEntry.sessionLocks.B).toBeFalsy();

      // Simulate a stuck session A lock -> reset acquires B then times out on A and MUST release B + flags
      janEntry.sessionLocks.A = true;
      await expect(
        janCtx.workspaceManager.resetWorkspace(janWsId, 'empty', 120),
      ).rejects.toMatchObject({ statusCode: 503, code: 'SESSION_TEARDOWN_TIMEOUT' });
      expect(janEntry.sessionLocks.B).toBeFalsy();
      expect(janEntry.teardownActive).toBe(false);
      expect(janEntry.sessionAbort.A).toBeFalsy();
      expect(janEntry.sessionAbort.B).toBeFalsy();
      janEntry.sessionLocks.A = false;

      const afterTimeoutA = await janCtx.app.inject({
        method: 'POST',
        url: `/api/workspaces/${janWsId}/exec`,
        headers: janHeader,
        payload: { sql: 'SELECT 42;', session: 'A', stopOnError: true },
      });
      const afterTimeoutB = await janCtx.app.inject({
        method: 'POST',
        url: `/api/workspaces/${janWsId}/exec`,
        headers: janHeader,
        payload: { sql: 'SELECT 43;', session: 'B', stopOnError: true },
      });
      expect((JSON.parse(afterTimeoutA.body) as ExecResponse).results[0]?.rows).toEqual([[42]]);
      expect((JSON.parse(afterTimeoutB.body) as ExecResponse).results[0]?.rows).toEqual([[43]]);
    } finally {
      if (janWsId) {
        await janCtx.app.inject({
          method: 'DELETE',
          url: `/api/workspaces/${janWsId}`,
          headers: janHeader,
        });
      }
      await janCtx.app.close();
    }
  });

  it('POST /api/workspaces/:wsId/close is authorized by the ownership cookie (not IP), accepts beacon-style empty/text POST, frees cap slots, and rate-limits at 600/min', async () => {
    const rlCfg = loadConfig({
      ...process.env,
      LOG_LEVEL: 'silent',
      TRUST_PROXY: '10.0.0.1',
    });
    const rlCtx = await buildApp({
      config: rlCfg,
      adminPool: ctx.adminPool,
      enableRateLimit: true,
    });
    const localWsIds: string[] = [];
    const localCookies = new Map<string, string>();

    try {
      // Fill all 40 slots for owner IP 198.51.100.90
      for (let i = 0; i < 40; i += 1) {
        const res = await rlCtx.app.inject({
          method: 'POST',
          url: '/api/workspaces',
          remoteAddress: '10.0.0.1',
          headers: { 'x-forwarded-for': '198.51.100.90' },
          payload: { dataset: 'empty' },
        });
        expect(res.statusCode).toBe(201);
        const id = (JSON.parse(res.body) as { wsId: string }).wsId;
        localWsIds.push(id);
        const c = cookieOf(res);
        if (c) localCookies.set(id, c);
      }

      const targetWsId = localWsIds[0]!;
      const secondWsId = localWsIds[1]!;
      const targetCookie = localCookies.get(targetWsId)!;

      // No cookie (a stranger who only learned the wsId) MUST get the same 404 as an unknown
      // wsId — no oracle — and the workspace must stay alive (AUTHZ-001 cookie model).
      const noCookieClose = await rlCtx.app.inject({
        method: 'POST',
        url: `/api/workspaces/${targetWsId}/close`,
        remoteAddress: '10.0.0.1',
        headers: { 'x-forwarded-for': '198.51.100.90' },
      });
      expect(noCookieClose.statusCode).toBe(404);
      expect(JSON.parse(noCookieClose.body)).toEqual({
        error: { code: 'WORKSPACE_NOT_FOUND', message: 'Workspace not found or expired' },
      });
      expect(rlCtx.workspaceManager.getWorkspace(targetWsId).wsId).toBe(targetWsId);

      // Another workspace's cookie is also rejected with the same 404.
      const wrongCookieClose = await rlCtx.app.inject({
        method: 'POST',
        url: `/api/workspaces/${targetWsId}/close`,
        remoteAddress: '10.0.0.1',
        headers: {
          'x-forwarded-for': '198.51.100.90',
          cookie: localCookies.get(secondWsId)!,
        },
      });
      expect(wrongCookieClose.statusCode).toBe(404);
      expect(rlCtx.workspaceManager.getWorkspace(targetWsId).wsId).toBe(targetWsId);

      // The owner cookie from a DIFFERENT IP (roaming/mobile) closes with a beacon-style empty
      // POST and succeeds (200). The slot is free for the next workspace.
      const ownerClose = await rlCtx.app.inject({
        method: 'POST',
        url: `/api/workspaces/${targetWsId}/close`,
        remoteAddress: '10.0.0.1',
        headers: { 'x-forwarded-for': '198.51.100.199', cookie: targetCookie },
      });
      expect(ownerClose.statusCode).toBe(200);
      expect(JSON.parse(ownerClose.body)).toEqual({ ok: true });

      // The owner cookie with a text/plain body (navigator.sendBeacon) also succeeds.
      const textOwnerClose = await rlCtx.app.inject({
        method: 'POST',
        url: `/api/workspaces/${secondWsId}/close`,
        remoteAddress: '10.0.0.1',
        headers: {
          'x-forwarded-for': '::ffff:198.51.100.90',
          'content-type': 'text/plain;charset=UTF-8',
          cookie: localCookies.get(secondWsId)!,
        },
        payload: '',
      });
      expect(textOwnerClose.statusCode).toBe(200);
      expect(JSON.parse(textOwnerClose.body)).toEqual({ ok: true });

      // The workspace that was left first makes room for a replacement; the other one stays.
      const replacement = await rlCtx.app.inject({
        method: 'POST',
        url: '/api/workspaces',
        remoteAddress: '10.0.0.1',
        headers: { 'x-forwarded-for': '198.51.100.90' },
        payload: { dataset: 'empty' },
      });
      expect(replacement.statusCode).toBe(201);
      {
        const id = (JSON.parse(replacement.body) as { wsId: string }).wsId;
        localWsIds.push(id);
        const c = cookieOf(replacement);
        if (c) localCookies.set(id, c);
      }
      expect(rlCtx.workspaceManager.getWorkspaceCount()).toBe(40);
      expect(() => rlCtx.workspaceManager.getWorkspace(targetWsId)).toThrow(/not found/);
      expect(rlCtx.workspaceManager.getWorkspace(secondWsId).wsId).toBe(secondWsId);

      // Rate-limited at 600/min like DELETE (unknown wsId -> 404 until the limiter trips at 601)
      for (let i = 0; i < 600; i += 1) {
        const res = await rlCtx.app.inject({
          method: 'POST',
          url: '/api/workspaces/aaaaaaaaaaaaaaaaaaaaaaaaaa/close',
          remoteAddress: '10.0.0.1',
          headers: { 'x-forwarded-for': '198.51.100.95' },
        });
        expect(res.statusCode).toBe(404);
      }
      const close601 = await rlCtx.app.inject({
        method: 'POST',
        url: '/api/workspaces/aaaaaaaaaaaaaaaaaaaaaaaaaa/close',
        remoteAddress: '10.0.0.1',
        headers: { 'x-forwarded-for': '198.51.100.95' },
      });
      expect(close601.statusCode).toBe(429);
      expect(Number(close601.headers['retry-after'])).toBeGreaterThan(0);
    } finally {
      for (const id of localWsIds) {
        await rlCtx.app.inject({
          method: 'DELETE',
          url: `/api/workspaces/${id}`,
          remoteAddress: '10.0.0.1',
          headers: localCookies.get(id) ? { cookie: localCookies.get(id)! } : {},
        });
      }
      await rlCtx.app.close();
    }
  });

  it('an export of hostile names, comments and bodies loads again and does nothing else', async () => {
    const attacker = await createWs('empty');
    const bystander = await createWs('sample-library', '203.0.113.99');
    const breakout = `\n\n;$$\nDELIMITER ;\nDROP TABLE keep;\nGRANT ALL ON *.* TO x; -- ' */ ${LOG_CANARY_TOKEN}`;
    const quoted = `'${breakout.replace(/'/g, "''")}'`;
    const made = await execRaw(
      attacker.wsId,
      `CREATE TABLE keep (id INT);
       CREATE TABLE \`x\`\`; DROP TABLE keep; -- '\` (\`a\`\`'"*/\` VARCHAR(200) DEFAULT ${quoted} COMMENT ${quoted}) COMMENT=${quoted};
       INSERT INTO \`x\`\`; DROP TABLE keep; -- '\` VALUES (${quoted}), (0x5c27), (NULL);
       CREATE VIEW \`v*/ /*!50000 DROP TABLE keep */\` AS SELECT ${quoted} AS a, CURRENT_USER() AS u;
       CREATE FUNCTION f() RETURNS TEXT DETERMINISTIC RETURN ${quoted};
       CREATE TRIGGER tr BEFORE INSERT ON keep FOR EACH ROW SET NEW.id = LENGTH(${quoted});`,
    );
    const kinds = (JSON.parse(made.body) as ExecResponse).results.map((r) => r.error?.message);
    expect(kinds.filter(Boolean)).toEqual([]);

    const download = () =>
      ctx.app.inject({
        method: 'GET',
        url: `/api/workspaces/${attacker.wsId}/export`,
        remoteAddress: CLIENT_IP,
        headers: cookieFor(attacker.wsId),
      });
    const file = (await download()).body;
    expect(file).toContain('-- Export complete');
    const load = await ctx.app.inject({
      method: 'POST',
      url: `/api/workspaces/${attacker.wsId}/import`,
      remoteAddress: CLIENT_IP,
      headers: cookieFor(attacker.wsId),
      payload: { sql: file, mode: 'fresh' },
    });
    expect(JSON.parse(load.body)).toMatchObject({ ok: true, skippedCount: 0 });
    expect((await download()).body).toBe(file);
    const view = await execRaw(attacker.wsId, 'SELECT u FROM `v*/ /*!50000 DROP TABLE keep */`');
    const [[user]] = (JSON.parse(view.body) as ExecResponse).results[0]!.rows as [[string]];
    expect(user).toMatch(/^ws_/); // the visitor, never the admin
    await assertCanaryHealthy(bystander.wsId);
  });

  it('the tables of a shared link have no more rights than typed SQL', async () => {
    const visitor = await createWs('empty');
    const bystander = await createWs('sample-library', '203.0.113.99');
    await execRaw(visitor.wsId, 'CREATE TABLE mine (id INT);');
    // The page sends the tables of a link as an import that replaces the database.
    const open = async (setup: string): Promise<ImportResponse> => {
      const res = await ctx.app.inject({
        method: 'POST',
        url: `/api/workspaces/${visitor.wsId}/import`,
        remoteAddress: CLIENT_IP,
        headers: cookieFor(visitor.wsId),
        payload: { sql: setup, mode: 'fresh' },
      });
      return JSON.parse(res.body) as ImportResponse;
    };
    const cases = [
      ...PRIVILEGE_ESCALATION_CASES,
      ...FILE_IO_CASES,
      { label: 'a hidden lock', sql: "SELECT 1 /*!999999 ' */, `GET_LOCK`('a', 0) /* ' */;" },
      { label: 'a BENCHMARK in a view', sql: 'CREATE VIEW v AS SELECT `BENCHMARK`(9, 1);' },
    ];
    for (const { label, sql } of cases) {
      const refused = await open(`CREATE TABLE theirs (id INT);\n${sql}\n-- Export complete\n`);
      // Lines of dump files such as SET GLOBAL are left out, and the rest is loaded.
      if (refused.ok)
        expect([label, refused.skippedCount]).toEqual([expect.stringMatching(/^SET/), 1]);
      else
        expect([refused.error?.code, refused.statementsRun], label).toEqual([
          'PLAYGROUND_DENIED',
          0,
        ]);
    }
    const [[limit]] = await ctx.adminPool.query<RowDataPacket[]>('SELECT @@max_connections AS n');
    expect(limit!.n).toBe(165);
    // Not on the list, but the rights of the user stop it.
    const other = await open(
      `CREATE VIEW v AS SELECT * FROM \`${bystander.database}\`.Books;\n-- Export complete\n`,
    );
    expect(other.error?.errno).toBe(1142);
    await assertCanaryHealthy(bystander.wsId);
  });

  it('page ids give no rights and take no memory', async () => {
    const mine = await createWs('empty');
    const theirs = await createWs('empty', '203.0.113.99');
    const pages = () => ctx.workspaceManager.getWorkspace(theirs.wsId).openPages;
    const page = (i: number) => i.toString(16).padStart(32, '0');
    const ask = (method: 'GET' | 'POST', path: string, wsId: string, id: string, owner: string) =>
      ctx.app.inject({
        method,
        url: `/api/workspaces/${wsId}/${path}`,
        remoteAddress: CLIENT_IP,
        headers: { ...cookieFor(owner), 'x-page-id': id, 'content-type': 'text/plain' },
        ...(method === 'POST' ? { payload: id } : {}),
      });
    await ask('GET', 'schema', theirs.wsId, page(1), theirs.wsId);
    expect([...pages()]).toEqual([page(1)]);

    const unknown = await ask('GET', 'schema', 'a'.repeat(26), page(1), mine.wsId);
    expect(unknown.statusCode).toBe(404);
    for (const [method, path] of [
      ['GET', 'schema'],
      ['GET', 'export'],
      ['POST', 'close'],
    ] as const) {
      const res = await ask(method, path, theirs.wsId, page(1), mine.wsId);
      expect([res.statusCode, res.body], path).toEqual([404, unknown.body]);
    }
    expect([...pages()]).toEqual([page(1)]); // still open, and nothing added

    for (const id of ["' OR 1=1 -- ", '__proto__', page(2) + '0', '0'.repeat(8000)]) {
      expect((await ask('GET', 'schema', theirs.wsId, id, theirs.wsId)).statusCode).toBe(200);
    }
    for (let i = 10; i < 400; i += 1) ctx.workspaceManager.pageSeen(theirs.wsId, page(i));
    expect(pages().size).toBe(64);
    expect(capturedLogs.join('')).not.toContain(page(1));
  });
});
