<script setup lang="ts">
defineProps<{
  maintenanceMode: boolean;
  errorBanner: string | null;
  bannerNotice: string | null;
}>();

const emit = defineEmits<{
  'dismiss-error': [];
  'dismiss-notice': [];
}>();
</script>

<template>
  <div
    v-if="maintenanceMode"
    class="maintenance-banner"
    role="alert"
    data-testid="maintenance-banner"
  >
    <span>
      SQL Scratchpad is temporarily down for maintenance. Your tabs and query history remain saved
      in this browser.
    </span>
  </div>

  <div v-if="errorBanner" class="error-banner" role="alert" data-testid="error-banner">
    <span>{{ errorBanner }}</span>
    <button
      type="button"
      class="banner-close"
      aria-label="Dismiss error"
      data-testid="error-banner-close"
      @click="emit('dismiss-error')"
    >
      ×
    </button>
  </div>

  <div v-if="bannerNotice" class="notice-banner" role="status" data-testid="expired-banner">
    <span>{{ bannerNotice }}</span>
    <button
      type="button"
      class="banner-close"
      aria-label="Dismiss notice"
      @click="emit('dismiss-notice')"
    >
      ×
    </button>
  </div>
</template>

<style scoped>
.maintenance-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 12px;
  background: var(--danger-bg);
  color: var(--danger);
  border-bottom: 1px solid var(--border);
  font-size: 13px;
  font-weight: 600;
}

.error-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  background: var(--danger-bg);
  color: var(--danger);
  border-bottom: 1px solid var(--danger);
  font-size: 12.5px;
  font-weight: 600;
}

.notice-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 12px;
  background: var(--warning-bg);
  color: var(--warning);
  border-bottom: 1px solid var(--border);
  font-size: 12.5px;
}

.banner-close {
  border: none;
  background: transparent;
  cursor: pointer;
  font-size: 16px;
  line-height: 1;
}
</style>
