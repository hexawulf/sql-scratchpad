<script setup lang="ts">
import { nextTick, ref, watch } from 'vue';
import AppIcon from './AppIcon.vue';

/** The schema tree of a phone: an overlay that keeps the focus inside. */
const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ close: [] }>();

const drawer = ref<HTMLDivElement | null>(null);

function focusable(): HTMLElement[] {
  const all = drawer.value?.querySelectorAll<HTMLElement>(
    'a[href], button:not([disabled]), input, select, textarea, [tabindex]:not([tabindex="-1"])',
  );
  return [...(all ?? [])].filter((el) => el.offsetParent !== null);
}

watch(
  () => props.open,
  async (open) => {
    await nextTick();
    if (open) (focusable()[0] ?? drawer.value)?.focus();
  },
);

function onKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape') {
    e.preventDefault();
    emit('close');
    return;
  }
  if (e.key !== 'Tab') return;
  const all = focusable();
  const [from, to] = e.shiftKey ? [all[0], all.at(-1)] : [all.at(-1), all[0]];
  if (from && document.activeElement === from) {
    e.preventDefault();
    to?.focus();
  }
}
</script>

<template>
  <div
    v-if="open"
    class="drawer-backdrop"
    data-testid="mobile-schema-backdrop"
    @click="emit('close')"
  ></div>
  <div
    v-show="open"
    ref="drawer"
    class="schema-drawer"
    role="dialog"
    aria-modal="true"
    aria-label="Schema"
    tabindex="-1"
    data-testid="mobile-schema-drawer"
    @keydown="onKeydown"
  >
    <div class="drawer-head">
      <span class="drawer-title">Schema</span>
      <button
        type="button"
        class="tb-btn"
        aria-label="Close schema"
        data-testid="mobile-schema-close"
        @click="emit('close')"
      >
        <AppIcon name="close" :size="14" />
      </button>
    </div>
    <div class="drawer-body"><slot /></div>
  </div>
</template>

<style scoped>
.drawer-backdrop {
  position: fixed;
  inset: 0;
  z-index: 70;
  background: rgba(0, 0, 0, 0.45);
}

.schema-drawer {
  position: fixed;
  top: 0;
  left: 0;
  bottom: 0;
  z-index: 71;
  width: 85vw;
  max-width: 420px;
  display: flex;
  flex-direction: column;
  background: var(--bg-surface);
  border-right: 1px solid var(--border);
  box-shadow: 2px 0 20px rgba(0, 0, 0, 0.22);
}

.drawer-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 12px;
  background: var(--bg-header);
  border-bottom: 1px solid var(--border);
}

.drawer-title {
  font-weight: 700;
  font-size: 14px;
}

.drawer-body {
  flex: 1;
  min-height: 0;
  overflow: hidden;
}
</style>
