<script setup lang="ts">
import { computed, ref } from 'vue';
import { formatPlanSummary, type ParsedPlan } from '../utils/explain-plan';

const props = defineProps<{
  plan: ParsedPlan;
  previousRowsRead?: number | null;
}>();

const showJson = ref(false);

const summary = computed(() => formatPlanSummary(props.plan));

const comparisonText = computed(() => {
  if (props.previousRowsRead === null || props.previousRowsRead === undefined) return null;
  const before = props.previousRowsRead.toLocaleString('en-US');
  const now = props.plan.totalRowsRead.toLocaleString('en-US');
  return `before: ${before} rows, now: ${now}`;
});

function barWidth(rows: number): string {
  const pct = Math.min(100, Math.max(4, Math.round((rows / props.plan.maxStepRows) * 100)));
  return `${pct}%`;
}

function fmt(n: number): string {
  return n.toLocaleString('en-US');
}
</script>

<template>
  <div class="plan-panel" data-testid="plan-panel">
    <div class="plan-head">
      <div class="plan-summary" data-testid="plan-summary">
        <strong>{{ summary }}</strong>
        <span v-if="comparisonText" class="plan-compare" data-testid="plan-compare">
          {{ comparisonText }}
        </span>
        <span v-if="plan.description" class="plan-badge">not run</span>
        <span v-else-if="plan.estimated" class="plan-badge">estimated</span>
      </div>
      <button
        v-if="plan.rawJson"
        type="button"
        class="tb-btn"
        data-testid="plan-json-toggle"
        :aria-expanded="showJson"
        @click="showJson = !showJson"
      >
        {{ showJson ? 'Hide JSON' : 'Show JSON' }}
      </button>
    </div>

    <template v-if="plan.description">
      <ul v-if="plan.description.details.length > 0" class="plan-details">
        <li v-for="(item, idx) in plan.description.details" :key="idx" data-testid="plan-detail">
          <span class="plan-table">{{ item.name }}</span>
          <code v-if="item.code">{{ item.code }}</code>
          <span v-if="item.text" class="plan-sentence">{{ item.text }}</span>
        </li>
      </ul>
      <div class="plan-note" data-testid="plan-no-plan-note">
        <template v-if="plan.steps.length > 0">
          Explain did not run or check this statement. This is the plan of its query:
        </template>
        <template v-else>
          Explain did not run or check this statement: press Run to do that. MariaDB makes a query
          plan only for SELECT, INSERT, UPDATE and DELETE.
        </template>
      </div>
    </template>

    <div v-if="plan.steps.length > 0" class="plan-steps">
      <template v-for="(step, idx) in plan.steps" :key="idx">
        <div v-if="step.kind === 'table'" class="plan-row" data-testid="plan-table-step">
          <div class="plan-row-main">
            <span class="plan-table">{{ step.table }}</span>
            <span class="plan-sentence">{{ step.sentence }}</span>
            <span v-if="!step.writeOnly" class="plan-rows">
              {{ fmt(step.rowsRead) }} {{ step.rowsRead === 1 ? 'row' : 'rows'
              }}<span v-if="step.estimated"> (estimated)</span>
            </span>
          </div>
          <div v-if="!step.writeOnly" class="plan-bar-track" aria-hidden="true">
            <div
              class="plan-bar-fill"
              :class="{ warn: step.accessType === 'ALL' && step.rowsRead >= 500 }"
              :style="{ width: barWidth(step.rowsRead) }"
            />
          </div>
          <div v-if="step.stoppedAtRowCap" class="plan-note">
            Stopped after 1,000 rows, as Run does.
          </div>
          <div v-if="step.hint" class="plan-hint" data-testid="plan-hint">
            <span>{{ step.hint.message }}</span>
            <code v-if="step.hint.condition" class="plan-cond">{{ step.hint.condition }}</code>
          </div>
          <div v-else-if="step.condition" class="plan-note">
            Condition: <code>{{ step.condition }}</code>
          </div>
        </div>

        <div v-else class="plan-op" data-testid="plan-op-step">
          <span class="plan-op-label">{{ step.label }}</span>
          <code v-if="step.detail" class="plan-cond">{{ step.detail }}</code>
          <span v-if="step.rows !== undefined" class="plan-rows">
            {{ fmt(step.rows) }} {{ step.rows === 1 ? 'row' : 'rows' }}
          </span>
        </div>
      </template>
    </div>

    <pre v-if="showJson" class="plan-json" tabindex="0" data-testid="plan-json">{{
      plan.rawJson
    }}</pre>
  </div>
</template>

<style scoped>
.plan-panel {
  height: 100%;
  overflow: auto;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.plan-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.plan-summary {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: var(--code-font-size, 13px);
}

.plan-compare {
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--success-bg);
  color: var(--success);
  font-size: 12px;
  font-weight: 600;
}

.plan-badge {
  padding: 2px 7px;
  border-radius: 999px;
  background: var(--warning-bg);
  color: var(--warning);
  font-size: 11.5px;
  font-weight: 600;
}

.plan-details {
  margin: 0;
  padding: 0;
  list-style: none;
  border: 1px solid var(--border-subtle);
  border-radius: 6px;
  background: var(--bg-subtle);
  font-size: var(--code-font-size, 13px);
}

.plan-details li {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 12px;
  padding: 6px 10px;
  overflow-wrap: anywhere;
}

.plan-details li + li {
  border-top: 1px solid var(--border-subtle);
}

.plan-details code {
  font-family: var(--font-mono);
}

.plan-steps {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.plan-row {
  border: 1px solid var(--border-subtle);
  border-radius: 6px;
  padding: 8px 10px;
  background: var(--bg-subtle);
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.plan-row-main {
  display: grid;
  grid-template-columns: minmax(90px, auto) 1fr auto;
  gap: 8px;
  align-items: baseline;
  font-size: var(--code-font-size, 13px);
}

.plan-table {
  font-family: var(--font-mono);
  font-weight: 600;
}

.plan-sentence {
  color: var(--text-secondary);
}

.plan-rows {
  font-family: var(--font-mono);
  font-size: var(--code-font-size, 13px);
  color: var(--text-primary);
  white-space: nowrap;
}

.plan-bar-track {
  height: 6px;
  border-radius: 3px;
  background: var(--border-subtle);
  overflow: hidden;
}

.plan-bar-fill {
  height: 100%;
  background: var(--accent-fill);
  border-radius: 3px;
}

.plan-bar-fill.warn {
  background: var(--warning);
}

.plan-hint {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: baseline;
  padding: 6px 8px;
  border-radius: 4px;
  background: var(--warning-bg);
  color: var(--warning);
  font-size: 12px;
}

.plan-note {
  font-size: 12px;
  color: var(--text-secondary);
}

.plan-cond {
  font-family: var(--font-mono);
  font-size: 11.5px;
}

.plan-op {
  display: flex;
  align-items: baseline;
  gap: 8px;
  flex-wrap: wrap;
  padding: 5px 10px;
  border-left: 3px solid var(--border);
  font-size: 12px;
  color: var(--text-secondary);
}

.plan-op-label {
  font-weight: 600;
  color: var(--text-primary);
}

.plan-json {
  margin: 0;
  padding: 10px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-subtle);
  font-family: var(--font-mono);
  font-size: 12px;
  overflow: auto;
  max-height: 45vh;
  white-space: pre-wrap;
  word-break: break-word;
}
</style>
