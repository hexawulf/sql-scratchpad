import { computed, ref, type Ref } from 'vue';
import type {
  DatasetMeta,
  ExecResponse,
  SchemaTree as SchemaTreeData,
  SessionSettings,
  StatementResult,
} from '@sql-scratchpad/shared';
import { MariaDbAdapter, WorkspaceExpiredError } from '../engines/mariadb';
import type {
  AppSettings,
  EditorTab,
  HistoryEntry,
  PersistedStateV1,
  StatusLogEntry,
} from '../types/state';
import { MAX_HISTORY_ENTRIES } from '../utils/storage';
import { changesDatabase, containsDdlStatement, mayChangeDatabase } from '../utils/sql-statement';
import {
  formatApiErrorForUser,
  formatNoticeLine,
  formatStatementStatusLines,
} from '../utils/status-format';
import { useImportExport } from './use-import-export';
import { useWindowSync } from './use-window-sync';

interface WorkspaceDeps {
  persisted: PersistedStateV1 | null;
  firstVisitDefault: boolean;
  onFirstVisitDataset: (datasetId: string) => void;
  settings: AppSettings;
  tabs: Ref<EditorTab[]>;
  activeTabId: Ref<string>;
  historyEntries: Ref<HistoryEntry[]>;
  resultTab: Ref<'grid' | 'messages' | 'plan'>;
  makeTabId: () => string;
  renameShownTab: (id: string) => void;
}

function summarizeResults(results: StatementResult[]): string {
  if (results.length === 0) return 'No statements';
  const errors = results.filter((r) => r.kind === 'error').length;
  if (errors > 0) return `${results.length} stmt(s), ${errors} error(s)`;
  const last = results[results.length - 1]!;
  if (last.kind === 'rows') {
    return `${results.length} stmt(s), ${last.rowCount ?? last.rows?.length ?? 0} row(s)`;
  }
  return `${results.length} stmt(s), ${last.affectedRows ?? 0} affected`;
}

/** Owns the MariaDB workspace lifecycle, SQL execution, and status log. */
export function useWorkspace(deps: WorkspaceDeps) {
  const { persisted, settings, tabs, activeTabId, historyEntries, resultTab } = deps;

  const adapter = new MariaDbAdapter({ initialWsId: persisted?.wsId ?? null });

  const datasets = ref<DatasetMeta[]>([]);
  const currentDataset = ref(persisted?.dataset ?? 'empty');
  const wsId = ref<string | null>(persisted?.wsId ?? null);
  const schema = ref<SchemaTreeData | null>(null);
  const schemaLoading = ref(false);
  const showWelcome = ref(!persisted);
  const dbChanged = ref(persisted?.dbChanged ?? false);
  const statusEntries = ref<StatusLogEntry[]>([]);
  let nextStatusId = 1;
  const running = ref(false);
  const txOpen = ref(false);
  const errorLine = ref<number | null>(null);
  const bannerNotice = ref<string | null>(null);
  const errorBanner = ref<string | null>(null);
  /** The last banner text that came from the API. A workspace that opens clears only this one. */
  let apiBanner: string | null = null;
  const workspaceError = ref<string | null>(null);
  const maintenanceMode = ref(false);
  let bootstrapPromise: Promise<void> | null = null;
  const lastResults = ref<StatementResult[]>([]);
  const selectedResultIdx = ref(0);
  const resetGeneration = ref(0);

  const rowResultSets = computed(() =>
    lastResults.value.map((res, idx) => ({ res, idx })).filter((item) => item.res.kind === 'rows'),
  );

  const activeResult = computed<StatementResult | null>(() => {
    const matched = rowResultSets.value.find((item) => item.idx === selectedResultIdx.value);
    return (matched ?? rowResultSets.value.at(-1))?.res ?? null;
  });

  function pushStatus(entry: Omit<StatusLogEntry, 'id'>): void {
    statusEntries.value.push({ id: nextStatusId++, ...entry });
  }

  async function waitForBootstrap(): Promise<void> {
    if (bootstrapPromise) await bootstrapPromise;
  }

  const windowSync = useWindowSync(
    persisted,
    {
      wsId,
      currentDataset,
      dbChanged,
      txOpen,
      running,
      tabs,
      activeTabId,
      historyEntries,
      settings,
    },
    {
      ready: waitForBootstrap,
      makeTabId: deps.makeTabId,
      renameShownTab: deps.renameShownTab,
      refreshSchema: () => void refreshSchema(false),
      changeWorkspace: (id) => {
        adapter.leaveWithBeacon();
        adapter.attach(id);
      },
    },
  );
  const { noteDatabase } = windowSync;

  function surfaceApiError(prefix: string, err: unknown, workspaceFailed = false): string {
    const { message, isRateLimitOrCapacity } = formatApiErrorForUser(err);
    pushStatus(formatNoticeLine(`${prefix}: ${message}`, 'error'));
    if (isRateLimitOrCapacity) errorBanner.value = apiBanner = message;
    if (workspaceFailed || (!schema.value && isRateLimitOrCapacity)) workspaceError.value = message;
    return message;
  }

  function clearApiBanner(): void {
    if (errorBanner.value === apiBanner) errorBanner.value = null;
  }

  async function openWorkspace(dataset: string): Promise<void> {
    await adapter.open(dataset);
    noteDatabase(
      { wsId: adapter.getWorkspaceId(), dataset, dbChanged: false, txOpen: false },
      true,
    );
  }

  async function recreateWorkspaceWithNotice(datasetId = currentDataset.value): Promise<void> {
    await openWorkspace(datasetId);
    workspaceError.value = null;
    errorBanner.value = null;
    const msg = `Workspace expired — fresh copy of ${datasetId} loaded`;
    bannerNotice.value = msg;
    pushStatus(formatNoticeLine(msg, 'notice'));
    await refreshSchema(false);
  }

  async function recreateOrReport(): Promise<void> {
    try {
      await recreateWorkspaceWithNotice();
    } catch (err) {
      surfaceApiError('Workspace creation failed', err, true);
    }
  }

  async function orRecreate<T>(call: () => Promise<T>, datasetId?: string): Promise<T> {
    try {
      return await call();
    } catch (err) {
      if (!(err instanceof WorkspaceExpiredError)) throw err;
      await recreateWorkspaceWithNotice(datasetId);
      return call();
    }
  }

  async function refreshSchema(allowAutoRecreate = true, waitBootstrap = false): Promise<void> {
    if (waitBootstrap) await waitForBootstrap();
    schemaLoading.value = true;
    try {
      schema.value = await adapter.schema();
      workspaceError.value = null;
    } catch (err) {
      if (err instanceof WorkspaceExpiredError && allowAutoRecreate) return recreateOrReport();
      schema.value = null;
      surfaceApiError('Failed to load schema', err, true);
    } finally {
      schemaLoading.value = false;
    }
  }

  const importExport = useImportExport({
    adapter,
    currentDataset,
    schema,
    txOpen,
    running,
    showWelcome,
    resultTab,
    errorLine,
    bannerNotice,
    errorBanner,
    workspaceError,
    lastResults,
    waitForBootstrap,
    openWorkspace,
    orRecreate,
    refreshSchema,
    noteDatabase,
    pushStatus,
    surfaceApiError: (prefix, err, opts) => surfaceApiError(prefix, err, opts?.workspaceFailed),
  });

  async function bootstrap(): Promise<void> {
    try {
      const health = await adapter.fetchHealth();
      if (health.status === 'maintenance') {
        maintenanceMode.value = true;
        const maintMsg =
          'SQL Scratchpad is currently in maintenance mode. Please try again shortly.';
        workspaceError.value = maintMsg;
        pushStatus(formatNoticeLine(maintMsg, 'error'));
        return;
      }
    } catch {
      // Health check failure falls through to normal dataset/workspace error handling
    }

    try {
      datasets.value = await adapter.fetchDatasets();
      if (deps.firstVisitDefault && !wsId.value) {
        const preferred = datasets.value.some((d) => d.id === 'sample-campus')
          ? 'sample-campus'
          : datasets.value.some((d) => d.id === 'sample-library')
            ? 'sample-library'
            : (datasets.value[0]?.id ?? 'empty');
        currentDataset.value = preferred;
        deps.onFirstVisitDataset(preferred);
      } else if (
        datasets.value.length > 0 &&
        !datasets.value.some((d) => d.id === currentDataset.value)
      ) {
        currentDataset.value = datasets.value.some((d) => d.id === 'empty')
          ? 'empty'
          : datasets.value[0]!.id;
      }
    } catch (err) {
      surfaceApiError('Failed to load datasets', err);
    }

    if (wsId.value) {
      adapter.attach(wsId.value);
      try {
        schemaLoading.value = true;
        schema.value = await adapter.schema();
        txOpen.value = schema.value.txOpen;
        schemaLoading.value = false;
        workspaceError.value = null;
        clearApiBanner();
        pushStatus(formatNoticeLine(`Connected to workspace ${schema.value.database}.`, 'notice'));
        return;
      } catch (err) {
        schemaLoading.value = false;
        if (err instanceof WorkspaceExpiredError) return recreateOrReport();
        surfaceApiError('Reconnect error', err, true);
        return;
      }
    }

    try {
      await openWorkspace(currentDataset.value);
      workspaceError.value = null;
      clearApiBanner();
      await refreshSchema(false);
      pushStatus(
        formatNoticeLine(
          `Workspace ready (${schema.value?.database ?? currentDataset.value}).`,
          'notice',
        ),
      );
    } catch (err) {
      surfaceApiError('Workspace creation failed', err, true);
    }
  }

  function startBootstrap(): void {
    bootstrapPromise = bootstrap().finally(() => {
      bootstrapPromise = null;
    });
  }

  function currentSessionSettings(): SessionSettings {
    const { safeUpdates, onlyFullGroupBy, strict, isolation, autocommit } = settings;
    return { safeUpdates, onlyFullGroupBy, strict, isolation, autocommit };
  }

  async function executeSql(
    sqlText: string,
    options: {
      lineOffset?: number;
      recordHistory?: boolean;
      echoSqlInStatus?: boolean;
      markDbChanged?: boolean;
      keepResultTab?: boolean;
    } = {},
  ): Promise<ExecResponse | null> {
    const trimmed = sqlText.trim();
    if (!trimmed) return null;
    // Run pressed right after a dataset was picked: wait for that dataset, do not drop the run.
    const earlierReset = pendingReset;
    await waitForBootstrap();
    await earlierReset;
    if (running.value) return null;

    const lineOffset = options.lineOffset ?? 0;
    const trackChange = options.markDbChanged !== false;
    const tabId = activeTabId.value;
    running.value = true;
    errorLine.value = null;

    if (options.echoSqlInStatus) {
      pushStatus(formatNoticeLine(`Session toggle: ${trimmed}`, 'notice'));
    }

    try {
      if (!adapter.getWorkspaceId()) {
        await openWorkspace(currentDataset.value);
        await refreshSchema(false);
      }

      if (trackChange && !dbChanged.value && mayChangeDatabase(trimmed)) {
        noteDatabase({ dbChanged: true }, false);
      }
      const response = await orRecreate(() =>
        adapter.exec({
          sql: trimmed,
          session: 'A',
          stopOnError: settings.stopOnError,
          settings: currentSessionSettings(),
        }),
      );

      errorBanner.value = null;
      workspaceError.value = null;

      const changed = trackChange && changesDatabase(response.results);
      const tablesChanged = trackChange && containsDdlStatement(response.results);
      if (tablesChanged || (changed && !dbChanged.value) || txOpen.value !== response.txOpen) {
        noteDatabase(
          { txOpen: response.txOpen, ...(changed ? { dbChanged: true } : {}) },
          tablesChanged,
        );
      }
      lastResults.value = response.results;
      importExport.lastImportSummary.value = null;
      showWelcome.value = false;

      if (response.sessionReplaced) {
        const msg =
          'New database session. Open transactions, temporary tables and @variables are gone.';
        bannerNotice.value = msg;
        pushStatus(formatNoticeLine(msg, 'warning'));
      }

      for (const res of response.results) {
        for (const line of formatStatementStatusLines(res)) {
          pushStatus(line);
        }
      }

      const firstErr = response.results.find((r) => r.kind === 'error');
      if (firstErr && activeTabId.value === tabId) {
        errorLine.value = Math.max(1, firstErr.startLine + lineOffset);
      }

      const lastRowSet = rowResultSets.value.at(-1);
      if (firstErr) {
        resultTab.value = 'messages';
      } else if (!options.keepResultTab && lastRowSet) {
        selectedResultIdx.value = lastRowSet.idx;
        resultTab.value = 'grid';
      }

      if (options.recordHistory !== false) {
        const entry: HistoryEntry = {
          ts: new Date().toISOString(),
          engine: 'mariadb',
          dataset: currentDataset.value,
          sql: trimmed,
          summary: summarizeResults(response.results),
        };
        historyEntries.value = [entry, ...historyEntries.value].slice(0, MAX_HISTORY_ENTRIES);
      }

      if (tablesChanged) await refreshSchema(false);
      return response;
    } catch (err) {
      surfaceApiError('Execution failed', err, !schema.value);
      return null;
    } finally {
      running.value = false;
    }
  }

  async function handleStopClick(): Promise<void> {
    if (!running.value) return;
    try {
      await adapter.kill('A');
      pushStatus(formatNoticeLine('Sent KILL QUERY to session A.', 'warning'));
    } catch (err) {
      pushStatus(formatNoticeLine(`Stop failed: ${(err as Error).message}`, 'error'));
    }
  }

  let pendingReset: Promise<boolean> | null = null;

  function resetWorkspaceTo(datasetId: string): Promise<boolean> {
    const reset = resetNow(datasetId, pendingReset).finally(() => {
      if (pendingReset === reset) pendingReset = null;
    });
    pendingReset = reset;
    return reset;
  }

  async function resetNow(datasetId: string, earlier: Promise<boolean> | null): Promise<boolean> {
    await waitForBootstrap();
    await earlier;
    if (running.value) return false;
    running.value = true;
    errorLine.value = null;
    try {
      try {
        await adapter.reset(datasetId);
      } catch (err) {
        if (!(err instanceof WorkspaceExpiredError)) throw err;
        await openWorkspace(datasetId);
      }
      errorBanner.value = null;
      workspaceError.value = null;
      noteDatabase({ dataset: datasetId, dbChanged: false, txOpen: false }, true);
      resetGeneration.value += 1;
      lastResults.value = [];
      importExport.lastImportSummary.value = null;
      await refreshSchema(false);
      pushStatus(formatNoticeLine(`Database reset to dataset "${datasetId}".`, 'notice'));
      return true;
    } catch (err) {
      surfaceApiError('Reset failed', err, !schema.value);
      return false;
    } finally {
      running.value = false;
    }
  }

  function datasetTitle(id: string): string {
    return datasets.value.find((d) => d.id === id)?.title ?? id;
  }

  async function exportForShare(): Promise<string> {
    await waitForBootstrap();
    return (await adapter.exportSql()).text();
  }

  return {
    adapter,
    datasets,
    currentDataset,
    wsId,
    schema,
    schemaLoading,
    showWelcome,
    dbChanged,
    statusEntries,
    running,
    txOpen,
    errorLine,
    bannerNotice,
    errorBanner,
    workspaceError,
    maintenanceMode,
    lastResults,
    selectedResultIdx,
    resetGeneration,
    rowResultSets,
    activeResult,
    pushStatus,
    waitForBootstrap,
    startBootstrap,
    refreshSchema,
    executeSql,
    handleStopClick,
    resetWorkspaceTo,
    datasetTitle,
    exportForShare,
    ...importExport,
    ...windowSync,
  };
}
