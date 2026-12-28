export const CHUNK_LOAD_ERROR = 'This part could not be loaded. Reload the page and try again.';

/** Caches a dynamic import and resets the cache on failure so the user can retry. */
export function createLazyLoader<T>(load: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | null = null;
  return () => {
    pending ??= load().catch((err: unknown) => {
      pending = null;
      throw err;
    });
    return pending;
  };
}

/** Loads an on-demand module and reports the standard reload message when it is missing. */
export async function loadChunk<T>(
  loader: () => Promise<T>,
  onError: (message: string) => void,
): Promise<T | null> {
  try {
    return await loader();
  } catch {
    onError(CHUNK_LOAD_ERROR);
    return null;
  }
}
