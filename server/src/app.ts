import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { finished } from 'node:stream';
import { fileURLToPath } from 'node:url';
import Fastify, {
  LogController,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from 'fastify';
import rateLimit from '@fastify/rate-limit';
import type { Pool } from 'mysql2/promise';
import type {
  CreateWorkspaceRequest,
  CreateWorkspaceResponse,
  DatasetMeta,
  ExecRequest,
  ExecResponse,
  HealthResponse,
  ImportRequest,
  ImportResponse,
  OkResponse,
  ResetWorkspaceRequest,
  ResetWorkspaceResponse,
  SchemaTree,
  SessionId,
} from '@sql-scratchpad/shared';
import { parseIpAllowList, parseTrustProxy, type AppConfig } from './config.js';
import { IpHasher, buildLoggerOptions, sqlLogMeta, unwrapMappedIpv4 } from './logger.js';
import { AnswerMemory, jsonBytes } from './answer-memory.js';
import { ClientSlots } from './client-slots.js';
import { checkDbHealth, createAdminPool } from './db.js';
import { createDatasetAvailability, loadDatasets } from './datasets.js';
import { ApiError, fastifyErrorHandler, formatApiError } from './errors.js';
import { WorkspaceManager } from './workspace-manager.js';
import { ExecEngine } from './exec-engine.js';
import { ExportEngine } from './export-engine.js';
import { ImportByteBudget, ImportEngine } from './import-engine.js';
import { introspectWorkspaceSchema, schemaBusy } from './schema-introspector.js';
import { applySecurityHeaders, registerStaticSpa } from './static.js';
import {
  buildWorkspaceCookieClearHeader,
  buildWorkspaceCookieHeader,
  generateWorkspaceCookieKey,
  readWorkspaceCookie,
  signWorkspaceId,
  verifyWorkspaceCookie,
} from './workspace-cookie.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PKG_VERSION: string = (() => {
  try {
    const pkg = JSON.parse(readFileSync(resolve(__dirname, '..', 'package.json'), 'utf8')) as {
      version?: string;
    };
    return pkg.version ?? 'unknown';
  } catch {
    return 'unknown';
  }
})();

export const BODY_LIMIT_BYTES = 256 * 1024;
const IMPORT_SQL_MAX_BYTES = 6 * 1024 * 1024;
const IMPORT_BODY_LIMIT_BYTES = 7 * 1024 * 1024;
const MAX_CONCURRENT_IMPORTS_GLOBAL = 2;
export const MAX_CONCURRENT_EXECS_PER_IP = 4;
/** A query that has to wait for others of the same address gives up after this time. */
const EXEC_SLOT_WAIT_MS = 5000;
export const MAX_CONCURRENT_IMPORTS_PER_IP = 1;
const HEALTH_CACHE_TTL_MS = 2_000;

/** Per-IP route rate limits, sized so a classroom behind one campus NAT works without extra setup. */
export const ROUTE_RATE_LIMITS = {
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
} as const;

export interface BuildAppOptions {
  config: AppConfig;
  adminPool?: Pool;
  datasets?: DatasetMeta[];
  enableRateLimit?: boolean;
  startJanitor?: boolean;
  cleanupOrphansOnBoot?: boolean;
  staticDir?: string;
  ipHasher?: IpHasher;
  logStream?: NodeJS.WritableStream;
  templateCheckTtlMs?: number;
}

export interface AppContext {
  app: FastifyInstance;
  adminPool: Pool;
  datasets: DatasetMeta[];
  workspaceManager: WorkspaceManager;
  execEngine: ExecEngine;
  importEngine: ImportEngine;
  ipHasher: IpHasher;
  /** Per-process ownership-cookie signing key (AUTHZ-001); exposed for tests. */
  workspaceCookieKey: Buffer;
}

const datasetBodySchema = {
  type: 'object',
  required: ['dataset'],
  additionalProperties: false,
  properties: {
    dataset: { type: 'string', minLength: 1, maxLength: 64 },
  },
} as const;

const wsIdParamsSchema = {
  type: 'object',
  required: ['wsId'],
  properties: {
    wsId: { type: 'string', minLength: 8, maxLength: 64, pattern: '^[a-z2-7]+$' },
  },
} as const;

const execBodySchema = {
  type: 'object',
  required: ['sql'],
  additionalProperties: false,
  properties: {
    sql: { type: 'string', maxLength: BODY_LIMIT_BYTES },
    session: { type: 'string', enum: ['A', 'B'], default: 'A' },
    stopOnError: { type: 'boolean', default: true },
    settings: {
      type: 'object',
      required: ['safeUpdates', 'onlyFullGroupBy', 'strict', 'isolation', 'autocommit'],
      additionalProperties: false,
      properties: {
        safeUpdates: { type: 'boolean' },
        onlyFullGroupBy: { type: 'boolean' },
        strict: { type: 'boolean' },
        isolation: {
          type: 'string',
          enum: ['READ UNCOMMITTED', 'READ COMMITTED', 'REPEATABLE READ', 'SERIALIZABLE'],
        },
        autocommit: { type: 'boolean' },
      },
    },
  },
} as const;

const importBodySchema = {
  type: 'object',
  required: ['sql'],
  additionalProperties: false,
  properties: {
    sql: { type: 'string' },
    mode: { type: 'string', enum: ['fresh', 'append'], default: 'fresh' },
  },
} as const;

const killParamsSchema = {
  type: 'object',
  required: ['wsId', 'session'],
  properties: {
    wsId: { type: 'string', minLength: 8, maxLength: 64, pattern: '^[a-z2-7]+$' },
    session: { type: 'string', enum: ['A', 'B'] },
  },
} as const;

const CONNECTION_TIMEOUT_MS = 30_000;

/** The server closes a silent connection, but these requests are silent until they are done. */
async function whileSilent<T>(req: FastifyRequest, limitMs: number, run: () => Promise<T>) {
  const { socket } = req.raw;
  socket.setTimeout?.(limitMs + 15_000);
  try {
    return await run();
  } finally {
    socket.setTimeout?.(CONNECTION_TIMEOUT_MS);
  }
}

export async function buildApp(options: BuildAppOptions): Promise<AppContext> {
  const { config } = options;
  const ownsPool = !options.adminPool;
  const adminPool = options.adminPool ?? createAdminPool(config);
  const datasets = options.datasets ?? loadDatasets();
  const rateLimitEnabled = options.enableRateLimit !== false;
  const ipHasher = options.ipHasher ?? new IpHasher(new Date(), config.IPV6_PREFIX_BITS);
  const loadtestAllowIps = parseIpAllowList(config.LOADTEST_ALLOW_IPS);

  // Per-process workspace-ownership signing key (AUTHZ-001). In memory only: a restart
  // loses it and also drops every in-memory workspace, so no stale cookie can unlock one.
  const workspaceCookieKey = generateWorkspaceCookieKey();

  const isLoopbackIp = (ip: string | undefined): boolean => {
    const unwrapped = unwrapMappedIpv4(ip || '');
    return unwrapped === '127.0.0.1' || unwrapped === '::1';
  };

  const app = Fastify({
    logger: buildLoggerOptions(config.LOG_LEVEL, ipHasher, options.logStream),
    logController: new LogController({
      disableRequestLogging: (req) =>
        req.url.split('?')[0] === '/api/health' && isLoopbackIp(req.ip),
    }),
    bodyLimit: BODY_LIMIT_BYTES,
    trustProxy: parseTrustProxy(config.TRUST_PROXY),
    connectionTimeout: CONNECTION_TIMEOUT_MS,
    keepAliveTimeout: 30_000,
    requestTimeout: Math.max(90_000, config.IMPORT_TIMEOUT_MS + 15_000),
    // The router refuses a malformed URL before any hook, so this answer sets its own headers.
    frameworkErrors: (err, req, reply: FastifyReply) => {
      applySecurityHeaders(reply, { isApi: true, isHttps: req.protocol === 'https' });
      void reply
        .code(err.statusCode ?? 400)
        .send(formatApiError('BAD_REQUEST', 'Malformed URL path'));
    },
  });
  app.server.maxConnections = 256;

  app.setErrorHandler(fastifyErrorHandler);

  app.addHook('onSend', async (req, reply) => {
    const rawPath = req.url.split('?')[0] ?? '/';
    let decodedPath = rawPath;
    try {
      decodedPath = decodeURIComponent(rawPath);
    } catch {
      // Malformed path handled elsewhere; treat as non-API unless rawPath starts with /api
    }
    const isApi =
      rawPath === '/api' ||
      rawPath.startsWith('/api/') ||
      decodedPath === '/api' ||
      decodedPath.startsWith('/api/');
    applySecurityHeaders(reply, { isApi, isHttps: req.protocol === 'https' });
  });

  if (loadtestAllowIps.size > 0) {
    app.log.warn(
      { allowlistCount: loadtestAllowIps.size, nodeEnv: config.NODE_ENV },
      'LOADTEST_ALLOW_IPS is active — rate limits and per-IP workspace caps are bypassed for allowlisted IPs',
    );
  }

  // Without this, a wrong TRUST_PROXY only shows when all visitors share one limit.
  let warnedAboutProxy = false;
  app.addHook('onRequest', async (req) => {
    if (warnedAboutProxy || !req.headers['x-forwarded-for']) return;
    if (req.ip !== req.raw.socket.remoteAddress) return;
    warnedAboutProxy = true;
    req.log.warn(
      { event: 'config.proxy_not_trusted' },
      'X-Forwarded-For from an address that is not in TRUST_PROXY: visitors behind that proxy share one limit',
    );
  });

  if (config.MAINTENANCE) {
    app.addHook('onRequest', async (req, reply) => {
      const rawPath = req.url.split('?')[0] ?? '/';
      let decodedPath: string;
      try {
        decodedPath = decodeURIComponent(rawPath);
      } catch {
        return reply.code(400).send(formatApiError('BAD_REQUEST', 'Malformed URL path'));
      }
      const matchedUrl = req.routeOptions?.url;
      const isApiPath = (p: string | undefined): boolean =>
        typeof p === 'string' && (p === '/api' || p.startsWith('/api/')) && p !== '/api/health';

      if (isApiPath(rawPath) || isApiPath(decodedPath) || isApiPath(matchedUrl)) {
        return reply
          .code(503)
          .send(
            formatApiError(
              'MAINTENANCE',
              'SQL Scratchpad is temporarily down for maintenance. Please try again shortly.',
            ),
          );
      }
    });
  }

  // Reject cross-site state-changing requests BEFORE rate limiting so third-party pages
  // cannot burn a victim's per-IP rate-limit buckets [WEB-001]
  app.addHook('onRequest', async (req, reply) => {
    const method = req.method.toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
      return;
    }

    const fetchSite = req.headers['sec-fetch-site'];
    if (typeof fetchSite === 'string' && fetchSite.toLowerCase() === 'cross-site') {
      req.log.warn(
        { event: 'authz.forbidden', code: 'CROSS_SITE_FORBIDDEN' },
        'Blocked cross-site request',
      );
      return reply
        .code(403)
        .send(formatApiError('CROSS_SITE_FORBIDDEN', 'Cross-site requests are not allowed'));
    }

    const origin = req.headers.origin;
    if (typeof origin === 'string' && origin.length > 0) {
      const requestHost = typeof req.headers.host === 'string' ? req.headers.host.trim() : '';
      let originHost: string | null = null;
      if (origin !== 'null') {
        try {
          originHost = new URL(origin).host;
        } catch {
          originHost = null;
        }
      }
      // With no-referrer, Firefox sends "null" for a beacon of our own page. Only a browser sets
      // Sec-Fetch-Site, so a page of somebody else cannot claim to be this one.
      const ownBeacon = origin === 'null' && fetchSite === 'same-origin';
      const sameHost =
        originHost !== null && originHost.toLowerCase() === requestHost.toLowerCase();
      if (!ownBeacon && !sameHost) {
        req.log.warn(
          { event: 'authz.forbidden', code: 'CROSS_SITE_FORBIDDEN' },
          'Blocked mismatched Origin request',
        );
        return reply
          .code(403)
          .send(formatApiError('CROSS_SITE_FORBIDDEN', 'Cross-site requests are not allowed'));
      }
    }
  });

  if (rateLimitEnabled) {
    await app.register(rateLimit, {
      global: false,
      keyGenerator: (req) => ipHasher.key(req.ip || 'unknown'),
      allowList: (req) => loadtestAllowIps.has(unwrapMappedIpv4(req.ip || '')),
      addHeadersOnExceeding: {
        'x-ratelimit-limit': true,
        'x-ratelimit-remaining': true,
        'x-ratelimit-reset': true,
      },
      addHeaders: {
        'x-ratelimit-limit': true,
        'x-ratelimit-remaining': true,
        'x-ratelimit-reset': true,
        'retry-after': true,
      },
      errorResponseBuilder: (_req, context) => ({
        statusCode: 429,
        error: {
          code: 'RATE_LIMITED',
          message: `Rate limit exceeded. Retry in ${context.after}.`,
        },
      }),
    });
  }

  // One visit loads about ten files.
  const pageLimit = rateLimitEnabled
    ? { preHandler: app.rateLimit({ ...ROUTE_RATE_LIMITS.pages }) }
    : {};
  const staticDir = options.staticDir ?? resolve(__dirname, '..', '..', 'web', 'dist');
  const staticRegistered = registerStaticSpa(app, staticDir, pageLimit);
  if (!staticRegistered) {
    app.setNotFoundHandler((_req, reply) => {
      void reply.code(404).send(formatApiError('NOT_FOUND', 'Route not found'));
    });
  }

  const workspaceManager = new WorkspaceManager(adminPool, config, datasets, app.log, ipHasher);
  const execEngine = new ExecEngine(workspaceManager, config, app.log, ipHasher);

  // Shared ownership gate for the 8 :wsId routes (AUTHZ-001). A missing or wrong cookie
  // returns EXACTLY the same 404 as an unknown wsId, so a stranger holding a leaked wsId
  // cannot tell whether the workspace exists (no oracle). The timing-safe compare lives in
  // verifyWorkspaceCookie.
  const requireWorkspaceCookie = async (req: FastifyRequest): Promise<void> => {
    const wsId = (req.params as { wsId?: string } | undefined)?.wsId;
    const presented = readWorkspaceCookie(req.headers.cookie);
    if (typeof wsId !== 'string' || !verifyWorkspaceCookie(workspaceCookieKey, wsId, presented)) {
      throw new ApiError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found or expired');
    }
  };
  // Every route but /close: the request also proves that a page has this workspace open.
  const requireWorkspacePage = async (req: FastifyRequest): Promise<void> => {
    await requireWorkspaceCookie(req);
    workspaceManager.pageSeen((req.params as { wsId: string }).wsId, req.headers['x-page-id']);
  };
  const importEngine = new ImportEngine(workspaceManager, config, app.log, ipHasher);
  const exportEngine = new ExportEngine(workspaceManager, adminPool, config, app.log, ipHasher);
  const importByteBudget = new ImportByteBudget(config.IMPORT_BYTE_BUDGET_PER_HOUR);
  importByteBudget.startPruner();

  /** Undefined if the limits do not apply to this client. */
  const limitedClient = (req: FastifyRequest): string | undefined =>
    rateLimitEnabled && !loadtestAllowIps.has(unwrapMappedIpv4(req.ip || ''))
      ? ipHasher.key(req.ip || 'unknown')
      : undefined;

  const answers = new AnswerMemory(config.RESPONSE_CAP_BYTES);
  // The driver reads a row, up to 5 MB, before its size can be checked. With twelve at the same time
  // (six workspaces with two sessions), one visitor could use up the memory of the server.
  const execSlots = new ClientSlots(MAX_CONCURRENT_EXECS_PER_IP, EXEC_SLOT_WAIT_MS, () => {
    const message = `${MAX_CONCURRENT_EXECS_PER_IP} queries from your network address are still running. Please retry when one of them has ended.`;
    return new ApiError(429, 'EXEC_CONCURRENCY_LIMIT', message, 5);
  });

  let activeImportsGlobal = 0;
  const activeImportsByKey = new Map<string, number>();
  const importSlotReleases = new WeakMap<FastifyRequest, () => void>();

  const releaseImportSlot = (req: FastifyRequest): void => {
    const release = importSlotReleases.get(req);
    if (release) {
      importSlotReleases.delete(req);
      release();
    }
  };

  app.addHook('onResponse', async (req) => {
    releaseImportSlot(req);
  });
  app.addHook('onError', async (req) => {
    releaseImportSlot(req);
  });
  app.addHook('onRequestAbort', async (req) => {
    releaseImportSlot(req);
  });

  if (options.cleanupOrphansOnBoot) {
    await workspaceManager.cleanupOrphans();
  }
  if (options.startJanitor) {
    workspaceManager.startJanitor();
  }

  let cachedHealth: { ok: boolean; expiresAt: number } | null = null;
  let healthInFlight: Promise<boolean> | null = null;
  const getCachedDbHealth = async (): Promise<boolean> => {
    const now = Date.now();
    if (cachedHealth && now < cachedHealth.expiresAt) {
      return cachedHealth.ok;
    }
    if (!healthInFlight) {
      healthInFlight = checkDbHealth(adminPool)
        .then((ok) => {
          cachedHealth = { ok, expiresAt: Date.now() + HEALTH_CACHE_TTL_MS };
          return ok;
        })
        .finally(() => {
          healthInFlight = null;
        });
    }
    return healthInFlight;
  };

  app.get(
    '/api/health',
    {
      config: rateLimitEnabled
        ? {
            rateLimit: {
              ...ROUTE_RATE_LIMITS.health,
              allowList: (req) =>
                isLoopbackIp(req.ip) || loadtestAllowIps.has(unwrapMappedIpv4(req.ip || '')),
            },
          }
        : undefined,
    },
    async (_req, reply) => {
      const dbOk = await getCachedDbHealth();
      if (config.MAINTENANCE) {
        const body: HealthResponse = {
          status: 'maintenance',
          db: dbOk ? 'ok' : 'error',
          version: PKG_VERSION,
        };
        return reply.code(200).send(body);
      }
      const body: HealthResponse = {
        status: dbOk ? 'ok' : 'degraded',
        db: dbOk ? 'ok' : 'error',
        version: PKG_VERSION,
      };
      return reply.code(dbOk ? 200 : 503).send(body);
    },
  );

  const getAvailableDatasets = createDatasetAvailability(
    adminPool,
    datasets,
    options.templateCheckTtlMs,
  );

  app.get(
    '/api/datasets',
    {
      config: rateLimitEnabled ? { rateLimit: { ...ROUTE_RATE_LIMITS.datasets } } : undefined,
    },
    async () => {
      return getAvailableDatasets();
    },
  );

  app.post<{ Body: CreateWorkspaceRequest }>(
    '/api/workspaces',
    {
      schema: { body: datasetBodySchema },
      config: rateLimitEnabled
        ? { rateLimit: { ...ROUTE_RATE_LIMITS.createWorkspace } }
        : undefined,
    },
    async (req, reply): Promise<CreateWorkspaceResponse> => {
      const available = await getAvailableDatasets();
      if (!available.some((d) => d.id === req.body.dataset)) {
        throw new ApiError(400, 'UNKNOWN_DATASET', `Unknown dataset: ${req.body.dataset}`);
      }
      const ownerIpHash = ipHasher.key(req.ip || 'unknown');
      const bypassPerIp = loadtestAllowIps.has(unwrapMappedIpv4(req.ip || ''));
      const created = await workspaceManager.createWorkspace(
        req.body.dataset,
        ownerIpHash,
        bypassPerIp,
      );
      workspaceManager.pageSeen(created.wsId, req.headers['x-page-id']);
      if (req.raw.socket.destroyed) {
        // The visitor reloaded or left before the answer: nobody knows this workspace.
        workspaceManager.pageLeft(created.wsId, req.headers['x-page-id']);
      }
      const cookieValue = signWorkspaceId(workspaceCookieKey, created.wsId);
      void reply.header(
        'set-cookie',
        buildWorkspaceCookieHeader(cookieValue, {
          wsId: created.wsId,
          secure: req.protocol === 'https',
          maxAgeMs: config.WORKSPACE_MAX_TTL_MS,
        }),
      );
      req.log.info(
        {
          event: 'workspace.create',
          wsIdHash: ipHasher.tokenHash(created.wsId),
          dataset: req.body.dataset,
        },
        'Workspace created',
      );
      void reply.code(201);
      return created;
    },
  );

  app.post<{ Params: { wsId: string }; Body: ResetWorkspaceRequest }>(
    '/api/workspaces/:wsId/reset',
    {
      schema: { params: wsIdParamsSchema, body: datasetBodySchema },
      config: rateLimitEnabled ? { rateLimit: { ...ROUTE_RATE_LIMITS.resetWorkspace } } : undefined,
      preHandler: requireWorkspacePage,
    },
    async (req): Promise<ResetWorkspaceResponse> => {
      const available = await getAvailableDatasets();
      if (!available.some((d) => d.id === req.body.dataset)) {
        throw new ApiError(400, 'UNKNOWN_DATASET', `Unknown dataset: ${req.body.dataset}`);
      }
      const res = await workspaceManager.resetWorkspace(req.params.wsId, req.body.dataset);
      req.log.info(
        {
          event: 'workspace.reset',
          wsIdHash: ipHasher.tokenHash(req.params.wsId),
          dataset: req.body.dataset,
        },
        'Workspace reset',
      );
      return res;
    },
  );

  app.post<{ Params: { wsId: string }; Body: ExecRequest }>(
    '/api/workspaces/:wsId/exec',
    {
      schema: { params: wsIdParamsSchema, body: execBodySchema },
      config: rateLimitEnabled ? { rateLimit: { ...ROUTE_RATE_LIMITS.exec } } : undefined,
      preHandler: async (req) => {
        await requireWorkspacePage(req);
        if (answers.isFull(limitedClient(req))) {
          const message =
            'Your last answers are still on their way. Please retry in a few seconds.';
          throw new ApiError(429, 'ANSWERS_UNREAD', message, 5);
        }
      },
    },
    async (req, reply): Promise<ExecResponse> => {
      const execReq: ExecRequest = {
        sql: req.body.sql,
        session: req.body.session ?? 'A',
        stopOnError: req.body.stopOnError ?? true,
        ...(req.body.settings ? { settings: req.body.settings } : {}),
      };
      req.log.info(
        {
          wsIdHash: ipHasher.tokenHash(req.params.wsId),
          session: execReq.session,
          ...sqlLogMeta(execReq.sql, ipHasher),
        },
        'Executing SQL batch',
      );
      const answer = answers.open(limitedClient(req));
      finished(reply.raw, () => answer.close());
      const ws = workspaceManager.getWorkspace(req.params.wsId);
      const { resets } = ws;
      return whileSilent(req, EXEC_SLOT_WAIT_MS + config.EXEC_TIMEOUT_MS, async () => {
        const release = await execSlots.take(limitedClient(req));
        try {
          // The query was meant for the database before the reset, or nobody waits for it any more.
          if (ws.resets !== resets || req.raw.socket.destroyed) {
            throw new ApiError(
              409,
              'WORKSPACE_BUSY',
              'The workspace was reset before the query ran',
            );
          }
          return await execEngine.execute(req.params.wsId, execReq, answer);
        } finally {
          release();
        }
      });
    },
  );

  app.post<{ Params: { wsId: string }; Body: ImportRequest }>(
    '/api/workspaces/:wsId/import',
    {
      bodyLimit: IMPORT_BODY_LIMIT_BYTES,
      schema: { params: wsIdParamsSchema, body: importBodySchema },
      config: rateLimitEnabled ? { rateLimit: { ...ROUTE_RATE_LIMITS.import } } : undefined,
      onRequest: async (req, reply) => {
        // Reject oversized Content-Length and nonexistent workspaces before buffering 7 MB body
        const rawContentLength = req.headers['content-length'];
        if (typeof rawContentLength === 'string') {
          const contentLength = Number(rawContentLength);
          if (Number.isFinite(contentLength) && contentLength > IMPORT_BODY_LIMIT_BYTES) {
            return reply
              .code(413)
              .send(formatApiError('PAYLOAD_TOO_LARGE', 'Request body exceeds 6 MB limit'));
          }
        }

        const wsId = (req.params as { wsId?: string } | undefined)?.wsId;
        if (!wsId || !/^[a-z2-7]{8,64}$/.test(wsId)) {
          return reply
            .code(400)
            .send(formatApiError('VALIDATION_ERROR', 'Invalid workspace identifier'));
        }
        // Ownership cookie (AUTHZ-001): a missing/wrong cookie must look exactly like an
        // unknown wsId (same 404) and must run BEFORE the getWorkspace existence probe so it
        // never reveals whether the workspace exists.
        await requireWorkspacePage(req);
        // Throws 404 WORKSPACE_NOT_FOUND / WORKSPACE_EXPIRED before reading request body
        workspaceManager.getWorkspace(wsId);

        const clientKey = ipHasher.key(req.ip || 'unknown');
        const perClient = activeImportsByKey.get(clientKey) ?? 0;
        if (perClient >= MAX_CONCURRENT_IMPORTS_PER_IP) {
          void reply.header('Retry-After', '5');
          return reply
            .code(429)
            .send(
              formatApiError(
                'IMPORT_CONCURRENCY_LIMIT',
                'Another import is already in progress for this client. Wait for it to finish.',
              ),
            );
        }
        if (activeImportsGlobal >= MAX_CONCURRENT_IMPORTS_GLOBAL) {
          void reply.header('Retry-After', '5');
          return reply
            .code(503)
            .send(
              formatApiError(
                'IMPORT_BUSY',
                'Server is busy processing other imports. Please retry in a few seconds.',
              ),
            );
        }

        activeImportsGlobal += 1;
        activeImportsByKey.set(clientKey, perClient + 1);
        importSlotReleases.set(req, () => {
          activeImportsGlobal = Math.max(0, activeImportsGlobal - 1);
          const cur = activeImportsByKey.get(clientKey) ?? 1;
          if (cur <= 1) {
            activeImportsByKey.delete(clientKey);
          } else {
            activeImportsByKey.set(clientKey, cur - 1);
          }
        });
      },
      preHandler: async (req, reply) => {
        const bytes = Buffer.byteLength(req.body.sql, 'utf8');
        if (req.body.sql.length > IMPORT_SQL_MAX_BYTES || bytes > IMPORT_SQL_MAX_BYTES) {
          throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Imported SQL exceeds 6 MB limit');
        }
        if (!rateLimitEnabled) {
          return;
        }
        if (loadtestAllowIps.has(unwrapMappedIpv4(req.ip || ''))) {
          return;
        }
        const decision = importByteBudget.consume(ipHasher.key(req.ip || 'unknown'), bytes);
        if (!decision.allowed) {
          req.log.warn(
            {
              event: 'import.budget_exceeded',
              wsIdHash: ipHasher.tokenHash(req.params.wsId),
              retryAfterSec: decision.retryAfterSec,
            },
            'Import byte budget exceeded',
          );
          void reply.header('Retry-After', String(decision.retryAfterSec));
          const budgetMb = Math.round(config.IMPORT_BYTE_BUDGET_PER_HOUR / (1024 * 1024));
          return reply
            .code(429)
            .send(
              formatApiError(
                'IMPORT_BYTE_BUDGET_EXCEEDED',
                `Import byte budget (${budgetMb} MB/hour) exceeded. Retry in ${decision.retryAfterSec} seconds.`,
              ),
            );
        }
      },
    },
    async (req): Promise<ImportResponse> => {
      const importReq: ImportRequest = {
        sql: req.body.sql,
        mode: req.body.mode ?? 'fresh',
      };
      req.log.info(
        {
          wsIdHash: ipHasher.tokenHash(req.params.wsId),
          mode: importReq.mode,
          ...sqlLogMeta(importReq.sql, ipHasher),
        },
        'Importing SQL file',
      );
      // From here on the place belongs to the import and not to the connection: when the visitor
      // leaves, the hooks do not run, and the import still works on until it sees that.
      const release = importSlotReleases.get(req);
      importSlotReleases.delete(req);
      try {
        return await whileSilent(req, config.IMPORT_TIMEOUT_MS, () =>
          importEngine.importSql(req.params.wsId, importReq),
        );
      } finally {
        release?.();
      }
    },
  );

  app.get<{ Params: { wsId: string } }>(
    '/api/workspaces/:wsId/export',
    {
      schema: { params: wsIdParamsSchema },
      config: rateLimitEnabled ? { rateLimit: { ...ROUTE_RATE_LIMITS.export } } : undefined,
      preHandler: requireWorkspacePage,
    },
    async (req, reply) => {
      const { file, cancel } = await exportEngine.start(req.params.wsId, limitedClient(req));
      // Ends a statement that is still running when the visitor cancels the download.
      reply.raw.once('close', () => void cancel());
      if (reply.raw.destroyed) void cancel();
      return reply
        .type('application/sql; charset=utf-8')
        .header('content-disposition', 'attachment; filename="export.sql"')
        .send(file);
    },
  );

  app.get<{ Params: { wsId: string } }>(
    '/api/workspaces/:wsId/schema',
    {
      schema: { params: wsIdParamsSchema },
      config: rateLimitEnabled ? { rateLimit: { ...ROUTE_RATE_LIMITS.schema } } : undefined,
      preHandler: requireWorkspacePage,
    },
    async (req, reply): Promise<SchemaTree> => {
      const ws = workspaceManager.getWorkspace(req.params.wsId);
      for (;;) {
        const { resets } = ws;
        const tree = await introspectWorkspaceSchema(adminPool, ws.database, resets);
        // A reset in the meantime: these tables are gone.
        if (ws.resets !== resets) continue;
        const answer = answers.open(limitedClient(req));
        finished(reply.raw, () => answer.close());
        if (!answer.take(jsonBytes(tree))) throw schemaBusy();
        return { ...tree, txOpen: ws.sessions.A?.txOpen ?? false };
      }
    },
  );

  app.post<{ Params: { wsId: string; session: SessionId } }>(
    '/api/workspaces/:wsId/sessions/:session/kill',
    {
      schema: { params: killParamsSchema },
      config: rateLimitEnabled ? { rateLimit: { ...ROUTE_RATE_LIMITS.kill } } : undefined,
      preHandler: requireWorkspacePage,
    },
    async (req): Promise<OkResponse> => {
      await workspaceManager.killSessionQuery(req.params.wsId, req.params.session);
      return { ok: true };
    },
  );

  app.post<{ Params: { wsId: string } }>(
    '/api/workspaces/:wsId/close',
    {
      schema: { params: wsIdParamsSchema },
      config: rateLimitEnabled ? { rateLimit: { ...ROUTE_RATE_LIMITS.close } } : undefined,
      preHandler: requireWorkspaceCookie,
    },
    async (req): Promise<OkResponse> => {
      // The leave beacon. A reload sends it too, so nothing is dropped here: the workspace gets
      // the grace time once no page is left. The body is the page id; pages from before 0.6.0
      // send none.
      const pagesOpen = workspaceManager.pageLeft(req.params.wsId, req.body);
      req.log.info(
        {
          event: 'workspace.leave',
          wsIdHash: ipHasher.tokenHash(req.params.wsId),
          pagesOpen,
        },
        'Page left the workspace',
      );
      return { ok: true };
    },
  );

  app.delete<{ Params: { wsId: string } }>(
    '/api/workspaces/:wsId',
    {
      schema: { params: wsIdParamsSchema },
      config: rateLimitEnabled
        ? { rateLimit: { ...ROUTE_RATE_LIMITS.deleteWorkspace } }
        : undefined,
      preHandler: requireWorkspacePage,
    },
    async (req, reply): Promise<OkResponse> => {
      await workspaceManager.deleteWorkspace(req.params.wsId);
      void reply.header(
        'set-cookie',
        buildWorkspaceCookieClearHeader(req.params.wsId, req.protocol === 'https'),
      );
      req.log.info(
        {
          event: 'workspace.delete',
          wsIdHash: ipHasher.tokenHash(req.params.wsId),
          via: 'delete',
        },
        'Workspace deleted',
      );
      return { ok: true };
    },
  );

  app.addHook('onClose', async () => {
    importByteBudget.stopPruner();
    await workspaceManager.closeAllWorkspaces(false);
    if (ownsPool) {
      await adminPool.end();
    }
  });

  return {
    app,
    adminPool,
    datasets,
    workspaceManager,
    execEngine,
    importEngine,
    ipHasher,
    workspaceCookieKey,
  };
}
