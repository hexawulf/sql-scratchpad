import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { Pool } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  IpHasher,
  buildApp,
  checkDenylist,
  introspectWorkspaceSchema,
  loadConfig,
  normalizeClientIp,
  parseIpAllowList,
  parseTrustProxy,
  signWorkspaceId,
} from './index.js';

function makeMockPool(healthy = true): Pool {
  return {
    query: async () => {
      if (!healthy) throw new Error('db down');
      return [[{ 1: 1 }], []];
    },
    end: async () => {},
  } as unknown as Pool;
}

const BASE_ENV = {
  SQLSCRATCHPAD_ADMIN_PASSWORD: 'unit-test-password',
  LOG_LEVEL: 'silent',
};

describe('M8-lite hardening unit checks', () => {
  let staticDir: string;

  beforeAll(() => {
    staticDir = mkdtempSync(join(tmpdir(), 'sql-scratchpad-maint-'));
    writeFileSync(
      join(staticDir, 'index.html'),
      '<!doctype html><html><head><title>SQL Scratchpad</title></head><body>OK</body></html>',
    );
  });

  afterAll(() => {
    rmSync(staticDir, { recursive: true, force: true });
  });

  it('defaults TTLs, session idle cap, janitor interval, and per-IP workspace cap for public use', () => {
    const cfg = loadConfig(BASE_ENV);
    expect(cfg.WORKSPACE_TTL_MS).toBe(2 * 60 * 60 * 1000);
    expect(cfg.WORKSPACE_MAX_TTL_MS).toBe(12 * 60 * 60 * 1000);
    expect(cfg.SESSION_IDLE_TTL_MS).toBe(10 * 60 * 1000);
    expect(cfg.JANITOR_INTERVAL_MS).toBe(5 * 60 * 1000);
    expect(cfg.MAX_WORKSPACES).toBe(50);
    expect(cfg.MAX_WORKSPACES_PER_IP).toBe(40);
    expect(loadConfig({ ...BASE_ENV, MAX_WORKSPACES_PER_IP: '4' }).MAX_WORKSPACES_PER_IP).toBe(4);
    expect(cfg.MAINTENANCE).toBe(false);
  });

  it('parses TRUST_PROXY strictly as IP/CIDR list and rejects boolean/named/invalid values', () => {
    expect(parseTrustProxy(undefined)).toBe(false);
    expect(parseTrustProxy('')).toBe(false);
    expect(parseTrustProxy('   ')).toBe(false);
    expect(parseTrustProxy('192.0.2.10')).toEqual(['192.0.2.10']);
    expect(parseTrustProxy('192.0.2.10, 198.51.100.0/24, ::1')).toEqual([
      '192.0.2.10',
      '198.51.100.0/24',
      '::1',
    ]);

    expect(() => parseTrustProxy('true')).toThrow();
    expect(() => parseTrustProxy('1')).toThrow();
    expect(() => parseTrustProxy('loopback')).toThrow();
    expect(() => parseTrustProxy('192.0.2.10/33')).toThrow();
    expect(() => loadConfig({ ...BASE_ENV, TRUST_PROXY: 'true' })).toThrow();
  });

  it('validates LOADTEST_ALLOW_IPS as exact IPs only', () => {
    expect(parseIpAllowList(undefined).size).toBe(0);
    expect(parseIpAllowList('192.0.2.1, 198.51.100.2')).toEqual(
      new Set(['192.0.2.1', '198.51.100.2']),
    );
    expect(() => parseIpAllowList('192.0.2.0/24')).toThrow();
    expect(() => parseIpAllowList('not-an-ip')).toThrow();
    // Rejected in production [INFRA-001]
    expect(() =>
      loadConfig({
        ...BASE_ENV,
        NODE_ENV: 'production',
        LOADTEST_ALLOW_IPS: '127.0.0.1',
      }),
    ).toThrow(/LOADTEST_ALLOW_IPS/);
    // Allowed in development/test
    expect(
      loadConfig({
        ...BASE_ENV,
        NODE_ENV: 'development',
        LOADTEST_ALLOW_IPS: '127.0.0.1',
      }).LOADTEST_ALLOW_IPS,
    ).toBe('127.0.0.1');
  });

  it('rejects empty and placeholder SQLSCRATCHPAD_ADMIN_PASSWORD values [INFRA-006]', () => {
    expect(() => loadConfig({ ...BASE_ENV, SQLSCRATCHPAD_ADMIN_PASSWORD: '' })).toThrow(
      /SQLSCRATCHPAD_ADMIN_PASSWORD/,
    );
    expect(() =>
      loadConfig({
        ...BASE_ENV,
        SQLSCRATCHPAD_ADMIN_PASSWORD: 'replace-with-random-admin-password',
      }),
    ).toThrow(/placeholder/);
    expect(() => loadConfig({ ...BASE_ENV, SQLSCRATCHPAD_ADMIN_PASSWORD: 'changeme' })).toThrow(
      /placeholder/,
    );
  });

  it('hashes client IPs with a per-process random salt that rotates daily in memory', () => {
    const day1 = new Date('2026-11-19T12:00:00Z');
    const day1Later = new Date('2026-11-19T23:59:59Z');
    const day2 = new Date('2026-11-20T00:00:01Z');

    const hasherA = new IpHasher(day1);
    const hasherB = new IpHasher(day1);

    const h1 = hasherA.hash('203.0.113.42', day1);
    const h1Again = hasherA.hash('203.0.113.42', day1Later);
    const hOtherInstance = hasherB.hash('203.0.113.42', day1);
    const hNextDay = hasherA.hash('203.0.113.42', day2);

    expect(h1).toMatch(/^[0-9a-f]{16}$/);
    expect(h1).toBe(h1Again);
    expect(h1).not.toBe(hOtherInstance);
    expect(h1).not.toBe(hNextDay);
    expect(h1).not.toContain('203.0.113.42');
  });

  it('never logs raw client IP addresses in Fastify request logs', async () => {
    const chunks: string[] = [];
    const logStream = new PassThrough();
    logStream.on('data', (chunk: Buffer) => chunks.push(chunk.toString('utf8')));

    const config = loadConfig({ ...BASE_ENV, LOG_LEVEL: 'info', TRUST_PROXY: '' });
    const ctx = await buildApp({
      config,
      adminPool: makeMockPool(true),
      enableRateLimit: false,
      staticDir,
      logStream,
    });

    try {
      const res = await ctx.app.inject({
        method: 'GET',
        url: '/api/health',
        remoteAddress: '203.0.113.77',
      });
      expect(res.statusCode).toBe(200);
    } finally {
      await ctx.app.close();
    }

    const rawLogs = chunks.join('');
    expect(rawLogs.length).toBeGreaterThan(0);
    expect(rawLogs).not.toContain('203.0.113.77');
    expect(rawLogs).not.toMatch(/\b\d{1,3}(?:\.\d{1,3}){3}\b/);
    expect(rawLogs).toContain('"clientIpHash"');
  });

  it('ignores spoofed X-Forwarded-For when TRUST_PROXY is empty and respects it only from trusted proxy', async () => {
    // 1. TRUST_PROXY empty: spoofed X-Forwarded-For must NOT change request.ip or rate-limit bucket
    const noTrustCfg = loadConfig({ ...BASE_ENV, TRUST_PROXY: '' });
    const noTrustCtx = await buildApp({
      config: noTrustCfg,
      adminPool: makeMockPool(true),
      enableRateLimit: true,
      staticDir,
    });

    try {
      // /api/workspaces has max 200/h rate limit; trigger validation error 400 after rate-limit check
      for (let i = 0; i < 200; i += 1) {
        const res = await noTrustCtx.app.inject({
          method: 'POST',
          url: '/api/workspaces',
          remoteAddress: '203.0.113.10',
          headers: {
            'x-forwarded-for': `198.51.100.${(i % 250) + 1}`,
          },
          payload: { dataset: 'nonexistent-dataset' },
        });
        expect(res.statusCode).toBe(400);
      }
      const blocked = await noTrustCtx.app.inject({
        method: 'POST',
        url: '/api/workspaces',
        remoteAddress: '203.0.113.10',
        headers: { 'x-forwarded-for': '198.51.100.251' },
        payload: { dataset: 'nonexistent-dataset' },
      });
      expect(blocked.statusCode).toBe(429);
      expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    } finally {
      await noTrustCtx.app.close();
    }

    // 2. TRUST_PROXY set to 203.0.113.1: spoofed header from untrusted IP 203.0.113.99 is still ignored
    const trustCfg = loadConfig({ ...BASE_ENV, TRUST_PROXY: '203.0.113.1' });
    const trustCtx = await buildApp({
      config: trustCfg,
      adminPool: makeMockPool(true),
      enableRateLimit: true,
      staticDir,
    });

    try {
      // From trusted proxy with distinct client IPs -> each client gets its own bucket (202 requests all 400, no 429)
      for (let i = 0; i < 202; i += 1) {
        const res = await trustCtx.app.inject({
          method: 'POST',
          url: '/api/workspaces',
          remoteAddress: '203.0.113.1',
          headers: {
            'x-forwarded-for': `198.51.100.${i + 1}`,
          },
          payload: { dataset: 'nonexistent-dataset' },
        });
        expect(res.statusCode).toBe(400);
      }

      // From untrusted source spoofing X-Forwarded-For -> ignored, hits 429 on 201st request
      for (let i = 0; i < 200; i += 1) {
        const res = await trustCtx.app.inject({
          method: 'POST',
          url: '/api/workspaces',
          remoteAddress: '203.0.113.99',
          headers: {
            'x-forwarded-for': `192.0.2.${(i % 250) + 1}`,
          },
          payload: { dataset: 'nonexistent-dataset' },
        });
        expect(res.statusCode).toBe(400);
      }
      const untrustedBlocked = await trustCtx.app.inject({
        method: 'POST',
        url: '/api/workspaces',
        remoteAddress: '203.0.113.99',
        headers: { 'x-forwarded-for': '192.0.2.251' },
        payload: { dataset: 'nonexistent-dataset' },
      });
      expect(untrustedBlocked.statusCode).toBe(429);
      expect(Number(untrustedBlocked.headers['retry-after'])).toBeGreaterThan(0);
    } finally {
      await trustCtx.app.close();
    }
  });

  it('blocks SET PASSWORD and CREATE FUNCTION ... SONAME in pre-flight denylist', () => {
    expect(checkDenylist("SET PASSWORD = PASSWORD('evil')", 'ws_abc')).toContain('SET PASSWORD');
    expect(
      checkDenylist("CREATE FUNCTION evil RETURNS INTEGER SONAME 'evil.so'", 'ws_abc'),
    ).toContain('SONAME');
    expect(
      checkDenylist("CREATE AGGREGATE FUNCTION evil RETURNS STRING SONAME 'evil.so'", 'ws_abc'),
    ).toContain('SONAME');
    // Normal stored SQL function without SONAME remains allowed
    expect(
      checkDenylist(
        'CREATE FUNCTION add_one(x INT) RETURNS INT DETERMINISTIC RETURN x + 1',
        'ws_abc',
      ),
    ).toBeNull();
  });

  it('enforces MAINTENANCE=1 kill switch: /api/* returns 503, /api/health reports maintenance, static UI still loads', async () => {
    const config = loadConfig({ ...BASE_ENV, MAINTENANCE: '1' });
    const ctx = await buildApp({
      config,
      adminPool: makeMockPool(true),
      enableRateLimit: false,
      staticDir,
    });

    try {
      const healthRes = await ctx.app.inject({ method: 'GET', url: '/api/health' });
      expect(healthRes.statusCode).toBe(200);
      expect(JSON.parse(healthRes.body)).toMatchObject({
        status: 'maintenance',
        db: 'ok',
      });

      for (const req of [
        { method: 'GET' as const, url: '/api/datasets' },
        { method: 'GET' as const, url: '/%61pi/datasets' },
        { method: 'POST' as const, url: '/api/workspaces', payload: { dataset: 'empty' } },
        { method: 'POST' as const, url: '/%61pi/workspaces', payload: { dataset: 'empty' } },
        {
          method: 'POST' as const,
          url: '/api/workspaces/abcdefghijkl/exec',
          payload: { sql: 'SELECT 1;' },
        },
        { method: 'GET' as const, url: '/api/workspaces/abcdefghijkl/schema' },
      ]) {
        const res = await ctx.app.inject(req);
        expect(res.statusCode).toBe(503);
        const body = JSON.parse(res.body) as { error: { code: string; message: string } };
        expect(body.error.code).toBe('MAINTENANCE');
        expect(body.error.message.toLowerCase()).toContain('maintenance');
      }

      const uiRes = await ctx.app.inject({ method: 'GET', url: '/' });
      expect(uiRes.statusCode).toBe(200);
      expect(uiRes.headers['content-type']).toContain('text/html');
      expect(uiRes.body).toContain('SQL Scratchpad');
    } finally {
      await ctx.app.close();
    }
  });

  it('F1: defaults IPV6_PREFIX_BITS to 64 and shares rate-limit buckets across same /64 and IPv4-mapped IPv6', async () => {
    const cfg = loadConfig({ ...BASE_ENV, TRUST_PROXY: '10.0.0.1' });
    expect(cfg.IPV6_PREFIX_BITS).toBe(64);
    expect(loadConfig({ ...BASE_ENV, IPV6_PREFIX_BITS: '48' }).IPV6_PREFIX_BITS).toBe(48);
    expect(() => loadConfig({ ...BASE_ENV, IPV6_PREFIX_BITS: '0' })).toThrow();
    expect(() => loadConfig({ ...BASE_ENV, IPV6_PREFIX_BITS: '129' })).toThrow();

    // Direct IP normalisation unit checks
    expect(normalizeClientIp('203.0.113.20')).toBe('203.0.113.20');
    expect(normalizeClientIp('::ffff:203.0.113.20')).toBe('203.0.113.20');
    expect(normalizeClientIp('::FFFF:203.0.113.20')).toBe('203.0.113.20');
    expect(normalizeClientIp('0:0:0:0:0:ffff:cb00:7114')).toBe('203.0.113.20');
    expect(normalizeClientIp('2001:db8:abcd:1234::1', 64)).toBe(
      normalizeClientIp('2001:0db8:abcd:1234:ffff:ffff:ffff:ffff', 64),
    );
    expect(normalizeClientIp('2001:db8:abcd:1234::1', 64)).not.toBe(
      normalizeClientIp('2001:db8:abcd:5678::1', 64),
    );
    expect(normalizeClientIp('2001:db8:abcd:1234::1', 48)).toBe(
      normalizeClientIp('2001:db8:abcd:5678::1', 48),
    );

    // Separate process-lifetime key salt vs daily-rotated log salt (F3)
    const d1 = new Date('2026-11-19T23:59:00Z');
    const d2 = new Date('2026-11-20T00:01:00Z');
    const hasher = new IpHasher(d1, 64);
    const k1 = hasher.key('2001:db8:abcd:1234::1');
    const k2 = hasher.key('2001:db8:abcd:1234::ffff');
    const log1 = hasher.hash('2001:db8:abcd:1234::1', d1);
    const log2 = hasher.hash('2001:db8:abcd:1234::1', d2);
    expect(k1).toBe(k2);
    expect(k1).not.toBe(log1);
    expect(log2).not.toBe(log1);
    expect(hasher.key('2001:db8:abcd:1234::1')).toBe(k1);
    expect(hasher.key('::ffff:203.0.113.20')).toBe(hasher.key('203.0.113.20'));

    const ctx = await buildApp({
      config: cfg,
      adminPool: makeMockPool(true),
      enableRateLimit: true,
      staticDir,
    });

    try {
      // 20 creates/h limit: 12 from ::1 + 8 from ::2..::9 in the SAME /64 exhausts the 20/h bucket
      for (let i = 0; i < 120; i += 1) {
        const res = await ctx.app.inject({
          method: 'POST',
          url: '/api/workspaces',
          remoteAddress: '10.0.0.1',
          headers: { 'x-forwarded-for': '2001:db8:abcd:1234::1' },
          payload: { dataset: 'nonexistent-dataset' },
        });
        expect(res.statusCode).toBe(400);
      }
      for (let i = 0; i < 80; i += 1) {
        const res = await ctx.app.inject({
          method: 'POST',
          url: '/api/workspaces',
          remoteAddress: '10.0.0.1',
          headers: { 'x-forwarded-for': `2001:db8:abcd:1234::${(i + 2).toString(16)}` },
          payload: { dataset: 'nonexistent-dataset' },
        });
        expect(res.statusCode).toBe(400);
      }
      // 201st request from another host in the SAME /64 must be rate-limited (429 + Retry-After)
      const samePrefixBlocked = await ctx.app.inject({
        method: 'POST',
        url: '/api/workspaces',
        remoteAddress: '10.0.0.1',
        headers: { 'x-forwarded-for': '2001:db8:abcd:1234::ffff' },
        payload: { dataset: 'nonexistent-dataset' },
      });
      expect(samePrefixBlocked.statusCode).toBe(429);
      expect(Number(samePrefixBlocked.headers['retry-after'])).toBeGreaterThan(0);

      // Different /64 must NOT be blocked
      const diffPrefix = await ctx.app.inject({
        method: 'POST',
        url: '/api/workspaces',
        remoteAddress: '10.0.0.1',
        headers: { 'x-forwarded-for': '2001:db8:abcd:5678::1' },
        payload: { dataset: 'nonexistent-dataset' },
      });
      expect(diffPrefix.statusCode).toBe(400);

      // Plain IPv4 and IPv4-mapped IPv6 (::ffff:a.b.c.d) must share the exact same key
      for (let i = 0; i < 120; i += 1) {
        const res = await ctx.app.inject({
          method: 'POST',
          url: '/api/workspaces',
          remoteAddress: '10.0.0.1',
          headers: { 'x-forwarded-for': '203.0.113.20' },
          payload: { dataset: 'nonexistent-dataset' },
        });
        expect(res.statusCode).toBe(400);
      }
      for (let i = 0; i < 80; i += 1) {
        const res = await ctx.app.inject({
          method: 'POST',
          url: '/api/workspaces',
          remoteAddress: '10.0.0.1',
          headers: { 'x-forwarded-for': '::ffff:203.0.113.20' },
          payload: { dataset: 'nonexistent-dataset' },
        });
        expect(res.statusCode).toBe(400);
      }
      const mappedBlocked = await ctx.app.inject({
        method: 'POST',
        url: '/api/workspaces',
        remoteAddress: '10.0.0.1',
        headers: { 'x-forwarded-for': '::ffff:203.0.113.20' },
        payload: { dataset: 'nonexistent-dataset' },
      });
      expect(mappedBlocked.statusCode).toBe(429);
      expect(Number(mappedBlocked.headers['retry-after'])).toBeGreaterThan(0);
    } finally {
      await ctx.app.close();
    }
  });

  it('F7: defaults IMPORT_TIMEOUT_MS to 75 s and allows override via env', () => {
    expect(loadConfig(BASE_ENV).IMPORT_TIMEOUT_MS).toBe(75 * 1000);
    expect(loadConfig({ ...BASE_ENV, IMPORT_TIMEOUT_MS: '60000' }).IMPORT_TIMEOUT_MS).toBe(60_000);
  });

  it('rejects /import early for nonexistent wsId and enforces in-flight concurrency caps [API-004]', async () => {
    const cfg = loadConfig(BASE_ENV);
    const ctx = await buildApp({
      config: cfg,
      adminPool: makeMockPool(true),
      enableRateLimit: false,
      staticDir,
    });

    try {
      // Nonexistent wsId fails with 404 in onRequest even with invalid/oversized Content-Length
      const missingRes = await ctx.app.inject({
        method: 'POST',
        url: '/api/workspaces/aaaaaaaaaaaa/import',
        headers: { 'content-type': 'application/json' },
        payload: { sql: 'SELECT 1;' },
      });
      expect(missingRes.statusCode).toBe(404);
      expect(JSON.parse(missingRes.body)).toMatchObject({
        error: { code: 'WORKSPACE_NOT_FOUND' },
      });

      // Oversized Content-Length rejected with 413 before buffering
      const tooBigRes = await ctx.app.inject({
        method: 'POST',
        url: '/api/workspaces/aaaaaaaaaaaa/import',
        headers: { 'content-type': 'application/json', 'content-length': String(10 * 1024 * 1024) },
        payload: '{}',
      });
      expect(tooBigRes.statusCode).toBe(413);

      // Concurrent import semaphore: inject a workspace and stall importSql
      const now = Date.now();
      (
        ctx.workspaceManager as unknown as {
          workspaces: Map<string, Record<string, unknown>>;
        }
      ).workspaces.set('bbbbbbbbbbbb', {
        wsId: 'bbbbbbbbbbbb',
        database: 'ws_bbbbbbbbbbbb',
        dbUser: 'ws_bbbbbbbbbbbb',
        password: 'pw',
        dataset: 'empty',
        createdAt: now,
        lastActiveAt: now,
        expiresAt: now + 60_000,
        absoluteExpiresAt: now + 60_000,
        sessions: {},
        sessionLocks: {},
        sessionWaiters: {},
        sessionAbort: {},
        teardownActive: false,
        deleting: false,
      });
      // The injected workspace needs a valid ownership cookie (AUTHZ-001).
      const bbbCookie = `sqlsp_ws=${signWorkspaceId(ctx.workspaceCookieKey, 'bbbbbbbbbbbb')}`;

      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      ctx.importEngine.importSql = async () => {
        await firstGate;
        return {
          ok: true,
          mode: 'append',
          totalStatements: 1,
          statementsRun: 1,
          statementsOk: 1,
          skippedCount: 0,
          skipped: [],
          rewrittenCount: 0,
          rewritten: [],
          warningsCount: 0,
          durationMs: 1,
          tablesCreated: [],
        };
      };

      const req1 = ctx.app.inject({
        method: 'POST',
        url: '/api/workspaces/bbbbbbbbbbbb/import',
        remoteAddress: '198.51.100.5',
        headers: { cookie: bbbCookie },
        payload: { sql: 'SELECT 1;', mode: 'append' },
      });
      await new Promise((r) => setTimeout(r, 25));

      // Second concurrent import from same client IP hits per-IP concurrency limit (429)
      const req2 = await ctx.app.inject({
        method: 'POST',
        url: '/api/workspaces/bbbbbbbbbbbb/import',
        remoteAddress: '198.51.100.5',
        headers: { cookie: bbbCookie },
        payload: { sql: 'SELECT 1;', mode: 'append' },
      });
      expect(req2.statusCode).toBe(429);
      expect(JSON.parse(req2.body)).toMatchObject({
        error: { code: 'IMPORT_CONCURRENCY_LIMIT' },
      });

      releaseFirst();
      const res1 = await req1;
      expect(res1.statusCode).toBe(200);
    } finally {
      await ctx.app.close();
    }
  });

  it('GAP-004: the size of a table list is added up a few tables at a time', async () => {
    const asked: string[][] = [];
    const pool = {
      query: (sql: string, values: string[]) => {
        if (sql.startsWith('SELECT TABLE_NAME')) {
          return Promise.resolve([
            Array.from({ length: 500 }, (_, i) => ({ TABLE_NAME: `t${i}` })),
          ]);
        }
        if (/information_schema\.COLUMNS/.test(sql))
          asked.push(values.filter((v) => v !== 'ws_wide'));
        return Promise.resolve([[{ bytes: String(asked.length * 1024 * 1024) }]]);
      },
    } as unknown as Pool;
    await expect(introspectWorkspaceSchema(pool, 'ws_wide')).rejects.toMatchObject({
      code: 'SCHEMA_TOO_LARGE',
    });
    expect(asked.map((names) => new Set(names).size)).toEqual([10, 10]);
  });

  it('runs schema introspection on a single borrowed connection with per-db single-flight deduplication [LOGIC-004]', async () => {
    let getConnCalls = 0;
    let releasedCalls = 0;
    let maxConcurrentQueries = 0;
    let inFlightQueries = 0;

    const fakePool = {
      getConnection: async () => {
        getConnCalls += 1;
        return {
          query: async () => {
            inFlightQueries += 1;
            maxConcurrentQueries = Math.max(maxConcurrentQueries, inFlightQueries);
            await new Promise((r) => setTimeout(r, 10));
            inFlightQueries -= 1;
            return [[], []];
          },
          release: () => {
            releasedCalls += 1;
          },
        };
      },
    } as unknown as Pool;

    const [a, b, c] = await Promise.all([
      introspectWorkspaceSchema(fakePool, 'ws_singleflight1'),
      introspectWorkspaceSchema(fakePool, 'ws_singleflight1'),
      introspectWorkspaceSchema(fakePool, 'ws_singleflight1'),
    ]);

    expect(a).toBe(b);
    expect(b).toBe(c);
    expect(getConnCalls).toBe(1);
    expect(releasedCalls).toBe(1);
    expect(maxConcurrentQueries).toBe(1);
  });

  it('a table list waits 2 seconds for a free slot, then says when to come back', async () => {
    vi.useFakeTimers();
    try {
      let answer = (): void => {};
      const stuck = new Promise<void>((r) => (answer = r));
      const pool = {
        getConnection: async () => ({ query: () => stuck.then(() => [[], []]), release: () => {} }),
      } as unknown as Pool;
      const reading = [1, 2, 3].map((n) => introspectWorkspaceSchema(pool, `ws_slot${n}`));
      const late = introspectWorkspaceSchema(pool, 'ws_slot4');
      const refused = expect(late).rejects.toMatchObject({ code: 'SCHEMA_BUSY', retryAfterSec: 2 });
      await vi.advanceTimersByTimeAsync(1000);
      const patient = introspectWorkspaceSchema(pool, 'ws_slot5');
      await vi.advanceTimersByTimeAsync(1000);
      await refused;
      answer();
      expect((await patient).database).toBe('ws_slot5');
      await Promise.all(reading);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sets hardened CSP and security headers on API responses and early 404/429 responses [WEB-002, WEB-003]', async () => {
    const cfg = loadConfig(BASE_ENV);
    const ctx = await buildApp({
      config: cfg,
      adminPool: makeMockPool(true),
      enableRateLimit: false,
      staticDir,
    });

    try {
      const health = await ctx.app.inject({ method: 'GET', url: '/api/health' });
      expect(health.statusCode).toBe(200);
      expect(health.headers['content-security-policy']).toBe(
        "default-src 'none'; frame-ancestors 'none'",
      );
      expect(health.headers['x-content-type-options']).toBe('nosniff');
      expect(health.headers['referrer-policy']).toBe('no-referrer');
      expect(health.headers['cache-control']).toBe('no-store');
      expect(health.headers['permissions-policy']).toContain('camera=()');
      expect(health.headers['cross-origin-opener-policy']).toBe('same-origin');
      expect(health.headers['cross-origin-resource-policy']).toBe('same-origin');

      const api404 = await ctx.app.inject({ method: 'GET', url: '/api/unknown' });
      expect(api404.statusCode).toBe(404);
      expect(api404.headers['content-security-policy']).toBe(
        "default-src 'none'; frame-ancestors 'none'",
      );
      expect(api404.headers['x-content-type-options']).toBe('nosniff');

      const env404 = await ctx.app.inject({ method: 'GET', url: '/.env' });
      expect(env404.statusCode).toBe(404);
      expect(env404.headers['x-content-type-options']).toBe('nosniff');
      expect(env404.headers['content-security-policy']).toContain("base-uri 'none'");
      expect(env404.headers['content-security-policy']).toContain("form-action 'none'");
    } finally {
      await ctx.app.close();
    }
  });

  it('rejects cross-site state-changing requests with 403 before consuming rate-limit budget [WEB-001]', async () => {
    const cfg = loadConfig(BASE_ENV);
    const ctx = await buildApp({
      config: cfg,
      adminPool: makeMockPool(true),
      enableRateLimit: true,
      staticDir,
    });

    try {
      // 25 cross-site POSTs from evil.example must all get 403 and NOT burn the 20/h bucket
      for (let i = 0; i < 25; i += 1) {
        const res = await ctx.app.inject({
          method: 'POST',
          url: '/api/workspaces',
          remoteAddress: '198.51.100.77',
          headers: {
            host: 'sql-scratchpad.example',
            origin: 'https://evil.example',
            'sec-fetch-site': 'cross-site',
            'content-type': 'text/plain',
          },
          payload: 'x',
        });
        expect(res.statusCode).toBe(403);
        expect(JSON.parse(res.body)).toMatchObject({
          error: { code: 'CROSS_SITE_FORBIDDEN' },
        });
      }

      // Subsequent same-origin request still has its full rate-limit quota (reaches 400 unknown dataset, not 429)
      const legit = await ctx.app.inject({
        method: 'POST',
        url: '/api/workspaces',
        remoteAddress: '198.51.100.77',
        headers: {
          host: 'sql-scratchpad.example',
          origin: 'https://sql-scratchpad.example',
          'sec-fetch-site': 'same-origin',
        },
        payload: { dataset: 'nonexistent-dataset' },
      });
      expect(legit.statusCode).toBe(400);
    } finally {
      await ctx.app.close();
    }
  });

  it('caches /api/health DB probes and rate-limits /api/health and /api/datasets [API-005]', async () => {
    let dbQueries = 0;
    const countingPool = {
      query: async () => {
        dbQueries += 1;
        return [[{ 1: 1 }], []];
      },
      end: async () => {},
    } as unknown as Pool;

    const cfg = loadConfig(BASE_ENV);
    const ctx = await buildApp({
      config: cfg,
      adminPool: countingPool,
      enableRateLimit: true,
      staticDir,
    });

    try {
      for (let i = 0; i < 5; i += 1) {
        const res = await ctx.app.inject({
          method: 'GET',
          url: '/api/health',
          remoteAddress: '198.51.100.88',
        });
        expect(res.statusCode).toBe(200);
      }
      expect(dbQueries).toBe(1);

      for (let i = 0; i < 600; i += 1) {
        const res = await ctx.app.inject({
          method: 'GET',
          url: '/api/datasets',
          remoteAddress: '198.51.100.89',
        });
        expect(res.statusCode).toBe(200);
      }
      const datasets601 = await ctx.app.inject({
        method: 'GET',
        url: '/api/datasets',
        remoteAddress: '198.51.100.89',
      });
      expect(datasets601.statusCode).toBe(429);
      expect(Number(datasets601.headers['retry-after'])).toBeGreaterThan(0);
    } finally {
      await ctx.app.close();
    }
  });

  it('redacts wsId, strips query strings, truncates long URLs, and quiets loopback /api/health [LOGGING-001, LOGGING-006]', async () => {
    const chunks: string[] = [];
    const logStream = new PassThrough();
    logStream.on('data', (chunk: Buffer) => chunks.push(chunk.toString('utf8')));

    const cfg = loadConfig({ ...BASE_ENV, LOG_LEVEL: 'info' });
    const ctx = await buildApp({
      config: cfg,
      adminPool: makeMockPool(true),
      enableRateLimit: false,
      staticDir,
      logStream,
    });

    const fakeWsId = 'abcdefghijklmnopqrstuvwxyz';
    const secretQuery = 'secret_query_canary_999';
    const longTail = 'z'.repeat(300);

    try {
      // Loopback healthcheck should not emit request logs
      const healthLoopback = await ctx.app.inject({
        method: 'GET',
        url: '/api/health',
        remoteAddress: '127.0.0.1',
      });
      expect(healthLoopback.statusCode).toBe(200);
      expect(chunks.join('')).toBe('');

      // Workspace request with wsId + query string
      await ctx.app.inject({
        method: 'GET',
        url: `/api/workspaces/${fakeWsId}/schema?q=${secretQuery}`,
        remoteAddress: '203.0.113.50',
      });
      // Overlong URL path
      await ctx.app.inject({
        method: 'GET',
        url: `/api/${longTail}`,
        remoteAddress: '203.0.113.50',
      });
    } finally {
      await ctx.app.close();
    }

    const rawLogs = chunks.join('');
    expect(rawLogs).not.toContain(fakeWsId);
    expect(rawLogs).not.toContain(secretQuery);
    expect(rawLogs).not.toContain(longTail);
    expect(rawLogs).toContain('/api/workspaces/[REDACTED]/schema');
    expect(rawLogs).toContain('"wsIdHash"');
  });

  it('emits structured security audit events for denials, 403s, and 429s without leaking raw SQL [LOGGING-003]', async () => {
    const chunks: string[] = [];
    const logStream = new PassThrough();
    logStream.on('data', (chunk: Buffer) => chunks.push(chunk.toString('utf8')));

    const cfg = loadConfig({ ...BASE_ENV, LOG_LEVEL: 'warn' });
    const ctx = await buildApp({
      config: cfg,
      adminPool: makeMockPool(true),
      enableRateLimit: true,
      staticDir,
      logStream,
    });

    const sqlCanary = 'AUDIT_CANARY_NO_SQL_LEAK';
    try {
      // 1. Trigger authz.forbidden via cross-site POST
      const forbidden = await ctx.app.inject({
        method: 'POST',
        url: '/api/workspaces',
        remoteAddress: '198.51.100.91',
        headers: {
          host: 'sql-scratchpad.example',
          origin: 'https://evil.example',
          'sec-fetch-site': 'cross-site',
        },
        payload: { dataset: 'empty' },
      });
      expect(forbidden.statusCode).toBe(403);

      // 2. Trigger playground.denied via ExecEngine with a mock session
      const now = Date.now();
      const wsId = 'cccccccccccc';
      (
        ctx.workspaceManager as unknown as {
          workspaces: Map<string, Record<string, unknown>>;
        }
      ).workspaces.set(wsId, {
        wsId,
        database: 'ws_cccccccccccc',
        dbUser: 'ws_cccccccccccc',
        password: 'pw',
        dataset: 'empty',
        createdAt: now,
        lastActiveAt: now,
        expiresAt: now + 60_000,
        absoluteExpiresAt: now + 60_000,
        sessions: {
          A: {
            id: 'A',
            conn: {
              ping: async () => {},
              query: async () => [[], []],
              end: async () => {},
              destroy: () => {},
            },
            threadId: 12,
            busy: false,
            lastUsedAt: now,
          },
        },
        sessionLocks: {},
        sessionWaiters: {},
        sessionAbort: {},
        teardownActive: false,
        deleting: false,
      });

      const execRes = await ctx.execEngine.execute(wsId, {
        sql: `SHUTDOWN; -- ${sqlCanary}`,
        session: 'A',
        stopOnError: true,
      });
      expect(execRes.results[0]?.error?.code).toBe('PLAYGROUND_DENIED');
    } finally {
      await ctx.app.close();
    }

    const logs = chunks.join('');
    expect(logs).toContain('"event":"authz.forbidden"');
    expect(logs).toContain('"event":"playground.denied"');
    expect(logs).toContain('"ruleId":"shutdown"');
    expect(logs).not.toContain(sqlCanary);
  });

  it('accepts the leave request of Firefox, and "null" from nobody else [WEB-002]', async () => {
    const ctx = await buildApp({
      config: loadConfig(BASE_ENV),
      adminPool: makeMockPool(true),
      staticDir,
    });
    try {
      const close = async (site: string | undefined) => {
        const res = await ctx.app.inject({
          method: 'POST',
          url: '/api/workspaces/aaaaaaaaaaaa/close',
          headers: {
            host: 'sql-scratchpad.example',
            origin: 'null',
            ...(site ? { 'sec-fetch-site': site } : {}),
          },
        });
        return res.statusCode;
      };
      expect(await close('same-origin'), 'reaches the cookie check').toBe(404);
      for (const site of ['cross-site', 'same-site', 'none', undefined]) {
        expect(await close(site), String(site)).toBe(403);
      }
    } finally {
      await ctx.app.close();
    }
  });

  it('limits requests for pages and files, and for paths that do not exist [API-004]', async () => {
    const ctx = await buildApp({
      config: loadConfig(BASE_ENV),
      adminPool: makeMockPool(true),
      staticDir,
    });
    try {
      const get = async (url: string, remoteAddress: string) =>
        (await ctx.app.inject({ method: 'GET', url, remoteAddress })).statusCode;
      const codes: number[] = [];
      for (let i = 0; i < 6001; i += 1) codes.push(await get('/', '198.51.100.61'));
      expect(codes.slice(0, 6000).every((code) => code === 200)).toBe(true);
      expect(codes[6000]).toBe(429);
      expect(await get('/api/nothing', '198.51.100.61')).toBe(429);
      expect(await get('/', '198.51.100.62')).toBe(200);
      expect(await get('/api/nothing', '198.51.100.62')).toBe(404);
    } finally {
      await ctx.app.close();
    }
  });

  it('refuses settings that would do the opposite of what they say [INFRA-105, INFRA-106, INFRA-107]', () => {
    const maintenance = (value: string) => loadConfig({ ...BASE_ENV, MAINTENANCE: value });
    for (const on of ['1', 'true', 'yes', 'on', 'ON', '1 ']) {
      expect(maintenance(on).MAINTENANCE, on).toBe(true);
    }
    for (const off of ['', '0', 'false', 'no', 'off']) {
      expect(maintenance(off).MAINTENANCE, off).toBe(false);
    }
    expect(() => maintenance('enabled')).toThrow(/MAINTENANCE/);
    for (const name of [
      'WORKSPACE_CLOSE_GRACE_MS',
      'JANITOR_INTERVAL_MS',
      'EXEC_TIMEOUT_MS',
      'IMPORT_TIMEOUT_MS',
      'EXPORT_TIMEOUT_MS',
    ]) {
      expect(() => loadConfig({ ...BASE_ENV, [name]: '2592000000' }), name).toThrow(name);
    }
    for (const everybody of ['0.0.0.0/0', '0.0.0.0/1,128.0.0.0/1', '::/0', '::/1']) {
      expect(() => parseTrustProxy(everybody), everybody).toThrow();
    }
    expect(parseTrustProxy('10.0.0.0/8, fd00::/16')).toHaveLength(2);
  });

  it('says once when a proxy is not in TRUST_PROXY [INFRA-104]', async () => {
    const logs = async (trustProxy: string): Promise<number> => {
      const chunks: string[] = [];
      const logStream = new PassThrough();
      logStream.on('data', (chunk: Buffer) => chunks.push(chunk.toString('utf8')));
      const ctx = await buildApp({
        config: loadConfig({ ...BASE_ENV, LOG_LEVEL: 'info', TRUST_PROXY: trustProxy }),
        adminPool: makeMockPool(true),
        staticDir,
        logStream,
      });
      try {
        for (let i = 0; i < 3; i += 1) {
          await ctx.app.inject({
            method: 'GET',
            url: '/api/datasets',
            remoteAddress: '198.51.100.7',
            headers: { 'x-forwarded-for': '203.0.113.5' },
          });
        }
      } finally {
        await ctx.app.close();
      }
      return chunks.join('').split('config.proxy_not_trusted').length - 1;
    };
    expect(await logs('')).toBe(1);
    expect(await logs('198.51.100.9')).toBe(1);
    expect(await logs('198.51.100.7')).toBe(0);
  });
});
