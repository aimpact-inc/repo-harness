import { decodeEnvironmentChatDraftScope, ENVIRONMENT_CHAT_TEXT_MAX_CHARS, type EnvironmentChatDraftScopeV1 } from "../../../../src/core/operator/environment-chat";

export type StoredEnvironmentDraft = EnvironmentChatDraftScopeV1 & { readonly text: string };
const key = (profile: string) => `environment-chat-unsent-v1:${profile}`;

export function sameDraftScope(a: EnvironmentChatDraftScopeV1, b: EnvironmentChatDraftScopeV1): boolean {
  return a.profile === b.profile && a.thread === b.thread && a.session_id === b.session_id;
}

export function decodeStoredEnvironmentDraft(raw: string | null | undefined): StoredEnvironmentDraft | null {
  if (!raw || raw.length > 40_000) return null;
  try {
    const data:unknown = JSON.parse(raw);
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    const {text,...scope}=data as Record<string,unknown>;
    if (typeof text!=="string" || !text.trim() || [...text].length>ENVIRONMENT_CHAT_TEXT_MAX_CHARS) return null;
    return {...decodeEnvironmentChatDraftScope(scope),text};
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
      if ([...text].length > ENVIRONMENT_CHAT_TEXT_MAX_CHARS) return false;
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
