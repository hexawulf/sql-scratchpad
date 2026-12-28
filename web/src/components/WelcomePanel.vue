<script setup lang="ts">
defineProps<{
  running: boolean;
  importing: boolean;
  hasTour?: boolean;
}>();

const emit = defineEmits<{
  'run-first': [];
  'pick-empty': [];
  'pick-sample': [];
  'pick-import': [];
}>();
</script>

<template>
  <div class="welcome-empty-state" data-testid="welcome-empty-state">
    <p v-if="hasTour">
      Real MariaDB, only for you. Press <strong>Run</strong> or work through the tour.
    </p>
    <p v-else>Real MariaDB, only for you. Write a query and press <strong>Run</strong>.</p>
    <div class="welcome-actions">
      <button
        v-if="hasTour"
        type="button"
        class="tb-btn primary"
        data-testid="welcome-run-first-btn"
        :disabled="running"
        @click="emit('run-first')"
      >
        Run the first query
      </button>
      <button
        type="button"
        class="tb-btn"
        data-testid="welcome-sample-btn"
        :disabled="running"
        @click="emit('pick-sample')"
      >
        Library
      </button>
      <button
        type="button"
        class="tb-btn"
        data-testid="welcome-empty-btn"
        :disabled="running"
        @click="emit('pick-empty')"
      >
        Empty
      </button>
      <button
        type="button"
        class="tb-btn"
        data-testid="welcome-import-btn"
        :disabled="running || importing"
        @click="emit('pick-import')"
      >
        Import .sql…
      </button>
    </div>
    <p class="welcome-note">
      Your database is deleted 2 minutes after you close the page. Export keeps it.
    </p>
  </div>
</template>

<style scoped>
.welcome-empty-state {
  height: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  padding: 20px 24px;
  gap: 14px;
  color: var(--text-secondary);
}

.welcome-empty-state p {
  max-width: 540px;
  margin: 0;
  font-size: 13px;
  line-height: 1.5;
}

.welcome-note {
  font-size: 12px;
  color: var(--text-muted);
}

.welcome-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  justify-content: center;
}
</style>
