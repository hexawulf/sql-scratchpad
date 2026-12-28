import { computed, ref, shallowRef, watch, type Component, type Ref } from 'vue';
import type { DatasetMeta, ExecResponse, ImportMode } from '@sql-scratchpad/shared';
import type { EditorTab } from '../types/state';
import type { SharedQuery } from '../utils/share-link';
import type { ExerciseVerdict } from '../utils/exercise-check';
import type { ImportSummaryRecord } from '../components/MessagesPanel.vue';
import { loadChunk } from '../utils/lazy-load';

type ShareModule = typeof import('../components/share');

interface ExerciseDeps {
  loadShare: () => Promise<ShareModule>;
  datasets: Ref<DatasetMeta[]>;
  tabs: Ref<EditorTab[]>;
  activeTabId: Ref<string>;
  activeTab: Ref<EditorTab>;
  resetGeneration: Ref<number>;
  currentDataset: Ref<string>;
  reportLoadError: (message: string) => void;
  importScript: (name: string, sql: string, mode: ImportMode) => Promise<string | null>;
  resetWorkspaceTo: (datasetId: string) => Promise<boolean>;
  noteDatabase: (change: { dataset: string }, tablesChanged: boolean) => void;
  lastImportSummary: Ref<ImportSummaryRecord | null>;
  confirmOrRun: (action: () => Promise<void>) => void;
}

/** Decodes, validates, and judges WP5b exercise tabs on demand (no first-load cost). */
export function useExercise(deps: ExerciseDeps) {
  const exerciseBarComponent = shallowRef<Component | null>(null);
  const shareMod = shallowRef<ShareModule | null>(null);
  const activeExercise = ref<SharedQuery | null>(null);
  const canCheck = ref(true);
  const verdicts = ref<Record<string, ExerciseVerdict | null>>({});

  let decodeSeq = 0;
  const runSeqByTab = new Map<string, number>();

  async function decodeActiveExercise(): Promise<void> {
    const seq = ++decodeSeq;
    const raw = deps.activeTab.value?.exercise;
    if (!raw) {
      activeExercise.value = null;
      return;
    }
    const known = deps.datasets.value.map((d) => d.id);
    if (known.length === 0) return;
    const mod = await loadChunk(deps.loadShare, deps.reportLoadError);
    if (seq !== decodeSeq || !mod) return;
    shareMod.value = mod;
    exerciseBarComponent.value = mod.ExerciseBar;
    canCheck.value = mod.hasWebCrypto();
    try {
      const parsed = await mod.readShareFragment(raw, known);
      if (seq !== decodeSeq) return;
      activeExercise.value = parsed.check && parsed.task ? parsed : null;
    } catch {
      if (seq === decodeSeq) activeExercise.value = null;
    }
  }

  watch(
    [
      () => deps.activeTab.value?.exercise ?? '',
      () => deps.datasets.value.map((d) => d.id).join(','),
    ],
    () => {
      void decodeActiveExercise();
    },
    { immediate: true },
  );

  const activeVerdict = computed<ExerciseVerdict | null>(() => {
    const id = deps.activeTabId.value;
    return verdicts.value[id] ?? null;
  });

  // A verdict is about tables that are gone after a reset or an import.
  watch(deps.resetGeneration, () => {
    verdicts.value = {};
  });

  function beginTabRun(tabId: string): {
    seq: number;
    resetGen: number;
    exerciseRaw: string | undefined;
  } {
    const next = (runSeqByTab.get(tabId) ?? 0) + 1;
    runSeqByTab.set(tabId, next);
    const tab = deps.tabs.value.find((t) => t.id === tabId);
    return {
      seq: next,
      resetGen: deps.resetGeneration.value,
      exerciseRaw: tab?.origin === 'preview' ? undefined : tab?.exercise,
    };
  }

  async function finishTabRun(
    tabId: string,
    token: { seq: number; resetGen: number; exerciseRaw: string | undefined },
    res: ExecResponse | null,
  ): Promise<void> {
    const isStillValid = (): boolean => {
      if (runSeqByTab.get(tabId) !== token.seq) return false;
      if (deps.resetGeneration.value !== token.resetGen) return false;
      if (deps.activeTabId.value !== tabId) return false;
      const tab = deps.tabs.value.find((t) => t.id === tabId);
      if (!tab || tab.exercise !== token.exerciseRaw || tab.origin === 'preview') return false;
      return true;
    };
    if (!token.exerciseRaw || !isStillValid()) return;
    if (!res) {
      // The run failed: an older verdict says nothing about this query.
      verdicts.value = { ...verdicts.value, [tabId]: null };
      return;
    }

    const mod = shareMod.value ?? (await loadChunk(deps.loadShare, deps.reportLoadError));
    if (!mod || !isStillValid()) return;
    shareMod.value = mod;
    canCheck.value = mod.hasWebCrypto();

    const last = res.results.at(-1);
    if (!last) {
      verdicts.value = {
        ...verdicts.value,
        [tabId]: { status: 'incomplete', message: 'No statement ran.' },
      };
      return;
    }
    if (last.kind === 'error') {
      verdicts.value = {
        ...verdicts.value,
        [tabId]: { status: 'incomplete', message: 'Query had an error. Fix it and press Run.' },
      };
      return;
    }
    if (last.kind !== 'rows' || !last.columns) {
      verdicts.value = {
        ...verdicts.value,
        [tabId]: { status: 'incomplete', message: 'Run a SELECT query to check your answer.' },
      };
      return;
    }
    if (last.truncated) {
      verdicts.value = {
        ...verdicts.value,
        [tabId]: {
          status: 'incomplete',
          message: 'Result was cut at 1,000 rows and could not be checked.',
        },
      };
      return;
    }
    if (!mod.hasWebCrypto()) return;

    let parsed: SharedQuery;
    try {
      parsed = await mod.readShareFragment(
        token.exerciseRaw,
        deps.datasets.value.map((d) => d.id),
      );
    } catch {
      return;
    }
    if (!parsed.check || !isStillValid()) return;

    const got = await mod.fingerprintResult(last.columns, last.rows ?? [], parsed.check.salt);
    if (!isStillValid()) return;

    const v = mod.judgeExerciseResult(
      {
        cols: parsed.check.columns.length,
        rows: parsed.check.rows,
        set: parsed.check.set,
        seq: parsed.check.seq,
      },
      got,
      parsed.check.ordered,
    );
    verdicts.value = { ...verdicts.value, [tabId]: v };
  }

  function clearTabVerdict(tabId: string): void {
    runSeqByTab.delete(tabId);
    if (tabId in verdicts.value) {
      const next = { ...verdicts.value };
      delete next[tabId];
      verdicts.value = next;
    }
  }

  function handleExerciseRestart(): void {
    const ex = activeExercise.value;
    const tabId = deps.activeTabId.value;
    if (!ex) return;
    deps.confirmOrRun(async () => {
      if (ex.setup !== undefined) {
        const err = await deps.importScript('shared tables', ex.setup, 'fresh');
        if (err !== null) return;
        if (deps.lastImportSummary.value?.response.ok === false) {
          deps.reportLoadError('The shared tables were not loaded completely. See Messages.');
        }
        deps.noteDatabase({ dataset: ex.dataset }, false);
      } else {
        deps.currentDataset.value = ex.dataset;
        await deps.resetWorkspaceTo(ex.dataset);
      }
      clearTabVerdict(tabId);
    });
  }

  return {
    exerciseBarComponent,
    activeExercise,
    activeVerdict,
    canCheck,
    beginTabRun,
    finishTabRun,
    clearTabVerdict,
    handleExerciseRestart,
  };
}
