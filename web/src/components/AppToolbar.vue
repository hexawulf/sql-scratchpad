<script setup lang="ts">
import { ref } from 'vue';
import type { DatasetMeta } from '@sql-scratchpad/shared';
import { adaptShortcuts } from '../utils/platform';
import AppIcon from './AppIcon.vue';
import MobileMenu, { type ActionGroup, type AppAction } from './MobileMenu.vue';

defineProps<{
  datasets: DatasetMeta[];
  currentDataset: string;
  running: boolean;
  exporting: boolean;
  theme: 'light' | 'dark';
  isMobile: boolean;
  schemaDrawerOpen: boolean;
  shareDisabled: boolean;
  formatAction: AppAction;
  resetAction: AppAction;
  fileMenuGroups: ActionGroup[];
  topMobileActions: AppAction[];
  mobileMenuGroups: ActionGroup[];
}>();

const emit = defineEmits<{
  'change-dataset': [datasetId: string];
  'run-script': [];
  'run-statement': [];
  explain: [];
  stop: [];
  share: [];
  'toggle-theme': [];
  'open-settings': [];
  'open-about': [];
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
        <AppIcon name="play" :size="14" /><span class="tb-label">Run</span>
      </button>
      <button
        type="button"
        class="tb-btn"
        :title="adaptShortcuts('Run statement under cursor (Ctrl+Enter)')"
        data-testid="run-stmt-btn"
        :disabled="running"
        @click="emit('run-statement')"
      >
        <AppIcon name="step" :size="14" /><span class="tb-label">Stmt</span>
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
        <AppIcon name="stop" :size="13" /><span class="tb-label">Stop</span>
      </button>
      <button
        type="button"
        class="tb-btn tb-overflow"
        :title="resetAction.title"
        data-testid="reset-btn"
        :disabled="resetAction.disabled"
        @click="resetAction.run"
      >
        {{ resetAction.label }}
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
      <button
        type="button"
        class="tb-btn tb-overflow"
        title="Make a link to this query"
        data-testid="share-btn"
        :disabled="shareDisabled"
        @click="emit('share')"
      >
        Share
      </button>
      <div class="tb-overflow">
        <MobileMenu
          :label="exporting ? 'Exporting…' : 'File'"
          title="File and database actions"
          aria-label="File menu"
          button-test-id="file-menu-btn"
          menu-test-id="file-menu"
          item-test-id-mode="btn"
          align="left"
          :groups="fileMenuGroups"
        />
      </div>
    </div>

    <!-- Mobile-only toolbar controls: schema drawer toggle + overflow menu -->
    <div class="toolbar-group toolbar-mobile-only">
      <button
        ref="schemaBtnRef"
        type="button"
        class="tb-btn"
        title="Show schema"
        aria-label="Show schema"
        data-testid="mobile-schema-btn"
        :aria-expanded="schemaDrawerOpen"
        aria-haspopup="dialog"
        @click="emit('open-schema-drawer')"
      >
        <AppIcon name="menu" />
      </button>
      <MobileMenu v-if="isMobile" :top="topMobileActions" :groups="mobileMenuGroups" />
    </div>

    <div class="toolbar-group toolbar-right tb-overflow">
      <button
        type="button"
        class="tb-btn icon-only"
        :title="theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'"
        :aria-label="theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'"
        data-testid="theme-btn"
        @click="emit('toggle-theme')"
      >
        <AppIcon :name="theme === 'dark' ? 'sun' : 'moon'" />
      </button>
      <button
        type="button"
        class="tb-btn"
        title="Session settings"
        data-testid="settings-btn"
        @click="emit('open-settings')"
      >
        <AppIcon name="sliders" :size="14" /><span class="tb-label settings-label">Session</span>
      </button>
      <button
        type="button"
        class="tb-btn"
        title="About SQL Scratchpad"
        data-testid="about-btn"
        @click="emit('open-about')"
      >
        About
      </button>
    </div>
  </header>
</template>

<style scoped>
.toolbar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  background: var(--bg-header);
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
  flex-wrap: nowrap;
}

.toolbar-group {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
}

.toolbar-right {
  margin-left: auto;
}

.toolbar-mobile-only {
  display: none;
}

.brand {
  font-weight: 700;
  font-size: 14px;
  letter-spacing: -0.01em;
  margin-right: 4px;
  white-space: nowrap;
}

.tb-select {
  height: var(--control-h);
  padding: 0 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg-surface);
  font-size: 12.5px;
}

.icon-only {
  width: var(--control-h);
  padding: 0;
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

@media (min-width: 1024px) and (max-width: 1159px) {
  .toolbar {
    gap: 4px;
    padding-right: 6px;
    padding-left: 6px;
  }

  .toolbar-group {
    gap: 3px;
  }

  .brand {
    margin-right: 0;
    font-size: 13px;
  }

  .tb-select {
    padding: 0 4px;
  }

  .toolbar :deep(.tb-btn:not(.icon-only)) {
    gap: 4px;
    padding: 0 6px;
  }
}

@media (min-width: 768px) and (max-width: 1023px) {
  .toolbar {
    gap: 4px;
    padding-right: 6px;
    padding-left: 6px;
  }

  .toolbar-group {
    gap: 3px;
  }

  .tb-select {
    padding: 0 4px;
  }

  .toolbar :deep(.tb-btn:not(.icon-only)) {
    padding: 0 6px;
  }

  .toolbar .brand,
  .toolbar .tb-label,
  .toolbar .settings-label {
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
}

@media (max-width: 767px) {
  .toolbar {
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
    height: 40px;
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
}
</style>
