import { nextTick, onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue';
import type { AppSettings, EditorTab, HistoryEntry, PersistedStateV1 } from '../types/state';
import { STORAGE_KEY, loadPersistedState, savePersistedState } from '../utils/storage';
import { mergeWindows, type Shared } from '../utils/window-sync';

interface State {
  wsId: Ref<string | null>;
  currentDataset: Ref<string>;
  dbChanged: Ref<boolean>;
  txOpen: Ref<boolean>;
  running: Ref<boolean>;
  tabs: Ref<EditorTab[]>;
  activeTabId: Ref<string>;
  historyEntries: Ref<HistoryEntry[]>;
  settings: AppSettings;
}

interface App {
  ready: () => Promise<void>;
  makeTabId: () => string;
  renameShownTab: (id: string) => void;
  refreshSchema: () => void;
  changeWorkspace: (wsId: string) => void;
}

/** Saves the state in the browser and follows what the other windows save there. */
export function useWindowSync(persisted: PersistedStateV1 | null, state: State, app: App) {
  const { wsId, currentDataset, dbChanged, txOpen, running } = state;
  const { tabs, activeTabId, historyEntries, settings } = state;

  /** Tabs in which the visitor has typed in this window. */
  const typedTabs = new Set<string>();
  let closedTabs = persisted?.closedTabs ?? [];
  let historyClearedAt = persisted?.historyClearedAt ?? '';

  /** Takes over what another window has saved. Returns true if this one has something to add. */
  function mergeStored(stored: Shared): boolean {
    const active = activeTabId.value;
    const mine = {
      tabs: tabs.value,
      closedTabs,
      history: historyEntries.value,
      historyClearedAt,
    };
    const merged = mergeWindows(
      mine,
      stored,
      typedTabs.has(active) ? active : null,
      app.makeTabId,
      typedTabs,
    );
    const differs = (a: unknown, b: unknown): boolean => JSON.stringify(a) !== JSON.stringify(b);
    if (differs(merged.tabs, tabs.value)) tabs.value = merged.tabs;
    if (differs(merged.history, historyEntries.value)) historyEntries.value = merged.history;
    ({ closedTabs, historyClearedAt } = merged);
    // The first tab has the text of the other window now. Only the copy has what was typed here.
    for (const { from, to } of [...merged.copied, ...(merged.moved ? [merged.moved] : [])]) {
      typedTabs.delete(from);
      typedTabs.add(to);
    }
    if (merged.moved) {
      app.renameShownTab(merged.moved.to);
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
    if (isOther) app.changeWorkspace(stored.wsId);
    setDatabaseState(stored);
    if (readTables) app.refreshSchema();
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
    await app.ready();
    if (!running.value) takeOverDatabase(); // otherwise when the run ends
  }

  watch([dbEdited, tabs, activeTabId, historyEntries, settings], persistNow, { deep: true });
  watch(running, (now) => {
    if (!now) void followDatabase();
  });

  onMounted(() => window.addEventListener('storage', handleOtherWindow));
  onBeforeUnmount(() => window.removeEventListener('storage', handleOtherWindow));

  return {
    dbEdited,
    noteDatabase,
    noteTyped: (id: string): void => void typedTabs.add(id),
    noteClosed: (id: string): void => void closedTabs.push(id),
    clearHistory(): void {
      historyClearedAt = new Date().toISOString();
      historyEntries.value = [];
    },
  };
}
