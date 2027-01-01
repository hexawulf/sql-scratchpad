import { randomBytes } from 'node:crypto';
import mysql, {
  type Connection,
  type Pool,
  type PoolConnection,
  type RowDataPacket,
} from 'mysql2/promise';
import type { FastifyBaseLogger } from 'fastify';
import type { DatasetMeta, SessionId } from '@sql-scratchpad/shared';
import type { AppConfig } from './config.js';
import { VISITOR_CONNECTION } from './db.js';
import { ApiError } from './errors.js';
import { IpHasher } from './logger.js';

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

export function randomBase32Id(byteLength = 16): string {
  const bytes = randomBytes(byteLength);
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

export function randomWorkspaceDbName(): string {
  return `ws_${randomBytes(6).toString('hex')}`;
}

export function templateDbName(datasetId: string): string {
  return `tpl_${datasetId.replace(/-/g, '_')}`;
}

export function escapeIdent(ident: string): string {
  return `\`${ident.replace(/`/g, '``')}\``;
}

export function escapeGrantDbIdent(dbName: string): string {
  // In MariaDB GRANT ON db.*, '_' and '%' are wildcards unless escaped.
  const escaped = dbName.replace(/\\/g, '\\\\').replace(/_/g, '\\_').replace(/%/g, '\\%');
  return escapeIdent(escaped);
}

export function topoSortTables(
  tables: string[],
  fkEdges: Array<{ table: string; refTable: string }>,
): string[] {
  const tableSet = new Set(tables);
  const deps = new Map<string, Set<string>>();
  for (const t of tables) {
    deps.set(t, new Set());
  }
  for (const edge of fkEdges) {
    if (edge.table === edge.refTable) continue;
    if (!tableSet.has(edge.table) || !tableSet.has(edge.refTable)) continue;
    deps.get(edge.table)!.add(edge.refTable);
  }

  const ordered: string[] = [];
  const remaining = new Set(tables);

  while (remaining.size > 0) {
    const ready: string[] = [];
    for (const t of remaining) {
      const d = deps.get(t)!;
      let allSatisfied = true;
      for (const parent of d) {
        if (remaining.has(parent)) {
          allSatisfied = false;
          break;
        }
      }
      if (allSatisfied) ready.push(t);
    }

    if (ready.length === 0) {
      // Break FK cycle deterministically
      const next = [...remaining].sort()[0]!;
      ordered.push(next);
      remaining.delete(next);
    } else {
      ready.sort();
      for (const t of ready) {
        ordered.push(t);
        remaining.delete(t);
      }
    }
  }

  return ordered;
}

/** The client makes a random page id per page load: 32 hex digits. */
const PAGE_ID_RE = /^[0-9a-f]{32}$/;
const MAX_OPEN_PAGES = 64;

export interface PinnedSession {
  id: SessionId;
  conn: Connection;
  threadId: number;
  busy: boolean;
  lastUsedAt: number;
  /** Whether a transaction was open after the last batch, so a reloaded page can show it. */
  txOpen: boolean;
  /** The switches of the Session panel are set once, before the first batch of a visitor. */
  settingsApplied: boolean;
  /** The connection ended. After a restart of the database, its thread id can belong to anybody. */
  closed?: boolean;
  /** It took the place of a connection that the visitor did not end by a reset. */
  replaced: boolean;
}

export interface WorkspaceEntry {
  wsId: string;
  database: string;
  dbUser: string;
  password: string;
  dataset: string;
  createdAt: number;
  lastActiveAt: number;
  expiresAt: number;
  absoluteExpiresAt: number;
  ownerIpHash?: string;
  /** Page loads that use this workspace, least recently seen first. */
  openPages: Set<string>;
  /** There were more pages than fit into openPages, so nobody can tell when the last one leaves. */
  pagesUncounted?: boolean;
  /** Set while no page is open: when the last one left (performance.now()). Any request clears it. */
  leftAt: number | null;
  graceTimer: NodeJS.Timeout | null;
  /** The running export, if any. cancel() resolves when its connection is closed. */
  activeExport: { cancel: () => Promise<void> } | null;
  /** Counts resets: what was read from the database before one is out of date. */
  resets: number;
  hadSession: Partial<Record<SessionId, boolean>>;
  sessions: Partial<Record<SessionId, PinnedSession>>;
  sessionLocks: Partial<Record<SessionId, boolean>>;
  sessionWaiters: Partial<Record<SessionId, Array<() => void>>>;
  sessionAbort: Partial<Record<SessionId, boolean>>;
  teardownActive: boolean;
  deleting: boolean;
}

const DEFAULT_TEARDOWN_TIMEOUT_MS = 10_000;

interface TableNameRow extends RowDataPacket {
  TABLE_NAME: string;
}

interface FkEdgeRow extends RowDataPacket {
  TABLE_NAME: string;
  REFERENCED_TABLE_NAME: string;
}

interface ViewNameRow extends RowDataPacket {
  TABLE_NAME: string;
}

interface TriggerNameRow extends RowDataPacket {
  TRIGGER_NAME: string;
}

interface SchemaNameRow extends RowDataPacket {
  SCHEMA_NAME: string;
}

interface UserHostRow extends RowDataPacket {
  User: string;
  Host: string;
}

interface SchemaSizeRow extends RowDataPacket {
  table_schema: string;
  bytes: string | number;
}

export class WorkspaceManager {
  private readonly workspaces = new Map<string, WorkspaceEntry>();
  private readonly pendingByOwner = new Map<string, number>();
  private readonly inFlightDatabases = new Set<string>();
  private pendingTotal = 0;
  private readonly datasetMap: Map<string, DatasetMeta>;
  private janitorTimer: NodeJS.Timeout | null = null;

  private readonly ipHasher: IpHasher;

  constructor(
    private readonly adminPool: Pool,
    private readonly config: AppConfig,
    datasets: DatasetMeta[],
    private readonly logger: FastifyBaseLogger,
    ipHasher: IpHasher = new IpHasher(),
  ) {
    this.datasetMap = new Map(datasets.map((d) => [d.id, d]));
    this.ipHasher = ipHasher;
  }

  private logWsId(wsId: string): string {
    return this.ipHasher.tokenHash(wsId);
  }

  getWorkspaceCount(): number {
    return this.workspaces.size;
  }

  getWorkspace(wsId: string): WorkspaceEntry {
    const ws = this.workspaces.get(wsId);
    if (!ws || ws.deleting) {
      throw new ApiError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found or expired');
    }
    const now = Date.now();
    if (now >= ws.expiresAt || now >= ws.absoluteExpiresAt) {
      if (!this.isWorkspaceBusy(ws)) {
        void this.deleteWorkspace(wsId).catch(() => {});
      }
      throw new ApiError(404, 'WORKSPACE_EXPIRED', 'Workspace expired');
    }
    return ws;
  }

  isSessionBusy(ws: WorkspaceEntry, sid: SessionId): boolean {
    return Boolean(ws.sessionLocks[sid] || ws.sessions[sid]?.busy);
  }

  isWorkspaceBusy(ws: WorkspaceEntry): boolean {
    return Boolean(
      ws.teardownActive ||
      ws.deleting ||
      ws.activeExport ||
      this.isSessionBusy(ws, 'A') ||
      this.isSessionBusy(ws, 'B'),
    );
  }

  isSessionAbortRequested(ws: WorkspaceEntry, sid: SessionId): boolean {
    return Boolean(ws.sessionAbort[sid] || ws.deleting);
  }

  /** Extend the idle lifetime. Work that ends after the last page has left does not count. */
  touchWorkspace(ws: WorkspaceEntry): void {
    if (ws.leftAt !== null) return;
    const now = Date.now();
    ws.lastActiveAt = now;
    ws.expiresAt = Math.min(now + this.config.WORKSPACE_TTL_MS, ws.absoluteExpiresAt);
  }

  /** A page made a request: it is open, so the workspace has its normal lifetime (again). */
  pageSeen(wsId: string, pageId: unknown): void {
    const ws = this.workspaces.get(wsId);
    if (!ws || ws.deleting || Date.now() >= ws.expiresAt) return;
    if (typeof pageId === 'string' && PAGE_ID_RE.test(pageId)) {
      ws.openPages.delete(pageId);
      ws.openPages.add(pageId);
      if (ws.openPages.size > MAX_OPEN_PAGES) {
        ws.openPages.delete(ws.openPages.values().next().value!);
        ws.pagesUncounted = true;
      }
    }
    this.clearGrace(ws);
    this.touchWorkspace(ws);
  }

  /**
   * A page was closed or reloaded; the server cannot tell which. Only when no page is left
   * does the lifetime shrink to the grace time. Returns the number of pages still open.
   */
  pageLeft(wsId: string, pageId: unknown): number {
    const ws = this.getWorkspace(wsId);
    if (typeof pageId === 'string') ws.openPages.delete(pageId);
    if (ws.openPages.size === 0 && !ws.pagesUncounted && ws.leftAt === null) {
      const now = Date.now();
      const graceMs = this.config.WORKSPACE_CLOSE_GRACE_MS;
      ws.leftAt = performance.now();
      ws.expiresAt = Math.min(ws.expiresAt, now + graceMs);
      ws.graceTimer = setTimeout(() => {
        if (ws.leftAt === null || this.isWorkspaceBusy(ws)) return; // busy: left to the janitor
        this.deleteWorkspace(wsId).catch((err: unknown) => {
          this.logger.warn(
            { err, wsIdHash: this.logWsId(wsId) },
            'Failed to drop a left workspace',
          );
        });
      }, graceMs);
      ws.graceTimer.unref();
    }
    return ws.openPages.size;
  }

  private clearGrace(ws: WorkspaceEntry): void {
    if (ws.graceTimer) clearTimeout(ws.graceTimer);
    ws.graceTimer = null;
    ws.leftAt = null;
  }

  /** The workspace whose last page left first, or undefined if every one is in use. */
  private oldestInGrace(ownerIpHash?: string): WorkspaceEntry | undefined {
    let oldest: WorkspaceEntry | undefined;
    for (const ws of this.workspaces.values()) {
      if (ws.leftAt === null || ws.deleting || this.isWorkspaceBusy(ws)) continue;
      if (ownerIpHash !== undefined && ws.ownerIpHash !== ownerIpHash) continue;
      if (!oldest || ws.leftAt < oldest.leftAt!) oldest = ws;
    }
    return oldest;
  }

  private assertValidDataset(datasetId: string): DatasetMeta {
    const ds = this.datasetMap.get(datasetId);
    if (!ds) {
      throw new ApiError(400, 'UNKNOWN_DATASET', `Unknown dataset: ${datasetId}`);
    }
    if (!ds.engines.includes('mariadb')) {
      throw new ApiError(
        400,
        'UNSUPPORTED_ENGINE',
        `Dataset ${datasetId} is not available on MariaDB`,
      );
    }
    return ds;
  }

  /** Why no further workspace fits right now, or null if one does. */
  private capacityRefusal(
    ownerIpHash?: string,
  ): { scope: 'owner' | 'server'; error: ApiError } | null {
    if (ownerIpHash) {
      const now = Date.now();
      let ownedCount = this.pendingByOwner.get(ownerIpHash) ?? 0;
      let earliestExpiresAt = now + this.config.WORKSPACE_TTL_MS;
      for (const existing of this.workspaces.values()) {
        if (existing.ownerIpHash === ownerIpHash) {
          ownedCount += 1;
          earliestExpiresAt = Math.min(earliestExpiresAt, existing.expiresAt);
        }
      }
      if (ownedCount >= this.config.MAX_WORKSPACES_PER_IP) {
        const error = new ApiError(
          429,
          'PER_IP_WORKSPACE_LIMIT',
          `${this.config.MAX_WORKSPACES_PER_IP} people on your network are already using SQL Scratchpad. A place becomes free about 2 minutes after someone closes the page.`,
          Math.max(1, Math.ceil((earliestExpiresAt - now) / 1000)),
        );
        return { scope: 'owner', error };
      }
    }
    if (this.workspaces.size + this.pendingTotal >= this.config.MAX_WORKSPACES) {
      const error = new ApiError(
        503,
        'WORKSPACE_LIMIT_REACHED',
        'SQL Scratchpad is busy, try again in a few minutes',
      );
      return { scope: 'server', error };
    }
    return null;
  }

  async createWorkspace(
    datasetId: string,
    ownerIpHash?: string,
    bypassPerIpLimit = false,
  ): Promise<{
    wsId: string;
    database: string;
    expiresAt: string;
  }> {
    this.assertValidDataset(datasetId);

    const now = Date.now();

    // Evict any already-expired workspaces lazily before checking caps (skip busy ones)
    for (const [expiredId, existing] of [...this.workspaces.entries()]) {
      if (now >= existing.expiresAt || now >= existing.absoluteExpiresAt) {
        if (this.isWorkspaceBusy(existing)) continue;
        await this.deleteWorkspace(expiredId).catch(() => {});
      }
    }

    // Workspaces nobody has open any more make room before a visitor is refused.
    const owner = bypassPerIpLimit ? undefined : ownerIpHash;
    for (;;) {
      const refusal = this.capacityRefusal(owner);
      if (!refusal) break;
      const victim = this.oldestInGrace(refusal.scope === 'owner' ? owner : undefined);
      if (!victim) throw refusal.error;
      await this.deleteWorkspace(victim.wsId).catch(() => {
        // It could not be dropped now: take it out of the choice, so this loop ends.
        this.clearGrace(victim);
      });
    }

    // Reserve capacity synchronously before any async DB round-trips to prevent TOCTOU races
    this.pendingTotal += 1;
    if (ownerIpHash) {
      this.pendingByOwner.set(ownerIpHash, (this.pendingByOwner.get(ownerIpHash) ?? 0) + 1);
    }

    try {
      const totalBytes = await this.getTotalWorkspaceBytes();
      if (totalBytes >= this.config.MAX_TOTAL_WORKSPACE_BYTES) {
        throw new ApiError(
          503,
          'STORAGE_BUDGET_EXCEEDED',
          'Workspace storage is full right now. Existing workspaces keep working; try again in a few minutes.',
        );
      }

      const wsId = randomBase32Id(16);
      const database = randomWorkspaceDbName();
      const dbUser = database;
      const password = randomBytes(32).toString('base64url');
      this.inFlightDatabases.add(database);

      try {
        await this.provisionDbAndUser(database, dbUser, password);
        if (datasetId !== 'empty') {
          await this.cloneTemplate(templateDbName(datasetId), database, dbUser, password);
        }
      } catch (err) {
        await this.dropDbAndUser(database, dbUser).catch((cleanupErr) => {
          this.logger.warn({ err: cleanupErr, database }, 'Failed to clean up partial workspace');
        });
        throw err;
      } finally {
        this.inFlightDatabases.delete(database);
      }

      const createdAt = Date.now();
      const absoluteExpiresAt = createdAt + this.config.WORKSPACE_MAX_TTL_MS;
      const entry: WorkspaceEntry = {
        wsId,
        database,
        dbUser,
        password,
        dataset: datasetId,
        createdAt,
        lastActiveAt: createdAt,
        expiresAt: Math.min(createdAt + this.config.WORKSPACE_TTL_MS, absoluteExpiresAt),
        absoluteExpiresAt,
        ownerIpHash,
        openPages: new Set(),
        leftAt: null,
        graceTimer: null,
        activeExport: null,
        resets: 0,
        hadSession: {},
        sessions: {},
        sessionLocks: {},
        sessionWaiters: {},
        sessionAbort: {},
        teardownActive: false,
        deleting: false,
      };
      this.workspaces.set(wsId, entry);

      return {
        wsId,
        database,
        expiresAt: new Date(entry.expiresAt).toISOString(),
      };
    } finally {
      this.pendingTotal = Math.max(0, this.pendingTotal - 1);
      if (ownerIpHash) {
        const cur = this.pendingByOwner.get(ownerIpHash) ?? 1;
        if (cur <= 1) {
          this.pendingByOwner.delete(ownerIpHash);
        } else {
          this.pendingByOwner.set(ownerIpHash, cur - 1);
        }
      }
    }
  }

  private notifySessionWaiters(ws: WorkspaceEntry, sid: SessionId): void {
    const waiters = ws.sessionWaiters[sid];
    if (!waiters || waiters.length === 0) return;
    ws.sessionWaiters[sid] = [];
    for (const resolve of waiters) {
      resolve();
    }
  }

  private waitForAnySessionRelease(
    ws: WorkspaceEntry,
    pending: SessionId[],
    maxWaitMs: number,
  ): Promise<void> {
    return new Promise<void>((resolve) => {
      let settled = false;
      const cleanups: Array<() => void> = [];
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        for (const fn of cleanups) fn();
        resolve();
      };
      const timer = setTimeout(done, Math.max(1, maxWaitMs));
      for (const sid of pending) {
        const list = (ws.sessionWaiters[sid] ??= []);
        list.push(done);
        cleanups.push(() => {
          const arr = ws.sessionWaiters[sid];
          if (!arr) return;
          const idx = arr.indexOf(done);
          if (idx !== -1) arr.splice(idx, 1);
        });
      }
    });
  }

  private async killSessionThread(ws: WorkspaceEntry, sid: SessionId): Promise<void> {
    const session = ws.sessions[sid];
    if (!session || session.closed) return;
    try {
      await this.adminPool.query(`KILL QUERY ${Math.trunc(session.threadId)}`);
    } catch (err) {
      const mysqlErr = err as { errno?: number };
      // ER_NO_SUCH_THREAD (1094) means query/connection already ended
      if (mysqlErr.errno !== 1094) {
        throw err;
      }
    }
  }

  private async acquireAllSessionLocksForTeardown(
    ws: WorkspaceEntry,
    timeoutMs = DEFAULT_TEARDOWN_TIMEOUT_MS,
  ): Promise<SessionId[]> {
    const acquired: SessionId[] = [];
    const deadline = Date.now() + timeoutMs;
    ws.sessionAbort.A = true;
    ws.sessionAbort.B = true;

    try {
      while (acquired.length < 2) {
        for (const sid of ['A', 'B'] as const) {
          if (acquired.includes(sid)) continue;
          if (!ws.sessionLocks[sid] && !ws.sessions[sid]?.busy) {
            ws.sessionLocks[sid] = true;
            acquired.push(sid);
          }
        }
        if (acquired.length === 2) {
          return acquired;
        }

        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new ApiError(
            503,
            'SESSION_TEARDOWN_TIMEOUT',
            'Timed out waiting for active session queries to stop',
          );
        }

        const pending = (['A', 'B'] as const).filter((sid) => !acquired.includes(sid));
        await Promise.all(
          pending.map((sid) =>
            this.killSessionThread(ws, sid).catch((err) => {
              this.logger.warn(
                { err, wsIdHash: this.logWsId(ws.wsId), session: sid },
                'KILL QUERY during teardown failed',
              );
            }),
          ),
        );

        // Re-check immediately after KILL QUERY in case release already happened during await
        let needWait = false;
        for (const sid of pending) {
          if (!ws.sessionLocks[sid] && !ws.sessions[sid]?.busy) {
            ws.sessionLocks[sid] = true;
            acquired.push(sid);
          } else {
            needWait = true;
          }
        }
        if (!needWait || acquired.length === 2) {
          continue;
        }

        const stillPending = (['A', 'B'] as const).filter((sid) => !acquired.includes(sid));
        const waitSlice = Math.min(Math.max(1, deadline - Date.now()), 200);
        await this.waitForAnySessionRelease(ws, stillPending, waitSlice);
      }
      return acquired;
    } catch (err) {
      ws.sessionAbort.A = false;
      ws.sessionAbort.B = false;
      for (const sid of acquired) {
        this.releaseSession(ws, sid);
      }
      throw err;
    }
  }

  async resetWorkspace(
    wsId: string,
    datasetId: string,
    timeoutMs = DEFAULT_TEARDOWN_TIMEOUT_MS,
  ): Promise<{ database: string }> {
    this.assertValidDataset(datasetId);
    const ws = this.getWorkspace(wsId);
    if (ws.teardownActive || ws.deleting) {
      throw new ApiError(
        409,
        'WORKSPACE_BUSY',
        'Workspace is currently resetting or being deleted',
      );
    }

    ws.teardownActive = true;
    let acquired: SessionId[] = [];
    let dropped = false;
    try {
      acquired = await this.acquireAllSessionLocksForTeardown(ws, timeoutMs);
      await this.closeAllSessions(ws);
      await this.dropDbAndUser(ws.database, ws.dbUser);
      dropped = true;

      const newPassword = randomBytes(32).toString('base64url');
      await this.provisionDbAndUser(ws.database, ws.dbUser, newPassword);
      if (datasetId !== 'empty') {
        await this.cloneTemplate(templateDbName(datasetId), ws.database, ws.dbUser, newPassword);
      }

      // Mutate in-memory credentials/dataset only after provisioning succeeds [LOGIC-007]
      ws.password = newPassword;
      ws.dataset = datasetId;
      ws.resets += 1;
      this.touchWorkspace(ws);
      return { database: ws.database };
    } catch (err) {
      if (dropped) {
        // Workspace was already dropped and re-provisioning failed: evict or mark for janitor retry
        ws.deleting = true;
        try {
          await this.dropDbAndUser(ws.database, ws.dbUser);
          this.workspaces.delete(wsId);
        } catch (cleanupErr) {
          this.logger.warn(
            { err: cleanupErr, database: ws.database },
            'Failed to clean up half-provisioned workspace after reset failure; leaving for janitor retry',
          );
        }
      }
      throw err;
    } finally {
      ws.sessionAbort.A = false;
      ws.sessionAbort.B = false;
      ws.teardownActive = false;
      for (const sid of acquired) {
        this.releaseSession(ws, sid);
      }
    }
  }

  async deleteWorkspace(wsId: string): Promise<void> {
    const ws = this.workspaces.get(wsId);
    if (!ws || ws.deleting) {
      throw new ApiError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found or expired');
    }
    if (ws.teardownActive) {
      throw new ApiError(409, 'WORKSPACE_BUSY', 'Workspace is currently resetting');
    }

    ws.deleting = true;
    ws.teardownActive = true;
    if (ws.graceTimer) clearTimeout(ws.graceTimer);
    let acquired: SessionId[] = [];
    let dropStarted = false;
    let deleted = false;
    try {
      acquired = await this.acquireAllSessionLocksForTeardown(ws);
      dropStarted = true;
      await this.closeAllSessions(ws);
      await this.dropDbAndUser(ws.database, ws.dbUser);
      this.workspaces.delete(wsId);
      deleted = true;
    } finally {
      // Only clear deleting if teardown aborted BEFORE drop started; if dropDbAndUser failed,
      // keep ws.deleting = true in the map so the janitor retries cleanup [LOGIC-006].
      if (!deleted && !dropStarted) {
        ws.deleting = false;
      }
      ws.sessionAbort.A = false;
      ws.sessionAbort.B = false;
      ws.teardownActive = false;
      for (const sid of acquired) {
        this.releaseSession(ws, sid);
      }
    }
  }

  async acquireSession(ws: WorkspaceEntry, sessionId: SessionId): Promise<PinnedSession> {
    if (ws.deleting) {
      throw new ApiError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found or expired');
    }
    if (ws.teardownActive) {
      throw new ApiError(
        409,
        'WORKSPACE_BUSY',
        'Workspace is currently resetting or being deleted',
      );
    }
    if (ws.sessionLocks[sessionId] || ws.sessions[sessionId]?.busy) {
      throw new ApiError(
        409,
        'SESSION_BUSY',
        `Session ${sessionId} is already executing a statement`,
      );
    }
    ws.sessionLocks[sessionId] = true;
    try {
      const session = await this.getOrCreateSession(ws, sessionId);
      if (ws.deleting || ws.teardownActive || ws.sessionAbort[sessionId]) {
        throw new ApiError(
          409,
          'WORKSPACE_BUSY',
          'Workspace is currently resetting or being deleted',
        );
      }
      session.busy = true;
      return session;
    } catch (err) {
      this.releaseSession(ws, sessionId);
      throw err;
    }
  }

  releaseSession(ws: WorkspaceEntry, sessionId: SessionId, session?: PinnedSession): void {
    if (session) {
      session.busy = false;
      session.lastUsedAt = Date.now();
    }
    ws.sessionLocks[sessionId] = false;
    this.notifySessionWaiters(ws, sessionId);
  }

  async getOrCreateSession(ws: WorkspaceEntry, sessionId: SessionId): Promise<PinnedSession> {
    const existing = ws.sessions[sessionId];
    if (existing) {
      if (existing.busy) {
        return existing;
      }
      try {
        await existing.conn.ping();
        existing.lastUsedAt = Date.now();
        return existing;
      } catch {
        delete ws.sessions[sessionId];
        await existing.conn.end().catch(() => {});
      }
    }

    const conn = await mysql.createConnection({
      host: this.config.DB_HOST,
      port: this.config.DB_PORT,
      user: ws.dbUser,
      password: ws.password,
      database: ws.database,
      charset: 'utf8mb4',
      multipleStatements: false,
      ...VISITOR_CONNECTION,
      dateStrings: true,
      decimalNumbers: false,
      supportBigNumbers: true, // as text above 2^53, or the last digits would be wrong
    });

    try {
      await conn.query('SET SESSION max_statement_time = 5');
      await conn.query(`SET SESSION sql_select_limit = ${this.config.ROW_CAP + 1}`);
    } catch (err) {
      conn.destroy(); // nobody else knows this connection
      throw err;
    }
    const threadId = conn.threadId;
    if (typeof threadId !== 'number') {
      await conn.end().catch(() => {});
      throw new ApiError(500, 'SESSION_INIT_FAILED', 'Could not obtain connection thread id');
    }

    const pinned: PinnedSession = {
      id: sessionId,
      conn,
      threadId,
      busy: false,
      lastUsedAt: Date.now(),
      txOpen: false,
      settingsApplied: false,
      replaced: ws.hadSession[sessionId] ?? false,
    };
    conn.on('error', () => (pinned.closed = true));
    conn.on('end', () => (pinned.closed = true));
    ws.hadSession[sessionId] = true;
    ws.sessions[sessionId] = pinned;
    return pinned;
  }

  async killSessionQuery(wsId: string, sessionId: SessionId): Promise<void> {
    const ws = this.getWorkspace(wsId);
    await this.killSessionThread(ws, sessionId);
  }

  async closeAllSessions(ws: WorkspaceEntry): Promise<void> {
    await ws.activeExport?.cancel();
    ws.hadSession = {};
    for (const sid of ['A', 'B'] as const) {
      const session = ws.sessions[sid];
      if (!session) continue;
      delete ws.sessions[sid];
      await session.conn.end().catch(() => {
        session.conn.destroy();
      });
    }
  }

  async closeAllWorkspaces(dropRemote = false): Promise<void> {
    this.stopJanitor();
    const entries = [...this.workspaces.values()];
    for (const ws of entries) {
      if (ws.graceTimer) clearTimeout(ws.graceTimer);
      await this.closeAllSessions(ws);
      if (dropRemote) {
        this.workspaces.delete(ws.wsId);
        await this.dropDbAndUser(ws.database, ws.dbUser).catch((err) => {
          this.logger.warn({ err, database: ws.database }, 'Failed to drop workspace on shutdown');
        });
      }
    }
  }

  startJanitor(): void {
    if (this.janitorTimer) return;
    this.janitorTimer = setInterval(() => {
      void this.runJanitorSweep().catch((err) => {
        this.logger.error({ err }, 'Janitor sweep failed');
      });
    }, this.config.JANITOR_INTERVAL_MS);
    this.janitorTimer.unref();
  }

  stopJanitor(): void {
    if (this.janitorTimer) {
      clearInterval(this.janitorTimer);
      this.janitorTimer = null;
    }
  }

  async cleanupOrphans(): Promise<{ droppedDatabases: number; droppedUsers: number }> {
    const liveDbs = new Set([
      ...[...this.workspaces.values()].map((w) => w.database),
      ...this.inFlightDatabases,
    ]);
    const liveUsers = new Set([
      ...[...this.workspaces.values()].map((w) => w.dbUser),
      ...this.inFlightDatabases,
    ]);

    const [schemas] = await this.adminPool.query<SchemaNameRow[]>(
      "SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME LIKE 'ws\\_%'",
    );

    let droppedDatabases = 0;
    for (const row of schemas) {
      if (liveDbs.has(row.SCHEMA_NAME)) continue;
      await this.adminPool.query(`DROP DATABASE IF EXISTS ${escapeIdent(row.SCHEMA_NAME)}`);
      droppedDatabases += 1;
    }

    const [users] = await this.adminPool.query<UserHostRow[]>(
      "SELECT User, Host FROM mysql.user WHERE User LIKE 'ws\\_%'",
    );

    let droppedUsers = 0;
    for (const row of users) {
      if (liveUsers.has(row.User)) continue;
      await this.adminPool.query(
        `DROP USER IF EXISTS ${mysql.escape(row.User)}@${mysql.escape(row.Host)}`,
      );
      droppedUsers += 1;
    }

    if (droppedDatabases > 0 || droppedUsers > 0) {
      this.logger.info({ droppedDatabases, droppedUsers }, 'Cleaned up orphaned workspaces');
    }
    return { droppedDatabases, droppedUsers };
  }

  async runJanitorSweep(): Promise<{
    expiredWorkspaces: number;
    closedIdleSessions: number;
    truncatedWorkspaces: number;
  }> {
    const now = Date.now();
    let expiredWorkspaces = 0;
    let closedIdleSessions = 0;
    let truncatedWorkspaces = 0;

    // 0. Retry previously failed workspace drops left marked ws.deleting [LOGIC-006]
    for (const [wsId, ws] of [...this.workspaces.entries()]) {
      if (!ws.deleting || ws.teardownActive) continue;
      ws.teardownActive = true;
      try {
        await this.closeAllSessions(ws);
        await this.dropDbAndUser(ws.database, ws.dbUser);
        this.workspaces.delete(wsId);
        expiredWorkspaces += 1;
      } catch (err) {
        this.logger.warn(
          { err, database: ws.database },
          'Retrying failed workspace drop in janitor failed; will retry next sweep',
        );
      } finally {
        ws.teardownActive = false;
      }
    }

    // 1. Workspace idle TTL (2 h) and absolute max TTL (12 h).
    // Idle-expired workspaces wait for active sessions; workspaces past absoluteExpiresAt
    // are forcibly torn down via deleteWorkspace (which sets sessionAbort and runs KILL QUERY).
    for (const [wsId, ws] of [...this.workspaces.entries()]) {
      const pastAbsolute = now >= ws.absoluteExpiresAt;
      if (now >= ws.expiresAt || pastAbsolute) {
        if (ws.teardownActive || ws.deleting) continue;
        if (!pastAbsolute && this.isWorkspaceBusy(ws)) {
          this.logger.debug(
            { wsIdHash: this.logWsId(wsId), database: ws.database },
            'Skipping expired workspace with busy session until next janitor sweep',
          );
          continue;
        }
        const reason = pastAbsolute ? 'absolute_ttl' : 'idle_ttl';
        this.logger.info(
          {
            event: 'workspace.expire',
            wsIdHash: this.logWsId(wsId),
            database: ws.database,
            reason,
          },
          'Expiring workspace',
        );
        try {
          await this.deleteWorkspace(wsId);
          expiredWorkspaces += 1;
        } catch (err) {
          this.logger.warn({ err, wsIdHash: this.logWsId(wsId) }, 'Failed to expire workspace');
        }
      }
    }

    // 2. Idle session timeout (10 min) with open-tx rollback — skip busy/locked sessions
    for (const ws of this.workspaces.values()) {
      if (ws.teardownActive || ws.deleting) continue;
      for (const sid of ['A', 'B'] as const) {
        const session = ws.sessions[sid];
        if (!session || session.busy || ws.sessionLocks[sid]) continue;
        if (now - session.lastUsedAt < this.config.SESSION_IDLE_TTL_MS) continue;

        ws.sessionLocks[sid] = true;
        try {
          const current = ws.sessions[sid];
          if (!current || current !== session || current.busy || ws.teardownActive || ws.deleting) {
            continue;
          }
          try {
            const [txRows] = await session.conn.query<RowDataPacket[]>(
              'SELECT @@in_transaction AS in_tx',
            );
            const inTx = Number(txRows[0]?.in_tx ?? 0) === 1;
            if (inTx) {
              await session.conn.query('ROLLBACK');
              this.logger.info(
                { wsIdHash: this.logWsId(ws.wsId), session: sid },
                'Rolled back idle open transaction',
              );
            }
          } catch {
            // Connection may already be dead
          }
          delete ws.sessions[sid];
          await session.conn.end().catch(() => {
            session.conn.destroy();
          });
          closedIdleSessions += 1;
        } finally {
          this.releaseSession(ws, sid);
        }
      }
    }

    // 3. Per-workspace 50 MB size cap — forcibly reset oversized workspaces even if busy
    const sizes = await this.getWorkspaceSizes();
    for (const ws of [...this.workspaces.values()]) {
      if (ws.teardownActive || ws.deleting) continue;
      const bytes = sizes.get(ws.database) ?? 0;
      if (bytes > this.config.MAX_WORKSPACE_BYTES) {
        this.logger.warn(
          {
            wsIdHash: this.logWsId(ws.wsId),
            database: ws.database,
            bytes,
            cap: this.config.MAX_WORKSPACE_BYTES,
          },
          'Workspace exceeded size cap; interrupting active sessions and re-provisioning',
        );
        try {
          await this.resetWorkspace(ws.wsId, ws.dataset);
          truncatedWorkspaces += 1;
        } catch (err) {
          this.logger.error(
            { err, wsIdHash: this.logWsId(ws.wsId) },
            'Failed to reset oversized workspace',
          );
        }
      }
    }

    return { expiredWorkspaces, closedIdleSessions, truncatedWorkspaces };
  }

  private async getWorkspaceSizes(): Promise<Map<string, number>> {
    const [rows] = await this.adminPool.query<SchemaSizeRow[]>(
      `SELECT table_schema, COALESCE(SUM(data_length + index_length), 0) AS bytes
       FROM information_schema.TABLES
       WHERE table_schema LIKE 'ws\\_%'
       GROUP BY table_schema`,
    );
    const map = new Map<string, number>();
    for (const row of rows) {
      map.set(row.table_schema, Number(row.bytes) || 0);
    }
    return map;
  }

  private async getTotalWorkspaceBytes(): Promise<number> {
    const sizes = await this.getWorkspaceSizes();
    let total = 0;
    for (const bytes of sizes.values()) {
      total += bytes;
    }
    return total;
  }

  private async provisionDbAndUser(
    database: string,
    dbUser: string,
    password: string,
  ): Promise<void> {
    const conn = await this.adminPool.getConnection();
    try {
      const dbIdent = escapeIdent(database);
      const userLit = mysql.escape(dbUser);
      const pwdLit = mysql.escape(password);

      await conn.query(
        `CREATE DATABASE ${dbIdent} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`,
      );
      await conn.query(
        `CREATE USER ${userLit}@'%' IDENTIFIED BY ${pwdLit}
         WITH MAX_USER_CONNECTIONS 3 MAX_QUERIES_PER_HOUR 100000 MAX_UPDATES_PER_HOUR 100000 MAX_STATEMENT_TIME 5`,
      );
      await conn.query(
        `GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, DROP, ALTER, INDEX, REFERENCES,
               CREATE VIEW, SHOW VIEW, TRIGGER, CREATE TEMPORARY TABLES, LOCK TABLES,
               CREATE ROUTINE, ALTER ROUTINE, EXECUTE
         ON ${escapeGrantDbIdent(database)}.* TO ${userLit}@'%'`,
      );
    } finally {
      conn.release();
    }
  }

  private async dropDbAndUser(database: string, dbUser: string): Promise<void> {
    const conn = await this.adminPool.getConnection();
    try {
      await conn.query(`DROP DATABASE IF EXISTS ${escapeIdent(database)}`);
      await conn.query(`DROP USER IF EXISTS ${mysql.escape(dbUser)}@'%'`);
    } finally {
      conn.release();
    }
  }

  private async cloneTemplate(
    templateDb: string,
    targetDb: string,
    wsUser: string,
    wsPassword: string,
  ): Promise<void> {
    const conn: PoolConnection = await this.adminPool.getConnection();
    try {
      const [tableRows] = await conn.query<TableNameRow[]>(
        `SELECT TABLE_NAME
         FROM information_schema.TABLES
         WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE'
         ORDER BY TABLE_NAME`,
        [templateDb],
      );
      const tables = tableRows.map((r) => r.TABLE_NAME);

      const [fkRows] = await conn.query<FkEdgeRow[]>(
        `SELECT TABLE_NAME, REFERENCED_TABLE_NAME
         FROM information_schema.REFERENTIAL_CONSTRAINTS
         WHERE CONSTRAINT_SCHEMA = ? AND REFERENCED_TABLE_NAME IS NOT NULL`,
        [templateDb],
      );

      const orderedTables = topoSortTables(
        tables,
        fkRows.map((r) => ({ table: r.TABLE_NAME, refTable: r.REFERENCED_TABLE_NAME })),
      );

      const tplIdent = escapeIdent(templateDb);
      const dstIdent = escapeIdent(targetDb);

      await conn.query('SET FOREIGN_KEY_CHECKS = 0');
      try {
        await conn.query(`USE ${dstIdent}`);

        for (const table of orderedTables) {
          const tblIdent = escapeIdent(table);
          const [createRows] = await conn.query<RowDataPacket[]>(
            `SHOW CREATE TABLE ${tplIdent}.${tblIdent}`,
          );
          const ddl = createRows[0]?.['Create Table'];
          if (typeof ddl !== 'string') {
            throw new Error(`SHOW CREATE TABLE failed for ${templateDb}.${table}`);
          }
          // NEVER use CREATE TABLE ... LIKE (drops foreign keys). Run full DDL inside targetDb.
          await conn.query(ddl);
          await conn.query(
            `INSERT INTO ${dstIdent}.${tblIdent} SELECT * FROM ${tplIdent}.${tblIdent}`,
          );
        }
      } finally {
        await conn.query('SET FOREIGN_KEY_CHECKS = 1');
      }

      // Clone views and triggers if present in the template (executed as wsUser so DEFINER = wsUser)
      const [viewRows] = await conn.query<ViewNameRow[]>(
        `SELECT TABLE_NAME FROM information_schema.VIEWS WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME`,
        [templateDb],
      );
      const [triggerRows] = await conn.query<TriggerNameRow[]>(
        `SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? ORDER BY TRIGGER_NAME`,
        [templateDb],
      );

      if (viewRows.length > 0 || triggerRows.length > 0) {
        const wsConn = await mysql.createConnection({
          host: this.config.DB_HOST,
          port: this.config.DB_PORT,
          user: wsUser,
          password: wsPassword,
          database: targetDb,
          charset: 'utf8mb4',
        });
        try {
          const tplQualRegex = new RegExp(`\`${templateDb}\`\\.`, 'g');

          for (const v of viewRows) {
            const [vCreate] = await conn.query<RowDataPacket[]>(
              `SHOW CREATE VIEW ${tplIdent}.${escapeIdent(v.TABLE_NAME)}`,
            );
            let ddl = vCreate[0]?.['Create View'];
            if (typeof ddl !== 'string') continue;
            ddl = ddl
              .replace(/DEFINER=`[^`]+`@`[^`]+`\s+/i, '')
              .replace(tplQualRegex, `${dstIdent}.`);
            await wsConn.query(ddl);
          }

          for (const tr of triggerRows) {
            const [tCreate] = await conn.query<RowDataPacket[]>(
              `SHOW CREATE TRIGGER ${tplIdent}.${escapeIdent(tr.TRIGGER_NAME)}`,
            );
            let ddl = tCreate[0]?.['SQL Original Statement'];
            if (typeof ddl !== 'string') continue;
            ddl = ddl
              .replace(/DEFINER=`[^`]+`@`[^`]+`\s+/i, '')
              .replace(tplQualRegex, `${dstIdent}.`);
            await wsConn.query(ddl);
          }
        } finally {
          await wsConn.end();
        }
      }
    } finally {
      conn.release();
    }
  }
}
