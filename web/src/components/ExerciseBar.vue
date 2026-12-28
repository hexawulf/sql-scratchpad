<script setup lang="ts">
import { computed, ref } from 'vue';
import type { ExerciseCheck } from '../utils/share-link';
import type { ExerciseVerdict } from '../utils/exercise-check';

const props = defineProps<{
  task: string;
  check: ExerciseCheck;
  verdict: ExerciseVerdict | null;
  dbChanged: boolean;
  /** The link brought its own tables: loading them already counts as a change. */
  ownTables: boolean;
  canCheck: boolean;
  busy: boolean;
}>();

const emit = defineEmits<{
  restart: [];
}>();

const collapsed = ref(false);

const expectedSummary = computed(() => {
  const rows = `${props.check.rows} ${props.check.rows === 1 ? 'row' : 'rows'}`;
  const cols = props.check.columns.join(', ');
  return `Expected: ${rows}, columns ${cols}${props.check.ordered ? ' (order matters)' : ''}`;
});

const verdictText = computed(() => {
  if (!props.canCheck) {
    return 'Checking needs HTTPS or localhost. You can still read the task and run queries.';
  }
  if (!props.verdict) return 'Press Run to check your query.';
  if (props.verdict.status === 'wrong' && props.dbChanged) {
    const lead = props.ownTables
      ? 'If you changed the tables, Start again'
      : 'You have changed the tables. Start again';
    return `${props.verdict.message} ${lead} loads them as they were.`;
  }
  return props.verdict.message;
});
</script>

<template>
  <section class="exercise-bar" aria-label="Exercise" data-testid="exercise-bar">
    <div class="exercise-head">
      <button
        type="button"
        class="fold-btn"
        :aria-expanded="!collapsed"
        data-testid="exercise-toggle-btn"
        @click="collapsed = !collapsed"
      >
        <span class="fold-label">Exercise</span>
        <span class="fold-state">{{ collapsed ? 'Show task' : 'Hide task' }}</span>
      </button>
      <span class="expected-meta">{{ expectedSummary }}</span>
      <button
        type="button"
        class="restart-btn"
        :disabled="busy"
        data-testid="exercise-restart-btn"
        @click="emit('restart')"
      >
        Start again
      </button>
    </div>

    <p v-if="!collapsed" class="exercise-task" data-testid="exercise-task">{{ task }}</p>

    <div
      class="exercise-verdict"
      :class="verdict?.status ?? 'idle'"
      role="status"
      aria-live="polite"
      data-testid="exercise-verdict"
    >
      <span v-if="verdict?.status === 'correct'" class="verdict-tag">Pass</span>
      <span v-else-if="verdict?.status === 'wrong'" class="verdict-tag">Not yet</span>
      <span>{{ verdictText }}</span>
    </div>
  </section>
</template>

<style scoped>
.exercise-bar {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 6px 10px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-header);
  font-size: 12px;
  flex-shrink: 0;
}

.exercise-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.fold-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 6px;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg-surface);
  color: var(--text-primary);
  font-size: 11px;
  cursor: pointer;
}

.fold-btn:hover {
  background: var(--bg-hover);
}

.fold-label {
  font-weight: 600;
}

.fold-state {
  color: var(--text-muted);
}

.expected-meta {
  color: var(--text-secondary);
  font-size: 11px;
  overflow-wrap: anywhere;
}

.restart-btn {
  margin-left: auto;
  padding: 2px 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg-surface);
  color: var(--text-primary);
  font-size: 11px;
  cursor: pointer;
}

.restart-btn:hover:not(:disabled) {
  background: var(--bg-hover);
}

.restart-btn:disabled {
  opacity: 0.5;
  cursor: default;
}

.exercise-task {
  margin: 0;
  color: var(--text-primary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 90px;
  overflow-y: auto;
  line-height: 1.4;
}

.exercise-verdict {
  display: flex;
  align-items: baseline;
  gap: 6px;
  padding: 3px 8px;
  border-radius: var(--radius);
  border-left: 3px solid var(--border);
  background: var(--bg-surface);
  color: var(--text-secondary);
}

.exercise-verdict.correct {
  border-left-color: var(--success);
  background: var(--success-bg);
  color: var(--success);
  font-weight: 600;
}

.exercise-verdict.wrong {
  border-left-color: var(--warning);
  background: var(--warning-bg);
  color: var(--warning);
}

.verdict-tag {
  font-size: 10px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.03em;
  flex-shrink: 0;
}

@media (max-width: 767px) {
  .exercise-bar {
    padding: 4px 8px;
    gap: 2px;
  }
  .exercise-task {
    max-height: 44px;
  }
  .expected-meta {
    font-size: 10.5px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 100%;
  }
}
</style>
