import { describe, expect, it, vi } from 'vitest';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  BODY_LIMIT_BYTES,
  DB_RESTARTING_MESSAGE,
  DB_RESTARTING_MID_STMT_MESSAGE,
  MAX_CONCURRENT_EXECS_PER_IP,
  MAX_CONCURRENT_IMPORTS_PER_IP,
  ROUTE_RATE_LIMITS,
  dbRestartingError,
  fastifyErrorHandler,
  loadConfig,
} from './index.js';

function runHandler(err: Error) {
  let statusCode = 200;
  let body: unknown = null;
  const headers: Record<string, string> = {};
  const reply = {
    code(code: number) {
      statusCode = code;
      return this;
    },
    header(k: string, v: string) {
      headers[k.toLowerCase()] = v;
      return this;
    },
    send(payload: unknown) {
      body = payload;
      return this;
    },
  } as unknown as FastifyReply;
  const req = {
    url: '/api/workspaces/abc/exec',
    log: { warn: vi.fn(), error: vi.fn() },
  } as unknown as FastifyRequest;
  fastifyErrorHandler(err, req, reply);
  return { statusCode, headers, body: body as { error?: { code?: string; message?: string } } };
}

describe('WP2 limits and DB restart error mapping', () => {
  it('sets exact class-sized per-IP limits and leaves every server-protection limit untouched', () => {
    const cfg = loadConfig({
      SQLSCRATCHPAD_ADMIN_PASSWORD: 'unit-test-password',
      LOG_LEVEL: 'silent',
    });

    // Raised per-IP limits (WP2 table)
    expect(cfg.MAX_WORKSPACES_PER_IP).toBe(40);
    expect(cfg.IMPORT_BYTE_BUDGET_PER_HOUR).toBe(150 * 1024 * 1024);
    expect(ROUTE_RATE_LIMITS).toEqual({
      createWorkspace: { max: 200, timeWindow: '1 hour' },
      resetWorkspace: { max: 200, timeWindow: '1 hour' },
      exec: { max: 600, timeWindow: '1 minute' },
      schema: { max: 1200, timeWindow: '1 minute' },
      import: { max: 200, timeWindow: '1 hour' },
      export: { max: 200, timeWindow: '1 hour' },
      health: { max: 600, timeWindow: '1 minute' },
      datasets: { max: 600, timeWindow: '1 minute' },
      kill: { max: 600, timeWindow: '1 minute' },
      close: { max: 600, timeWindow: '1 minute' },
      deleteWorkspace: { max: 600, timeWindow: '1 minute' },
      pages: { max: 6000, timeWindow: '1 minute' },
    });

    // Non-raised protection limits
    expect(MAX_CONCURRENT_EXECS_PER_IP).toBe(4);
    expect(MAX_CONCURRENT_IMPORTS_PER_IP).toBe(1);
    expect(BODY_LIMIT_BYTES).toBe(256 * 1024);
    expect(cfg.MAX_WORKSPACES).toBe(50);
    expect(cfg.MAX_WORKSPACE_BYTES).toBe(50 * 1024 * 1024);
    expect(cfg.MAX_TOTAL_WORKSPACE_BYTES).toBe(1024 * 1024 * 1024);
    expect(cfg.ROW_CAP).toBe(1000);
    expect(cfg.RESPONSE_CAP_BYTES).toBe(5 * 1024 * 1024);
    expect(cfg.EXEC_TIMEOUT_MS).toBe(30 * 1000);
    expect(cfg.IMPORT_TIMEOUT_MS).toBe(75 * 1000);
    expect(cfg.WORKSPACE_TTL_MS).toBe(2 * 60 * 60 * 1000);
    expect(cfg.WORKSPACE_CLOSE_GRACE_MS).toBe(2 * 60 * 1000);
  });

  it('maps database connection refused / lost / shutdown errors to 503 DB_RESTARTING with Retry-After: 3', () => {
    const cases: Error[] = [
      Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:3306'), { code: 'ECONNREFUSED' }),
      Object.assign(new Error('Connection lost: The server closed the connection.'), {
        code: 'PROTOCOL_CONNECTION_LOST',
      }),
      Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
      Object.assign(new Error('Server shutdown in progress'), {
        code: 'ER_SERVER_SHUTDOWN',
        errno: 1053,
      }),
      new AggregateError(
        [Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:3306'), { code: 'ECONNREFUSED' })],
        'AggregateError',
      ),
    ];

    for (const err of cases) {
      const res = runHandler(err);
      expect(res.statusCode, err.message).toBe(503);
      expect(res.headers['retry-after'], err.message).toBe('3');
      expect(res.body.error?.code, err.message).toBe('DB_RESTARTING');
      expect(res.body.error?.message, err.message).toBe(DB_RESTARTING_MESSAGE);
    }

    // Mid-statement restart error includes the unknown-outcome warning
    const mid = runHandler(dbRestartingError(true));
    expect(mid.statusCode).toBe(503);
    expect(mid.headers['retry-after']).toBe('3');
    expect(mid.body.error?.code).toBe('DB_RESTARTING');
    expect(mid.body.error?.message).toBe(DB_RESTARTING_MID_STMT_MESSAGE);
    expect(mid.body.error?.message).toContain(
      'It is not known whether the last statement was carried out.',
    );

    // KILL QUERY (1317) and unrelated internal errors must NOT become DB_RESTARTING
    const killErr = Object.assign(new Error('Query execution was interrupted'), {
      code: 'ER_QUERY_INTERRUPTED',
      errno: 1317,
    });
    expect(runHandler(killErr).statusCode).toBe(500);
    const generic = runHandler(new Error('something else broke'));
    expect(generic.statusCode).toBe(500);
    expect(generic.body.error?.code).toBe('INTERNAL_ERROR');
  });
});
