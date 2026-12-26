import { describe, expect, it, vi } from 'vitest';
import {
  ApiHttpError,
  MariaDbAdapter,
  WorkspaceExpiredError,
  parseRetryAfterSeconds,
} from './mariadb';

function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...extraHeaders },
  });
}

describe('MariaDbAdapter', () => {
  it('opens workspace, executes SQL, imports SQL, fetches schema, resets, kills, and closes', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/api/workspaces' && method === 'POST') {
        return jsonResponse(201, {
          wsId: 'wsid12345678',
          database: 'ws_abcdef123456',
          expiresAt: '2026-11-20T00:00:00.000Z',
        });
      }
      if (url === '/api/workspaces/wsid12345678/exec' && method === 'POST') {
        return jsonResponse(200, {
          results: [
            { index: 0, sql: 'SELECT 1', startLine: 1, kind: 'rows', rows: [[1]], durationMs: 1 },
          ],
          txOpen: false,
        });
      }
      if (url === '/api/workspaces/wsid12345678/import' && method === 'POST') {
        return jsonResponse(200, {
          ok: true,
          mode: 'fresh',
          totalStatements: 2,
          statementsRun: 2,
          statementsOk: 2,
          skippedCount: 0,
          skipped: [],
          rewrittenCount: 0,
          rewritten: [],
          warningsCount: 0,
          durationMs: 12.5,
          tablesCreated: ['notes'],
        });
      }
      if (url === '/api/workspaces/wsid12345678/schema' && method === 'GET') {
        return jsonResponse(200, {
          database: 'ws_abcdef123456',
          engine: 'mariadb',
          tables: [],
          views: [],
        });
      }
      if (url === '/api/workspaces/wsid12345678/reset' && method === 'POST') {
        return jsonResponse(200, { database: 'ws_abcdef123456' });
      }
      if (url === '/api/workspaces/wsid12345678/sessions/A/kill' && method === 'POST') {
        return jsonResponse(200, { ok: true });
      }
      if (url === '/api/workspaces/wsid12345678' && method === 'DELETE') {
        return jsonResponse(200, { ok: true });
      }
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'Not found' } });
    });

    const adapter = new MariaDbAdapter({ fetchImpl: fetchMock as unknown as typeof fetch });
    await adapter.open('sample-library');
    expect(adapter.getWorkspaceId()).toBe('wsid12345678');

    const execRes = await adapter.exec({ sql: 'SELECT 1;', session: 'A', stopOnError: true });
    expect(execRes.results).toHaveLength(1);

    const impRes = await adapter.importSql({ sql: 'CREATE TABLE notes (id INT);', mode: 'fresh' });
    expect(impRes.ok).toBe(true);
    expect(impRes.tablesCreated).toEqual(['notes']);

    const tree = await adapter.schema();
    expect(tree.database).toBe('ws_abcdef123456');

    await adapter.reset('empty');
    await adapter.kill('A');
    await adapter.close();
    expect(adapter.getWorkspaceId()).toBeNull();
  });

  it('throws WorkspaceExpiredError on 404 and ApiHttpError on 409', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(404, { error: { code: 'WORKSPACE_NOT_FOUND', message: 'Expired' } }),
      )
      .mockResolvedValueOnce(
        jsonResponse(409, { error: { code: 'SESSION_BUSY', message: 'Busy' } }),
      );

    const adapter = new MariaDbAdapter({
      fetchImpl: fetchMock as unknown as typeof fetch,
      initialWsId: 'stalews12345',
    });

    await expect(adapter.schema()).rejects.toBeInstanceOf(WorkspaceExpiredError);
    await expect(
      adapter.exec({ sql: 'SELECT 1;', session: 'A', stopOnError: true }),
    ).rejects.toBeInstanceOf(ApiHttpError);
  });

  it('asks again for a table list when the server is busy, at most 3 times', async () => {
    vi.useFakeTimers();
    try {
      const busy = () =>
        jsonResponse(
          503,
          { error: { code: 'SCHEMA_BUSY', message: 'Busy' } },
          { 'retry-after': '2' },
        );
      const fetchImpl = vi.fn(async () => busy());
      const adapter = new MariaDbAdapter({
        fetchImpl: fetchImpl as unknown as typeof fetch,
        initialWsId: 'busyws12345',
      });
      const refused = expect(adapter.schema()).rejects.toBeInstanceOf(ApiHttpError);
      await vi.advanceTimersByTimeAsync(1999);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60_000);
      await refused;
      expect(fetchImpl).toHaveBeenCalledTimes(4);

      fetchImpl.mockImplementationOnce(async () => busy());
      fetchImpl.mockImplementationOnce(async () => jsonResponse(200, { database: 'ws_x' }));
      const tree = adapter.schema();
      await vi.advanceTimersByTimeAsync(2000);
      expect((await tree).database).toBe('ws_x');
    } finally {
      vi.useRealTimers();
    }
  });

  it('parses Retry-After header onto ApiHttpError for 429 and 503 responses', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(
          429,
          {
            error: {
              code: 'PER_IP_WORKSPACE_LIMIT',
              message: 'You have reached the maximum of 6 active workspaces per IP.',
            },
          },
          { 'retry-after': '7200' },
        ),
      )
      .mockResolvedValueOnce(
        jsonResponse(
          503,
          {
            error: {
              code: 'WORKSPACE_LIMIT_REACHED',
              message: 'SQL Scratchpad is busy, try again in a few minutes',
            },
          },
          { 'retry-after': '180' },
        ),
      );

    const adapter = new MariaDbAdapter({ fetchImpl: fetchMock as unknown as typeof fetch });
    await expect(adapter.open('empty')).rejects.toMatchObject({
      status: 429,
      code: 'PER_IP_WORKSPACE_LIMIT',
      retryAfterSec: 7200,
    });
    await expect(adapter.open('empty')).rejects.toMatchObject({
      status: 503,
      code: 'WORKSPACE_LIMIT_REACHED',
      retryAfterSec: 180,
    });
    expect(parseRetryAfterSeconds('120')).toBe(120);
    expect(parseRetryAfterSeconds('invalid')).toBeUndefined();
  });

  it('the leave beacon carries the page id of the requests, and the workspace stays known', async () => {
    const beaconSpy = vi.fn().mockReturnValue(true);
    vi.stubGlobal('navigator', { sendBeacon: beaconSpy });
    const fetchImpl = vi.fn(
      async (_url: RequestInfo | URL, _init?: RequestInit) =>
        new Response(JSON.stringify({ status: 'ok' }), { status: 200 }),
    );
    try {
      const adapter = new MariaDbAdapter({
        initialWsId: 'wsbeacon1234',
        initialDatabase: 'ws_123456abcdef',
        fetchImpl,
      });
      await adapter.fetchHealth();
      const pageId = new Headers(fetchImpl.mock.calls[0]![1]!.headers).get('x-page-id');
      expect(pageId).toMatch(/^[0-9a-f]{32}$/);

      adapter.leaveWithBeacon();
      expect(beaconSpy).toHaveBeenCalledWith('/api/workspaces/wsbeacon1234/close', pageId);
      // A reload is a leave too, so the page that comes back needs the id.
      expect(adapter.getWorkspaceId()).toBe('wsbeacon1234');

      // Without a workspace there is nothing to leave.
      new MariaDbAdapter({ fetchImpl }).leaveWithBeacon();
      expect(beaconSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('exportSql returns only a file that is complete, and says why otherwise', async () => {
    const answer = (text: string) =>
      new MariaDbAdapter({
        initialWsId: 'wsexport1234',
        fetchImpl: vi.fn(async () => new Response(text, { status: 200 })),
      }).exportSql();
    const whole = 'INSERT INTO t VALUES (1);\n-- Export complete\n';
    expect((await answer(whole)).size).toBe(whole.length);
    await expect(
      answer('INSERT INTO t VALUES (1);\n-- Export failed: it took longer than 75 seconds\n'),
    ).rejects.toThrow('it took longer than 75 seconds. Nothing was saved.');
    for (const half of [
      '',
      'INSERT INTO t VAL',
      '-- Export complete\nINSERT INTO t',
      whole + 'x',
    ]) {
      await expect(answer(half), half).rejects.toThrow('Nothing was saved');
    }
  });
});
