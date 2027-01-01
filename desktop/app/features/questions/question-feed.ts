import type { QuestionCardV1 } from "../../../../src/core/board/attention-inbox/ask-question";
import type { OperatorQuestionsV1 } from "../../../../src/core/operator/questions";

/** Identity is the observed host and registry epoch, not an origin string alone. */
export interface QuestionFeedScope {
  readonly origin: string;
  readonly registered: readonly string[];
}
export interface QuestionDemand { readonly id: string; readonly interval: number }
export type QuestionObservation =
  | { readonly state: "reading"; readonly cards: null; readonly startedAt: number }
  | { readonly state: "unavailable"; readonly cards: null }
  | { readonly state: "ready"; readonly cards: readonly QuestionCardV1[] };
/** Consumers share one observation and may ask its owner to refresh after an explicit answer. */
export interface QuestionFeedView {
  readonly scope: () => QuestionFeedScope | null;
  readonly rows: () => ReadonlyMap<string, QuestionObservation>;
  readonly reload: (id: string) => void;
}
export interface QuestionFeedSnapshot {
  readonly scope: QuestionFeedScope | null;
  readonly rows: ReadonlyMap<string, QuestionObservation>;
}
interface Ports {
  readonly read: (origin: string, id: string, signal: AbortSignal) => Promise<{readonly ok: true; readonly data: OperatorQuestionsV1} | { readonly ok: false }>;
  readonly publish: (snapshot: QuestionFeedSnapshot) => void;
  readonly schedule?: (run: () => void, interval: number) => () => void;
}
interface Entry {
  readonly controller: AbortController;
  interval: number;
  observation: QuestionObservation;
  cancelTimer: (() => void) | null;
  reading: boolean;
}
const schedule = (run: () => void, interval: number) => {
  const timer = setTimeout(run, interval);
  return () => clearTimeout(timer);
};

/** One ephemeral read owner per app. Demand can overlap; no second read/authority is created. */
export function createQuestionFeed(ports: Ports) {
  let active: QuestionFeedScope | null = null;
  const entries = new Map<string, Entry>();
  const publish = () => ports.publish({ scope: active, rows: new Map([...entries].map(([id, entry]) => [id, entry.observation])) });
  const remove = (id: string, entry: Entry) => {
    entry.controller.abort();
    entry.cancelTimer?.();
    entries.delete(id);
  };
  const poll = (scope: QuestionFeedScope, id: string, entry: Entry) => {
    const current = () => scope === active && entries.get(id) === entry && !entry.controller.signal.aborted;
    const next = () => (ports.schedule ?? schedule)(() => {
      entry.cancelTimer = null;
      if (current()) void read();
    }, entry.interval);
    const read = async () => {
      if (!current() || entry.reading) return;
      entry.reading = true;
      let cards: readonly QuestionCardV1[] | null = null;
      try {
        const reply = await ports.read(scope.origin, id, entry.controller.signal);
        // The route envelope names the registered repo; every card names its one underlying GitHub repo.
        if (reply.ok && reply.data.repository_id === id && new Set(reply.data.questions.map(card => card.repository_id)).size <= 1) cards = reply.data.questions;
      } catch { /* unavailable, never interpreted as known empty */ }
      if (!current()) return;
      entry.reading = false;
      entry.observation = cards === null ? { state: "unavailable", cards: null } : { state: "ready", cards };
      publish();
      if (current()) entry.cancelTimer = next();
    };
    void read();
  };
  function update(scope: QuestionFeedScope | null, demand: readonly QuestionDemand[]) {
    if (scope !== active) {
      for (const [id, entry] of entries) remove(id, entry);
      active = scope;
      publish();
    }
    if (scope === null) return;
    const registered = new Set(scope.registered);
    const wanted = new Map<string, number>();
    for (const {id, interval} of demand) if (registered.has(id)) wanted.set(id, Math.min(wanted.get(id) ?? interval, interval));
    let changed = false;
    for (const [id, entry] of entries) {
      const interval = wanted.get(id);
      if (interval === undefined) { remove(id, entry); changed = true; }
      else if (entry.interval !== interval) {
        entry.interval = interval;
        // If a read is in flight it will use the new interval on completion.
        // Otherwise reset one timer, never start a competing request.
        if (entry.cancelTimer !== null) {
          entry.cancelTimer();
          entry.cancelTimer = (ports.schedule ?? schedule)(() => {
            entry.cancelTimer = null;
            if (active === scope && entries.get(id) === entry) poll(scope, id, entry);
          }, interval);
        }
      }
    }
    for (const [id, interval] of wanted) if (!entries.has(id)) {
      const entry: Entry = { controller: new AbortController(), interval, observation:{ state:"reading",cards:null,startedAt:Date.now() }, cancelTimer:null, reading:false };
      entries.set(id, entry); changed = true;
      poll(scope, id, entry);
    }
    if (changed) publish();
  }
  const reload = (id: string) => {
    const entry=entries.get(id),scope=active;
    if (!entry || !scope || entry.reading) return;
    entry.cancelTimer?.();
    entry.cancelTimer=null;
    poll(scope,id,entry);
  };
  return { update, reload, dispose: () => update(null, []) };
}
