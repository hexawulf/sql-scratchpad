import { computed, ref, type Ref } from 'vue';
import type { DatasetMeta, ImportMode, SchemaTree as SchemaTreeData } from '@sql-scratchpad/shared';
import type { StatusLogEntry } from '../types/state';
import type { SharedQuery } from '../utils/share-link';
import { formatNoticeLine } from '../utils/status-format';
import { loadChunk } from '../utils/lazy-load';
import type { ImportSummaryRecord } from '../components/MessagesPanel.vue';

type ShareModule = typeof import('../components/share');

interface SharedQueryDeps {
  loadShare: () => Promise<ShareModule>;
  datasets: Ref<DatasetMeta[]>;
  currentDataset: Ref<string>;
  dbChanged: Ref<boolean>;
  schema: Ref<SchemaTreeData | null>;
  running: Ref<boolean>;
  lastImportSummary: Ref<ImportSummaryRecord | null>;
  errorBanner: Ref<string | null>;
  waitForBootstrap: () => Promise<void>;
  pushStatus: (entry: Omit<StatusLogEntry, 'id'>) => void;
  importScript: (name: string, sql: string, mode: ImportMode) => Promise<string | null>;
  resetWorkspaceTo: (datasetId: string) => Promise<boolean>;
  noteDatabase: (change: { dataset: string }, tablesChanged: boolean) => void;
  openSqlInEditorTab: (fileName: string, content: string, exercise?: string) => void;
  reportLoadError: (message: string) => void;
}

/** Manages creating and opening shared query links (loaded on demand). */
export function useSharedQuery(deps: SharedQueryDeps) {
  const shareOpen = ref(false);
  const sharedQuery = ref<SharedQuery | null>(null);
  const sharedRawHash = ref<string | null>(null);
  const openingShared = ref(false);
  const sharedCount = ref(0);
  /** Another link came while the dialog was open. */
  const sharedReplaced = ref(false);
  const sharedError = ref<string | null>(null);

  async function needShare(): Promise<ShareModule | null> {
    return loadChunk(deps.loadShare, deps.reportLoadError);
  }

  async function handleShare(): Promise<void> {
    shareOpen.value = (await needShare()) !== null;
  }

  /** Takes a shared query out of the address bar, so that a reload does not ask again. */
  async function readSharedLink(): Promise<void> {
    if (!window.location.hash.startsWith('#q=') || openingShared.value) return;
    await deps.waitForBootstrap();
    const share = await needShare();
    const { hash, pathname, search } = window.location;
    if (!share || !hash.startsWith('#q=') || openingShared.value) return;
    window.history.replaceState(window.history.state, '', pathname + search);
    try {
      const query = await share.readShareFragment(
        hash,
        deps.datasets.value.map((d) => d.id),
      );
      sharedReplaced.value = sharedQuery.value !== null;
      sharedError.value = null;
      sharedQuery.value = query;
      sharedRawHash.value = query.check ? hash : null;
      sharedCount.value += 1;
    } catch (err) {
      const msg =
        err instanceof share.ShareLinkError ? err.message : 'This shared link cannot be opened.';
      deps.errorBanner.value = msg;
      deps.pushStatus(formatNoticeLine(msg, 'error'));
    }
  }

  const sharedEffect = computed(() => {
    const query = sharedQuery.value;
    const replaces = query?.setup !== undefined || query?.dataset !== deps.currentDataset.value;
    if (!replaces) return 'none';
    if (deps.dbChanged.value) return 'loses-work';
    if (deps.currentDataset.value !== 'empty') return 'replaces';
    return deps.schema.value?.tables.length ? 'loses-work' : 'none';
  });

  async function handleOpenShared(): Promise<void> {
    const query = sharedQuery.value;
    if (!query || openingShared.value || deps.running.value) return;
    openingShared.value = true;
    sharedError.value = null;
    try {
      if (query.setup !== undefined) {
        sharedError.value = await deps.importScript('shared tables', query.setup, 'fresh');
        if (sharedError.value !== null) return;
        if (deps.lastImportSummary.value?.response.ok === false) {
          deps.errorBanner.value = 'The shared tables were not loaded completely. See Messages.';
        }
        deps.noteDatabase({ dataset: query.dataset }, false);
      } else if (query.dataset !== deps.currentDataset.value) {
        if (!(await deps.resetWorkspaceTo(query.dataset))) {
          sharedError.value = 'The dataset could not be loaded. Try again.';
          return;
        }
      }
      const rawExercise = sharedRawHash.value ?? undefined;
      deps.openSqlInEditorTab(query.title.trim() || 'shared.sql', query.sql, rawExercise);
      if (sharedQuery.value === query) {
        sharedQuery.value = null;
        sharedRawHash.value = null;
      }
    } finally {
      openingShared.value = false;
      void readSharedLink();
    }
  }

  return {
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
  };
}
