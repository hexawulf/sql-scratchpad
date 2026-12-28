<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { ExecResponse } from '@sql-scratchpad/shared';
import { formatApiErrorForUser } from '../utils/status-format';
import {
  MAX_LINK_CHARS,
  MAX_TASK_CHARS,
  createShareLink,
  type ExerciseCheck,
  type SharedQuery,
} from '../utils/share-link';
import { isSingleReadOnlyQuery } from '../utils/explain-prefix';
import {
  fingerprintResult,
  hasWebCrypto,
  makeExerciseSalt,
  type ResultFingerprint,
} from '../utils/exercise-check';
import ModalDialog from './ModalDialog.vue';

const props = defineProps<{
  query: SharedQuery;
  datasetTitle: string;
  dbChanged: boolean;
  txOpen: boolean;
  exportSql: () => Promise<string>;
  runSolutionCheck: (sql: string) => Promise<ExecResponse>;
}>();
const emit = defineEmits<{ close: []; export: [] }>();

const canExercise = hasWebCrypto();
const include = ref(props.dbChanged);
const isExercise = ref(false);
const task = ref('');
const startSql = ref('');
const ordered = ref(false);

const link = ref<string | null>(null);
const length = ref(0);
const error = ref<string | null>(null);
const exerciseWarning = ref<string | null>(null);
const checking = ref(false);
const copied = ref('');
const linkEl = ref<HTMLTextAreaElement | null>(null);

let setup: string | undefined;
const cachedRuns = ref<{
  salt: string;
  columns: string[];
  fp1: ResultFingerprint;
  fp2: ResultFingerprint;
} | null>(null);
let cachedRunError: string | null = null;
let checkInFlight: Promise<boolean> | null = null;
let buildSeq = 0;

const tooLong = computed(() => link.value === null && length.value > 0);

const expectedPreview = computed(() => {
  if (!isExercise.value || !cachedRuns.value) return '';
  const n = cachedRuns.value.fp1.rows;
  const rowWord = n === 1 ? 'row' : 'rows';
  return `Expected: ${n} ${rowWord}, columns ${cachedRuns.value.columns.join(', ')}`;
});

async function ensureSolutionChecked(): Promise<boolean> {
  if (cachedRuns.value) return true;
  if (cachedRunError) {
    error.value = cachedRunError;
    return false;
  }
  if (checkInFlight) return checkInFlight;
  checking.value = true;
  checkInFlight = (async () => {
    try {
      const res1 = await props.runSolutionCheck(props.query.sql);
      const res2 = await props.runSolutionCheck(props.query.sql);
      const r1 = res1.results.at(-1);
      const r2 = res2.results.at(-1);
      if (!r1 || !r2) {
        cachedRunError = 'The solution query did not return a result.';
        error.value = cachedRunError;
        return false;
      }
      if (r1.kind === 'error') {
        cachedRunError = r1.error?.message || 'The solution query failed.';
        error.value = cachedRunError;
        return false;
      }
      if (r2.kind === 'error') {
        cachedRunError = r2.error?.message || 'The solution query failed.';
        error.value = cachedRunError;
        return false;
      }
      if (
        r1.kind !== 'rows' ||
        r2.kind !== 'rows' ||
        !r1.columns ||
        !r2.columns ||
        r1.columns.length === 0
      ) {
        cachedRunError = 'The solution must return rows.';
        error.value = cachedRunError;
        return false;
      }
      if (r1.truncated || r2.truncated) {
        cachedRunError =
          'The result was cut at 1,000 rows. Narrow the query so every row can be checked.';
        error.value = cachedRunError;
        return false;
      }
      const salt = makeExerciseSalt();
      const fp1 = await fingerprintResult(r1.columns, r1.rows ?? [], salt);
      const fp2 = await fingerprintResult(r2.columns, r2.rows ?? [], salt);
      if (fp1.cols !== fp2.cols || fp1.rows !== fp2.rows || fp1.set !== fp2.set) {
        cachedRunError =
          'The query returned different results on two runs (for example RAND() or NOW()). Make the result deterministic.';
        error.value = cachedRunError;
        return false;
      }
      cachedRuns.value = {
        salt,
        columns: r1.columns.map((c) => c.name),
        fp1,
        fp2,
      };
      return true;
    } catch (err) {
      cachedRunError = formatApiErrorForUser(err).message;
      error.value = cachedRunError;
      return false;
    } finally {
      checking.value = false;
      checkInFlight = null;
    }
  })();
  return checkInFlight;
}

watch(
  [include, isExercise, task, startSql, ordered],
  async () => {
    const seq = ++buildSeq;
    link.value = null;
    length.value = 0;
    error.value = null;
    exerciseWarning.value = null;
    copied.value = '';

    const withTables = include.value;
    const exerciseMode = isExercise.value;

    try {
      if (exerciseMode) {
        if (!canExercise) {
          error.value = 'Exercises need HTTPS or localhost.';
          return;
        }
        if (props.txOpen) {
          error.value = 'Close the open transaction first before making an exercise.';
          return;
        }
        if (props.dbChanged && !withTables) {
          error.value =
            'You changed the database. Tick “Include my tables and data” so students get the same tables.';
          return;
        }
        if (!isSingleReadOnlyQuery(props.query.sql)) {
          error.value = 'The solution must be a single SELECT or WITH query.';
          return;
        }
        const ok = await ensureSolutionChecked();
        const checked = cachedRuns.value;
        if (seq !== buildSeq || !ok || !checked) return;

        if (ordered.value && checked.fp1.seq !== checked.fp2.seq) {
          error.value =
            'Row order differed across two runs. Add a deterministic ORDER BY or untick “Row order matters”.';
          return;
        }
        if (checked.fp1.rows === 0) {
          exerciseWarning.value =
            'Your query returns 0 rows. Any query that returns 0 rows will pass.';
        }

        const trimmedTask = task.value.trim();
        if (!trimmedTask) return;

        if (withTables) setup ??= await props.exportSql();
        if (seq !== buildSeq) return;

        const check: ExerciseCheck = {
          salt: checked.salt,
          columns: checked.columns,
          rows: checked.fp1.rows,
          ordered: ordered.value,
          set: checked.fp1.set,
          ...(ordered.value ? { seq: checked.fp1.seq } : {}),
        };
        const base = window.location.origin + window.location.pathname;
        const made = await createShareLink(base, {
          dataset: props.query.dataset,
          title: 'exercise.sql',
          sql: startSql.value,
          ...(withTables ? { setup } : {}),
          task: trimmedTask,
          check,
        });
        if (seq !== buildSeq) return;
        link.value = made.link;
        length.value = made.length;
        return;
      }

      if (withTables) setup ??= await props.exportSql();
      if (seq !== buildSeq) return;
      const base = window.location.origin + window.location.pathname;
      const made = await createShareLink(base, {
        ...props.query,
        ...(withTables ? { setup } : {}),
      });
      if (seq !== buildSeq) return;
      link.value = made.link;
      length.value = made.length;
    } catch (err) {
      if (seq === buildSeq) error.value = formatApiErrorForUser(err).message;
    }
  },
  { immediate: true },
);

async function copy(): Promise<void> {
  if (!link.value) return;
  try {
    await navigator.clipboard.writeText(link.value);
    copied.value = 'Link copied.';
  } catch {
    // Not allowed, or no HTTPS
    linkEl.value?.select();
    copied.value = 'The link is selected. Copy it.';
  }
}
</script>

<template>
  <ModalDialog
    :title="isExercise ? 'Share as an exercise' : 'Share this query'"
    data-testid="share-modal"
    @close="emit('close')"
  >
    <p v-if="!isExercise">
      The link opens <strong>{{ query.title }}</strong> with the
      {{ include ? 'tables and data of your database' : `dataset “${datasetTitle}”` }}.
    </p>
    <p v-else>
      Uses the query in this tab as the solution against
      {{ include ? 'the tables and data of your database' : `dataset “${datasetTitle}”` }}.
      <strong>Your solution is not in the link.</strong>
    </p>

    <label class="include">
      <input v-model="include" type="checkbox" data-testid="share-include" />
      Include my tables and data
    </label>

    <label class="include" :class="{ disabled: !canExercise }">
      <input
        v-model="isExercise"
        type="checkbox"
        :disabled="!canExercise"
        data-testid="share-exercise"
      />
      Make this an exercise
    </label>
    <p v-if="!canExercise" class="hint">
      Exercises need HTTPS or localhost (Web Crypto is not available here).
    </p>

    <div v-if="isExercise" class="exercise-fields">
      <label class="field-label">
        Task for students (required)
        <textarea
          v-model="task"
          class="field-input"
          rows="2"
          :maxlength="MAX_TASK_CHARS"
          placeholder="Describe what the query should return."
          data-testid="share-task"
        />
      </label>

      <label class="field-label">
        Start text for editor (optional)
        <textarea
          v-model="startSql"
          class="field-input mono"
          rows="2"
          placeholder="-- Optional starter comment or query skeleton"
          data-testid="share-start-sql"
        />
      </label>

      <label class="include">
        <input v-model="ordered" type="checkbox" data-testid="share-ordered" />
        Row order matters
      </label>
      <p class="hint">Tick only if the sort has no ties.</p>

      <p v-if="checking" class="hint">Checking solution…</p>
      <p v-else-if="expectedPreview" class="preview" data-testid="share-exercise-preview">
        {{ expectedPreview }}
      </p>
      <p v-if="exerciseWarning" class="warning">{{ exerciseWarning }}</p>
    </div>

    <p v-if="include && txOpen && !isExercise" class="warning">
      A transaction is open: uncommitted changes are not included.
    </p>
    <p v-if="!include && dbChanged && !isExercise" class="warning">
      You have changed the database. The other person gets the original dataset.
    </p>

    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-else-if="tooLong" class="error" role="alert" data-testid="share-too-long">
      {{ include ? 'Your tables and data are' : 'This query is' }} too large for a link, which can
      have {{ MAX_LINK_CHARS.toLocaleString('en') }} characters.
      {{
        include
          ? 'Share the query alone, or send the file from Export .sql.'
          : 'Use Save and send the file.'
      }}
    </p>
    <p v-else-if="isExercise && !task.trim()" class="hint">
      Write a task above to create the exercise link.
    </p>
    <textarea
      v-else
      ref="linkEl"
      class="link"
      rows="4"
      readonly
      aria-label="Link"
      data-testid="share-link"
      :value="link ?? 'Making the link…'"
      @focus="linkEl?.select()"
    />
    <p class="note">
      Everything is in the link itself, nothing is stored on the server. Everyone who has the link
      can read it.
    </p>

    <template #footer>
      <span role="status" class="copied">{{ copied }}</span>
      <template v-if="tooLong && include">
        <button type="button" @click="emit('export')">Export .sql</button>
        <button type="button" class="primary" @click="include = false">
          Share the query alone
        </button>
      </template>
      <button
        v-else
        type="button"
        class="primary"
        data-testid="share-copy"
        :disabled="!link"
        @click="copy"
      >
        Copy link
      </button>
    </template>
  </ModalDialog>
</template>

<style scoped>
.include {
  display: flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
}

.include.disabled {
  opacity: 0.6;
  cursor: default;
}

.exercise-fields {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 8px 10px;
  border: 1px solid var(--border-subtle);
  border-radius: 6px;
  background: var(--bg-header);
}

.field-label {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  font-weight: 500;
}

.field-input {
  width: 100%;
  padding: 6px 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg-surface);
  color: var(--text-primary);
  font-family: var(--font-sans);
  font-size: 12px;
  resize: vertical;
}

.field-input.mono {
  font-family: var(--font-mono);
}

.hint {
  margin: 0;
  font-size: 11px;
  color: var(--text-muted);
}

.preview {
  margin: 0;
  font-size: 12px;
  color: var(--text-primary);
  font-weight: 500;
}

.link {
  width: 100%;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-subtle);
  color: var(--text-primary);
  font-family: var(--font-mono);
  font-size: 12px;
  word-break: break-all;
  resize: vertical;
}

.copied {
  margin-right: auto;
  color: var(--success);
}
</style>
