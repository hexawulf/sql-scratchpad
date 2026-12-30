<script setup lang="ts">
import {
  defineAsyncComponent,
  nextTick,
  onBeforeUnmount,
  onMounted,
  reactive,
  ref,
  shallowRef,
  watch,
  type Component,
} from 'vue';
import { Pane, Splitpanes } from 'splitpanes';
import type { ImportMode } from '@sql-scratchpad/shared';
import type { AppSettings } from './types/state';
import {
  buildAutocommitSql,
  buildIsolationSql,
  buildOnlyFullGroupBySql,
  buildSafeUpdatesSql,
  buildStrictModeSql,
  createDefaultSettings,
  loadPersistedState,
} from './utils/storage';
import { formatNoticeLine } from './utils/status-format';
import { syncSplitterAria } from './utils/splitter-aria';
import { CHUNK_LOAD_ERROR, createLazyLoader, loadChunk } from './utils/lazy-load';
import { buildTourTab } from './utils/tour';
import { extractStatementAtCursor } from './utils/sql-statement';
import SchemaTree from './components/SchemaTree.vue';
import SqlEditor from './components/SqlEditor.vue';
import TabBar from './components/TabBar.vue';
import AppToolbar from './components/AppToolbar.vue';
import AppBanners from './components/AppBanners.vue';
import ResultPane from './components/ResultPane.vue';
import StatusPane from './components/StatusPane.vue';
import SchemaDrawer from './components/SchemaDrawer.vue';
import { useAppMenus } from './composables/use-app-menus';
import { useImportDialog } from './composables/use-import-dialog';
import { useWorkspace } from './composables/use-workspace';
import { useSharedQuery } from './composables/use-shared-query';
import { useExplain } from './composables/use-explain';
import { useExercise } from './composables/use-exercise';
import {
  DEFAULT_STARTER_SQL,
  SAMPLE_SQL,
  makeTabId,
  touchTab,
  useTabs,
} from './composables/use-tabs';

const loadShare = createLazyLoader(() => import('./components/share'));
const loadAbout = createLazyLoader(() => import('./components/AboutModal.vue'));
const loadSettings = createLazyLoader(() => import('./components/SettingsDrawer.vue'));
const loadImport = createLazyLoader(() => import('./components/ImportModal.vue'));
const loadConfirmDelete = createLazyLoader(() => import('./components/ConfirmDeleteModal.vue'));
const loadDiagram = createLazyLoader(() => import('./components/diagram'));
const loadCellViewer = createLazyLoader(() => import('./components/CellViewerModal.vue'));
const diagramComponent = shallowRef<Component | null>(null);
const inspectedCell = ref<{ columnName: string; columnType: string; value: unknown } | null>(null);

const ShareModal = defineAsyncComponent(async () => (await loadShare()).ShareModal);
const SharedQueryModal = defineAsyncComponent(async () => (await loadShare()).SharedQueryModal);
const AboutModal = defineAsyncComponent(loadAbout);
const SettingsDrawer = defineAsyncComponent(loadSettings);
const ImportModal = defineAsyncComponent(loadImport);
const ConfirmDeleteModal = defineAsyncComponent(loadConfirmDelete);
const CellViewerModal = defineAsyncComponent(loadCellViewer);
const loadDidYouMean = createLazyLoader(() => import('./utils/did-you-mean'));
const HistoryPanel = defineAsyncComponent({
  loader: () => import('./components/HistoryPanel.vue'),
  onError: (_err, _retry, fail) => {
    reportLoadError(CHUNK_LOAD_ERROR);
    fail();
  },
});

const persisted = loadPersistedState();
const startsWithShareHash = typeof window !== 'undefined' && window.location.hash.startsWith('#q=');
const firstVisitDefault = !persisted && !startsWithShareHash;
const settings = reactive<AppSettings>(persisted?.settings ?? createDefaultSettings());

const {
  tabs,
  activeTabId,
  activeTab,
  historyEntries,
  editorTab,
  openTab,
  loadHistory,
  openPreviewTab,
  addTab,
  closeTab,
  renameTab,
  openLocalFile,
  saveLocalFile,
} = useTabs(persisted);

const resultTab = ref<'grid' | 'messages' | 'plan'>('grid');
const settingsOpen = ref(false);
const aboutOpen = ref(false);
const importModalLoaded = ref(false);

const isMobile = ref(false);
const schemaDrawerOpen = ref(false);
let mobileMediaQuery: MediaQueryList | null = null;
const handleMobileMediaChange = (e: MediaQueryListEvent | MediaQueryList): void => {
  isMobile.value = e.matches;
  if (!e.matches) schemaDrawerOpen.value = false;
};

const editorRef = ref<InstanceType<typeof SqlEditor> | null>(null);
const toolbarRef = ref<InstanceType<typeof AppToolbar> | null>(null);

watch(
  () => settings.theme,
  (theme) => {
    if (typeof document !== 'undefined') document.documentElement.dataset.theme = theme;
  },
  { immediate: true },
);

watch(
  () => settings.textSize ?? 'normal',
  (size) => {
    if (typeof document !== 'undefined') document.documentElement.dataset.textSize = size;
  },
  { immediate: true },
);

const workspace = useWorkspace({
  persisted,
  firstVisitDefault,
  onFirstVisitDataset: (datasetId) => {
    const tour = buildTourTab(datasetId);
    const first = tabs.value[0];
    if (tour && first && first.edited === 0 && first.sql === DEFAULT_STARTER_SQL) {
      first.title = tour.title;
      first.sql = tour.sql;
      first.cursor = tour.cursor;
    }
  },
  settings,
  tabs,
  activeTabId,
  historyEntries,
  resultTab,
  makeTabId,
  renameShownTab: (id) => editorRef.value?.renameShownTab(id),
});

const {
  adapter,
  datasets,
  currentDataset,
  schema,
  schemaLoading,
  showWelcome,
  dbChanged,
  dbEdited,
  statusEntries,
  importing,
  exporting,
  lastImportSummary,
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
  importScript,
  handleExport,
  resetWorkspaceTo,
  datasetTitle,
  exportForShare,
  noteDatabase,
  noteTyped,
  noteClosed,
  clearHistory,
} = workspace;

interface PendingDeleteAction {
  onConfirm: () => Promise<void>;
  onCancel?: () => void;
}
const pendingDelete = ref<PendingDeleteAction | null>(null);
const confirmExported = ref(false);

async function confirmOrRun(onConfirm: () => Promise<void>, onCancel?: () => void): Promise<void> {
  if (!dbChanged.value) {
    void onConfirm();
    return;
  }
  const loaded = await loadChunk(loadConfirmDelete, reportLoadError);
  if (!loaded) {
    onCancel?.();
    return;
  }
  confirmExported.value = false;
  pendingDelete.value = { onConfirm, ...(onCancel ? { onCancel } : {}) };
}

function handleCancelDelete(): void {
  const action = pendingDelete.value;
  pendingDelete.value = null;
  confirmExported.value = false;
  action?.onCancel?.();
}

async function handleConfirmDelete(): Promise<void> {
  const action = pendingDelete.value;
  pendingDelete.value = null;
  confirmExported.value = false;
  if (action) await action.onConfirm();
}

async function handleConfirmExport(): Promise<void> {
  const ok = await handleExport();
  if (ok) confirmExported.value = true;
}

// If another window changes the database while the confirmation dialog is open, close it so the
// user sees the new tables before deciding.
watch(dbEdited, () => {
  if (pendingDelete.value) handleCancelDelete();
});

function reportLoadError(message: string): void {
  errorBanner.value = message;
  pushStatus(formatNoticeLine(message, 'error'));
}

const { activePlan, planComponent, runExplain } = useExplain({
  running,
  activeTabId,
  resetGeneration,
  resultTab,
  getPayload: () => editorRef.value?.getExplainPayload() ?? null,
  executeSql,
  reportError: reportLoadError,
  onDescribed: (title) => {
    errorBanner.value = null;
    errorLine.value = null;
    pushStatus(formatNoticeLine(`Explain: ${title} (not run)`, 'notice'));
  },
});

function openSqlInEditorTab(fileName: string, content: string, exercise?: string): void {
  openTab(fileName, content, undefined, exercise);
  showWelcome.value = false;
  pushStatus(formatNoticeLine(`Opened ${fileName}.`, 'notice'));
}

const exercise = useExercise({
  loadShare,
  datasets,
  tabs,
  activeTabId,
  activeTab,
  resetGeneration,
  currentDataset,
  reportLoadError,
  importScript,
  lastImportSummary,
  resetWorkspaceTo,
  noteDatabase,
  confirmOrRun,
});
const {
  exerciseBarComponent,
  activeExercise,
  activeVerdict,
  canCheck: exerciseCanCheck,
  beginTabRun,
  finishTabRun,
  clearTabVerdict,
  handleExerciseRestart,
} = exercise;

async function runUserQuery(sql: string, lineOffset = 0): Promise<void> {
  if (running.value) return;
  const tabId = activeTabId.value;
  const token = beginTabRun(tabId);
  const res = await executeSql(sql, { lineOffset });
  await finishTabRun(tabId, token, res);
}

async function runSolutionCheck(sql: string) {
  await waitForBootstrap();
  return adapter.exec({
    sql,
    session: 'A',
    stopOnError: true,
    settings: {
      safeUpdates: settings.safeUpdates,
      onlyFullGroupBy: settings.onlyFullGroupBy,
      strict: settings.strict,
      isolation: settings.isolation,
      autocommit: settings.autocommit,
    },
  });
}

const shared = useSharedQuery({
  loadShare,
  datasets,
  currentDataset,
  dbChanged,
  schema,
  running,
  lastImportSummary,
  errorBanner,
  waitForBootstrap,
  pushStatus,
  importScript,
  resetWorkspaceTo,
  noteDatabase,
  openSqlInEditorTab,
  reportLoadError,
});

const {
  shareOpen,
  sharedQuery,
  openingShared,
  sharedCount,
  sharedReplaced,
  sharedError,
  sharedEffect,
  handleShare,
  readSharedLink,
  handleOpenShared,
} = shared;

const importDialog = useImportDialog({
  running,
  importing,
  ready: waitForBootstrap,
  openInEditor: openSqlInEditorTab,
  run: importScript,
});
const { input: importInput, file: importFile } = importDialog;

watch(importFile, async (next) => {
  if (!next || importModalLoaded.value) return;
  const loaded = await loadChunk(loadImport, reportLoadError);
  if (loaded) importModalLoaded.value = true;
  else importDialog.close();
});

async function handleOpenAbout(): Promise<void> {
  aboutOpen.value = (await loadChunk(loadAbout, reportLoadError)) !== null;
}

async function handleOpenSettings(): Promise<void> {
  settingsOpen.value = (await loadChunk(loadSettings, reportLoadError)) !== null;
}

function handleRunScriptClick(): void {
  const payload = editorRef.value?.getRunPayload() ?? { sql: activeTab.value.sql, lineOffset: 0 };
  void runUserQuery(payload.sql, payload.lineOffset);
}

function handleRunStatementClick(): void {
  const payload = editorRef.value?.getStatementPayload();
  if (payload) void runUserQuery(payload.sql, payload.startLine - 1);
}

async function handleDatasetChange(newDataset: string): Promise<void> {
  confirmOrRun(
    async () => {
      currentDataset.value = newDataset;
      showWelcome.value = false;
      await resetWorkspaceTo(newDataset);
    },
    () => toolbarRef.value?.syncDatasetSelect(currentDataset.value),
  );
}

async function handleWelcomeRunFirst(): Promise<void> {
  showWelcome.value = false;
  const payload =
    editorRef.value?.getStatementPayload() ??
    extractStatementAtCursor(activeTab.value.sql, activeTab.value.cursor);
  if (payload) {
    await executeSql(payload.sql, { lineOffset: payload.startLine - 1 });
  } else {
    handleRunScriptClick();
  }
}

async function handleWelcomePickEmpty(): Promise<void> {
  confirmOrRun(async () => {
    showWelcome.value = false;
    currentDataset.value = 'empty';
    await resetWorkspaceTo('empty');
  });
}

async function handleWelcomePickSample(): Promise<void> {
  confirmOrRun(async () => {
    showWelcome.value = false;
    currentDataset.value = 'sample-library';
    // Replace the tour or an empty tab, but never text that the user typed.
    const cur = activeTab.value.sql.trim();
    const untouchedTour = datasets.value.some((d) => buildTourTab(d.id)?.sql.trim() === cur);
    if (cur === '' || cur === DEFAULT_STARTER_SQL.trim() || untouchedTour) {
      activeTab.value.sql = SAMPLE_SQL;
      touchTab(activeTab.value);
    }
    await resetWorkspaceTo('sample-library');
  });
}

function handleImportConfirm(mode: ImportMode): void {
  if (mode === 'fresh' && dbChanged.value) {
    const file = importFile.value;
    if (!file) return;
    importDialog.close();
    confirmOrRun(async () => {
      try {
        const text = await file.text();
        await importScript(file.name, text, 'fresh');
      } catch (err) {
        reportLoadError((err as Error).message || `Failed to read ${file.name}`);
      }
    });
    return;
  }
  void importDialog.confirm(mode);
}

function handleUpdateSql(nextSql: string): void {
  activeTab.value.sql = nextSql;
  delete activeTab.value.origin;
  touchTab(activeTab.value);
  noteTyped(activeTabId.value);
  if (errorLine.value !== null) errorLine.value = null;
}

function handleOpenDiagram(): void {
  void loadChunk(loadDiagram, reportLoadError).then((mod) => {
    if (!mod) return;
    diagramComponent.value = mod.SchemaDiagram;
    editorTab.value = 'diagram';
  });
}

function handleInspectCell(payload: {
  columnName: string;
  columnType: string;
  value: unknown;
}): void {
  void loadChunk(loadCellViewer, reportLoadError).then((mod) => {
    if (mod) inspectedCell.value = payload;
  });
}

async function handleApplySuggestion(
  typo: string,
  suggestion: string,
  statement: string,
): Promise<void> {
  const mod = await loadChunk(loadDidYouMean, reportLoadError);
  if (!mod) return;
  const { sql } = activeTab.value;
  const nextSql = mod.replaceTypoInStatement(sql, statement, typo, suggestion);
  if (nextSql === null) {
    reportLoadError('This tab does not have the query with the wrong name. Open its tab first.');
    return;
  }
  handleUpdateSql(nextSql);
  editorTab.value = 'query';
}

function handlePreviewTable(tableName: string): void {
  if (running.value) return;
  void executeSql(openPreviewTab(tableName));
}

async function applySessionToggle(sqlText: string, change: Partial<AppSettings>): Promise<void> {
  const res = await executeSql(sqlText, { recordHistory: false, echoSqlInStatus: true });
  if (res && !res.results.some((r) => r.kind === 'error')) Object.assign(settings, change);
}

const { formatAction, resetAction, topMobileActions, fileMenuGroups, mobileMenuGroups } =
  useAppMenus({
    running,
    importing,
    exporting,
    theme: () => settings.theme,
    shareDisabled: () => !activeTab.value.sql.trim(),
    onFormat: () => editorRef.value?.formatDocument(),
    onExplain: runExplain,
    onOpenLocal: () => openLocalFile(openSqlInEditorTab),
    onSaveLocal: () => saveLocalFile(pushStatus),
    onImportPick: importDialog.pick,
    onExport: handleExport,
    onReset: () => confirmOrRun(() => resetWorkspaceTo(currentDataset.value).then(() => {})),
    onShare: handleShare,
    onToggleTheme: () => (settings.theme = settings.theme === 'dark' ? 'light' : 'dark'),
    onOpenSettings: handleOpenSettings,
    onOpenAbout: handleOpenAbout,
  });

function handlePageHide(event: PageTransitionEvent): void {
  if (!event.persisted) adapter.leaveWithBeacon();
}

function syncPaneAria(): void {
  void nextTick(() => {
    if (typeof document !== 'undefined')
      syncSplitterAria(document.querySelector('.workspace-area'));
  });
}

function closeSchemaDrawer(): void {
  schemaDrawerOpen.value = false;
  void nextTick(() => toolbarRef.value?.focusSchemaBtn());
}

onMounted(() => {
  syncPaneAria();
  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('hashchange', readSharedLink);
    if (typeof window.matchMedia === 'function') {
      mobileMediaQuery = window.matchMedia('(max-width: 767px)');
      handleMobileMediaChange(mobileMediaQuery);
      mobileMediaQuery.addEventListener('change', handleMobileMediaChange);
    }
  }
  startBootstrap();
  void readSharedLink();
});

onBeforeUnmount(() => {
  if (typeof window !== 'undefined') {
    window.removeEventListener('pagehide', handlePageHide);
    window.removeEventListener('hashchange', readSharedLink);
  }
  if (mobileMediaQuery) {
    mobileMediaQuery.removeEventListener('change', handleMobileMediaChange);
    mobileMediaQuery = null;
  }
});
</script>

<template>
  <div class="app-root">
    <AppToolbar
      ref="toolbarRef"
      :datasets="datasets"
      :current-dataset="currentDataset"
      :running="running"
      :exporting="exporting"
      :theme="settings.theme"
      :is-mobile="isMobile"
      :schema-drawer-open="schemaDrawerOpen"
      :share-disabled="!activeTab.sql.trim()"
      :format-action="formatAction"
      :reset-action="resetAction"
      :file-menu-groups="fileMenuGroups"
      :top-mobile-actions="topMobileActions"
      :mobile-menu-groups="mobileMenuGroups"
      @change-dataset="handleDatasetChange"
      @run-script="handleRunScriptClick"
      @run-statement="handleRunStatementClick"
      @explain="runExplain"
      @stop="handleStopClick"
      @share="handleShare"
      @toggle-theme="settings.theme = settings.theme === 'dark' ? 'light' : 'dark'"
      @open-settings="handleOpenSettings"
      @open-about="handleOpenAbout"
      @open-schema-drawer="schemaDrawerOpen = true"
    />

    <AppBanners
      :maintenance-mode="maintenanceMode"
      :error-banner="errorBanner"
      :banner-notice="bannerNotice"
      @dismiss-error="errorBanner = null"
      @dismiss-notice="bannerNotice = null"
    />

    <main class="workspace-area">
      <Splitpanes @ready="syncPaneAria" @resize="syncPaneAria" @resized="syncPaneAria">
        <Pane :size="20" :min-size="14" :max-size="38">
          <div class="sidebar-pane">
            <SchemaTree
              :schema="schema"
              :dataset-title="datasetTitle(currentDataset)"
              :loading="schemaLoading"
              :error="workspaceError"
              @refresh="refreshSchema(true, true)"
              @insert-ident="(ident) => editorRef?.insertText(ident)"
              @preview-table="handlePreviewTable"
              @drop-sql-file="importDialog.select"
            />
          </div>
        </Pane>

        <Pane :size="80" :min-size="50">
          <div class="right-stack">
            <div class="right-split">
              <Splitpanes
                horizontal
                @ready="syncPaneAria"
                @resize="syncPaneAria"
                @resized="syncPaneAria"
              >
                <Pane :size="52" :min-size="20">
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
                        <button
                          type="button"
                          class="sub-tab"
                          :class="{ active: editorTab === 'diagram' }"
                          role="tab"
                          :aria-selected="editorTab === 'diagram'"
                          data-testid="diagram-tab-btn"
                          @click="handleOpenDiagram"
                        >
                          Diagram
                        </button>
                      </div>
                      <span v-if="txOpen" class="tx-badge" data-testid="tx-badge" role="status">
                        ● Transaction open (session A)
                      </span>
                    </div>
                    <div class="pane-body">
                      <div v-show="editorTab === 'query'" class="query-stack">
                        <component
                          :is="exerciseBarComponent"
                          v-if="
                            activeExercise?.check && activeExercise.task && exerciseBarComponent
                          "
                          :task="activeExercise.task"
                          :check="activeExercise.check"
                          :verdict="activeVerdict"
                          :db-changed="dbChanged"
                          :own-tables="activeExercise.setup !== undefined"
                          :can-check="exerciseCanCheck"
                          :busy="running || importing"
                          @restart="handleExerciseRestart"
                        />
                        <div class="query-editor-slot">
                          <SqlEditor
                            ref="editorRef"
                            :tab-id="activeTabId"
                            :model-value="activeTab.sql"
                            :cursor="activeTab.cursor"
                            :schema="schema"
                            :error-line="errorLine"
                            :theme="settings.theme"
                            :running="running"
                            @update:model-value="handleUpdateSql"
                            @update:cursor="(off) => (activeTab.cursor = off)"
                            @run-script="(s, off) => runUserQuery(s, off)"
                            @run-statement="(s, line) => runUserQuery(s, line - 1)"
                            @stop="handleStopClick"
                            @load-error="reportLoadError"
                          />
                        </div>
                      </div>
                      <HistoryPanel
                        v-if="editorTab === 'history'"
                        :entries="historyEntries"
                        @load="loadHistory"
                        @clear="clearHistory"
                      />
                      <component
                        :is="diagramComponent"
                        v-if="editorTab === 'diagram' && diagramComponent"
                        :schema="schema"
                        :text-size="settings.textSize ?? 'normal'"
                        @preview-table="handlePreviewTable"
                      />
                    </div>
                  </div>
                </Pane>

                <Pane :size="48" :min-size="18">
                  <ResultPane
                    v-model:result-tab="resultTab"
                    v-model:selected-result-idx="selectedResultIdx"
                    :show-welcome="showWelcome"
                    :running="running"
                    :importing="importing"
                    :last-results="lastResults"
                    :last-import-summary="lastImportSummary"
                    :row-result-sets="rowResultSets"
                    :active-result="activeResult"
                    :active-plan="activePlan"
                    :plan-component="planComponent"
                    :schema="schema"
                    :text-size="settings.textSize ?? 'normal'"
                    :has-tour="activeTab.title === 'tour.sql'"
                    @load-error="reportLoadError"
                    @run-first="handleWelcomeRunFirst"
                    @pick-empty="handleWelcomePickEmpty"
                    @pick-sample="handleWelcomePickSample"
                    @pick-import="importDialog.pick"
                    @open-in-editor="openSqlInEditorTab"
                    @inspect-cell="handleInspectCell"
                    @apply-suggestion="handleApplySuggestion"
                  />
                </Pane>
              </Splitpanes>
            </div>
            <StatusPane
              :entries="statusEntries"
              :expanded="Boolean(settings.statusExpanded)"
              @clear="statusEntries = []"
              @toggle-expanded="settings.statusExpanded = !settings.statusExpanded"
            />
          </div>
        </Pane>
      </Splitpanes>
    </main>

    <SchemaDrawer v-if="isMobile" :open="schemaDrawerOpen" @close="closeSchemaDrawer">
      <SchemaTree
        :schema="schema"
        :dataset-title="datasetTitle(currentDataset)"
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
        @drop-sql-file="importDialog.select"
      />
    </SchemaDrawer>

    <TabBar
      :tabs="tabs"
      :active-tab-id="activeTabId"
      @select="(id) => (activeTabId = id)"
      @add="addTab"
      @close="
        (id) => {
          clearTabVerdict(id);
          closeTab(id, noteClosed);
        }
      "
      @rename="renameTab"
    />

    <SettingsDrawer
      v-if="settingsOpen"
      :open="settingsOpen"
      :settings="settings"
      :disabled="running"
      @close="settingsOpen = false"
      @update:stop-on-error="(v) => (settings.stopOnError = v)"
      @toggle-safe-updates="(v) => applySessionToggle(buildSafeUpdatesSql(v), { safeUpdates: v })"
      @toggle-only-full-group-by="
        (v) => applySessionToggle(buildOnlyFullGroupBySql(v), { onlyFullGroupBy: v })
      "
      @toggle-strict="(v) => applySessionToggle(buildStrictModeSql(v), { strict: v })"
      @change-isolation="(v) => applySessionToggle(buildIsolationSql(v), { isolation: v })"
      @toggle-autocommit="(v) => applySessionToggle(buildAutocommitSql(v), { autocommit: v })"
      @change-theme="(t) => (settings.theme = t)"
      @change-text-size="(s) => (settings.textSize = s)"
    />

    <CellViewerModal
      v-if="inspectedCell !== null"
      :column-name="inspectedCell.columnName"
      :column-type="inspectedCell.columnType"
      :value="inspectedCell.value"
      @close="inspectedCell = null"
    />

    <AboutModal v-if="aboutOpen" :open="aboutOpen" @close="aboutOpen = false" />

    <input
      ref="importInput"
      type="file"
      accept=".sql,.txt,application/sql,text/plain"
      class="sr-only"
      aria-label="Import .sql file"
      data-testid="import-file-input"
      @change="importDialog.picked"
    />
    <ImportModal
      v-if="importFile !== null && importModalLoaded"
      :open="true"
      :file-name="importFile.name"
      :file-size-bytes="importFile.size"
      :importing="importing"
      :error-message="importDialog.error.value"
      :is-query-only="importDialog.isQueryOnly.value"
      :can-open-in-editor="importDialog.canOpenInEditor.value"
      @close="importDialog.close"
      @confirm="handleImportConfirm"
      @open-in-editor="importDialog.openInEditor"
    />

    <ConfirmDeleteModal
      v-if="pendingDelete !== null"
      :exporting="exporting"
      :exported="confirmExported"
      :busy="running"
      @cancel="handleCancelDelete"
      @confirm="handleConfirmDelete"
      @export="handleConfirmExport"
    />

    <ShareModal
      v-if="shareOpen"
      :query="{ dataset: currentDataset, title: activeTab.title, sql: activeTab.sql }"
      :dataset-title="datasetTitle(currentDataset)"
      :db-changed="dbChanged"
      :tx-open="txOpen"
      :export-sql="exportForShare"
      :run-solution-check="runSolutionCheck"
      @close="shareOpen = false"
      @export="handleExport"
    />

    <SharedQueryModal
      v-if="sharedQuery"
      :key="sharedCount"
      :replaced="sharedReplaced"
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

.workspace-area {
  flex: 1;
  min-height: 0;
  overflow: hidden;
}

.sidebar-pane {
  height: 100%;
  overflow: hidden;
}

.right-stack {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}

.right-split {
  flex: 1;
  min-height: 0;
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

.query-stack {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}

.query-editor-slot {
  flex: 1;
  min-height: 0;
  overflow: hidden;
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

@media (max-width: 767px) {
  .workspace-area :deep(.splitpanes),
  .workspace-area :deep(.splitpanes--vertical),
  .workspace-area :deep(.splitpanes--horizontal) {
    flex-direction: column !important;
  }

  .workspace-area > :deep(.splitpanes--vertical) > .splitpanes__pane:first-child {
    display: none !important;
  }

  .workspace-area > :deep(.splitpanes--vertical) > .splitpanes__splitter {
    display: none !important;
  }

  .workspace-area > :deep(.splitpanes--vertical) > .splitpanes__pane:last-child {
    width: 100% !important;
  }

  .workspace-area :deep(.splitpanes--horizontal) > .splitpanes__pane {
    width: 100% !important;
  }
}
</style>
