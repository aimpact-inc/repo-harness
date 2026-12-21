import { cleanup, computed, effect, signal } from "nsh";
import type { QuestionCardV1 } from "@rh/core/board/attention-inbox/ask-question";
import type { DevActivitySnapshotV2 } from "@rh/core/dev-activity/types";
import type { OperatorRepositoryV1 } from "@rh/core/operator/repositories";
import { fetchBbsHome } from "../../api/client";
import { fetchQuestions } from "../questions/questions-api";
import { liveHomeView, type HomeRead } from "./home-live";
import type { HomeView } from "./home-view";

/** The console can stay open all day, and a new wait must reach it without a press. */
const HOME_POLL_MS = 30_000;

export interface HomeFeedSources {
  readonly origin: () => string | null;
  readonly refreshTick: () => number;
  /** The store retains its old list on read failure. Only a verified list may join the board read. */
  readonly repositories: () => readonly OperatorRepositoryV1[] | null;
  readonly devActivity: () => DevActivitySnapshotV2 | null;
  readonly readBbsHome?: typeof fetchBbsHome;
}

interface Answer {
  readonly scope: object;
  readonly read: HomeRead;
  readonly questions: ReadonlyMap<string, readonly QuestionCardV1[]>;
  readonly reading: boolean;
}

/** The one read of what waits on the owner. The sidebar and Home draw it, so their numbers cannot differ. */
export function createHomeFeed(source: HomeFeedSources): () => HomeView {
  const registered = computed(() => source.repositories()?.map(repo => repo.repository_id).join() ?? "");
  // A new scope is a new object, so an answer counts only for the scope that asked for it.
  const scope = computed(() => {
    const ids = registered();
    const origin = source.origin();
    return origin && ids ? { origin, ids: ids.split(","), tick: source.refreshTick() } : null;
  });
  const answer = signal<Answer | null>(null);
  const current = computed(() => {
    const value = answer();
    return value !== null && value.scope === scope() ? value : null;
  });

  effect(() => {
    const asked = scope();
    if (asked === null) return;
    const readHome = source.readBbsHome ?? fetchBbsHome;
    let live = true;
    let turn = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = async () => {
      const mine = ++turn;
      const result = await readHome();
      if (!live) return;
      const read = result.state === "ok" ? { ...result, at: Date.now() } : result;
      answer.update(last => {
        const kept = last?.scope === asked ? last : null;
        // A question read can wait on GitHub. It holds the notifications for one poll at most.
        return { scope: asked, read, questions: kept?.questions ?? new Map(), reading: result.state === "ok" && !kept?.reading };
      });
      timer = setTimeout(() => void run(), HOME_POLL_MS);
      if (result.state !== "ok") return;
      const waiting = new Set(result.home.owner_waits.filter(wait => wait.target_kind === "question").map(wait => wait.repository_id));
      const cards = await Promise.all(result.home.repositories
        .filter(card => waiting.has(card.repository_id) && asked.ids.includes(card.operator_repository_id))
        .map(async card => [card.operator_repository_id, await fetchQuestions(asked.origin, card.operator_repository_id)] as const));
      // The question reads can outlast the poll interval. A later board read then owns the page.
      if (!live || mine !== turn) return;
      const questions = new Map(cards.flatMap(([id, reply]) => (reply.ok ? [[id, reply.data.questions] as const] : [])));
      answer.set({ scope: asked, read, questions, reading: false });
    };
    void run();
    cleanup(() => {
      live = false;
      clearTimeout(timer);
    });
  });

  return computed(() => liveHomeView({
    online: Boolean(source.origin()),
    read: current()?.read ?? { state: "loading" },
    registry: source.repositories(),
    registryRead: source.refreshTick() > 0,
    activity: source.devActivity(),
    questions: current()?.questions ?? new Map(),
    reading: current()?.reading ?? false,
    now: Date.now(),
  }));
}
