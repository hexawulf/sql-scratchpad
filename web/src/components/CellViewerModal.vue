<script setup lang="ts">
import { computed, ref } from 'vue';
import ModalDialog from './ModalDialog.vue';

const props = defineProps<{
  columnName: string;
  columnType: string;
  value: unknown;
}>();

const emit = defineEmits<{ close: [] }>();

const copied = ref('');

const isNull = computed(() => props.value === null || props.value === undefined);
const isEmptyString = computed(() => props.value === '');

const formatted = computed(() => {
  if (isNull.value) return 'NULL';
  if (isEmptyString.value) return '';
  const raw = typeof props.value === 'object' ? JSON.stringify(props.value) : String(props.value);
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') {
        return JSON.stringify(parsed, null, 2);
      }
    } catch {
      // Not valid JSON; show original text.
    }
  }
  return raw;
});

async function copyValue(): Promise<void> {
  try {
    await navigator.clipboard.writeText(formatted.value);
    copied.value = 'Copied.';
  } catch {
    copied.value = 'Clipboard blocked.';
  }
}
</script>

<template>
  <ModalDialog
    :title="`${columnName} (${columnType || 'value'})`"
    width="640px"
    data-testid="cell-viewer-modal"
    @close="emit('close')"
  >
    <p v-if="isNull" class="cell-badge null-badge" data-testid="cell-viewer-content">NULL</p>
    <p v-else-if="isEmptyString" class="cell-badge empty-badge" data-testid="cell-viewer-content">
      (empty string)
    </p>
    <pre v-else class="cell-pre" tabindex="0" data-testid="cell-viewer-content">{{
      formatted
    }}</pre>

    <template #footer>
      <span role="status" class="copy-note">{{ copied }}</span>
      <button type="button" data-testid="cell-viewer-copy" @click="copyValue">Copy</button>
      <button type="button" class="primary" autofocus @click="emit('close')">Close</button>
    </template>
  </ModalDialog>
</template>

<style scoped>
.cell-pre {
  margin: 0;
  padding: 10px 12px;
  max-height: 55dvh;
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg-subtle);
  color: var(--text-primary);
  font-family: var(--font-mono);
  font-size: var(--code-font-size, 13px);
  white-space: pre-wrap;
  word-break: break-word;
}

.cell-badge {
  margin: 0;
  padding: 10px 12px;
  border-radius: var(--radius);
  background: var(--bg-subtle);
  font-family: var(--font-mono);
  font-style: italic;
  color: var(--null-text);
}

.copy-note {
  margin-right: auto;
  color: var(--success);
  font-size: 12px;
}
</style>
