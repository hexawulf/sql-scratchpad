<script setup lang="ts">
import { ref } from 'vue';
import type { DatasetMeta } from '@sql-scratchpad/shared';
import { adaptShortcuts } from '../utils/platform';
import MobileMenu, { type ActionGroup, type AppAction } from './MobileMenu.vue';

defineProps<{
  datasets: DatasetMeta[];
  currentDataset: string;
  running: boolean;
  isMobile: boolean;
  schemaDrawerOpen: boolean;
  topMobileActions: AppAction[];
  formatAction: AppAction;
  actionGroups: ActionGroup[];
}>();

const emit = defineEmits<{
  'change-dataset': [datasetId: string];
  'run-script': [];
  'run-statement': [];
  explain: [];
  stop: [];
  'open-schema-drawer': [];
}>();

const schemaBtnRef = ref<HTMLButtonElement | null>(null);
const datasetSelectRef = ref<HTMLSelectElement | null>(null);

defineExpose({
  focusSchemaBtn: () => schemaBtnRef.value?.focus(),
  syncDatasetSelect: (value: string) => {
    if (datasetSelectRef.value) datasetSelectRef.value.value = value;
  },
});
</script>

<template>
  <header class="toolbar" role="toolbar" aria-label="SQL Scratchpad toolbar">
    <div class="toolbar-group">
      <span class="brand">SQL Scratchpad</span>

      <label class="select-wrap" title="Dataset">
        <span class="sr-only">Dataset</span>
        <select
          ref="datasetSelectRef"
          aria-label="Dataset"
          class="tb-select"
          data-testid="dataset-select"
          :value="currentDataset"
          :disabled="running"
          @change="emit('change-dataset', ($event.target as HTMLSelectElement).value)"
        >
          <option v-if="datasets.length === 0" :value="currentDataset">
            {{ currentDataset }}
          </option>
          <option v-for="ds in datasets" :key="ds.id" :value="ds.id">
            {{ ds.title }}
          </option>
        </select>
      </label>
    </div>

    <div class="toolbar-group">
      <button
        type="button"
        class="tb-btn primary"
        :title="adaptShortcuts('Run selection or whole script (F9 / Ctrl+Shift+Enter)')"
        data-testid="run-btn"
        :disabled="running"
        @click="emit('run-script')"
      >
        ▶<span class="tb-label"> Run</span><span class="tb-hint"> (F9)</span>
      </button>
      <button
        type="button"
        class="tb-btn"
        :title="adaptShortcuts('Run statement under cursor (Ctrl+Enter)')"
        data-testid="run-stmt-btn"
        :disabled="running"
        @click="emit('run-statement')"
      >
        ▶|<span class="tb-label"> Stmt</span>
      </button>
      <button
        type="button"
        class="tb-btn tb-overflow"
        title="Show execution plan for current statement"
        data-testid="explain-btn"
        :disabled="running"
        @click="emit('explain')"
      >
        Explain
      </button>
      <button
        type="button"
        class="tb-btn danger"
        title="Stop running query (Esc)"
        data-testid="stop-btn"
        :disabled="!running"
        @click="emit('stop')"
      >
        ■<span class="tb-label"> Stop</span>
      </button>
      <button
        type="button"
        class="tb-btn tb-overflow"
        :title="formatAction.title"
        data-testid="format-btn"
        @click="formatAction.run"
      >
        {{ formatAction.label }}
      </button>
    </div>

    <!-- Mobile-only toolbar controls: schema drawer toggle + overflow menu -->
    <div class="toolbar-group toolbar-mobile-only">
      <button
        ref="schemaBtnRef"
        type="button"
        class="tb-btn"
        title="Show schema"
        data-testid="mobile-schema-btn"
        :aria-expanded="schemaDrawerOpen"
        aria-haspopup="dialog"
        @click="emit('open-schema-drawer')"
      >
        ☰<span class="tb-label"> Schema</span>
      </button>
      <MobileMenu v-if="isMobile" :top="topMobileActions" :groups="actionGroups" />
    </div>

    <div
      v-for="group in actionGroups"
      :key="group.id"
      class="toolbar-group tb-overflow"
      :class="{ 'toolbar-right': !group.label }"
      :role="group.label && 'group'"
      :aria-labelledby="group.label && `tb-${group.id}`"
    >
      <span v-if="group.label" :id="`tb-${group.id}`" class="tb-group-label">{{
        group.label
      }}</span>
      <button
        v-for="action in group.actions"
        :key="action.id"
        type="button"
        class="tb-btn"
        :title="action.title"
        :data-testid="`${action.id}-btn`"
        :disabled="action.disabled"
        @click="action.run"
      >
        {{ action.label }}
      </button>
    </div>
  </header>
</template>

<style scoped>
.toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  background: var(--bg-header);
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
  flex-wrap: wrap;
}

.toolbar-group {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.toolbar-right {
  margin-left: auto;
}

.toolbar-group[aria-labelledby] {
  padding-left: 10px;
  border-left: 1px solid var(--border);
}

.tb-group-label {
  color: var(--text-muted);
  font-size: 11.5px;
}

.toolbar-mobile-only {
  display: none;
}

.brand {
  font-weight: 700;
  font-size: 14px;
  letter-spacing: -0.01em;
  margin-right: 4px;
}

.tb-select {
  padding: 4px 8px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg-surface);
  font-size: 12.5px;
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

@media (max-width: 767px) {
  .toolbar {
    flex-wrap: nowrap;
    gap: 6px;
  }

  .toolbar .tb-label {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    white-space: nowrap;
    border: 0;
  }

  .toolbar .tb-hint {
    display: none;
  }

  .toolbar-group:has(.tb-select) {
    flex: 1 1 auto;
    min-width: 0;
  }

  .select-wrap {
    min-width: 0;
    flex: 1 1 auto;
  }

  .tb-select {
    width: 100%;
    min-width: 0;
    min-height: 40px;
    font-size: 13px;
  }

  .toolbar .brand {
    display: none;
  }

  .tb-overflow {
    display: none !important;
  }

  .toolbar-mobile-only {
    display: inline-flex;
    margin-left: auto;
  }

  .toolbar-group {
    flex-wrap: nowrap;
    flex-shrink: 0;
  }
}
</style>
