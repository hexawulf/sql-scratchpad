<script setup lang="ts">
import { nextTick, onMounted, ref } from 'vue';
import ModalDialog from './ModalDialog.vue';

defineProps<{
  exporting: boolean;
  exported: boolean;
  busy: boolean;
}>();

const emit = defineEmits<{
  cancel: [];
  confirm: [];
  export: [];
}>();

const cancelBtn = ref<HTMLButtonElement | null>(null);

onMounted(() => {
  void nextTick(() => cancelBtn.value?.focus());
});
</script>

<template>
  <ModalDialog
    title="Delete current tables?"
    close-label="Cancel"
    :closable="!busy && !exporting"
    width="440px"
    data-testid="confirm-delete-modal"
    @close="emit('cancel')"
  >
    <p>This deletes your tables.</p>
    <p v-if="exported" class="note" role="status" data-testid="confirm-exported-note">
      Export saved. You can now delete and continue.
    </p>

    <template #footer>
      <button
        type="button"
        data-testid="confirm-export-btn"
        :disabled="exporting || busy"
        @click="emit('export')"
      >
        {{ exporting ? 'Exporting…' : 'Export first' }}
      </button>
      <button
        type="button"
        class="danger"
        data-testid="confirm-delete-btn"
        :disabled="exporting || busy"
        @click="emit('confirm')"
      >
        Delete and continue
      </button>
      <button
        ref="cancelBtn"
        type="button"
        autofocus
        data-testid="confirm-cancel-btn"
        :disabled="exporting || busy"
        @click="emit('cancel')"
      >
        Cancel
      </button>
    </template>
  </ModalDialog>
</template>

<style scoped>
button.danger {
  color: var(--danger);
  border-color: var(--danger);
  font-weight: 600;
}
</style>
