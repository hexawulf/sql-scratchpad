/** Chat programs cut longer links. */
export const MAX_LINK_CHARS = 8000;
const MAX_UNPACKED_BYTES = 1024 * 1024;
const MAX_TITLE_CHARS = 100;
const VERSION = 1;

export interface SharedQuery {
  dataset: string;
  title: string;
  sql: string;
  /** The tables and data of the sender, as an export file. */
  setup?: string;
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
  const json = JSON.stringify({
    v: VERSION,
    ...query,
    title: query.title.slice(0, MAX_TITLE_CHARS),
  });
  const bytes = new TextEncoder().encode(json);
  const packed = await through(bytes, new CompressionStream('gzip'));
  const prefix = `${base}#q=${VERSION}.`;
  const length = prefix.length + Math.ceil((packed.length * 4) / 3);
  if (length > MAX_LINK_CHARS || bytes.length > MAX_UNPACKED_BYTES) return { link: null, length };
  const base64 = btoa(Array.from(packed, (b) => String.fromCharCode(b)).join(''));
  const code = base64.replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
  return { link: prefix + code, length };
}

export function isShareFragment(hash: string): boolean {
  return hash.startsWith('#q=');
}

export async function readShareFragment(
  hash: string,
  knownDatasets: string[],
): Promise<SharedQuery> {
  const [, version, code] = /^#q=(\d+)\.([\w-]+)$/.exec(hash) ?? [];
  if (!version || !code) throw new ShareLinkError(DAMAGED);
  if (Number(version) !== VERSION) {
    throw new ShareLinkError('This shared link was made by another version of SQL Scratchpad.');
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

  const { v, dataset, title, sql, setup, ...others } = data ?? {};
  if (
    v !== VERSION ||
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
  return { dataset, title, sql, ...(setup === undefined ? {} : { setup }) };
}

/**
 * Characters that are invisible or change the reading order, so that they cannot hide SQL.
 * Joiners and variation selectors stay: emoji and several scripts need them.
 */
const HIDDEN_CHARS_RE =
  /(?![\t\n\r\p{Join_Control}\p{Variation_Selector}])[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}]/gu;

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
 */
export function previewBlocks(text: string): string[] {
  return showHiddenChars(text).match(PREVIEW_BLOCK_RE) ?? [];
}
