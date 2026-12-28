import { editorLines } from './sql-statement';

/** Chat programs cut longer links. */
export const MAX_LINK_CHARS = 8000;
export const MAX_TASK_CHARS = 2000;
const MAX_UNPACKED_BYTES = 1024 * 1024;
const MAX_TITLE_CHARS = 100;
const MAX_CHECK_COLS = 200;
const MAX_COL_NAME_CHARS = 200;
const MAX_CHECK_ROWS = 1000;
const VERSION_SHARE = 1;
const VERSION_EXERCISE = 2;
const TOKEN_RE = /^[\w-]{1,64}$/;
const HASH_RE = /^[\w-]{16,64}$/;

export interface ExerciseCheck {
  salt: string;
  columns: string[];
  rows: number;
  ordered: boolean;
  set: string;
  seq?: string;
}

export interface SharedQuery {
  dataset: string;
  title: string;
  sql: string;
  /** The tables and data of the sender, as an export file. */
  setup?: string;
  /** Exercise instructions (v2 links only). */
  task?: string;
  /** Exercise expected result fingerprint (v2 links only). */
  check?: ExerciseCheck;
}

/** The message is for the visitor. */
export class ShareLinkError extends Error {}

const DAMAGED = 'This shared link is damaged or incomplete. Ask for a new one.';

async function through(
  bytes: Uint8Array<ArrayBuffer>,
  step: CompressionStream | DecompressionStream,
  maxBytes = Infinity,
): Promise<Uint8Array<ArrayBuffer>> {
  const reader = new Blob([bytes]).stream().pipeThrough(step).getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > maxBytes) {
      void reader.cancel();
      throw new ShareLinkError('This shared link unpacks to more than 1 MB and was not opened.');
    }
    chunks.push(value);
  }
  return new Uint8Array(await new Blob(chunks).arrayBuffer());
}

/** Everything is in the part after `#`, which a browser never sends to a server. */
export async function createShareLink(
  base: string,
  query: SharedQuery,
): Promise<{ link: string | null; length: number }> {
  const isExercise = query.task !== undefined && query.check !== undefined;
  const version = isExercise ? VERSION_EXERCISE : VERSION_SHARE;
  const payload = isExercise
    ? {
        v: VERSION_EXERCISE,
        dataset: query.dataset,
        title: 'exercise.sql',
        sql: query.sql,
        ...(query.setup === undefined ? {} : { setup: query.setup }),
        task: query.task!.slice(0, MAX_TASK_CHARS),
        check: {
          salt: query.check!.salt,
          columns: query.check!.columns.map((c) => c.slice(0, MAX_COL_NAME_CHARS)),
          rows: query.check!.rows,
          ordered: query.check!.ordered,
          set: query.check!.set,
          ...(query.check!.ordered && query.check!.seq ? { seq: query.check!.seq } : {}),
        },
      }
    : {
        v: VERSION_SHARE,
        ...query,
        title: query.title.slice(0, MAX_TITLE_CHARS),
      };
  const json = JSON.stringify(payload);
  const bytes = new TextEncoder().encode(json);
  const packed = await through(bytes, new CompressionStream('gzip'));
  const prefix = `${base}#q=${version}.`;
  const length = prefix.length + Math.ceil((packed.length * 4) / 3);
  if (length > MAX_LINK_CHARS || bytes.length > MAX_UNPACKED_BYTES) return { link: null, length };
  const base64 = btoa(Array.from(packed, (b) => String.fromCharCode(b)).join(''));
  const code = base64.replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
  return { link: prefix + code, length };
}

function validateExerciseCheck(raw: unknown): ExerciseCheck {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ShareLinkError(DAMAGED);
  }
  const { salt, columns, rows, ordered, set, seq, ...extra } = raw as Record<string, unknown>;
  if (
    Object.keys(extra).length > 0 ||
    typeof salt !== 'string' ||
    !TOKEN_RE.test(salt) ||
    !Array.isArray(columns) ||
    columns.length < 1 ||
    columns.length > MAX_CHECK_COLS ||
    !columns.every((c) => typeof c === 'string' && c.length <= MAX_COL_NAME_CHARS) ||
    typeof rows !== 'number' ||
    !Number.isInteger(rows) ||
    rows < 0 ||
    rows > MAX_CHECK_ROWS ||
    typeof ordered !== 'boolean' ||
    typeof set !== 'string' ||
    !HASH_RE.test(set)
  ) {
    throw new ShareLinkError(DAMAGED);
  }
  if (ordered) {
    if (typeof seq !== 'string' || !HASH_RE.test(seq)) throw new ShareLinkError(DAMAGED);
  } else if (seq !== undefined) {
    throw new ShareLinkError(DAMAGED);
  }
  return {
    salt,
    columns: (columns as string[]).map((c) => showHiddenChars(c)),
    rows,
    ordered,
    set,
    ...(ordered ? { seq: seq as string } : {}),
  };
}

export async function readShareFragment(
  hash: string,
  knownDatasets: string[],
): Promise<SharedQuery> {
  const [, versionStr, code] = /^#q=(\d+)\.([\w-]+)$/.exec(hash) ?? [];
  if (!versionStr || !code) throw new ShareLinkError(DAMAGED);
  const version = Number(versionStr);
  if (version !== VERSION_SHARE && version !== VERSION_EXERCISE) {
    throw new ShareLinkError('This shared link was made by another version of SQL Scratchpad.');
  }
  if (version === VERSION_EXERCISE && hash.length > MAX_LINK_CHARS) {
    throw new ShareLinkError(DAMAGED);
  }

  let data: Record<string, unknown>;
  try {
    const packed = atob(code.replaceAll('-', '+').replaceAll('_', '/'));
    const bytes = await through(
      Uint8Array.from(packed, (c) => c.charCodeAt(0)),
      new DecompressionStream('gzip'),
      MAX_UNPACKED_BYTES,
    );
    data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as typeof data;
  } catch (err) {
    throw err instanceof ShareLinkError ? err : new ShareLinkError(DAMAGED);
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new ShareLinkError(DAMAGED);
  }

  if (version === VERSION_SHARE) {
    const { v, dataset, title, sql, setup, ...others } = data;
    if (
      v !== VERSION_SHARE ||
      typeof dataset !== 'string' ||
      typeof title !== 'string' ||
      title.length > MAX_TITLE_CHARS ||
      typeof sql !== 'string' ||
      (setup !== undefined && typeof setup !== 'string') ||
      Object.keys(others).length > 0
    ) {
      throw new ShareLinkError(DAMAGED);
    }
    if (!knownDatasets.includes(dataset)) {
      throw new ShareLinkError('This shared link needs a dataset that this site does not have.');
    }
    const shownTitle = showHiddenChars(title);
    return {
      dataset,
      title: shownTitle,
      sql: editorLines(sql),
      ...(setup === undefined ? {} : { setup }),
    };
  }

  const { v, dataset, title, sql, setup, task, check, ...others } = data;
  if (
    v !== VERSION_EXERCISE ||
    typeof dataset !== 'string' ||
    typeof title !== 'string' ||
    title.length > MAX_TITLE_CHARS ||
    typeof sql !== 'string' ||
    (setup !== undefined && typeof setup !== 'string') ||
    typeof task !== 'string' ||
    task.trim().length === 0 ||
    task.length > MAX_TASK_CHARS ||
    Object.keys(others).length > 0
  ) {
    throw new ShareLinkError(DAMAGED);
  }
  const validCheck = validateExerciseCheck(check);
  if (!knownDatasets.includes(dataset)) {
    throw new ShareLinkError('This shared link needs a dataset that this site does not have.');
  }
  return {
    dataset,
    title: showHiddenChars(title),
    sql: editorLines(sql),
    ...(setup === undefined ? {} : { setup }),
    task: showHiddenChars(task),
    check: validCheck,
  };
}

/**
 * Characters that are invisible or change the reading order, so that they cannot hide SQL.
 * Emoji and several scripts need joiners and variation selectors, but not next to ASCII.
 * A \r without \n looks like nothing, but the editor starts a line there.
 */
const HIDDEN_CHARS_RE =
  /(?![\t\n\p{Join_Control}\p{Variation_Selector}]|\r\n)[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}\u2800]|(?<=[ -~])[\p{Join_Control}\p{Variation_Selector}]/gu;

export function showHiddenChars(text: string): string {
  return text.replace(
    HIDDEN_CHARS_RE,
    (c) => `⟨U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}⟩`,
  );
}

const PREVIEW_BLOCK_CHARS = 2000;
const PREVIEW_BLOCK_RE = new RegExp(
  `[^]{1,${PREVIEW_BLOCK_CHARS}}(?:(?<=\\n)|$)|[^]{1,${PREVIEW_BLOCK_CHARS}}`,
  'gu',
);

/**
 * The text of a preview in short blocks, cut at line ends where possible, so that the browser can
 * leave out those that are not in view. One long block of a crafted link could freeze the page.
 * Marks everything that could move SQL out of sight, or make it look like a line of its own.
 */
export function previewBlocks(text: string): string[] {
  const marked = showHiddenChars(text)
    .replace(/[\t\p{Zs}]{41,}/gu, (run) => `⟨${[...run].length} spaces⟩`)
    .replace(
      /(?:^[\t\p{Zs}]*\r?\n){6,}/gmu,
      (run) => `⟨${run.split('\n').length - 1} empty lines⟩\n`,
    );
  const blocks: string[] = marked.match(PREVIEW_BLOCK_RE) ?? [];
  return blocks.map((block, i) =>
    i > 0 && !blocks[i - 1]!.endsWith('\n') ? `⟨same line⟩${block}` : block,
  );
}
