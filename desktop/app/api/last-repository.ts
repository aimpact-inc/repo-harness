// This preference belongs to one local Desktop user. It is not a project, session or authorization record.
const SELECTED_REPOSITORY_KEY = "repo-harness:operator-repository";

export interface LastRepositoryStorage {
  getItem(key: string): Promise<string | null | undefined>;
  setItem(key: string, value: string): Promise<void>;
}

/** Restore a saved ID once, only after a successful registry read. User navigation always wins. */
export function createLastRepository(storage: LastRepositoryStorage) {
  let saved: string | null = null;
  let loaded = false;
  let cancelled = false;
  let hydration: Promise<void> | null = null;
  let writes: Promise<void> = Promise.resolve();

  const hydrate = () => hydration ??= (async () => {
    try {
      const stored = await storage.getItem(SELECTED_REPOSITORY_KEY);
      if (typeof stored === "string") saved = stored;
    } catch {
      // Storage is optional; normal registry selection still works.
    } finally {
      loaded = true;
    }
  })();

  const cancel = () => { cancelled = true; };
  const take = (registered: readonly { readonly repository_id: string }[]): string | null => {
    if (!loaded || cancelled) return null;
    // Even an empty registry is a successful read. Never restore a removed project later this launch.
    cancel();
    return registered.some(row => row.repository_id === saved) ? saved : null;
  };

  const remember = (id: string): Promise<void> => {
    cancel();
    // A slow first write must not finish after a newer explicit choice.
    writes = writes.then(() => storage.setItem(SELECTED_REPOSITORY_KEY, id)).catch(() => undefined);
    return writes;
  };

  return { hydrate, ready: () => hydration ?? Promise.resolve(), cancel, take, remember };
}
