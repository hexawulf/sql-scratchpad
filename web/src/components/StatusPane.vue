<script setup lang="ts">
import { computed, defineAsyncComponent } from 'vue';
import type { StatusLogEntry } from '../types/state';
import AppIcon from './AppIcon.vue';

const StatusLog = defineAsyncComponent(() => import('./StatusLog.vue'));

const props = defineProps<{
  entries: StatusLogEntry[];
  expanded: boolean;
}>();

const emit = defineEmits<{
  clear: [];
  'toggle-expanded': [];
}>();

const latest = computed<StatusLogEntry | null>(() => props.entries.at(-1) ?? null);
</script>

<template>
  <div class="status-dock" :class="{ expanded }">
    <button
      type="button"
      class="status-bar"
      data-testid="status-bar"
      :aria-expanded="expanded"
      @click="emit('toggle-expanded')"
    >
      <span class="status-bar-text" :class="latest ? `level-${latest.level}` : 'level-empty'">
        {{ latest ? latest.message : 'Ready.' }}
      </span>
      <span class="status-bar-toggle" data-testid="mobile-show-log">
        <span>{{ expanded ? 'Hide log' : 'Log' }}</span>
        <AppIcon :name="expanded ? 'chevron-down' : 'chevron-right'" :size="13" />
      </span>
    </button>
    <div v-show="expanded" class="status-drawer">
      <StatusLog :entries="entries" @clear="emit('clear')" />
    </div>
  </div>
</template>

<style scoped>
.status-dock {
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  border-top: 1px solid var(--border);
  background: var(--bg-header);
}

.status-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  width: 100%;
  height: var(--control-h);
  padding: 0 10px;
  border: none;
  background: var(--bg-header);
  color: var(--text-secondary);
  cursor: pointer;
  text-align: left;
  font-size: 12px;
}

.status-bar:hover {
  background: var(--bg-hover);
}

.status-bar-text {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono);
  font-size: 11.5px;
}

.status-bar-text.level-error {
  color: var(--danger);
}

.status-bar-text.level-warning {
  color: var(--warning);
}

.status-bar-text.level-notice {
  color: var(--accent);
}

.status-bar-text.level-empty {
  color: var(--text-muted);
}

.status-bar-toggle {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  flex-shrink: 0;
  color: var(--text-secondary);
  font-weight: 600;
  font-size: 11.5px;
}

.status-drawer {
  height: 150px;
  border-top: 1px solid var(--border-subtle);
  background: var(--bg-surface);
  overflow: hidden;
}

@media (max-width: 767px) {
  .status-bar {
    height: 36px;
  }

  .status-drawer {
    height: 140px;
  }
}
</style>
