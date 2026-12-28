<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue';

/** The native dialog keeps the focus inside, makes the page inert and gives the focus back. */
const props = withDefaults(
  defineProps<{
    title: string;
    closeLabel?: string;
    closeTestId?: string;
    closable?: boolean;
    width?: string;
  }>(),
  {
    closeLabel: 'Close dialog',
    closeTestId: undefined,
    closable: true,
    width: undefined,
  },
);
const emit = defineEmits<{ close: [] }>();

const dialog = ref<HTMLDialogElement | null>(null);
const closeBtn = ref<HTMLButtonElement | null>(null);
let previouslyFocused: HTMLElement | null = null;
let usesFallback = false;

function getFocusable(): HTMLElement[] {
  const container = dialog.value;
  if (!container) return [];
  return Array.from(
    container.querySelectorAll<HTMLElement>(
      'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ),
  );
}

function handleFallbackKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    if (!props.closable) return;
    event.preventDefault();
    emit('close');
    return;
  }
  if (event.key !== 'Tab') return;
  const focusable = getFocusable();
  if (focusable.length === 0) {
    event.preventDefault();
    return;
  }
  const first = focusable[0]!;
  const last = focusable[focusable.length - 1]!;
  const active = document.activeElement as HTMLElement | null;
  if (event.shiftKey) {
    if (!active || active === first || !dialog.value?.contains(active)) {
      event.preventDefault();
      last.focus();
    }
  } else if (!active || active === last || !dialog.value?.contains(active)) {
    event.preventDefault();
    first.focus();
  }
}

function requestClose(): void {
  if (props.closable) emit('close');
}

onMounted(() => {
  const el = dialog.value;
  if (!el) return;
  if (typeof el.showModal === 'function') {
    el.showModal();
  } else {
    usesFallback = true;
    previouslyFocused = document.activeElement as HTMLElement | null;
    el.setAttribute('open', '');
    document.addEventListener('keydown', handleFallbackKeydown);
    void nextTick(() => closeBtn.value?.focus());
  }
});

/** A browser closes it in spite of `prevent` when Escape is pressed again and again. */
async function stayOrClose(): Promise<void> {
  if (props.closable) emit('close');
  await nextTick();
  if (dialog.value && !dialog.value.open && typeof dialog.value.showModal === 'function') {
    dialog.value.showModal();
  }
}

onBeforeUnmount(() => {
  if (usesFallback) {
    document.removeEventListener('keydown', handleFallbackKeydown);
    previouslyFocused?.focus();
    previouslyFocused = null;
  } else {
    dialog.value?.close();
  }
});
</script>

<template>
  <dialog
    ref="dialog"
    class="dialog"
    :style="width ? { width } : undefined"
    aria-labelledby="dialog-title"
    @cancel.prevent="requestClose"
    @close="stayOrClose"
    @click.self="requestClose"
  >
    <div class="card">
      <header>
        <h2 id="dialog-title">{{ title }}</h2>
        <button
          ref="closeBtn"
          type="button"
          class="close-btn"
          :aria-label="closeLabel"
          :data-testid="closeTestId"
          :disabled="!closable"
          @click="requestClose"
        >
          ×
        </button>
      </header>
      <div class="body"><slot /></div>
      <footer v-if="$slots.footer"><slot name="footer" /></footer>
    </div>
  </dialog>
</template>

<style scoped>
.dialog {
  width: 600px;
  max-width: calc(100vw - 24px);
  max-height: calc(100dvh - 24px);
  padding: 0;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-surface);
  color: var(--text-primary);
  box-shadow: 0 12px 36px rgba(0, 0, 0, 0.28);
}

.dialog::backdrop {
  background: rgba(0, 0, 0, 0.45);
}

.card {
  display: flex;
  flex-direction: column;
  max-height: calc(100dvh - 26px);
}

header,
footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding: 10px 16px;
  flex-shrink: 0;
}

header {
  justify-content: space-between;
  border-bottom: 1px solid var(--border);
}

footer {
  border-top: 1px solid var(--border);
}

h2 {
  margin: 0;
  font-size: 15px;
}

.close-btn {
  width: 26px;
  height: 26px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg-surface);
  cursor: pointer;
  font-size: 16px;
  line-height: 1;
}

.close-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.body {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-height: 0;
  padding: 14px 16px;
  overflow-y: auto;
}

.body :slotted(p) {
  margin: 0;
}

.body :slotted(.note) {
  color: var(--text-secondary);
  font-size: 12px;
}

.body :slotted(.warning),
.body :slotted(.error) {
  padding: 8px 10px;
  border-radius: 6px;
  font-size: 12.5px;
}

.body :slotted(.warning) {
  border: 1px solid var(--warning);
  background: var(--warning-bg);
  color: var(--warning);
}

.body :slotted(.error) {
  background: var(--danger-bg);
  color: var(--danger);
}

footer :slotted(button) {
  padding: 5px 12px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg-surface);
  cursor: pointer;
}

footer :slotted(button.primary) {
  border-color: var(--accent-fill);
  background: var(--accent-fill);
  color: var(--accent-text);
  font-weight: 600;
}

footer :slotted(button:disabled) {
  opacity: 0.5;
  cursor: not-allowed;
}

@media (max-width: 767px) {
  .close-btn,
  footer :slotted(button) {
    min-height: 40px;
    min-width: 40px;
  }
}
</style>
