<script setup lang="ts">
import { defineAsyncComponent, onMounted, type Component } from 'vue';
import type { SchemaTree, StatementResult } from '@sql-scratchpad/shared';
import type { TextSize } from '../types/state';
import type { ParsedPlan } from '../utils/explain-plan';
import WelcomePanel from './WelcomePanel.vue';
import { CHUNK_LOAD_ERROR, createLazyLoader } from '../utils/lazy-load';
import type { ImportSummaryRecord } from './MessagesPanel.vue';

export interface ActivePlanState {
  tabId: string;
  plan: ParsedPlan;
  previousRowsRead: number | null;
}

defineProps<{
  resultTab: 'grid' | 'messages' | 'plan';
  showWelcome: boolean;
  running: boolean;
  importing: boolean;
  lastResults: StatementResult[];
  lastImportSummary: ImportSummaryRecord | null;
  rowResultSets: Array<{ res: StatementResult; idx: number }>;
  selectedResultIdx: number;
  activeResult: StatementResult | null;
  activePlan: ActivePlanState | null;
  planComponent: Component | null;
  schema?: SchemaTree | null;
  textSize?: TextSize;
  hasTour?: boolean;
}>();

const emit = defineEmits<{
  'update:resultTab': [tab: 'grid' | 'messages' | 'plan'];
  'update:selectedResultIdx': [idx: number];
  'run-first': [];
  'pick-empty': [];
  'pick-sample': [];
  'pick-import': [];
  'open-in-editor': [fileName: string, sqlText: string];
  'inspect-cell': [payload: { columnName: string; columnType: string; value: unknown }];
  'apply-suggestion': [typo: string, suggestion: string, statement: string];
  'load-error': [message: string];
}>();

const loadGrid = createLazyLoader(() => import('./ResultGrid.vue'));
const loadMessages = createLazyLoader(() => import('./MessagesPanel.vue'));
const onError = (_err: Error, _retry: () => void, fail: () => void): void => {
  emit('load-error', CHUNK_LOAD_ERROR);
  fail();
};
const ResultGrid = defineAsyncComponent({ loader: loadGrid, onError });
const MessagesPanel = defineAsyncComponent({ loader: loadMessages, onError });

// Every run needs one of them. Get them while the page is idle, so that the first run shows its
// result at once, also when a new version was deployed after the page was opened.
onMounted(() => {
  window.setTimeout(() => {
    void Promise.allSettled([loadGrid(), loadMessages()]);
  }, 1500);
});

function formatResultLabel(res: StatementResult, pos: number, total: number): string {
  const firstLine = res.sql.replace(/\s+/g, ' ').trim();
  const snippet = firstLine.length > 42 ? `${firstLine.slice(0, 42)}…` : firstLine;
  return `Result ${pos + 1} of ${total} · ${snippet}`;
}
</script>

<template>
  <div class="pane-shell">
    <div class="pane-tabs result-header-bar">
      <div class="tab-group" role="tablist">
        <button
          type="button"
          class="sub-tab"
          :class="{ active: resultTab === 'grid' }"
          role="tab"
          :aria-selected="resultTab === 'grid'"
          @click="emit('update:resultTab', 'grid')"
        >
          Results
        </button>
        <button
          type="button"
          class="sub-tab"
          :class="{ active: resultTab === 'messages' }"
          role="tab"
          :aria-selected="resultTab === 'messages'"
          @click="emit('update:resultTab', 'messages')"
        >
          Messages ({{ lastResults.length + (lastImportSummary ? 1 : 0) }})
        </button>
        <button
          v-if="activePlan"
          type="button"
          class="sub-tab"
          :class="{ active: resultTab === 'plan' }"
          role="tab"
          :aria-selected="resultTab === 'plan'"
          data-testid="plan-tab-btn"
          @click="emit('update:resultTab', 'plan')"
        >
          Plan
        </button>
      </div>

      <div v-if="rowResultSets.length > 1" class="result-switcher">
        <select
          aria-label="Result set"
          class="tb-select"
          data-testid="result-switcher"
          :value="selectedResultIdx"
          @change="
            emit('update:selectedResultIdx', Number(($event.target as HTMLSelectElement).value))
          "
        >
          <option v-for="(item, pos) in rowResultSets" :key="item.idx" :value="item.idx">
            {{ formatResultLabel(item.res, pos, rowResultSets.length) }}
          </option>
        </select>
      </div>
    </div>
    <div class="pane-body">
      <WelcomePanel
        v-if="showWelcome && resultTab === 'grid' && lastResults.length === 0 && !lastImportSummary"
        :running="running"
        :importing="importing"
        :has-tour="hasTour"
        @run-first="emit('run-first')"
        @pick-empty="emit('pick-empty')"
        @pick-sample="emit('pick-sample')"
        @pick-import="emit('pick-import')"
      />
      <ResultGrid
        v-else-if="resultTab === 'grid'"
        :columns="activeResult?.columns ?? []"
        :rows="activeResult?.rows ?? []"
        :truncated="activeResult?.truncated"
        :text-size="textSize"
        @inspect-cell="(p) => emit('inspect-cell', p)"
      />
      <component
        :is="planComponent"
        v-else-if="resultTab === 'plan' && activePlan && planComponent"
        :plan="activePlan.plan"
        :previous-rows-read="activePlan.previousRowsRead"
      />
      <MessagesPanel
        v-else
        :results="lastResults"
        :import-summary="lastImportSummary"
        :schema="schema"
        @open-in-editor="(name, sql) => emit('open-in-editor', name, sql)"
        @apply-suggestion="(typo, sug, sql) => emit('apply-suggestion', typo, sug, sql)"
      />
    </div>
  </div>
</template>

<style scoped>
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

.tb-select {
  padding: 4px 8px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg-surface);
  font-size: 12.5px;
}

@media (max-width: 767px) {
  .tb-select {
    min-height: 40px;
    font-size: 13px;
  }
}
</style>
