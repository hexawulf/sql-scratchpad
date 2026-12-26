import { computed, ref, type Ref } from 'vue';
import type { ImportMode } from '@sql-scratchpad/shared';
import { MAX_IMPORT_BYTES } from '../utils/sql-file';
import { isQueryOnlyScript } from '../utils/sql-statement';

export const MAX_OPEN_IN_EDITOR_BYTES = 256 * 1024;

interface App {
  running: Ref<boolean>;
  importing: Ref<boolean>;
  ready: () => Promise<void>;
  openInEditor: (name: string, sql: string) => void;
  /** Returns the message if the script could not be sent. */
  run: (name: string, sql: string, mode: ImportMode) => Promise<string | null>;
}

/** The file that is waiting in the import dialog. The dialog is open while there is one. */
export function useImportDialog(app: App) {
  const { running, importing } = app;
  const input = ref<HTMLInputElement | null>(null);
  const file = ref<File | null>(null);
  const sql = ref<string | null>(null);
  const error = ref<string | null>(null);
  const isQueryOnly = computed(() => sql.value !== null && isQueryOnlyScript(sql.value));

  function show(next: File | null): void {
    file.value = next;
    sql.value = null;
    error.value = null;
  }

  function select(next: File): void {
    if (running.value || importing.value) return;
    show(next);
    if (next.size > MAX_IMPORT_BYTES) return;
    next.text().then(
      (text) => {
        if (file.value === next) sql.value = text;
      },
      () => {}, // The dialog reads it again and shows the error then.
    );
  }

  return {
    input,
    file,
    error,
    isQueryOnly,
    canOpenInEditor: computed(() => (file.value?.size ?? Infinity) <= MAX_OPEN_IN_EDITOR_BYTES),
    select,

    pick(): void {
      if (running.value || importing.value || !input.value) return;
      input.value.value = '';
      input.value.click();
    },
    picked(): void {
      const next = input.value?.files?.[0];
      if (next) select(next);
    },
    close(): void {
      if (!importing.value) show(null);
    },
    async openInEditor(): Promise<void> {
      const from = file.value;
      if (!from || importing.value) return;
      try {
        app.openInEditor(from.name, sql.value ?? (await from.text()));
        show(null);
      } catch (err) {
        error.value = (err as Error).message || `Failed to read ${from.name}`;
      }
    },
    async confirm(mode: ImportMode): Promise<void> {
      const from = file.value;
      if (!from) return;
      await app.ready();
      if (running.value || importing.value) return;
      error.value = await app.run(from.name, sql.value ?? (await from.text()), mode);
      if (error.value === null) show(null);
    },
  };
}
