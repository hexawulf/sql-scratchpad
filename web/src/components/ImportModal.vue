<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { ImportMode } from '@sql-scratchpad/shared';
import { MAX_IMPORT_BYTES, formatFileSize } from '../utils/sql-file';
import ModalDialog from './ModalDialog.vue';

const props = withDefaults(
  defineProps<{
    open?: boolean;
    fileName: string;
    fileSizeBytes: number;
    importing: boolean;
    errorMessage: string | null;
    isQueryOnly?: boolean;
    canOpenInEditor?: boolean;
  }>(),
  { open: true },
);

const emit = defineEmits<{
  close: [];
  confirm: [mode: ImportMode];
  'open-in-editor': [];
}>();

const mode = ref<ImportMode>('fresh');
const tooLarge = computed(() => props.fileSizeBytes > MAX_IMPORT_BYTES);
const formattedSize = computed(() => formatFileSize(props.fileSizeBytes));

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) mode.value = 'fresh';
  },
  { immediate: true },
);
</script>

<template>
  <ModalDialog
    v-if="open"
    title="Import SQL File"
    close-label="Close import dialog"
    :closable="!importing"
    width="460px"
    data-testid="import-modal"
    @close="emit('close')"
  >
    <div class="file-meta">
      <span class="file-name">{{ fileName }}</span>
      <span class="file-size">{{ formattedSize }}</span>
    </div>

    <p v-if="tooLarge" class="error" role="alert">
      File exceeds the 6 MB import limit. Split it into smaller scripts or remove unnecessary data.
    </p>

    <div
      v-if="isQueryOnly && !tooLarge"
      class="warning query-only-notice"
      role="status"
      data-testid="import-query-only-notice"
    >
      <strong>This looks like a query script, not a schema/data dump.</strong>
      <p>
        No <code>CREATE</code>, <code>INSERT</code>, or other DDL/DML statements were detected (only
        read-only queries like <code>SELECT</code>/<code>SHOW</code>/<code>EXPLAIN</code> or
        comments). Open it in an editor tab instead, or choose <em>Import anyway</em>.
      </p>
    </div>

    <fieldset class="mode-fieldset" :disabled="importing || tooLarge">
      <legend>Import target</legend>
      <label class="mode-option">
        <input
          v-model="mode"
          type="radio"
          name="import-mode"
          value="fresh"
          data-testid="import-mode-fresh"
        />
        <span>
          <strong>Fresh workspace</strong> (recommended)
          <small>Reset the workspace to an empty database first, then run the script.</small>
        </span>
      </label>
      <label class="mode-option">
        <input
          v-model="mode"
          type="radio"
          name="import-mode"
          value="append"
          data-testid="import-mode-append"
        />
        <span>
          <strong>Add to current</strong>
          <small>Execute statements on top of the tables already in this workspace.</small>
        </span>
      </label>
    </fieldset>

    <div v-if="importing" class="progress-box" role="status" data-testid="import-progress">
      <span class="spinner" aria-hidden="true" />
      <span>Importing {{ fileName }}… Large scripts may take several seconds.</span>
    </div>

    <p v-if="errorMessage" class="error" role="alert">{{ errorMessage }}</p>

    <template #footer>
      <button type="button" :disabled="importing" @click="emit('close')">Cancel</button>
      <template v-if="isQueryOnly && !tooLarge">
        <button
          type="button"
          data-testid="import-anyway-btn"
          :disabled="importing"
          @click="emit('confirm', mode)"
        >
          {{ importing ? 'Importing…' : 'Import anyway' }}
        </button>
        <button
          type="button"
          class="primary"
          data-testid="import-open-editor-btn"
          :disabled="importing"
          @click="emit('open-in-editor')"
        >
          Open in editor
        </button>
      </template>
      <template v-else>
        <button
          v-if="canOpenInEditor && !tooLarge"
          type="button"
          data-testid="import-open-editor-btn"
          :disabled="importing"
          @click="emit('open-in-editor')"
        >
          Open in editor
        </button>
        <button
          type="button"
          class="primary"
          data-testid="import-confirm-btn"
          :disabled="importing || tooLarge"
          @click="emit('confirm', mode)"
        >
          {{ importing ? 'Importing…' : 'Import' }}
        </button>
      </template>
    </template>
  </ModalDialog>
</template>

<style scoped>
.file-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 10px;
  border-radius: 6px;
  background: var(--bg-subtle);
  border: 1px solid var(--border-subtle);
  font-size: 12.5px;
}

.file-name {
  font-family: var(--font-mono);
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.file-size {
  color: var(--text-secondary);
  margin-left: 10px;
  flex-shrink: 0;
}

.mode-fieldset {
  border: 1px solid var(--border-subtle);
  border-radius: 6px;
  padding: 10px 12px;
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.mode-fieldset legend {
  padding: 0 4px;
  font-size: 11.5px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--text-muted);
}

.mode-option {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  cursor: pointer;
  font-size: 13px;
}

.mode-option span {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.mode-option small {
  color: var(--text-muted);
  font-size: 11.5px;
}

.progress-box {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border-radius: 6px;
  background: var(--bg-active);
  color: var(--accent-fill-hover);
  font-size: 12.5px;
}

.spinner {
  width: 14px;
  height: 14px;
  border: 2px solid var(--accent);
  border-top-color: transparent;
  border-radius: 50%;
  animation: spin 0.7s linear infinite;
  flex-shrink: 0;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

.query-only-notice {
  line-height: 1.45;
}

.query-only-notice p {
  margin: 4px 0 0;
}
</style>
