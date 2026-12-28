<script setup lang="ts">
import type { StatusLogEntry } from '../types/state';
import StatusLog from './StatusLog.vue';

defineProps<{
  entries: StatusLogEntry[];
  isMobile: boolean;
  expanded: boolean;
}>();

const emit = defineEmits<{
  clear: [];
  'toggle-expanded': [];
}>();
</script>

<template>
  <div class="status-pane-wrap" :class="{ 'log-collapsed': isMobile && !expanded }">
    <button
      v-if="isMobile"
      type="button"
      class="tb-btn show-log-toggle"
      data-testid="mobile-show-log"
      :aria-expanded="expanded"
      @click="emit('toggle-expanded')"
    >
      {{ expanded ? 'Hide log' : 'Show log' }}
    </button>
    <StatusLog :entries="entries" @clear="emit('clear')" />
  </div>
</template>

<style scoped>
.status-pane-wrap {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}

.show-log-toggle {
  display: none;
}

@media (max-width: 767px) {
  .show-log-toggle {
    display: block;
    width: 100%;
    border-radius: 0;
    border-left: 0;
    border-right: 0;
    border-top: 0;
    min-height: 36px;
    text-align: left;
  }

  .status-pane-wrap.log-collapsed :deep(.status-panel) {
    display: none;
  }
}
</style>
