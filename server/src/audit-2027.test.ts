import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Connection, Pool } from 'mysql2/promise';
import type { FastifyBaseLogger } from 'fastify';
import { buildApp, type AppContext } from './app.js';
import { loadConfig } from './config.js';
import { isDbRestartError } from './errors.js';
import { checkDenylistDetail, killAtDeadline, splitMariaDbStatements } from './exec-engine.js';
import { buildImportErrorHint, rewriteDefinerClauses } from './import-engine.js';
import { WorkspaceManager, type PinnedSession, type WorkspaceEntry } from './workspace-manager.js';

const split = (sql: string): string[] => splitMariaDbStatements(sql).map((s) => s.sql);

describe('audit of 2027-01-01', () => {
  describe('LOGIC-202: # comments', () => {
    it('does not run what stands behind a ; in a comment', () => {
      expect(split('SELECT 1 # ; DROP TABLE t')).toEqual(['SELECT 1']);
      expect(split("SELECT 1 # it's ; DROP TABLE t\n + 1; SELECT 2")).toEqual([
        "SELECT 1 # it's ; DROP TABLE t\n + 1",
        'SELECT 2',
      ]);
      expect(split('# ; DROP TABLE a\n/* x */ # ; DROP TABLE b')).toEqual([]);
      expect(split('SELECT 1\n# DELIMITER $\n; SELECT 2 # /*\n; SELECT 3')).toHaveLength(3);
    });

    it('leaves a # alone that is not a comment', () => {
      const text = 'SELECT \'#;\', "#;", `#;` /* #; */ -- #;\n, 1';
      expect(split(`${text}; SELECT 2`)).toEqual([text, 'SELECT 2']);
      expect(split('DELIMITER #\nSELECT 1; # SELECT 2 #')).toEqual(['SELECT 1;', 'SELECT 2']);
    });

    it('reads -- as a comment only where MariaDB does', () => {
      expect(split('SELECT 5--3; SELECT 2')).toEqual(['SELECT 5--3', 'SELECT 2']);
      expect(split('SELECT 5--3 /*\n; DROP TABLE t */')).toHaveLength(1);
      expect(split('SELECT 5--"a\n; DROP TABLE t"')).toHaveLength(1);
      expect(split('SELECT 5--- ; DROP TABLE t\n+ 1;--\n; -- x')).toEqual([
        'SELECT 5--- ; DROP TABLE t\n+ 1',
      ]);
    });

    it('needs little memory for a script of nothing but # or -', () => {
      const unit = pathToFileURL(resolve(import.meta.dirname, '../dist/exec-engine.js')).href;
      for (const text of ['-', '#\n', '#;', '-;#\n', '1--1#\n', '-- \n']) {
        const script = `const { splitMariaDbStatements, checkDenylistDetail } = await import(${JSON.stringify(unit)});
          const sql = 'SELECT 1 ' + ${JSON.stringify(text)}.repeat(${Math.floor(5_900_000 / text.length)});
          try { for (const s of splitMariaDbStatements(sql, 5000)) checkDenylistDetail(s.sql, 'ws_1'); } catch (e) { if (e.code !== 'TOO_MANY_STATEMENTS') throw e; }`;
        const args = ['--max-old-space-size=128', '--input-type=module', '-e', script];
        const run = spawnSync(process.execPath, args, { encoding: 'utf8' });
        expect(run.status, run.stderr.slice(-500)).toBe(0);
      }
    }, 60_000);

    it('removes a DEFINER only outside strings and comments', () => {
      const body = `SELECT 'DEFINER=\`a\`@\`b\` it''s \\' DEFINER=a@b', 1 -- DEFINER=a@b\n /* DEFINER=a@b */ # DEFINER=a@b`;
      for (const definer of [
        'DEFINER=`a`@`%` ',
        "definer = 'a''b'@'h' ",
        'DEFINER=CURRENT_USER() ',
      ]) {
        const { sql } = rewriteDefinerClauses(
          `CREATE ${definer}SQL SECURITY DEFINER VIEW my_definer AS ${body}`,
        );
        expect(sql).toBe(`CREATE VIEW my_definer AS ${body}`);
      }
      expect(
        rewriteDefinerClauses('/*!50013 DEFINER=`a`@`b` SQL SECURITY DEFINER */').reason,
      ).toBeNull();
      const dump =
        '/*!50003 CREATE*/ /*!50017 DEFINER=`a`@`b`*/ /*!50003 TRIGGER t BEFORE INSERT ON x FOR EACH ROW SET @a = 1 */';
      expect(rewriteDefinerClauses(dump).sql).toBe(dump.replace('/*!50017 DEFINER=`a`@`b`*/ ', ''));
    });

    it('INJECTION-302: nothing hides from the denylist behind -- and a wide space', () => {
      for (const space of ['\u00a0', '\u2003', '\ufeff', '\u2028']) {
        const sql = `SELECT 2--${space}b, GET_LOCK('x', 1) FROM (SELECT 1 AS \`${space}b\`) t`;
        expect(checkDenylistDetail(sql, 'ws_1')?.ruleId).toBe('advisory_lock');
      }
      expect(checkDenylistDetail("SELECT 1 -- GET_LOCK('x', 1)", 'ws_1')).toBeNull();
    });

    it('keeps the line numbers', () => {
      expect(splitMariaDbStatements('# a ; b\n\nSELECT 1; # c\n# d\nSELECT 2')).toEqual([
        { sql: 'SELECT 1', startLine: 3 },
        { sql: 'SELECT 2', startLine: 5 },
      ]);
    });
  });

  describe('INJECTION-301: a statement that runs past the deadline', () => {
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    it('is killed, and the next one is not', async () => {
      let kills = 0;
      const kill = async (): Promise<void> => {
        await sleep(20);
        kills += 1;
      };
      const late = killAtDeadline(Date.now() + 10, kill);
      await sleep(20);
      expect([late.fired(), kills]).toEqual([true, 0]);
      await late.stop(); // waits for the KILL on its way
      expect(kills).toBe(1);

      const early = killAtDeadline(Date.now() + 10, kill);
      await early.stop();
      await sleep(30);
      expect([early.fired(), kills]).toEqual([false, 1]);
    });

    it('is killed again if the first KILL fails', async () => {
      let kills = 0;
      const watchdog = killAtDeadline(0, async () => {
        kills += 1;
        throw new Error('no connection');
      });
      await sleep(1100);
      await watchdog.stop();
      expect(kills).toBe(2);
    });
  });

  describe('AUTHZ-201: a thread id from before a restart of the database', () => {
    it('is not used for KILL', async () => {
      const queries: string[] = [];
      const pool = { query: async (sql: string) => (queries.push(sql), [[], []]) };
      const log = { info() {}, warn() {}, error() {}, debug() {} };
      const config = loadConfig({ SQLSCRATCHPAD_ADMIN_PASSWORD: 'x', LOG_LEVEL: 'silent' });
      const wm = new WorkspaceManager(
        pool as unknown as Pool,
        config,
        [],
        log as unknown as FastifyBaseLogger,
      );
      const session = { id: 'A', conn: {} as Connection, threadId: 7 } as PinnedSession;
      const ws = { wsId: 'w', sessions: { A: session }, expiresAt: Date.now() + 60_000 };
      const all = (wm as unknown as { workspaces: Map<string, WorkspaceEntry> }).workspaces;
      all.set('w', ws as unknown as WorkspaceEntry);

      await wm.killSessionQuery('w', 'A');
      session.closed = true;
      await wm.killSessionQuery('w', 'A');
      expect(queries).toEqual(['KILL QUERY 7']);
    });
  });

  it('API-301: an error text that a visitor chose does not look like a restart', () => {
    const named = { errno: 1146, sqlState: '42S02', code: 'ER_NO_SUCH_TABLE' };
    const message = "Table 'ws_1.Server shutdown in progress' doesn't exist";
    expect(isDbRestartError({ ...named, message })).toBe(false);
    expect(isDbRestartError({ errno: 2013, sqlState: '45000', message: 'x' })).toBe(false);
    const shutdown = { errno: 1053, code: 'ER_SERVER_SHUTDOWN', message: 'x' };
    expect(isDbRestartError({ ...shutdown, sqlState: '45000' })).toBe(false);
    const text = 'Server shutdown in progress';
    expect(isDbRestartError({ errno: 1644, sqlState: '08S01', message: text })).toBe(false);
    expect(isDbRestartError({ errno: 1053, sqlState: '08S01', message: 'x' })).toBe(true);
    expect(isDbRestartError({ message: 'Server shutdown in progress' })).toBe(true);
    expect(isDbRestartError({ code: 'PROTOCOL_CONNECTION_LOST', message: 'x' })).toBe(true);
  });

  it('INFRA-301: an import says what to do about the memory limit', () => {
    expect(buildImportErrorHint(1290, 'empty', false)).toContain('shorter');
  });

  describe('WEB-205: answers outside the routes', () => {
    let ctx: AppContext;
    beforeAll(async () => {
      const config = loadConfig({ SQLSCRATCHPAD_ADMIN_PASSWORD: 'x', LOG_LEVEL: 'silent' });
      const adminPool = { query: async () => [[], []], end: async () => {} } as unknown as Pool;
      ctx = await buildApp({ config, adminPool, enableRateLimit: false });
    });
    afterAll(() => ctx.app.close());

    it('have all security headers and are not cached', async () => {
      for (const url of ['/%zz', '/api/%zz']) {
        const res = await ctx.app.inject({ url });
        expect(res.statusCode, url).toBe(400);
        expect(res.json(), url).toEqual({
          error: { code: 'BAD_REQUEST', message: 'Malformed URL path' },
        });
        expect(res.headers['content-security-policy'], url).toBeTruthy();
        expect(res.headers['x-content-type-options'], url).toBe('nosniff');
        expect(res.headers['cache-control'], url).toBe('no-store');
      }
      for (const url of ['/assets/missing-123.js', '/.git/config']) {
        const res = await ctx.app.inject({ url });
        expect([res.statusCode, res.headers['cache-control']], url).toEqual([404, 'no-store']);
      }
    });
  });
});
