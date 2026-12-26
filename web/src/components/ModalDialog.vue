<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue';

/** The native dialog keeps the focus inside, makes the page inert and gives the focus back. */
defineProps<{ title: string }>();
const emit = defineEmits<{ close: [] }>();

const dialog = ref<HTMLDialogElement | null>(null);
onMounted(() => dialog.value?.showModal());

/** A browser closes it in spite of `prevent` when Escape is pressed again and again. */
async function stayOrClose(): Promise<void> {
  emit('close');
  await nextTick();
  if (dialog.value && !dialog.value.open) dialog.value.showModal();
}
onBeforeUnmount(() => dialog.value?.close()); // or the focus would not go back
</script>

<template>
  <dialog
    ref="dialog"
    class="dialog"
    aria-labelledby="dialog-title"
    @cancel.prevent="emit('close')"
    @close="stayOrClose"
    @click.self="emit('close')"
  >
    <div class="card">
      <header>
        <h2 id="dialog-title">{{ title }}</h2>
        <button type="button" class="close-btn" aria-label="Close dialog" @click="emit('close')">
          ×
        </button>
      </header>
      <div class="body"><slot /></div>
      <footer><slot name="footer" /></footer>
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
