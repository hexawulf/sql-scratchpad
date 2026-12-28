import { ref, type Ref } from 'vue';
import type {
  ImportMode,
  SchemaTree as SchemaTreeData,
  StatementResult,
} from '@sql-scratchpad/shared';
import type { MariaDbAdapter } from '../engines/mariadb';
import type { StatusLogEntry } from '../types/state';
import { formatDurationSeconds, formatNoticeLine } from '../utils/status-format';
import { MAX_IMPORT_BYTES, formatFileSize, saveSqlFile } from '../utils/sql-file';
import type { ImportSummaryRecord } from '../components/MessagesPanel.vue';
import { MAX_OPEN_IN_EDITOR_BYTES } from './use-import-dialog';

interface ImportExportDeps {
  adapter: MariaDbAdapter;
  currentDataset: Ref<string>;
  schema: Ref<SchemaTreeData | null>;
  txOpen: Ref<boolean>;
  running: Ref<boolean>;
  showWelcome: Ref<boolean>;
  resultTab: Ref<'grid' | 'messages' | 'plan'>;
  errorLine: Ref<number | null>;
  bannerNotice: Ref<string | null>;
  errorBanner: Ref<string | null>;
  workspaceError: Ref<string | null>;
  lastResults: Ref<StatementResult[]>;
  waitForBootstrap: () => Promise<void>;
  openWorkspace: (dataset: string) => Promise<void>;
  orRecreate: <T>(call: () => Promise<T>, datasetId?: string) => Promise<T>;
  refreshSchema: (allowAutoRecreate?: boolean) => Promise<void>;
  noteDatabase: (
    change: { dataset?: string; dbChanged?: boolean; txOpen?: boolean },
    tablesChanged: boolean,
  ) => void;
  pushStatus: (entry: Omit<StatusLogEntry, 'id'>) => void;
  surfaceApiError: (prefix: string, err: unknown, opts?: { workspaceFailed?: boolean }) => string;
}

/** Handles SQL script import and workspace export. */
export function useImportExport(deps: ImportExportDeps) {
  const importing = ref(false);
  const exporting = ref(false);
  const lastImportSummary = ref<ImportSummaryRecord | null>(null);

  async function importScript(
    name: string,
    sqlText: string,
    mode: ImportMode,
  ): Promise<string | null> {
    importing.value = true;
    deps.running.value = true;
    deps.errorLine.value = null;

    try {
      const targetDataset = mode === 'fresh' ? 'empty' : deps.currentDataset.value;
      if (!deps.adapter.getWorkspaceId()) await deps.openWorkspace(targetDataset);
      const response = await deps.orRecreate(
        () => deps.adapter.importSql({ sql: sqlText, mode }),
        targetDataset,
      );

      deps.errorBanner.value = null;
      deps.workspaceError.value = null;

      const sqlBytes = new TextEncoder().encode(sqlText).length;
      deps.lastResults.value = [];
      lastImportSummary.value = {
        fileName: name,
        response,
        ...(!response.ok && sqlBytes <= MAX_OPEN_IN_EDITOR_BYTES ? { sqlText } : {}),
      };
      deps.showWelcome.value = false;
      deps.resultTab.value = 'messages';
      const refused = response.error?.code === 'PLAYGROUND_DENIED' && response.statementsRun === 0;
      if (!refused) {
        deps.noteDatabase(
          { dbChanged: true, ...(mode === 'fresh' ? { dataset: 'empty' } : {}) },
          true,
        );
      }

      const dur = formatDurationSeconds(response.durationMs);
      const tablesNote =
        response.tablesCreated.length > 0
          ? ` Tables created: ${response.tablesCreated.join(', ')}.`
          : '';

      if (response.ok) {
        deps.pushStatus(
          formatNoticeLine(
            `Imported ${name} (${mode}) in ${dur} second(s): ${response.statementsOk} OK, ${response.skippedCount} skipped, ${response.rewrittenCount} rewritten, ${response.warningsCount} warning(s).${tablesNote}`,
            'notice',
          ),
        );
      } else if (response.error) {
        const errCode =
          response.error.errno !== undefined
            ? `ERROR ${response.error.errno}`
            : response.error.code;
        const sqlState = response.error.sqlState ? ` (${response.error.sqlState})` : '';
        deps.pushStatus(
          formatNoticeLine(
            `Import ${name} stopped at stmt #${response.error.index + 1} (line ${response.error.startLine}): ${errCode}${sqlState}: ${response.error.message}`,
            'error',
          ),
        );
        if (response.error.hint) deps.pushStatus(formatNoticeLine(response.error.hint, 'notice'));
        if (response.note) deps.pushStatus(formatNoticeLine(response.note, 'warning'));
      }

      await deps.refreshSchema(false);
      deps.noteDatabase({ txOpen: deps.schema.value?.txOpen ?? false }, false);
      return null;
    } catch (err) {
      return deps.surfaceApiError(`Import failed (${name})`, err, {
        workspaceFailed: !deps.schema.value,
      });
    } finally {
      importing.value = false;
      deps.running.value = false;
    }
  }

  async function handleExport(): Promise<boolean> {
    await deps.waitForBootstrap();
    if (exporting.value) return false;
    exporting.value = true;
    deps.bannerNotice.value = null;
    try {
      const file = await deps.adapter.exportSql();
      const now = new Date();
      const day = [now.getFullYear(), now.getMonth() + 1, now.getDate()]
        .map((n) => String(n).padStart(2, '0'))
        .join('-');
      const name = `${deps.currentDataset.value}-${day}.sql`;
      if (!(await saveSqlFile(name, file))) return false;

      deps.pushStatus(
        formatNoticeLine(`Exported ${name} (${formatFileSize(file.size)}).`, 'notice'),
      );
      const notes: string[] = [];
      if (deps.txOpen.value) {
        notes.push('A transaction is open: uncommitted changes are not included in the export.');
      }
      if (file.size > MAX_IMPORT_BYTES) {
        notes.push(
          `The exported file is larger than the import limit of this site (${MAX_IMPORT_BYTES / 1024 / 1024} MB).`,
        );
      }
      if (notes.length > 0) {
        deps.bannerNotice.value = notes.join(' ');
        for (const note of notes) deps.pushStatus(formatNoticeLine(note, 'warning'));
      }
      return true;
    } catch (err) {
      deps.errorBanner.value = `Export failed: ${deps.surfaceApiError('Export failed', err)}`;
      return false;
    } finally {
      exporting.value = false;
    }
  }

  return {
    importing,
    exporting,
    lastImportSummary,
    importScript,
    handleExport,
  };
}
