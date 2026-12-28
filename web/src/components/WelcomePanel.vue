<script setup lang="ts">
defineProps<{
  running: boolean;
  importing: boolean;
}>();

const emit = defineEmits<{
  'pick-empty': [];
  'pick-sample': [];
  'pick-import': [];
}>();
</script>

<template>
  <div class="welcome-empty-state" data-testid="welcome-empty-state">
    <p>
      Pick a dataset or import your own <code>.sql</code>. Your database survives a reload. It is
      deleted 2 minutes after you close the page, or after 2 h without use, so keep your work with
      <strong>Export .sql</strong>. Editor tabs and history stay in your browser. A shared query is
      only in its link.
    </p>
    <div class="welcome-actions">
      <button
        type="button"
        class="tb-btn"
        data-testid="welcome-empty-btn"
        :disabled="running"
        @click="emit('pick-empty')"
      >
        Empty DB
      </button>
      <button
        type="button"
        class="tb-btn primary"
        data-testid="welcome-sample-btn"
        :disabled="running"
        @click="emit('pick-sample')"
      >
        Sample: Library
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

.welcome-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  justify-content: center;
}
</style>
