import type {
  ApiErrorResponse,
  CreateWorkspaceResponse,
  DatasetMeta,
  EngineAdapter,
  ExecRequest,
  ExecResponse,
  HealthResponse,
  ImportRequest,
  ImportResponse,
  OkResponse,
  ResetWorkspaceResponse,
  SchemaTree,
  SessionId,
} from '@sql-scratchpad/shared';

export class ApiHttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterSec?: number;

  constructor(status: number, code: string, message: string, retryAfterSec?: number) {
    super(message);
    this.name = 'ApiHttpError';
    this.status = status;
    this.code = code;
    this.retryAfterSec = retryAfterSec;
  }
}

export function parseRetryAfterSeconds(raw: string | null | undefined): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const secs = Number(trimmed);
    return Number.isFinite(secs) && secs > 0 ? secs : undefined;
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    const diffSec = Math.ceil((dateMs - Date.now()) / 1000);
    return diffSec > 0 ? diffSec : undefined;
  }
  return undefined;
}

const MAX_SCHEMA_RETRIES = 3;

export class WorkspaceExpiredError extends ApiHttpError {
  constructor(message = 'Workspace expired') {
    super(404, 'WORKSPACE_NOT_FOUND', message);
    this.name = 'WorkspaceExpiredError';
  }
}

type FetchLike = typeof fetch;

/** 32 random hex digits. Not crypto.randomUUID(): that one needs HTTPS, which a LAN host may lack. */
function createPageId(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

interface MariaDbAdapterOptions {
  baseUrl?: string;
  fetchImpl?: FetchLike;
  initialWsId?: string | null;
  initialDatabase?: string | null;
}

export class MariaDbAdapter implements EngineAdapter {
  readonly id = 'mariadb' as const;

  /** Tells the server which pages have the workspace open, so a reload does not end it. */
  private readonly pageId = createPageId();
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private wsId: string | null;
  private database: string | null;

  constructor(options: MariaDbAdapterOptions = {}) {
    this.baseUrl = (options.baseUrl ?? '/api').replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.wsId = options.initialWsId ?? null;
    this.database = options.initialDatabase ?? null;
  }

  getWorkspaceId(): string | null {
    return this.wsId;
  }

  getDatabase(): string | null {
    return this.database;
  }

  attach(wsId: string, database: string | null = null): void {
    this.wsId = wsId;
    this.database = database;
  }

  async fetchHealth(): Promise<HealthResponse> {
    return this.request<HealthResponse>('/health', { method: 'GET' });
  }

  async fetchDatasets(): Promise<DatasetMeta[]> {
    return this.request<DatasetMeta[]>('/datasets', { method: 'GET' });
  }

  async open(datasetId: string): Promise<void> {
    const res = await this.request<CreateWorkspaceResponse>('/workspaces', {
      method: 'POST',
      body: JSON.stringify({ dataset: datasetId }),
    });
    this.wsId = res.wsId;
    this.database = res.database;
  }

  async exec(req: ExecRequest): Promise<ExecResponse> {
    const wsId = this.requireWorkspace();
    return this.request<ExecResponse>(`/workspaces/${encodeURIComponent(wsId)}/exec`, {
      method: 'POST',
      body: JSON.stringify(req),
    });
  }

  async importSql(req: ImportRequest): Promise<ImportResponse> {
    const wsId = this.requireWorkspace();
    return this.request<ImportResponse>(`/workspaces/${encodeURIComponent(wsId)}/import`, {
      method: 'POST',
      body: JSON.stringify(req),
    });
  }

  /** The whole workspace as a .sql file. Throws rather than return half a database. */
  async exportSql(): Promise<Blob> {
    const wsId = this.requireWorkspace();
    const path = `/workspaces/${encodeURIComponent(wsId)}/export`;
    const file = await (await this.send(path, { method: 'GET' })).blob();
    const end = (await file.slice(-200).text()).trimEnd().split('\n').at(-1);
    if (end !== '-- Export complete') {
      const reason = /^-- Export failed: (.*)/.exec(end ?? '')?.[1] ?? 'the connection was lost';
      throw new Error(`${reason}. Nothing was saved.`);
    }
    return file;
  }

  async schema(): Promise<SchemaTree> {
    for (let retries = 0; ; retries += 1) {
      const path = `/workspaces/${encodeURIComponent(this.requireWorkspace())}/schema`;
      try {
        const tree = await this.request<SchemaTree>(path, { method: 'GET' });
        this.database = tree.database;
        return tree;
      } catch (err) {
        const busy = err instanceof ApiHttpError && err.code === 'SCHEMA_BUSY';
        if (!busy || retries === MAX_SCHEMA_RETRIES) throw err;
        await new Promise((resolve) => setTimeout(resolve, (err.retryAfterSec ?? 2) * 1000));
      }
    }
  }

  async reset(datasetId: string): Promise<void> {
    const wsId = this.requireWorkspace();
    const res = await this.request<ResetWorkspaceResponse>(
      `/workspaces/${encodeURIComponent(wsId)}/reset`,
      {
        method: 'POST',
        body: JSON.stringify({ dataset: datasetId }),
      },
    );
    this.database = res.database;
  }

  async kill(session: SessionId = 'A'): Promise<void> {
    const wsId = this.requireWorkspace();
    await this.request<OkResponse>(
      `/workspaces/${encodeURIComponent(wsId)}/sessions/${encodeURIComponent(session)}/kill`,
      { method: 'POST' },
    );
  }

  /** Tell the server that this page is going away. It may be a reload, so the id stays. */
  leaveWithBeacon(): void {
    if (!this.wsId || typeof navigator.sendBeacon !== 'function') return;
    navigator.sendBeacon(
      `${this.baseUrl}/workspaces/${encodeURIComponent(this.wsId)}/close`,
      this.pageId,
    );
  }

  async close(): Promise<void> {
    if (!this.wsId) return;
    const wsId = this.wsId;
    this.wsId = null;
    this.database = null;
    try {
      await this.request<OkResponse>(`/workspaces/${encodeURIComponent(wsId)}`, {
        method: 'DELETE',
      });
    } catch (err) {
      if (err instanceof WorkspaceExpiredError) return;
      throw err;
    }
  }

  private requireWorkspace(): string {
    if (!this.wsId) {
      throw new WorkspaceExpiredError('No active workspace');
    }
    return this.wsId;
  }

  private async request<T>(path: string, init: RequestInit): Promise<T> {
    return (await (await this.send(path, init)).json()) as T;
  }

  private async send(path: string, init: RequestInit): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('x-page-id', this.pageId);
    if (init.body !== undefined && !headers.has('content-type')) {
      headers.set('content-type', 'application/json');
    }
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      ...init,
      headers,
    });
    if (!response.ok) {
      let code = 'HTTP_ERROR';
      let message = `Request failed with status ${response.status}`;
      try {
        const body = (await response.json()) as Partial<ApiErrorResponse>;
        if (body.error?.code) code = body.error.code;
        if (body.error?.message) message = body.error.message;
      } catch {
        // Non-JSON error body
      }
      const retryAfterSec = parseRetryAfterSeconds(response.headers.get('retry-after'));
      if (response.status === 404) {
        throw new WorkspaceExpiredError(message);
      }
      throw new ApiHttpError(response.status, code, message, retryAfterSec);
    }
    return response;
  }
}
