import { computed, ref, type Ref } from 'vue';
import type { EditorTab, HistoryEntry, PersistedStateV1, StatusLogEntry } from '../types/state';
import { editorLines } from '../utils/sql-statement';
import { formatNoticeLine } from '../utils/status-format';
import { openSqlFile, saveSqlFile } from '../utils/sql-file';

export const DEFAULT_STARTER_SQL =
  '-- Pick a dataset or import your own .sql file to get started\n';
export const SAMPLE_SQL = '-- Explore the Sample: Library dataset\nSELECT * FROM Books;\n';

export function makeTabId(): string {
  return `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function touchTab(tab: EditorTab): void {
  tab.edited = Math.max(Date.now(), tab.edited + 1);
}

export function nextQueryTitle(tabs: readonly Pick<EditorTab, 'title'>[]): string {
  const usedTitles = new Set(tabs.map((tab) => tab.title.toLowerCase()));
  let highest = tabs.length;
  for (const { title } of tabs) {
    const match = /^query_(\d{1,6})\.sql$/i.exec(title);
    if (match) highest = Math.max(highest, Number(match[1]));
  }
  let number = highest + 1;
  while (usedTitles.has(`query_${number}.sql`)) number += 1;
  return `query_${number}.sql`;
}

/** Manages editor tabs, history loading, table preview tabs, and local .sql file open/save. */
export function useTabs(persisted: PersistedStateV1 | null) {
  const initialTabs: EditorTab[] =
    persisted && persisted.tabs.length > 0
      ? persisted.tabs
      : [
          {
            id: 'tab-1',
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
  const editorTab = ref<'query' | 'history' | 'diagram'>('query');

  const activeTab = computed<EditorTab>(
    () => tabs.value.find((t) => t.id === activeTabId.value) ?? tabs.value[0]!,
  );

  function openTab(
    title: string,
    sql: string,
    origin?: EditorTab['origin'],
    exercise?: string,
  ): void {
    const tab: EditorTab = {
      id: makeTabId(),
      title,
      sql: editorLines(sql),
      cursor: 0,
      edited: Date.now(),
    };
    if (origin) tab.origin = origin;
    if (exercise) tab.exercise = exercise;
    tabs.value.push(tab);
    activeTabId.value = tab.id;
    editorTab.value = 'query';
  }

  function isUnchanged(tab: EditorTab): boolean {
    return (
      !tab.exercise &&
      (tab.origin !== undefined ||
        ['', DEFAULT_STARTER_SQL.trim(), SAMPLE_SQL.trim()].includes(tab.sql.trim()))
    );
  }

  function loadHistory(entry: HistoryEntry): void {
    const tab = activeTab.value;
    if (!isUnchanged(tab)) {
      openTab(nextQueryTitle(tabs.value), entry.sql, 'history');
      return;
    }
    if (tab.origin === 'preview') tab.title = nextQueryTitle(tabs.value);
    tab.sql = entry.sql;
    tab.cursor = 0;
    tab.origin = 'history';
    touchTab(tab);
    editorTab.value = 'query';
  }

  function openPreviewTab(tableName: string): string {
    const sqlText = `SELECT * FROM \`${tableName.replace(/`/g, '``')}\`;`;
    const tab = tabs.value.find((t) => t.origin === 'preview');
    if (tab) {
      tab.title = `${tableName}.sql`;
      tab.sql = sqlText;
      touchTab(tab);
      tab.cursor = 0;
      activeTabId.value = tab.id;
      editorTab.value = 'query';
    } else {
      openTab(`${tableName}.sql`, sqlText, 'preview');
    }
    return sqlText;
  }

  function addTab(): void {
    openTab(nextQueryTitle(tabs.value), '');
  }

  function closeTab(id: string, noteClosed: (tabId: string) => void): void {
    if (tabs.value.length <= 1) return;
    const idx = tabs.value.findIndex((t) => t.id === id);
    if (idx === -1) return;
    tabs.value.splice(idx, 1);
    noteClosed(id);
    if (activeTabId.value === id) {
      activeTabId.value = tabs.value[Math.max(0, idx - 1)]!.id;
    }
  }

  function renameTab(id: string, title: string): void {
    const target = tabs.value.find((t) => t.id === id);
    if (!target) return;
    target.title = title;
    touchTab(target);
    delete target.origin;
  }

  async function openLocalFile(
    onOpened: (fileName: string, content: string) => void,
  ): Promise<void> {
    const file = await openSqlFile();
    if (file) onOpened(file.name, file.content);
  }

  async function saveLocalFile(
    pushStatus: (entry: Omit<StatusLogEntry, 'id'>) => void,
  ): Promise<void> {
    const ok = await saveSqlFile(activeTab.value.title, activeTab.value.sql);
    if (ok) pushStatus(formatNoticeLine(`Saved ${activeTab.value.title}.`, 'notice'));
  }

  return {
    tabs: tabs as Ref<EditorTab[]>,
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
  };
}
