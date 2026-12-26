<script setup lang="ts">
import {
  computed,
  defineAsyncComponent,
  nextTick,
  onBeforeUnmount,
  onMounted,
  reactive,
  ref,
  watch,
} from 'vue';
import { Pane, Splitpanes } from 'splitpanes';
import type {
  DatasetMeta,
  ExecResponse,
  ImportMode,
  ImportResponse,
  SchemaTree as SchemaTreeData,
  SessionSettings,
  StatementResult,
} from '@sql-scratchpad/shared';
import { MariaDbAdapter, WorkspaceExpiredError } from './engines/mariadb';
import type {
  AppSettings,
  EditorTab,
  HistoryEntry,
  IsolationLevel,
  StatusLogEntry,
} from './types/state';
import {
  MAX_HISTORY_ENTRIES,
  STORAGE_KEY,
  buildAutocommitSql,
  buildIsolationSql,
  buildOnlyFullGroupBySql,
  buildSafeUpdatesSql,
  buildStrictModeSql,
  createDefaultSettings,
  loadPersistedState,
  savePersistedState,
} from './utils/storage';
import { changesDatabase, containsDdlStatement, isQueryOnlyScript } from './utils/sql-statement';
import {
  formatApiErrorForUser,
  formatDurationSeconds,
  formatNoticeLine,
  formatStatementStatusLines,
} from './utils/status-format';
import { MAX_IMPORT_BYTES, formatFileSize, openSqlFile, saveSqlFile } from './utils/sql-file';
import { mergeWindows, type Shared } from './utils/window-sync';
import type { SharedQuery } from './utils/share-link';
import { syncSplitterAria } from './utils/splitter-aria';
import SchemaTree from './components/SchemaTree.vue';
import SqlEditor from './components/SqlEditor.vue';
import ResultGrid from './components/ResultGrid.vue';
import MessagesPanel, { type ImportSummaryRecord } from './components/MessagesPanel.vue';
import StatusLog from './components/StatusLog.vue';
import HistoryPanel from './components/HistoryPanel.vue';
import TabBar from './components/TabBar.vue';
import SettingsDrawer from './components/SettingsDrawer.vue';
import AboutModal from './components/AboutModal.vue';
import ImportModal from './components/ImportModal.vue';

const loadShare = () => import('./components/share');
const ShareModal = defineAsyncComponent(async () => (await loadShare()).ShareModal);
const SharedQueryModal = defineAsyncComponent(async () => (await loadShare()).SharedQueryModal);

function makeTabId(): string {
  return `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

const persisted = loadPersistedState();

const adapter = new MariaDbAdapter({
  initialWsId: persisted?.wsId ?? null,
});

const DEFAULT_STARTER_SQL = '-- Pick a dataset or import your own .sql file to get started\n';
const SAMPLE_SQL = '-- Explore the Sample: Library dataset\nSELECT * FROM Books;\n';

const datasets = ref<DatasetMeta[]>([]);
const currentDataset = ref<string>(persisted?.dataset ?? 'empty');
const wsId = ref<string | null>(persisted?.wsId ?? null);
const schema = ref<SchemaTreeData | null>(null);
const schemaLoading = ref(false);
const showWelcome = ref<boolean>(!persisted);
const dbChanged = ref(persisted?.dbChanged ?? false);

const settings = reactive<AppSettings>(persisted?.settings ?? createDefaultSettings());

const initialTabs: EditorTab[] =
  persisted && persisted.tabs.length > 0
    ? persisted.tabs
    : [
        {
          id: 'tab-1', // the same in a second window that opens before the first one saves
          title: 'query_1.sql',
          sql: DEFAULT_STARTER_SQL,
          cursor: 0,
          edited: 0,
        },
      ];

const tabs = ref<EditorTab[]>(initialTabs);
const activeTabId = ref<string>(
  persisted?.activeTab && initialTabs.some((t) => t.id === persisted.activeTab)
    ? persisted.activeTab
    : initialTabs[0]!.id,
);

const historyEntries = ref<HistoryEntry[]>(persisted?.history ?? []);
const statusEntries = ref<StatusLogEntry[]>([]);
let nextStatusId = 1;

const editorTab = ref<'query' | 'history'>('query');
const resultTab = ref<'grid' | 'messages'>('grid');
const settingsOpen = ref(false);
const aboutOpen = ref(false);

// --- Mobile layout (< 768 px) state ---
const isMobile = ref(false);
const mobileMenuOpen = ref(false);
const schemaDrawerOpen = ref(false);
const statusLogExpanded = ref(false);
const moreBtnRef = ref<HTMLButtonElement | null>(null);
const mobileMenuRef = ref<HTMLDivElement | null>(null);
const schemaBtnRef = ref<HTMLButtonElement | null>(null);
const schemaDrawerRef = ref<HTMLDivElement | null>(null);
let mobileMediaQuery: MediaQueryList | null = null;
const handleMobileMediaChange = (e: MediaQueryListEvent | MediaQueryList): void => {
  isMobile.value = e.matches;
  if (!isMobile.value) {
    // Leaving mobile: close any mobile-only overlays so desktop is unaffected.
    mobileMenuOpen.value = false;
    schemaDrawerOpen.value = false;
  }
};

const MAX_OPEN_IN_EDITOR_BYTES = 256 * 1024;

const importFileInputRef = ref<HTMLInputElement | null>(null);
const pendingImportFile = ref<File | null>(null);
const pendingImportSql = ref<string | null>(null);
const pendingImportQueryOnly = ref(false);
const importModalOpen = ref(false);
const importing = ref(false);
const exporting = ref(false);
const importModalError = ref<string | null>(null);
const lastImportSummary = ref<ImportSummaryRecord | null>(null);

const canOpenPendingInEditor = computed(() => {
  const file = pendingImportFile.value;
  return file !== null && file.size <= MAX_OPEN_IN_EDITOR_BYTES;
});

const shareOpen = ref(false);
const sharedQuery = ref<SharedQuery | null>(null);
const openingShared = ref(false);
const sharedError = ref<string | null>(null);

const running = ref(false);
const txOpen = ref(false);
const errorLine = ref<number | null>(null);
const bannerNotice = ref<string | null>(null);
const errorBanner = ref<string | null>(null);
const workspaceError = ref<string | null>(null);
const maintenanceMode = ref(false);
let bootstrapPromise: Promise<void> | null = null;

const lastResults = ref<StatementResult[]>([]);
const selectedResultIdx = ref<number>(0);

const editorRef = ref<InstanceType<typeof SqlEditor> | null>(null);

const activeTab = computed<EditorTab>(() => {
  return tabs.value.find((t) => t.id === activeTabId.value) ?? tabs.value[0]!;
});

const rowResultSets = computed(() =>
  lastResults.value.map((res, idx) => ({ res, idx })).filter((item) => item.res.kind === 'rows'),
);

const activeResult = computed<StatementResult | null>(() => {
  if (rowResultSets.value.length === 0) return null;
  const matched = rowResultSets.value.find((item) => item.idx === selectedResultIdx.value);
  return (matched ?? rowResultSets.value[rowResultSets.value.length - 1])?.res ?? null;
});

function pushStatus(entry: Omit<StatusLogEntry, 'id'>): void {
  statusEntries.value.push({ id: nextStatusId++, ...entry });
}

function applyTheme(theme: 'light' | 'dark'): void {
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.theme = theme;
  }
}

watch(
  () => settings.theme,
  (theme) => applyTheme(theme),
  { immediate: true },
);

/** Tabs in which the visitor has typed in this window. */
const typedTabs = new Set<string>();
let closedTabs = persisted?.closedTabs ?? [];
let historyClearedAt = persisted?.historyClearedAt ?? '';

function touch(tab: EditorTab): void {
  tab.edited = Math.max(Date.now(), tab.edited + 1);
}

/** Takes over what another window has saved. Returns true if this one has something to add. */
function mergeStored(stored: Shared): boolean {
  const active = activeTabId.value;
  const mine = {
    tabs: tabs.value,
    closedTabs,
    history: historyEntries.value,
    historyClearedAt,
  };
  const merged = mergeWindows(mine, stored, typedTabs.has(active) ? active : null, makeTabId);
  const differs = (a: unknown, b: unknown): boolean => JSON.stringify(a) !== JSON.stringify(b);
  if (differs(merged.tabs, tabs.value)) tabs.value = merged.tabs;
  if (differs(merged.history, historyEntries.value)) historyEntries.value = merged.history;
  ({ closedTabs, historyClearedAt } = merged);
  if (merged.moved) {
    typedTabs.add(merged.moved.to);
    editorRef.value?.renameShownTab(merged.moved.to);
    activeTabId.value = merged.moved.to;
  } else if (!merged.tabs.some((t) => t.id === active)) {
    activeTabId.value = merged.tabs[0]!.id;
  }
  const content = (from: Shared): unknown[] => [
    from.tabs.map(({ id, edited }) => `${id} ${edited}`).sort(),
    from.closedTabs,
    from.history,
    from.historyClearedAt,
  ];
  return differs(content(merged), content(stored));
}

const dbEdited = ref(persisted?.dbEdited ?? 0);
let schemaEdited = persisted?.schemaEdited ?? 0;

const databaseState = () => ({
  wsId: wsId.value,
  dataset: currentDataset.value,
  dbChanged: dbChanged.value,
  txOpen: txOpen.value,
  dbEdited: dbEdited.value,
  schemaEdited,
});
type DatabaseState = ReturnType<typeof databaseState>;

function setDatabaseState(state: DatabaseState): void {
  wsId.value = state.wsId;
  currentDataset.value = state.dataset;
  dbChanged.value = state.dbChanged;
  txOpen.value = state.txOpen;
  dbEdited.value = state.dbEdited;
  schemaEdited = state.schemaEdited;
}

/** Another window has changed the database, or has a new one: this window uses it too. */
function takeOverDatabase(): void {
  const stored = loadPersistedState();
  if (!stored?.wsId || stored.dbEdited <= dbEdited.value) return;
  const isOther = stored.wsId !== wsId.value;
  const readTables = isOther || stored.schemaEdited !== schemaEdited;
  if (isOther) {
    adapter.leaveWithBeacon();
    adapter.attach(stored.wsId);
  }
  setDatabaseState(stored);
  if (readTables) void refreshSchema(false);
}

/** Notes what this window did to the database, so that the other windows follow. */
function noteDatabase(
  change: Partial<Pick<DatabaseState, 'wsId' | 'dataset' | 'dbChanged' | 'txOpen'>>,
  tablesChanged: boolean,
): void {
  if (change.wsId === undefined) takeOverDatabase();
  // The fraction keeps two windows apart that open at the same moment.
  const now = Math.max(Date.now() + Math.random(), dbEdited.value + 1);
  setDatabaseState({
    ...databaseState(),
    ...change,
    dbEdited: now,
    ...(tablesChanged ? { schemaEdited: now } : {}),
  });
}

/** Set while this window only takes over what is stored, which it must not write again. */
let nothingToSave = false;

function persistNow(): void {
  if (nothingToSave) return;
  const stored = loadPersistedState();
  if (stored) mergeStored(stored);
  const mine = databaseState();
  const { wsId, dataset, dbChanged, txOpen, dbEdited, schemaEdited } =
    stored && stored.dbEdited > mine.dbEdited ? stored : mine;
  savePersistedState({
    engine: 'mariadb',
    wsId,
    dataset,
    dbChanged,
    txOpen,
    dbEdited,
    schemaEdited,
    tabs: tabs.value,
    closedTabs,
    activeTab: activeTabId.value,
    history: historyEntries.value,
    historyClearedAt,
    settings: { ...settings },
  });
}

/** The other windows of this browser use the same database and the same session. */
function handleOtherWindow(event: StorageEvent): void {
  if (event.key !== STORAGE_KEY || event.newValue === null) return;
  const stored = loadPersistedState();
  if (!stored) return;
  nothingToSave = !mergeStored(stored);
  void nextTick(() => (nothingToSave = false));
  Object.assign(settings, stored.settings);
  void followDatabase();
}

async function followDatabase(): Promise<void> {
  await waitForBootstrap();
  if (!running.value) takeOverDatabase(); // otherwise when the run ends
}

watch([dbEdited, tabs, activeTabId, historyEntries, settings], persistNow, { deep: true });
watch(running, (now) => {
  if (!now) void followDatabase();
});

async function waitForBootstrap(): Promise<void> {
  if (bootstrapPromise) {
    await bootstrapPromise;
  }
}

function surfaceApiError(
  prefix: string,
  err: unknown,
  options: { workspaceFailed?: boolean } = {},
): string {
  const { message, isRateLimitOrCapacity } = formatApiErrorForUser(err);
  pushStatus(formatNoticeLine(`${prefix}: ${message}`, 'error'));
  if (isRateLimitOrCapacity) {
    errorBanner.value = message;
  }
  if (options.workspaceFailed || (!schema.value && isRateLimitOrCapacity)) {
    workspaceError.value = message;
  }
  return message;
}

async function openWorkspace(dataset: string): Promise<void> {
  await adapter.open(dataset);
  const opened = { wsId: adapter.getWorkspaceId(), dataset, dbChanged: false, txOpen: false };
  noteDatabase(opened, true);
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

async function refreshSchema(allowAutoRecreate = true, waitBootstrap = false): Promise<void> {
  if (waitBootstrap) {
    await waitForBootstrap();
  }
  schemaLoading.value = true;
  try {
    schema.value = await adapter.schema();
    workspaceError.value = null;
  } catch (err) {
    if (err instanceof WorkspaceExpiredError && allowAutoRecreate) {
      try {
        await recreateWorkspaceWithNotice();
      } catch (recreateErr) {
        surfaceApiError('Workspace creation failed', recreateErr, { workspaceFailed: true });
      }
      return;
    }
    schema.value = null; // The tree on the screen may be from before a reset.
    surfaceApiError('Failed to load schema', err, { workspaceFailed: true });
  } finally {
    schemaLoading.value = false;
  }
}

async function bootstrap(): Promise<void> {
  try {
    const health = await adapter.fetchHealth();
    if (health.status === 'maintenance') {
      maintenanceMode.value = true;
      const maintMsg = 'SQL Scratchpad is currently in maintenance mode. Please try again shortly.';
      workspaceError.value = maintMsg;
      pushStatus(formatNoticeLine(maintMsg, 'error'));
      return;
    }
  } catch {
    // Health check failure falls through to normal dataset/workspace error handling
  }

  try {
    datasets.value = await adapter.fetchDatasets();
    if (datasets.value.length > 0 && !datasets.value.some((d) => d.id === currentDataset.value)) {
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
      errorBanner.value = null;
      pushStatus(formatNoticeLine(`Connected to workspace ${schema.value.database}.`, 'notice'));
      return;
    } catch (err) {
      schemaLoading.value = false;
      if (err instanceof WorkspaceExpiredError) {
        try {
          await recreateWorkspaceWithNotice();
        } catch (recreateErr) {
          surfaceApiError('Workspace creation failed', recreateErr, { workspaceFailed: true });
        }
        return;
      }
      surfaceApiError('Reconnect error', err, { workspaceFailed: true });
      return;
    }
  }

  try {
    await openWorkspace(currentDataset.value);
    workspaceError.value = null;
    errorBanner.value = null;
    await refreshSchema(false);
    pushStatus(
      formatNoticeLine(
        `Workspace ready (${schema.value?.database ?? currentDataset.value}).`,
        'notice',
      ),
    );
  } catch (err) {
    surfaceApiError('Workspace creation failed', err, { workspaceFailed: true });
  }
}

function currentSessionSettings(): SessionSettings {
  const { safeUpdates, onlyFullGroupBy, strict, isolation, autocommit } = settings;
  return { safeUpdates, onlyFullGroupBy, strict, isolation, autocommit };
}

async function executeSql(
  sqlText: string,
  options: { lineOffset?: number; recordHistory?: boolean; echoSqlInStatus?: boolean } = {},
): Promise<ExecResponse | null> {
  const trimmed = sqlText.trim();
  if (!trimmed) return null;
  await waitForBootstrap();
  if (running.value) return null;

  const lineOffset = options.lineOffset ?? 0;
  const tabId = activeTabId.value;
  running.value = true;
  errorLine.value = null;

  if (options.echoSqlInStatus) {
    pushStatus(formatNoticeLine(`Session toggle: ${trimmed}`, 'notice'));
  }

  const runOnce = async (): Promise<ExecResponse> => {
    return adapter.exec({
      sql: trimmed,
      session: 'A',
      stopOnError: settings.stopOnError,
      settings: currentSessionSettings(),
    });
  };

  try {
    if (!adapter.getWorkspaceId()) {
      await openWorkspace(currentDataset.value);
      await refreshSchema(false);
    }

    let response: ExecResponse;
    try {
      response = await runOnce();
    } catch (err) {
      if (err instanceof WorkspaceExpiredError) {
        await recreateWorkspaceWithNotice();
        response = await runOnce();
      } else {
        throw err;
      }
    }

    errorBanner.value = null;
    workspaceError.value = null;

    const changed = changesDatabase(response.results);
    const tablesChanged = containsDdlStatement(response.results);
    if (tablesChanged || (changed && !dbChanged.value) || txOpen.value !== response.txOpen) {
      noteDatabase(
        { txOpen: response.txOpen, ...(changed ? { dbChanged: true } : {}) },
        tablesChanged,
      );
    }
    lastResults.value = response.results;
    lastImportSummary.value = null;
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

    const rowSets = response.results
      .map((res, idx) => ({ res, idx }))
      .filter((item) => item.res.kind === 'rows');
    if (rowSets.length > 0) {
      selectedResultIdx.value = rowSets[rowSets.length - 1]!.idx;
      resultTab.value = 'grid';
    } else if (firstErr) {
      resultTab.value = 'messages';
    }

    if (options.recordHistory !== false) {
      const summary = summarizeResults(response.results);
      const entry: HistoryEntry = {
        ts: new Date().toISOString(),
        engine: 'mariadb',
        dataset: currentDataset.value,
        sql: trimmed,
        summary,
      };
      historyEntries.value = [entry, ...historyEntries.value].slice(0, MAX_HISTORY_ENTRIES);
    }

    if (tablesChanged) await refreshSchema(false);

    return response;
  } catch (err) {
    surfaceApiError('Execution failed', err, { workspaceFailed: !schema.value });
    return null;
  } finally {
    running.value = false;
  }
}

function summarizeResults(results: StatementResult[]): string {
  if (results.length === 0) return 'No statements';
  const errors = results.filter((r) => r.kind === 'error').length;
  if (errors > 0) {
    return `${results.length} stmt(s), ${errors} error(s)`;
  }
  const last = results[results.length - 1]!;
  if (last.kind === 'rows') {
    return `${results.length} stmt(s), ${last.rowCount ?? last.rows?.length ?? 0} row(s)`;
  }
  return `${results.length} stmt(s), ${last.affectedRows ?? 0} affected`;
}

function handleRunScriptClick(): void {
  const payload = editorRef.value?.getRunPayload() ?? { sql: activeTab.value.sql, lineOffset: 0 };
  void executeSql(payload.sql, { lineOffset: payload.lineOffset });
}

function handleRunStatementClick(): void {
  const payload = editorRef.value?.getStatementPayload();
  if (!payload) return;
  void executeSql(payload.sql, { lineOffset: payload.startLine - 1 });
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

async function handleDatasetChange(newDataset: string): Promise<void> {
  currentDataset.value = newDataset;
  showWelcome.value = false;
  await resetWorkspaceTo(newDataset);
}

async function handleWelcomePickEmpty(): Promise<void> {
  showWelcome.value = false;
  currentDataset.value = 'empty';
  await resetWorkspaceTo('empty');
}

async function handleWelcomePickSample(): Promise<void> {
  showWelcome.value = false;
  currentDataset.value = 'sample-library';
  if (activeTab.value.sql.trim() === '' || activeTab.value.sql === DEFAULT_STARTER_SQL) {
    activeTab.value.sql = SAMPLE_SQL;
    touch(activeTab.value);
  }
  await resetWorkspaceTo('sample-library');
}

function triggerImportPicker(): void {
  if (running.value || importing.value) return;
  const input = importFileInputRef.value;
  if (!input) return;
  input.value = '';
  input.click();
}

function handleImportInputChange(event: Event): void {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (file) {
    handleImportFileSelected(file);
  }
}

function handleImportFileSelected(file: File): void {
  if (running.value || importing.value) return;
  pendingImportFile.value = file;
  pendingImportSql.value = null;
  pendingImportQueryOnly.value = false;
  importModalError.value = null;
  importModalOpen.value = true;

  if (file.size <= MAX_IMPORT_BYTES) {
    void file
      .text()
      .then((text) => {
        if (pendingImportFile.value !== file) return;
        pendingImportSql.value = text;
        pendingImportQueryOnly.value = isQueryOnlyScript(text);
      })
      .catch(() => {
        // Defer read errors to confirm/open action
      });
  }
}

function handleCloseImportModal(): void {
  if (importing.value) return;
  importModalOpen.value = false;
  pendingImportFile.value = null;
  pendingImportSql.value = null;
  pendingImportQueryOnly.value = false;
  importModalError.value = null;
}

function openTab(title: string, sql: string, origin?: EditorTab['origin']): void {
  const tab: EditorTab = { id: makeTabId(), title, sql, cursor: 0, edited: Date.now() };
  if (origin) tab.origin = origin;
  tabs.value.push(tab);
  activeTabId.value = tab.id;
  editorTab.value = 'query';
}

function openSqlInEditorTab(fileName: string, content: string): void {
  openTab(fileName, content);
  showWelcome.value = false;
  pushStatus(formatNoticeLine(`Opened ${fileName}.`, 'notice'));
}

async function handleOpenPendingImportInEditor(): Promise<void> {
  const file = pendingImportFile.value;
  if (!file || importing.value) return;
  try {
    const sqlText = pendingImportSql.value ?? (await file.text());
    openSqlInEditorTab(file.name, sqlText);
    handleCloseImportModal();
  } catch (err) {
    importModalError.value = (err as Error).message || `Failed to read ${file.name}`;
  }
}

async function handleConfirmImport(mode: ImportMode): Promise<void> {
  const file = pendingImportFile.value;
  if (!file) return;
  await waitForBootstrap();
  if (importing.value || running.value) return;
  const sqlText = pendingImportSql.value ?? (await file.text());
  importModalError.value = await importScript(file.name, sqlText, mode);
  if (importModalError.value !== null) return;
  importModalOpen.value = false;
  pendingImportFile.value = null;
  pendingImportSql.value = null;
  pendingImportQueryOnly.value = false;
}

/** Returns the message if the script could not be sent. Errors in the script are in Messages. */
async function importScript(
  name: string,
  sqlText: string,
  mode: ImportMode,
): Promise<string | null> {
  importing.value = true;
  running.value = true;
  errorLine.value = null;

  try {
    const targetDataset = mode === 'fresh' ? 'empty' : currentDataset.value;
    if (!adapter.getWorkspaceId()) {
      await openWorkspace(targetDataset);
    }
    const runImportOnce = async (): Promise<ImportResponse> =>
      adapter.importSql({ sql: sqlText, mode });

    let response: ImportResponse;
    try {
      response = await runImportOnce();
    } catch (err) {
      if (err instanceof WorkspaceExpiredError) {
        await recreateWorkspaceWithNotice(targetDataset);
        response = await runImportOnce();
      } else {
        throw err;
      }
    }

    errorBanner.value = null;
    workspaceError.value = null;

    const sqlBytes = new TextEncoder().encode(sqlText).length;
    lastResults.value = [];
    lastImportSummary.value = {
      fileName: name,
      response,
      ...(!response.ok && sqlBytes <= MAX_OPEN_IN_EDITOR_BYTES ? { sqlText } : {}),
    };
    showWelcome.value = false;
    resultTab.value = 'messages';
    noteDatabase({ dbChanged: true, ...(mode === 'fresh' ? { dataset: 'empty' } : {}) }, true);

    const dur = formatDurationSeconds(response.durationMs);
    const tablesNote =
      response.tablesCreated.length > 0
        ? ` Tables created: ${response.tablesCreated.join(', ')}.`
        : '';

    if (response.ok) {
      pushStatus(
        formatNoticeLine(
          `Imported ${name} (${mode}) in ${dur} second(s): ${response.statementsOk} OK, ${response.skippedCount} skipped, ${response.rewrittenCount} rewritten, ${response.warningsCount} warning(s).${tablesNote}`,
          'notice',
        ),
      );
    } else if (response.error) {
      const errCode =
        response.error.errno !== undefined ? `ERROR ${response.error.errno}` : response.error.code;
      const sqlState = response.error.sqlState ? ` (${response.error.sqlState})` : '';
      pushStatus(
        formatNoticeLine(
          `Import ${name} stopped at stmt #${response.error.index + 1} (line ${response.error.startLine}): ${errCode}${sqlState}: ${response.error.message}`,
          'error',
        ),
      );
      if (response.error.hint) {
        pushStatus(formatNoticeLine(response.error.hint, 'notice'));
      }
      if (response.note) {
        pushStatus(formatNoticeLine(response.note, 'warning'));
      }
    }

    await refreshSchema(false);
    noteDatabase({ txOpen: schema.value?.txOpen ?? false }, false);
    return null;
  } catch (err) {
    return surfaceApiError(`Import failed (${name})`, err, {
      workspaceFailed: !schema.value,
    });
  } finally {
    importing.value = false;
    running.value = false;
  }
}

async function handleExport(): Promise<void> {
  await waitForBootstrap();
  if (exporting.value) return;
  exporting.value = true;
  bannerNotice.value = null;
  try {
    const file = await adapter.exportSql();
    const now = new Date();
    const day = [now.getFullYear(), now.getMonth() + 1, now.getDate()]
      .map((n) => String(n).padStart(2, '0'))
      .join('-');
    const name = `${currentDataset.value}-${day}.sql`;
    if (!(await saveSqlFile(name, file))) return;

    pushStatus(formatNoticeLine(`Exported ${name} (${formatFileSize(file.size)}).`, 'notice'));
    const notes: string[] = [];
    if (txOpen.value) {
      notes.push('A transaction is open: uncommitted changes are not included in the export.');
    }
    if (file.size > MAX_IMPORT_BYTES) {
      notes.push(
        `The exported file is larger than the import limit of this site (${MAX_IMPORT_BYTES / 1024 / 1024} MB).`,
      );
    }
    if (notes.length > 0) {
      bannerNotice.value = notes.join(' ');
      for (const note of notes) pushStatus(formatNoticeLine(note, 'warning'));
    }
  } catch (err) {
    errorBanner.value = `Export failed: ${surfaceApiError('Export failed', err)}`;
  } finally {
    exporting.value = false;
  }
}

async function resetWorkspaceTo(datasetId: string): Promise<boolean> {
  await waitForBootstrap();
  if (running.value) return false;
  running.value = true;
  errorLine.value = null;
  try {
    if (adapter.getWorkspaceId()) {
      try {
        await adapter.reset(datasetId);
      } catch (err) {
        if (err instanceof WorkspaceExpiredError) {
          await openWorkspace(datasetId);
        } else {
          throw err;
        }
      }
    } else {
      await openWorkspace(datasetId);
    }
    errorBanner.value = null;
    workspaceError.value = null;
    noteDatabase({ dataset: datasetId, dbChanged: false, txOpen: false }, true);
    lastResults.value = [];
    lastImportSummary.value = null;
    await refreshSchema(false);
    pushStatus(formatNoticeLine(`Database reset to dataset "${datasetId}".`, 'notice'));
    return true;
  } catch (err) {
    surfaceApiError('Reset failed', err, { workspaceFailed: !schema.value });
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

/** Fails when the page is older than the last deploy, or without a network. */
async function needShare(): Promise<Awaited<ReturnType<typeof loadShare>> | null> {
  try {
    return await loadShare();
  } catch {
    errorBanner.value = 'Sharing could not be loaded. Reload the page and try again.';
    return null;
  }
}

async function handleShare(): Promise<void> {
  shareOpen.value = (await needShare()) !== null;
}

/** Takes a shared query out of the address bar, so that a reload does not ask again. */
async function readSharedLink(): Promise<void> {
  if (!window.location.hash.startsWith('#q=')) return;
  await waitForBootstrap();
  const share = await needShare();
  const { hash, pathname, search } = window.location;
  if (!share || !hash.startsWith('#q=')) return; // still there for a reload, or read already
  window.history.replaceState(window.history.state, '', pathname + search);
  try {
    sharedError.value = null;
    sharedQuery.value = await share.readShareFragment(
      hash,
      datasets.value.map((d) => d.id),
    );
  } catch (err) {
    const msg =
      err instanceof share.ShareLinkError ? err.message : 'This shared link cannot be opened.';
    errorBanner.value = msg;
    pushStatus(formatNoticeLine(msg, 'error'));
  }
}

const sharedEffect = computed(() => {
  const query = sharedQuery.value;
  const replaces = query?.setup !== undefined || query?.dataset !== currentDataset.value;
  if (!replaces) return 'none';
  if (dbChanged.value) return 'loses-work';
  return currentDataset.value === 'empty' ? 'none' : 'replaces';
});

async function handleOpenShared(): Promise<void> {
  const query = sharedQuery.value;
  if (!query || openingShared.value || running.value) return;
  openingShared.value = true;
  sharedError.value = null;
  try {
    if (query.setup !== undefined) {
      sharedError.value = await importScript('shared tables', query.setup, 'fresh');
      if (sharedError.value !== null) return;
      if (lastImportSummary.value?.response.ok === false) {
        errorBanner.value = 'The shared tables were not loaded completely. See Messages.';
      }
      noteDatabase({ dataset: query.dataset }, false);
    } else if (query.dataset !== currentDataset.value) {
      if (!(await resetWorkspaceTo(query.dataset))) {
        sharedError.value = 'The dataset could not be loaded. Try again.';
        return;
      }
    }
    openSqlInEditorTab(query.title.trim() || 'shared.sql', query.sql);
    sharedQuery.value = null;
  } finally {
    openingShared.value = false;
  }
}

function handleUpdateSql(nextSql: string): void {
  activeTab.value.sql = nextSql;
  delete activeTab.value.origin;
  touch(activeTab.value);
  typedTabs.add(activeTabId.value);
  if (errorLine.value !== null) {
    errorLine.value = null;
  }
}

function handleUpdateCursor(offset: number): void {
  activeTab.value.cursor = offset;
}

function handleAddTab(): void {
  openTab(`query_${tabs.value.length + 1}.sql`, '');
}

function handleCloseTab(id: string): void {
  if (tabs.value.length <= 1) return;
  const idx = tabs.value.findIndex((t) => t.id === id);
  if (idx === -1) return;
  tabs.value.splice(idx, 1);
  closedTabs.push(id);
  if (activeTabId.value === id) {
    activeTabId.value = tabs.value[Math.max(0, idx - 1)]!.id;
  }
}

function handleRenameTab(id: string, title: string): void {
  const target = tabs.value.find((t) => t.id === id);
  if (!target) return;
  target.title = title;
  touch(target);
  delete target.origin;
}

/** The visitor has written nothing in this tab, so the app may put another text in it. */
function isUnchanged(tab: EditorTab): boolean {
  return (
    tab.origin !== undefined ||
    ['', DEFAULT_STARTER_SQL.trim(), SAMPLE_SQL.trim()].includes(tab.sql.trim())
  );
}

function handleLoadHistory(entry: HistoryEntry): void {
  const tab = activeTab.value;
  if (!isUnchanged(tab)) {
    openTab(`query_${tabs.value.length + 1}.sql`, entry.sql, 'history');
    return;
  }
  if (tab.origin === 'preview') tab.title = `query_${tabs.value.indexOf(tab) + 1}.sql`;
  tab.sql = entry.sql;
  tab.cursor = 0;
  tab.origin = 'history';
  touch(tab);
  editorTab.value = 'query';
}

function handlePreviewTable(tableName: string): void {
  if (running.value) return;
  const sqlText = `SELECT * FROM \`${tableName.replace(/`/g, '``')}\`;`;
  const tab = tabs.value.find((t) => t.origin === 'preview');
  if (tab) {
    tab.title = `${tableName}.sql`;
    tab.sql = sqlText;
    touch(tab);
    tab.cursor = 0;
    activeTabId.value = tab.id;
    editorTab.value = 'query';
  } else {
    openTab(`${tableName}.sql`, sqlText, 'preview');
  }
  void executeSql(sqlText);
}

function handleClearHistory(): void {
  historyClearedAt = new Date().toISOString();
  historyEntries.value = [];
}

async function handleOpenFile(): Promise<void> {
  const file = await openSqlFile();
  if (!file) return;
  openSqlInEditorTab(file.name, file.content);
}

async function handleSaveFile(): Promise<void> {
  const ok = await saveSqlFile(activeTab.value.title, activeTab.value.sql);
  if (ok) {
    pushStatus(formatNoticeLine(`Saved ${activeTab.value.title}.`, 'notice'));
  }
}

async function applySessionToggle(sqlText: string, onSuccess: () => void): Promise<void> {
  const res = await executeSql(sqlText, { recordHistory: false, echoSqlInStatus: true });
  if (res && !res.results.some((r) => r.kind === 'error')) {
    onSuccess();
  }
}

function handleToggleSafeUpdates(val: boolean): void {
  void applySessionToggle(buildSafeUpdatesSql(val), () => {
    settings.safeUpdates = val;
  });
}

function handleToggleOnlyFullGroupBy(val: boolean): void {
  void applySessionToggle(buildOnlyFullGroupBySql(val), () => {
    settings.onlyFullGroupBy = val;
  });
}

function handleToggleStrict(val: boolean): void {
  void applySessionToggle(buildStrictModeSql(val), () => {
    settings.strict = val;
  });
}

function handleChangeIsolation(level: IsolationLevel): void {
  void applySessionToggle(buildIsolationSql(level), () => {
    settings.isolation = level;
  });
}

function handleToggleAutocommit(val: boolean): void {
  void applySessionToggle(buildAutocommitSql(val), () => {
    settings.autocommit = val;
  });
}

function formatResultLabel(res: StatementResult, pos: number, total: number): string {
  const firstLine = res.sql.replace(/\s+/g, ' ').trim();
  const snippet = firstLine.length > 42 ? `${firstLine.slice(0, 42)}…` : firstLine;
  return `Result ${pos + 1} of ${total} · ${snippet}`;
}

function handlePageHide(event: PageTransitionEvent): void {
  if (!event.persisted) adapter.leaveWithBeacon();
}

function syncPaneAria(): void {
  void nextTick(() => {
    if (typeof document !== 'undefined') {
      syncSplitterAria(document.querySelector('.workspace-area'));
    }
  });
}

// --- Mobile overflow menu (role="menu", arrow keys, Esc, focus return) ---
function menuItemEls(): HTMLElement[] {
  if (!mobileMenuRef.value) return [];
  return Array.from(mobileMenuRef.value.querySelectorAll<HTMLElement>('[role="menuitem"]'));
}

function openMobileMenu(): void {
  mobileMenuOpen.value = true;
  void nextTick(() => {
    menuItemEls()[0]?.focus();
  });
}

function closeMobileMenu(returnFocus = true): void {
  if (!mobileMenuOpen.value) return;
  mobileMenuOpen.value = false;
  if (returnFocus) {
    void nextTick(() => moreBtnRef.value?.focus());
  }
}

function toggleMobileMenu(): void {
  if (mobileMenuOpen.value) {
    closeMobileMenu();
  } else {
    openMobileMenu();
  }
}

function onMenuKeydown(e: KeyboardEvent): void {
  const items = menuItemEls();
  if (items.length === 0) return;
  const current = document.activeElement as HTMLElement | null;
  const idx = current ? items.indexOf(current) : -1;
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    items[(idx + 1) % items.length]?.focus();
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    items[(idx - 1 + items.length) % items.length]?.focus();
  } else if (e.key === 'Home') {
    e.preventDefault();
    items[0]?.focus();
  } else if (e.key === 'End') {
    e.preventDefault();
    items[items.length - 1]?.focus();
  } else if (e.key === 'Escape') {
    e.preventDefault();
    closeMobileMenu();
  } else if (e.key === 'Tab') {
    // Keep focus inside the menu; Tab closes it like a native menu.
    closeMobileMenu();
  }
}

function runMenuAction(action: () => void): void {
  closeMobileMenu(false);
  action();
}

// --- Mobile schema drawer (overlay, focus trap, Esc/backdrop close) ---
function drawerFocusableEls(): HTMLElement[] {
  if (!schemaDrawerRef.value) return [];
  return Array.from(
    schemaDrawerRef.value.querySelectorAll<HTMLElement>(
      'a[href], button:not([disabled]), input, select, textarea, [tabindex]:not([tabindex="-1"])',
    ),
  ).filter((el) => el.offsetParent !== null);
}

function openSchemaDrawer(): void {
  schemaDrawerOpen.value = true;
  void nextTick(() => {
    (drawerFocusableEls()[0] ?? schemaDrawerRef.value)?.focus();
  });
}

function closeSchemaDrawer(returnFocus = true): void {
  if (!schemaDrawerOpen.value) return;
  schemaDrawerOpen.value = false;
  if (returnFocus) {
    void nextTick(() => schemaBtnRef.value?.focus());
  }
}

function onDrawerKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape') {
    e.preventDefault();
    closeSchemaDrawer();
    return;
  }
  if (e.key !== 'Tab') return;
  const els = drawerFocusableEls();
  if (els.length === 0) return;
  const first = els[0]!;
  const last = els[els.length - 1]!;
  const active = document.activeElement as HTMLElement | null;
  if (e.shiftKey && active === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && active === last) {
    e.preventDefault();
    first.focus();
  }
}

onMounted(() => {
  syncPaneAria();
  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('hashchange', readSharedLink);
    window.addEventListener('storage', handleOtherWindow);
    if (typeof window.matchMedia === 'function') {
      mobileMediaQuery = window.matchMedia('(max-width: 767px)');
      handleMobileMediaChange(mobileMediaQuery);
      mobileMediaQuery.addEventListener('change', handleMobileMediaChange);
    }
  }
  bootstrapPromise = bootstrap().finally(() => {
    bootstrapPromise = null;
  });
  void readSharedLink();
});

onBeforeUnmount(() => {
  if (typeof window !== 'undefined') {
    window.removeEventListener('pagehide', handlePageHide);
    window.removeEventListener('hashchange', readSharedLink);
    window.removeEventListener('storage', handleOtherWindow);
  }
  if (mobileMediaQuery) {
    mobileMediaQuery.removeEventListener('change', handleMobileMediaChange);
    mobileMediaQuery = null;
  }
});
</script>

<template>
  <div class="app-root">
    <!-- Top Toolbar -->
    <header class="toolbar" role="toolbar" aria-label="SQL Scratchpad toolbar">
      <div class="toolbar-group">
        <span class="brand">SQL Scratchpad</span>

        <label class="select-wrap" title="Dataset">
          <span class="sr-only">Dataset</span>
          <select
            aria-label="Dataset"
            class="tb-select"
            data-testid="dataset-select"
            :value="currentDataset"
            :disabled="running"
            @change="handleDatasetChange(($event.target as HTMLSelectElement).value)"
          >
            <option v-if="datasets.length === 0" :value="currentDataset">
              {{ currentDataset }}
            </option>
            <option v-for="ds in datasets" :key="ds.id" :value="ds.id">
              {{ ds.title }}
            </option>
          </select>
        </label>
      </div>

      <div class="toolbar-group">
        <button
          type="button"
          class="tb-btn primary"
          title="Run selection or whole script (F9 / Ctrl+Shift+Enter)"
          data-testid="run-btn"
          :disabled="running"
          @click="handleRunScriptClick"
        >
          ▶<span class="tb-label"> Run</span><span class="tb-hint"> (F9)</span>
        </button>
        <button
          type="button"
          class="tb-btn"
          title="Run statement under cursor (Ctrl+Enter)"
          data-testid="run-stmt-btn"
          :disabled="running"
          @click="handleRunStatementClick"
        >
          ▶|<span class="tb-label"> Stmt</span>
        </button>
        <button
          type="button"
          class="tb-btn danger"
          title="Stop running query (Esc)"
          data-testid="stop-btn"
          :disabled="!running"
          @click="handleStopClick"
        >
          ■<span class="tb-label"> Stop</span>
        </button>
        <button
          type="button"
          class="tb-btn tb-overflow"
          title="Format SQL (Ctrl+Shift+F)"
          data-testid="format-btn"
          @click="editorRef?.formatDocument()"
        >
          Format
        </button>
      </div>

      <!-- Mobile-only toolbar controls: schema drawer toggle + overflow menu -->
      <div class="toolbar-group toolbar-mobile-only">
        <button
          ref="schemaBtnRef"
          type="button"
          class="tb-btn"
          title="Show schema"
          data-testid="mobile-schema-btn"
          :aria-expanded="schemaDrawerOpen"
          aria-haspopup="dialog"
          @click="openSchemaDrawer"
        >
          ☰<span class="tb-label"> Schema</span>
        </button>
        <div class="menu-anchor">
          <button
            ref="moreBtnRef"
            type="button"
            class="tb-btn"
            title="More actions"
            data-testid="mobile-more-btn"
            aria-haspopup="menu"
            :aria-expanded="mobileMenuOpen"
            @click="toggleMobileMenu"
          >
            ⋯
          </button>
          <div
            v-show="mobileMenuOpen"
            ref="mobileMenuRef"
            class="mobile-menu"
            role="menu"
            aria-label="More actions"
            data-testid="mobile-menu"
            @keydown="onMenuKeydown"
          >
            <button
              type="button"
              role="menuitem"
              class="menu-item"
              @click="runMenuAction(() => editorRef?.formatDocument())"
            >
              Format
            </button>
            <div role="group" aria-labelledby="menu-query">
              <span id="menu-query" class="menu-group-label">Query</span>
              <button
                type="button"
                role="menuitem"
                class="menu-item"
                @click="runMenuAction(() => handleOpenFile())"
              >
                Open
              </button>
              <button
                type="button"
                role="menuitem"
                class="menu-item"
                @click="runMenuAction(() => handleSaveFile())"
              >
                Save
              </button>
              <button
                type="button"
                role="menuitem"
                class="menu-item"
                data-testid="mobile-menu-share"
                :disabled="!activeTab.sql.trim()"
                @click="runMenuAction(() => handleShare())"
              >
                Share
              </button>
            </div>
            <div role="group" aria-labelledby="menu-database">
              <span id="menu-database" class="menu-group-label">Database</span>
              <button
                type="button"
                role="menuitem"
                class="menu-item"
                data-testid="mobile-menu-import"
                :disabled="running || importing"
                @click="runMenuAction(() => triggerImportPicker())"
              >
                Import .sql…
              </button>
              <button
                type="button"
                role="menuitem"
                class="menu-item"
                data-testid="mobile-menu-export"
                :disabled="exporting || importing"
                @click="runMenuAction(() => handleExport())"
              >
                {{ exporting ? 'Exporting…' : 'Export .sql' }}
              </button>
              <button
                type="button"
                role="menuitem"
                class="menu-item"
                :disabled="running"
                @click="runMenuAction(() => resetWorkspaceTo(currentDataset))"
              >
                Reset DB
              </button>
            </div>
            <div class="menu-separator" role="separator"></div>
            <button
              type="button"
              role="menuitem"
              class="menu-item"
              data-testid="mobile-menu-theme"
              @click="
                runMenuAction(() => (settings.theme = settings.theme === 'dark' ? 'light' : 'dark'))
              "
            >
              {{ settings.theme === 'dark' ? '☀ Light theme' : '☾ Dark theme' }}
            </button>
            <button
              type="button"
              role="menuitem"
              class="menu-item"
              @click="runMenuAction(() => (settingsOpen = true))"
            >
              ⚙ Session
            </button>
            <button
              type="button"
              role="menuitem"
              class="menu-item"
              data-testid="mobile-menu-about"
              @click="runMenuAction(() => (aboutOpen = true))"
            >
              About
            </button>
          </div>
        </div>
      </div>

      <div class="toolbar-group tb-overflow" role="group" aria-labelledby="tb-query">
        <span id="tb-query" class="tb-group-label">Query</span>
        <button
          type="button"
          class="tb-btn"
          title="Open .sql file in editor tab"
          @click="handleOpenFile"
        >
          Open
        </button>
        <button type="button" class="tb-btn" title="Save .sql file" @click="handleSaveFile">
          Save
        </button>
        <button
          type="button"
          class="tb-btn"
          title="Make a link to this query"
          data-testid="share-btn"
          :disabled="!activeTab.sql.trim()"
          @click="handleShare"
        >
          Share
        </button>
      </div>

      <div class="toolbar-group tb-overflow" role="group" aria-labelledby="tb-database">
        <span id="tb-database" class="tb-group-label">Database</span>
        <button
          type="button"
          class="tb-btn"
          title="Import .sql file into workspace database"
          data-testid="import-btn"
          :disabled="running || importing"
          @click="triggerImportPicker"
        >
          Import .sql…
        </button>
        <button
          type="button"
          class="tb-btn"
          title="Download the whole workspace database as a .sql file"
          data-testid="export-btn"
          :disabled="exporting || importing"
          @click="handleExport"
        >
          {{ exporting ? 'Exporting…' : 'Export .sql' }}
        </button>
        <button
          type="button"
          class="tb-btn"
          title="Reset workspace database"
          data-testid="reset-btn"
          :disabled="running"
          @click="resetWorkspaceTo(currentDataset)"
        >
          ↺ Reset DB
        </button>
      </div>

      <div class="toolbar-group toolbar-right tb-overflow">
        <button
          type="button"
          class="tb-btn"
          title="Toggle light/dark theme"
          data-testid="theme-btn"
          @click="settings.theme = settings.theme === 'dark' ? 'light' : 'dark'"
        >
          {{ settings.theme === 'dark' ? '☀ Light' : '☾ Dark' }}
        </button>
        <button
          type="button"
          class="tb-btn"
          title="Session settings"
          data-testid="settings-btn"
          @click="settingsOpen = true"
        >
          ⚙ Session
        </button>
        <button
          type="button"
          class="tb-btn"
          title="About SQL Scratchpad"
          data-testid="about-btn"
          @click="aboutOpen = true"
        >
          About
        </button>
      </div>
    </header>

    <div
      v-if="maintenanceMode"
      class="maintenance-banner"
      role="alert"
      data-testid="maintenance-banner"
    >
      <span>
        SQL Scratchpad is temporarily down for maintenance. Your tabs and query history remain saved
        in this browser.
      </span>
    </div>

    <div v-if="errorBanner" class="error-banner" role="alert" data-testid="error-banner">
      <span>{{ errorBanner }}</span>
      <button
        type="button"
        class="banner-close"
        aria-label="Dismiss error"
        data-testid="error-banner-close"
        @click="errorBanner = null"
      >
        ×
      </button>
    </div>

    <div v-if="bannerNotice" class="notice-banner" role="status" data-testid="expired-banner">
      <span>{{ bannerNotice }}</span>
      <button
        type="button"
        class="banner-close"
        aria-label="Dismiss notice"
        @click="bannerNotice = null"
      >
        ×
      </button>
    </div>

    <!-- Main Workspace -->
    <main class="workspace-area">
      <Splitpanes @ready="syncPaneAria" @resize="syncPaneAria" @resized="syncPaneAria">
        <!-- Left Sidebar -->
        <Pane :size="20" :min-size="14" :max-size="38">
          <div class="sidebar-pane">
            <SchemaTree
              :schema="schema"
              :loading="schemaLoading"
              :error="workspaceError"
              @refresh="refreshSchema(true, true)"
              @insert-ident="(ident) => editorRef?.insertText(ident)"
              @preview-table="handlePreviewTable"
              @drop-sql-file="handleImportFileSelected"
            />
          </div>
        </Pane>

        <!-- Right Main Stack -->
        <Pane :size="80" :min-size="50">
          <Splitpanes
            horizontal
            @ready="syncPaneAria"
            @resize="syncPaneAria"
            @resized="syncPaneAria"
          >
            <!-- Top: Query | History -->
            <Pane :size="44" :min-size="20">
              <div class="pane-shell">
                <div class="pane-tabs result-header-bar">
                  <div class="tab-group" role="tablist">
                    <button
                      type="button"
                      class="sub-tab"
                      :class="{ active: editorTab === 'query' }"
                      role="tab"
                      :aria-selected="editorTab === 'query'"
                      @click="editorTab = 'query'"
                    >
                      Query
                    </button>
                    <button
                      type="button"
                      class="sub-tab"
                      :class="{ active: editorTab === 'history' }"
                      role="tab"
                      :aria-selected="editorTab === 'history'"
                      data-testid="history-tab-btn"
                      @click="editorTab = 'history'"
                    >
                      History ({{ historyEntries.length }})
                    </button>
                  </div>
                  <span v-if="txOpen" class="tx-badge" data-testid="tx-badge" role="status">
                    ● Transaction open (session A)
                  </span>
                </div>
                <div class="pane-body">
                  <SqlEditor
                    v-show="editorTab === 'query'"
                    ref="editorRef"
                    :tab-id="activeTabId"
                    :model-value="activeTab.sql"
                    :cursor="activeTab.cursor"
                    :schema="schema"
                    :error-line="errorLine"
                    :theme="settings.theme"
                    :running="running"
                    @update:model-value="handleUpdateSql"
                    @update:cursor="handleUpdateCursor"
                    @run-script="(s, off) => executeSql(s, { lineOffset: off })"
                    @run-statement="(s, line) => executeSql(s, { lineOffset: line - 1 })"
                    @stop="handleStopClick"
                  />
                  <HistoryPanel
                    v-if="editorTab === 'history'"
                    :entries="historyEntries"
                    @load="handleLoadHistory"
                    @clear="handleClearHistory"
                  />
                </div>
              </div>
            </Pane>

            <!-- Middle: Grid view | Messages -->
            <Pane :size="38" :min-size="18">
              <div class="pane-shell">
                <div class="pane-tabs result-header-bar">
                  <div class="tab-group" role="tablist">
                    <button
                      type="button"
                      class="sub-tab"
                      :class="{ active: resultTab === 'grid' }"
                      role="tab"
                      :aria-selected="resultTab === 'grid'"
                      @click="resultTab = 'grid'"
                    >
                      Grid view
                    </button>
                    <button
                      type="button"
                      class="sub-tab"
                      :class="{ active: resultTab === 'messages' }"
                      role="tab"
                      :aria-selected="resultTab === 'messages'"
                      @click="resultTab = 'messages'"
                    >
                      Messages ({{ lastResults.length + (lastImportSummary ? 1 : 0) }})
                    </button>
                  </div>

                  <div v-if="rowResultSets.length > 1" class="result-switcher">
                    <select
                      aria-label="Result set"
                      class="tb-select"
                      data-testid="result-switcher"
                      :value="selectedResultIdx"
                      @change="
                        selectedResultIdx = Number(($event.target as HTMLSelectElement).value)
                      "
                    >
                      <option
                        v-for="(item, pos) in rowResultSets"
                        :key="item.idx"
                        :value="item.idx"
                      >
                        {{ formatResultLabel(item.res, pos, rowResultSets.length) }}
                      </option>
                    </select>
                  </div>
                </div>
                <div class="pane-body">
                  <div
                    v-if="
                      showWelcome &&
                      resultTab === 'grid' &&
                      lastResults.length === 0 &&
                      !lastImportSummary
                    "
                    class="welcome-empty-state"
                    data-testid="welcome-empty-state"
                  >
                    <p>
                      Pick a dataset or import your own <code>.sql</code>. Your database survives a
                      reload. It is deleted 2 minutes after you close the page, or after 2 h without
                      use, so keep your work with <strong>Export .sql</strong>. Editor tabs and
                      history stay in your browser. A shared query is only in its link.
                    </p>
                    <div class="welcome-actions">
                      <button
                        type="button"
                        class="tb-btn"
                        data-testid="welcome-empty-btn"
                        :disabled="running"
                        @click="handleWelcomePickEmpty"
                      >
                        Empty DB
                      </button>
                      <button
                        type="button"
                        class="tb-btn primary"
                        data-testid="welcome-sample-btn"
                        :disabled="running"
                        @click="handleWelcomePickSample"
                      >
                        Sample: Library
                      </button>
                      <button
                        type="button"
                        class="tb-btn"
                        data-testid="welcome-import-btn"
                        :disabled="running || importing"
                        @click="triggerImportPicker"
                      >
                        Import .sql…
                      </button>
                    </div>
                  </div>
                  <ResultGrid
                    v-else-if="resultTab === 'grid'"
                    :columns="activeResult?.columns ?? []"
                    :rows="activeResult?.rows ?? []"
                    :truncated="activeResult?.truncated"
                  />
                  <MessagesPanel
                    v-else
                    :results="lastResults"
                    :import-summary="lastImportSummary"
                    @open-in-editor="openSqlInEditorTab"
                  />
                </div>
              </div>
            </Pane>

            <!-- Bottom: Status log -->
            <Pane :size="18" :min-size="10">
              <div
                class="status-pane-wrap"
                :class="{ 'log-collapsed': isMobile && !statusLogExpanded }"
              >
                <button
                  v-if="isMobile"
                  type="button"
                  class="tb-btn show-log-toggle"
                  data-testid="mobile-show-log"
                  :aria-expanded="statusLogExpanded"
                  @click="statusLogExpanded = !statusLogExpanded"
                >
                  {{ statusLogExpanded ? 'Hide log' : 'Show log' }}
                </button>
                <StatusLog :entries="statusEntries" @clear="statusEntries = []" />
              </div>
            </Pane>
          </Splitpanes>
        </Pane>
      </Splitpanes>
    </main>

    <!-- Mobile-only schema drawer (overlay, focus-trapped) -->
    <div
      v-if="isMobile && schemaDrawerOpen"
      class="drawer-backdrop"
      data-testid="mobile-schema-backdrop"
      @click="closeSchemaDrawer()"
    ></div>
    <div
      v-if="isMobile"
      v-show="schemaDrawerOpen"
      ref="schemaDrawerRef"
      class="schema-drawer"
      role="dialog"
      aria-modal="true"
      aria-label="Schema"
      tabindex="-1"
      data-testid="mobile-schema-drawer"
      @keydown="onDrawerKeydown"
    >
      <div class="drawer-head">
        <span class="drawer-title">Schema</span>
        <button
          type="button"
          class="tb-btn"
          aria-label="Close schema"
          data-testid="mobile-schema-close"
          @click="closeSchemaDrawer()"
        >
          ✕
        </button>
      </div>
      <div class="drawer-body">
        <SchemaTree
          :schema="schema"
          :loading="schemaLoading"
          :error="workspaceError"
          @refresh="refreshSchema(true, true)"
          @insert-ident="
            (ident) => {
              editorRef?.insertText(ident);
              closeSchemaDrawer();
            }
          "
          @preview-table="
            (name) => {
              handlePreviewTable(name);
              closeSchemaDrawer();
            }
          "
          @drop-sql-file="handleImportFileSelected"
        />
      </div>
    </div>

    <!-- Bottom File Tabs -->
    <TabBar
      :tabs="tabs"
      :active-tab-id="activeTabId"
      @select="(id) => (activeTabId = id)"
      @add="handleAddTab"
      @close="handleCloseTab"
      @rename="handleRenameTab"
    />

    <!-- Session Settings Drawer -->
    <SettingsDrawer
      :open="settingsOpen"
      :settings="settings"
      :disabled="running"
      @close="settingsOpen = false"
      @update:stop-on-error="(v) => (settings.stopOnError = v)"
      @toggle-safe-updates="handleToggleSafeUpdates"
      @toggle-only-full-group-by="handleToggleOnlyFullGroupBy"
      @toggle-strict="handleToggleStrict"
      @change-isolation="handleChangeIsolation"
      @toggle-autocommit="handleToggleAutocommit"
      @change-theme="(t) => (settings.theme = t)"
    />

    <!-- About Modal -->
    <AboutModal :open="aboutOpen" @close="aboutOpen = false" />

    <!-- Import SQL Modal + Hidden File Input -->
    <input
      ref="importFileInputRef"
      type="file"
      accept=".sql,.txt,application/sql,text/plain"
      class="sr-only"
      aria-label="Import .sql file"
      data-testid="import-file-input"
      @change="handleImportInputChange"
    />
    <ImportModal
      :open="importModalOpen"
      :file-name="pendingImportFile?.name ?? ''"
      :file-size-bytes="pendingImportFile?.size ?? 0"
      :importing="importing"
      :error-message="importModalError"
      :is-query-only="pendingImportQueryOnly"
      :can-open-in-editor="canOpenPendingInEditor"
      @close="handleCloseImportModal"
      @confirm="handleConfirmImport"
      @open-in-editor="handleOpenPendingImportInEditor"
    />

    <ShareModal
      v-if="shareOpen"
      :query="{ dataset: currentDataset, title: activeTab.title, sql: activeTab.sql }"
      :dataset-title="datasetTitle(currentDataset)"
      :db-changed="dbChanged"
      :tx-open="txOpen"
      :export-sql="exportForShare"
      @close="shareOpen = false"
      @export="handleExport"
    />

    <SharedQueryModal
      v-if="sharedQuery"
      :query="sharedQuery"
      :dataset-title="datasetTitle(sharedQuery.dataset)"
      :effect="sharedEffect"
      :opening="openingShared || running"
      :exporting="exporting"
      :error="sharedError"
      @close="sharedQuery = null"
      @open="handleOpenShared"
      @export="handleExport"
    />
  </div>
</template>

<style scoped>
.app-root {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  overflow: hidden;
}

.toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  background: var(--bg-header);
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
  flex-wrap: wrap;
}

.toolbar-group {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.toolbar-right {
  margin-left: auto;
}

.toolbar-group[aria-labelledby] {
  padding-left: 10px;
  border-left: 1px solid var(--border);
}

.tb-group-label {
  color: var(--text-muted);
  font-size: 11.5px;
}

/* Mobile-only controls are hidden on desktop; the @media block below reveals them. */
.toolbar-mobile-only {
  display: none;
}

.menu-anchor {
  position: relative;
  display: inline-flex;
}

.show-log-toggle {
  display: none;
}

.brand {
  font-weight: 700;
  font-size: 14px;
  letter-spacing: -0.01em;
  margin-right: 4px;
}

.tb-select {
  padding: 4px 8px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg-surface);
  font-size: 12.5px;
}

.tb-btn {
  padding: 4px 9px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg-surface);
  cursor: pointer;
  font-size: 12.5px;
  white-space: nowrap;
}

.tb-btn:hover:not(:disabled) {
  background: var(--bg-hover);
}

.tb-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.tb-btn.primary {
  background: var(--accent-fill);
  border-color: var(--accent-fill);
  color: var(--accent-text);
  font-weight: 600;
}

.tb-btn.primary:hover:not(:disabled) {
  background: var(--accent-fill-hover);
  border-color: var(--accent-fill-hover);
}

.tb-btn.danger:not(:disabled) {
  color: var(--danger);
  border-color: var(--danger);
}

.tx-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--warning-bg);
  color: var(--warning);
  font-size: 12px;
  font-weight: 600;
}

.maintenance-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 12px;
  background: var(--danger-bg);
  color: var(--danger);
  border-bottom: 1px solid var(--border);
  font-size: 13px;
  font-weight: 600;
}

.error-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  background: var(--danger-bg);
  color: var(--danger);
  border-bottom: 1px solid var(--danger);
  font-size: 12.5px;
  font-weight: 600;
}

.notice-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 12px;
  background: var(--warning-bg);
  color: var(--warning);
  border-bottom: 1px solid var(--border);
  font-size: 12.5px;
}

.banner-close {
  border: none;
  background: transparent;
  cursor: pointer;
  font-size: 16px;
  line-height: 1;
}

.workspace-area {
  flex: 1;
  min-height: 0;
  overflow: hidden;
}

.sidebar-pane {
  height: 100%;
  overflow: hidden;
}

.pane-shell {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}

.pane-tabs {
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 0 8px;
  height: 30px;
  background: var(--bg-header);
  border-bottom: 1px solid var(--border-subtle);
  flex-shrink: 0;
}

.result-header-bar {
  justify-content: space-between;
}

.tab-group {
  display: flex;
  align-items: center;
  gap: 2px;
}

.sub-tab {
  padding: 4px 10px;
  border: none;
  border-bottom: 2px solid transparent;
  background: transparent;
  cursor: pointer;
  font-size: 12px;
  color: var(--text-secondary);
}

.sub-tab:hover {
  color: var(--text-primary);
}

.sub-tab.active {
  color: var(--accent);
  border-bottom-color: var(--accent);
  font-weight: 600;
}

.pane-body {
  flex: 1;
  min-height: 0;
  overflow: hidden;
}

.welcome-empty-state {
  height: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  padding: 20px 24px;
  gap: 14px;
  color: var(--text-secondary);
}

.welcome-empty-state p {
  max-width: 540px;
  margin: 0;
  font-size: 13px;
  line-height: 1.5;
}

.welcome-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  justify-content: center;
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

/* ===========================================================================
   Mobile layout (< 768 px). Desktop (>= 768 px) is untouched: every rule here
   lives inside this media query, and the mobile-only DOM is display:none above.
   =========================================================================== */
.mobile-menu {
  position: absolute;
  top: calc(100% + 4px);
  right: 0;
  z-index: 60;
  min-width: 190px;
  display: flex;
  flex-direction: column;
  padding: 4px;
  background: var(--bg-surface);
  border: 1px solid var(--border);
  border-radius: 6px;
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.18);
}

.menu-group-label {
  display: block;
  padding: 8px 12px 2px;
  color: var(--text-muted);
  font-size: 11.5px;
}

.menu-separator {
  margin: 4px 0;
  border-top: 1px solid var(--border);
}

.menu-item {
  display: block;
  width: 100%;
  text-align: left;
  padding: 9px 12px;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--text-primary);
  font-size: 14px;
  cursor: pointer;
}

.menu-item:hover:not(:disabled),
.menu-item:focus-visible {
  background: var(--bg-hover);
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}

.menu-item:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.drawer-backdrop {
  position: fixed;
  inset: 0;
  z-index: 70;
  background: rgba(0, 0, 0, 0.45);
}

.schema-drawer {
  position: fixed;
  top: 0;
  left: 0;
  bottom: 0;
  z-index: 71;
  width: 85vw;
  max-width: 420px;
  display: flex;
  flex-direction: column;
  background: var(--bg-surface);
  border-right: 1px solid var(--border);
  box-shadow: 2px 0 20px rgba(0, 0, 0, 0.22);
}

.drawer-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 12px;
  background: var(--bg-header);
  border-bottom: 1px solid var(--border);
}

.drawer-title {
  font-weight: 700;
  font-size: 14px;
}

.drawer-body {
  flex: 1;
  min-height: 0;
  overflow: hidden;
}

.status-pane-wrap {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}

@media (max-width: 767px) {
  /* One toolbar row: dataset, Run, Stmt, Stop, Schema, more. Overflow goes to the menu. */
  .toolbar {
    flex-wrap: nowrap;
    gap: 6px;
  }

  /* Icon-only buttons on phones; the words stay for screen readers (sr-only rules). */
  .toolbar .tb-label {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    white-space: nowrap;
    border: 0;
  }

  .toolbar .tb-hint {
    display: none;
  }

  /* The dataset picker takes the space that is left and may shrink. */
  .toolbar-group:has(.tb-select) {
    flex: 1 1 auto;
    min-width: 0;
  }

  .select-wrap {
    min-width: 0;
    flex: 1 1 auto;
  }

  .tb-select {
    width: 100%;
    min-width: 0;
  }

  .toolbar .brand {
    display: none;
  }

  .tb-overflow {
    display: none !important;
  }

  .toolbar-mobile-only {
    display: inline-flex;
    margin-left: auto;
  }

  .toolbar-group {
    flex-wrap: nowrap;
    flex-shrink: 0;
  }

  .tb-btn {
    padding: 7px 10px;
    font-size: 13px;
    min-height: 40px;
  }

  .tb-select {
    min-height: 40px;
    font-size: 13px;
  }

  /* Stack editor / grid / status vertically; the schema tree leaves the split view. */
  .workspace-area :deep(.splitpanes),
  .workspace-area :deep(.splitpanes--vertical),
  .workspace-area :deep(.splitpanes--horizontal) {
    flex-direction: column !important;
  }

  /* Outer (vertical) split: hide the sidebar pane + its splitter; main pane goes full width. */
  .workspace-area > :deep(.splitpanes--vertical) > .splitpanes__pane:first-child {
    display: none !important;
  }

  .workspace-area > :deep(.splitpanes--vertical) > .splitpanes__splitter {
    display: none !important;
  }

  .workspace-area > :deep(.splitpanes--vertical) > .splitpanes__pane:last-child {
    width: 100% !important;
  }

  /* Inner stack: each region spans the full width. */
  .workspace-area :deep(.splitpanes--horizontal) > .splitpanes__pane {
    width: 100% !important;
  }

  .show-log-toggle {
    display: block;
    width: 100%;
    border-radius: 0;
    border-left: 0;
    border-right: 0;
    border-top: 0;
    min-height: 36px;
    text-align: left;
  }

  /* Collapsed status: show only the one-line toggle, hide the scrolling body/header. */
  .status-pane-wrap.log-collapsed :deep(.status-panel) {
    display: none;
  }
}
</style>
