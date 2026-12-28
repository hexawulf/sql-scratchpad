<script setup lang="ts">
import { ref } from 'vue';
import type { EditorTab } from '../types/state';

defineProps<{
  tabs: EditorTab[];
  activeTabId: string;
}>();

const emit = defineEmits<{
  select: [id: string];
  add: [];
  close: [id: string];
  rename: [id: string, title: string];
}>();

const editingId = ref<string | null>(null);
const draftTitle = ref('');

function startRename(tab: EditorTab): void {
  editingId.value = tab.id;
  draftTitle.value = tab.title;
}

function commitRename(id: string): void {
  const trimmed = draftTitle.value.trim();
  if (trimmed) {
    emit('rename', id, trimmed);
  }
  editingId.value = null;
}
</script>

<template>
  <footer class="tab-bar" data-testid="tab-bar">
    <div class="tab-list" role="tablist" aria-label="SQL files">
      <button
        v-for="(tab, idx) in tabs"
        :key="tab.id"
        type="button"
        class="file-tab"
        :class="{
          active: tab.id === activeTabId,
          preview: tab.origin === 'preview',
          closable: tabs.length > 1,
        }"
        :style="{ order: idx * 2 }"
        :title="
          tab.origin === 'preview'
            ? 'Preview: the next table opens in this tab, until you edit it'
            : undefined
        "
        role="tab"
        :aria-selected="tab.id === activeTabId"
        @click="emit('select', tab.id)"
        @dblclick="startRename(tab)"
      >
        <span class="tab-title">{{ tab.title }}</span>
      </button>
    </div>

    <template v-for="(tab, idx) in tabs" :key="`ctl-${tab.id}`">
      <input
        v-if="editingId === tab.id"
        v-model="draftTitle"
        class="tab-rename-input"
        :style="{ order: idx * 2 }"
        aria-label="Tab name"
        @click.stop
        @keydown.enter.prevent="commitRename(tab.id)"
        @keydown.escape.prevent="editingId = null"
        @blur="commitRename(tab.id)"
      />
      <button
        v-if="tabs.length > 1"
        type="button"
        class="tab-close"
        :class="{ active: tab.id === activeTabId }"
        :style="{ order: idx * 2 + 1 }"
        :aria-label="`Close ${tab.title}`"
        @click.stop="emit('close', tab.id)"
      >
        ×
      </button>
    </template>

    <button
      type="button"
      class="tab-add"
      title="New SQL tab"
      aria-label="New SQL tab"
      data-testid="add-tab-btn"
      @click="emit('add')"
    >
      +
    </button>
  </footer>
</template>

<style scoped>
.tab-bar {
  display: flex;
  align-items: center;
  padding: 0 6px;
  height: 30px;
  background: var(--bg-header);
  border-top: 1px solid var(--border);
  overflow-x: auto;
  flex-shrink: 0;
}

/* Keeps role="tablist" holding only role="tab" children while visually pairing each tab with its close button. */
.tab-list {
  display: contents;
}

.file-tab {
  display: inline-flex;
  align-items: center;
  height: 24px;
  padding: 0 10px;
  margin-left: 4px;
  border: 1px solid transparent;
  border-radius: 4px;
  background: transparent;
  cursor: pointer;
  font-size: 12px;
  color: var(--text-secondary);
  white-space: nowrap;
}

.file-tab:first-child {
  margin-left: 0;
}

.file-tab.closable {
  border-top-right-radius: 0;
  border-bottom-right-radius: 0;
  border-right: none;
  padding-right: 6px;
}

.file-tab:hover {
  background: var(--bg-hover);
}

.file-tab.active {
  background: var(--bg-surface);
  border-color: var(--border);
  color: var(--text-primary);
  font-weight: 600;
}

.file-tab.preview .tab-title {
  font-style: italic;
}

.tab-rename-input {
  width: 140px;
  padding: 0 4px;
  border: 1px solid var(--accent);
  border-radius: 3px;
  background: var(--bg-surface);
  font-size: 12px;
}

.tab-close {
  display: inline-flex;
  align-items: center;
  height: 24px;
  border: 1px solid transparent;
  border-left: none;
  border-radius: 0 4px 4px 0;
  background: transparent;
  padding: 0 6px 0 2px;
  cursor: pointer;
  color: var(--text-muted);
  font-size: 14px;
  line-height: 1;
}

.tab-close.active {
  background: var(--bg-surface);
  border-color: var(--border);
}

.tab-close:hover {
  color: var(--danger);
}

.tab-add {
  order: 9999;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg-surface);
  width: 24px;
  height: 22px;
  cursor: pointer;
  font-weight: 600;
  margin-left: 6px;
}

.tab-add:hover {
  background: var(--bg-hover);
}
</style>
