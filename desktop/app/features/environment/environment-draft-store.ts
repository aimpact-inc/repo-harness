import type { EnvironmentChatDraftScopeV1 } from "../../../../src/core/operator/environment-chat";

export type StoredEnvironmentDraft = EnvironmentChatDraftScopeV1 & { readonly text: string };
const key = (profile: string) => `environment-chat-unsent-v1:${profile}`;

export function sameDraftScope(a: EnvironmentChatDraftScopeV1, b: EnvironmentChatDraftScopeV1): boolean {
  return a.profile === b.profile && a.thread === b.thread && a.session_id === b.session_id;
}

export function decodeStoredEnvironmentDraft(raw: string | null | undefined): StoredEnvironmentDraft | null {
  if (!raw || raw.length > 40_000) return null;
  try {
    const data = JSON.parse(raw) as StoredEnvironmentDraft;
    if (!data || Object.keys(data).sort().join() !== "kind,profile,protocol,session_id,text,thread"
      || data.protocol !== 1 || data.kind !== "repo-harness.environment-chat-draft-scope"
      || typeof data.profile !== "string" || !/^[a-f0-9]{64}$/u.test(data.profile)
      || (data.session_id === null ? data.thread !== null : typeof data.session_id !== "string"
        || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(data.session_id)
        || typeof data.thread !== "string" || !/^[a-f0-9]{64}$/u.test(data.thread))
      || typeof data.text !== "string" || !data.text.trim() || [...data.text].length > 8000) return null;
    return data;
  } catch { return null; }
}

export interface DraftStorage {
  getItem(key: string): Promise<string | null | undefined>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

/** One record per confirmed profile. Serializes reads, saves and content removal. */
export function createEnvironmentDraftStore(storage: DraftStorage) {
  let tail: Promise<unknown> = Promise.resolve();
  const serial = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = tail.then(operation);
    tail = result.catch(() => undefined);
    return result;
  };
  const read = async (scope: EnvironmentChatDraftScopeV1) =>
    decodeStoredEnvironmentDraft(await storage.getItem(key(scope.profile)));
  return {
    inspect: (scope: EnvironmentChatDraftScopeV1) => serial(async () => {
      const found = await read(scope);
      return found && sameDraftScope(found, scope) ? found : null;
    }),
    retain: (scope: EnvironmentChatDraftScopeV1, text: string) => serial(async () => {
      const found = await read(scope);
      // Preserve a draft belonging to another thread. No silent reassignment.
      if (found && !sameDraftScope(found, scope)) return false;
      if (!text.trim()) {
        if (found) await storage.removeItem(key(scope.profile));
        return (await read(scope)) === null;
      }
      if ([...text].length > 8000) return false;
      const record = { ...scope, text };
      await storage.setItem(key(scope.profile), JSON.stringify(record));
      const confirmed = await read(scope);
      return confirmed !== null && sameDraftScope(confirmed, scope) && confirmed.text === text;
    }),
    clear: (scope: EnvironmentChatDraftScopeV1) => serial(async () => {
      const found = await read(scope);
      if (!found || !sameDraftScope(found, scope)) return true;
      // Await the native durable removal, then verify absence. Do not touch a different thread.
      await storage.removeItem(key(scope.profile));
      return (await storage.getItem(key(scope.profile))) == null;
    }),
  };
}
