import { ref, shallowRef, watch, type Component, type Ref } from 'vue';
import type { ExecResponse } from '@sql-scratchpad/shared';
import type { ActivePlanState } from '../components/ResultPane.vue';
import { createLazyLoader, loadChunk } from '../utils/lazy-load';

const loadExplainModule = createLazyLoader(() => import('../components/explain'));

interface ExplainDeps {
  running: Ref<boolean>;
  activeTabId: Ref<string>;
  resetGeneration: Ref<number>;
  resultTab: Ref<'grid' | 'messages' | 'plan'>;
  getPayload: () => { sql: string; startLine: number } | null;
  executeSql: (
    sql: string,
    opts: {
      lineOffset?: number;
      recordHistory?: boolean;
      markDbChanged?: boolean;
      keepResultTab?: boolean;
    },
  ) => Promise<ExecResponse | null>;
  reportError: (message: string) => void;
}

/** Runs ANALYZE/EXPLAIN FORMAT=JSON through /exec and keeps plans scoped to tab & reset state. */
export function useExplain(deps: ExplainDeps) {
  const activePlan = ref<ActivePlanState | null>(null);
  const planComponent = shallowRef<Component | null>(null);
  const lastRowsByKey = new Map<string, number>();

  watch([deps.activeTabId, deps.resetGeneration], ([, nextReset], [, prevReset]) => {
    if (nextReset !== prevReset) {
      lastRowsByKey.clear();
      activePlan.value = null;
      if (deps.resultTab.value === 'plan') deps.resultTab.value = 'grid';
      return;
    }
    if (activePlan.value && activePlan.value.tabId !== deps.activeTabId.value) {
      activePlan.value = null;
      if (deps.resultTab.value === 'plan') deps.resultTab.value = 'grid';
    }
  });

  async function runExplain(): Promise<void> {
    if (deps.running.value) return;
    const payload = deps.getPayload();
    if (!payload || !payload.sql.trim()) return;

    const mod = await loadChunk(loadExplainModule, deps.reportError);
    if (!mod) return;
    planComponent.value = mod.PlanPanel;

    const decision = mod.classifyForExplain(payload.sql);
    if (decision.kind === 'refused') {
      deps.reportError(decision.reason);
      return;
    }

    const startTabId = deps.activeTabId.value;
    const startResetGen = deps.resetGeneration.value;

    if (decision.kind === 'passthrough') {
      await deps.executeSql(decision.sql, {
        lineOffset: payload.startLine - 1,
        recordHistory: false,
        markDbChanged: false,
      });
      return;
    }

    const response = await deps.executeSql(decision.sql, {
      lineOffset: payload.startLine - 1,
      recordHistory: false,
      markDbChanged: false,
      keepResultTab: true,
    });

    // Discard late answers if the user switched tabs or reset the database while Explain ran.
    if (deps.activeTabId.value !== startTabId || deps.resetGeneration.value !== startResetGen) {
      return;
    }
    if (!response) return;
    const first = response.results[0];
    if (!first || first.kind === 'error') return;

    const rawJson = first.rows?.[0]?.[0];
    if (typeof rawJson !== 'string') {
      deps.reportError('MariaDB did not return a JSON execution plan.');
      return;
    }

    try {
      const plan = mod.parseMariaDbPlan(rawJson, payload.sql);
      const key = `${startTabId}\0${decision.normalized}`;
      const previousRowsRead = lastRowsByKey.has(key) ? lastRowsByKey.get(key)! : null;
      lastRowsByKey.set(key, plan.totalRowsRead);
      activePlan.value = { tabId: startTabId, plan, previousRowsRead };
      deps.resultTab.value = 'plan';
    } catch {
      deps.reportError('Could not read the execution plan returned by MariaDB.');
    }
  }

  return {
    activePlan,
    planComponent,
    runExplain,
  };
}
