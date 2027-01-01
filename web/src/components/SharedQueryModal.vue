<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { countStatements } from '../utils/sql-statement';
import { previewBlocks, type SharedQuery } from '../utils/share-link';
import ModalDialog from './ModalDialog.vue';

const props = defineProps<{
  query: SharedQuery;
  datasetTitle: string;
  /** What opening it does to the database that is there now. */
  effect: 'none' | 'replaces' | 'loses-work';
  opening: boolean;
  /** Another link was shown a moment ago. */
  replaced: boolean;
  exporting: boolean;
  error: string | null;
}>();
const emit = defineEmits<{ close: []; open: []; export: [] }>();

/** Nobody can swap the query under a click that was meant for the one before. */
const canOpen = ref(!props.replaced);
onMounted(() => setTimeout(() => (canOpen.value = true), 1000));

const isExercise = computed(
  () => props.query.check !== undefined && props.query.task !== undefined,
);
const plural = (n: number): string => `${n} statement${n === 1 ? '' : 's'}`;
const statements = computed(() => plural(countStatements(props.query.sql)));
const setupStatements = computed(() => plural(countStatements(props.query.setup ?? '')));
const expectedColumns = computed(() => props.query.check?.columns.join(', ') ?? '');
</script>

<template>
  <ModalDialog
    :title="isExercise ? 'Someone shared an exercise with you' : 'Someone shared a query with you'"
    data-testid="shared-query-modal"
    @close="!opening && emit('close')"
  >
    <template v-if="isExercise && query.check">
      <p class="exercise-task" data-testid="shared-exercise-task">{{ query.task }}</p>
      <dl>
        <dt>Dataset</dt>
        <dd>
          {{ datasetTitle }}{{ query.setup === undefined ? '' : ', with tables of the sender' }}
        </dd>
        <dt>Expected</dt>
        <dd>
          {{ query.check.rows }} {{ query.check.rows === 1 ? 'row' : 'rows' }}, columns
          {{ expectedColumns }}{{ query.check.ordered ? ' (order matters)' : '' }}
        </dd>
        <template v-if="query.sql.trim().length > 0">
          <dt>Starter SQL</dt>
          <dd data-testid="shared-starter-count">
            {{ statements }}. It runs only when you press Run.
          </dd>
        </template>
      </dl>
      <pre
        v-if="query.sql.trim().length > 0"
        tabindex="0"
        aria-label="Starter SQL"
        data-testid="shared-sql"
      ><span v-for="(block, i) in previewBlocks(query.sql)" :key="i">{{ block }}</span></pre>
    </template>

    <template v-else>
      <dl>
        <dt>Title</dt>
        <dd>{{ query.title }}</dd>
        <dt>Dataset</dt>
        <dd>
          {{ datasetTitle }}{{ query.setup === undefined ? '' : ', with tables of the sender' }}
        </dd>
        <dt>Query</dt>
        <dd>{{ statements }}. It runs only when you press Run.</dd>
      </dl>
      <pre
        tabindex="0"
        aria-label="Shared query"
        data-testid="shared-sql"
      ><span v-for="(block, i) in previewBlocks(query.sql)" :key="i">{{ block }}</span></pre>
    </template>

    <details v-if="query.setup !== undefined">
      <summary>Tables and data ({{ setupStatements }}, loaded when you press Open)</summary>
      <pre
        tabindex="0"
        aria-label="Shared tables and data"
      ><span v-for="(block, i) in previewBlocks(query.setup)" :key="i">{{ block }}</span></pre>
    </details>

    <div v-if="effect !== 'none'" class="warning" data-testid="shared-warning">
      <strong>Open replaces your current database.</strong>
      <template v-if="effect === 'loses-work'">
        Your changes in it will be lost.
        <button type="button" class="link-btn" :disabled="exporting" @click="emit('export')">
          {{ exporting ? 'Exporting…' : 'Export it first' }}
        </button>
      </template>
    </div>
    <p v-if="error" class="error" role="alert">{{ error }}</p>

    <template #footer>
      <button type="button" autofocus :disabled="opening" @click="emit('close')">Not now</button>
      <button type="button" class="primary" :disabled="opening || !canOpen" @click="emit('open')">
        {{ opening ? 'Opening…' : 'Open' }}
      </button>
    </template>
  </ModalDialog>
</template>

<style scoped>
.exercise-task {
  margin: 0;
  padding: 8px 10px;
  border-radius: 6px;
  background: var(--bg-subtle);
  color: var(--text-primary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 28dvh;
  overflow-y: auto;
}

dl {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: 4px 14px;
  margin: 0;
}

dt {
  color: var(--text-secondary);
}

dd {
  margin: 0;
  overflow-wrap: anywhere;
}

pre {
  max-height: 38dvh;
  margin: 0;
  padding: 10px;
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-subtle);
  font-family: var(--font-mono);
  font-size: 12px;
  white-space: pre; /* as in the editor: a wrapped comment could look like the next line */
}

/* Only the blocks in view are laid out. A crafted link would otherwise freeze the page. */
pre span {
  display: block;
  width: max-content;
  min-width: 100%;
  content-visibility: auto;
  contain-intrinsic-size: auto 400px;
}

summary {
  cursor: pointer;
}

details pre {
  margin-top: 8px;
}

.link-btn {
  padding: 0;
  border: none;
  background: none;
  color: inherit;
  font-weight: 600;
  text-decoration: underline;
  cursor: pointer;
}
</style>
