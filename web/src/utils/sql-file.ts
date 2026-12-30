export const MAX_IMPORT_BYTES = 6 * 1024 * 1024;
const MAX_FILE_NAME_CHARS = 100;

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

export function toSqlFileName(raw: string, oldName: string): string {
  const trimmed = raw.trim();
  if (trimmed === oldName.replace(/\.sql$/i, '')) return oldName;
  const replaced = trimmed.replace(/[\p{Cc}/\\:*?"<>|]/gu, '_');
  const hasExtension = /\.sql$/i.test(replaced);
  const extension = hasExtension ? replaced.slice(-4) : '.sql';
  const rawBase = hasExtension ? replaced.slice(0, -4) : replaced;
  const cleanBase = rawBase.replace(/^[.\s]+|\s+$/gu, '');
  if (!cleanBase) return oldName;

  const maxBaseUnits = MAX_FILE_NAME_CHARS - extension.length;
  let base = '';
  for (const ch of cleanBase) {
    if (base.length + ch.length > maxBaseUnits) break;
    base += ch;
  }
  base = base.replace(/\s+$/u, '');
  if (!base) return oldName;
  return `${base}${extension}`;
}

interface FilePickerWindow extends Window {
  showOpenFilePicker?: (options?: {
    multiple?: boolean;
    types?: { description?: string; accept: Record<string, string[]> }[];
  }) => Promise<{ getFile: () => Promise<File> }[]>;
  showSaveFilePicker?: (options?: {
    suggestedName?: string;
    types?: { description?: string; accept: Record<string, string[]> }[];
  }) => Promise<{
    createWritable: () => Promise<{
      write: (data: string | Blob) => Promise<void>;
      close: () => Promise<void>;
    }>;
  }>;
}

export async function openSqlFile(): Promise<{ name: string; content: string } | null> {
  const win = window as FilePickerWindow;
  if (typeof win.showOpenFilePicker === 'function') {
    try {
      const handles = await win.showOpenFilePicker({
        multiple: false,
        types: [{ description: 'SQL files', accept: { 'application/sql': ['.sql', '.txt'] } }],
      });
      const first = handles[0];
      if (!first) return null;
      const file = await first.getFile();
      return { name: file.name, content: await file.text() };
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') return null;
    }
  }

  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.sql,.txt,text/plain,application/sql';
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) {
        resolve(null);
        return;
      }
      resolve({ name: file.name, content: await file.text() });
    };
    input.click();
  });
}

export async function saveSqlFile(filename: string, content: string | Blob): Promise<boolean> {
  const safeName = /\.sql$/i.test(filename) ? filename : `${filename}.sql`;
  const win = window as FilePickerWindow;
  if (typeof win.showSaveFilePicker === 'function') {
    try {
      const handle = await win.showSaveFilePicker({
        suggestedName: safeName,
        types: [{ description: 'SQL files', accept: { 'application/sql': ['.sql'] } }],
      });
      const writable = await handle.createWritable();
      await writable.write(content);
      await writable.close();
      return true;
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') return false;
    }
  }

  const blob = new Blob([content], { type: 'application/sql;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = safeName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  return true;
}
