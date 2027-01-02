import { cleanup, computed, effect, signal } from "nsh";
import type { DevActivitySnapshotV2 } from "@rh/core/dev-activity/types";
import type { OperatorRepositoryV1 } from "@rh/core/operator/repositories";
import { fetchBbsHome } from "../../api/client";
import type { QuestionObservation } from "../questions/question-feed";
import { liveHomeView, type HomeRead } from "./home-live";
import type { HomeView } from "./home-view";

/** The console can stay open all day, and a new wait must reach it without a press. */
const HOME_POLL_MS = 30_000;
const FACTORY_POLL_MS = 3_000;

export interface HomeFeedSources {
  readonly origin: () => string | null;
  readonly factoryActive?: () => boolean;
  readonly refreshTick: () => number;
  readonly registryRead?: () => boolean;
  readonly hostEpoch: () => object | null;
  readonly questions: () => ReadonlyMap<string, QuestionObservation>;
  /** The store retains its old list on read failure. Only a verified list may join the board read. */
  readonly repositories: () => readonly OperatorRepositoryV1[] | null;
  readonly devActivity: () => DevActivitySnapshotV2 | null;
  readonly readBbsHome?: typeof fetchBbsHome;
}

interface Answer {
  readonly scope: object;
  readonly read: HomeRead;
}

/** The one read of what waits on the owner. The sidebar and Home draw it, so their numbers cannot differ. */
export function createHomeFeed(source: HomeFeedSources): {readonly view:()=>HomeView;readonly wantedQuestions:()=>readonly string[]} {
  const registered = computed(() => source.repositories()?.map(repo => repo.repository_id).join() ?? "");
  // A new scope is a new object, so an answer counts only for the scope that asked for it.
  const scope = computed(() => {
    const ids = registered();
    const origin = source.origin();
    const epoch=source.hostEpoch();
    return origin && epoch && ids ? { origin, epoch, ids: ids.split(","), tick: source.refreshTick(), factory:source.factoryActive?.() === true } : null;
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
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = async () => {
      const result = await readHome(asked.factory);
      if (!live) return;
      const read = result.state === "ok" ? { ...result, at: Date.now() } : result;
      answer.set({ scope: asked, read });
      timer = setTimeout(() => void run(), asked.factory ? FACTORY_POLL_MS : HOME_POLL_MS);
    };
    void run();
    cleanup(() => {
      live = false;
      clearTimeout(timer);
    });
  });

  const wantedQuestions = computed((): readonly string[] => {
    const value=current();
    if(value?.read.state!=="ok")return [];
    const requested=scope();if(!requested)return [];
    const waiting=new Set(value.read.home.owner_waits.filter(wait=>wait.target_kind==="question").map(wait=>wait.repository_id));
    return [...new Set(value.read.home.repositories.filter(card=>waiting.has(card.repository_id)&&requested.ids.includes(card.operator_repository_id)).map(card=>card.operator_repository_id))].sort();
  });
  const view = computed(() => {
    const wanted=wantedQuestions();
    const observed=source.questions();
    return liveHomeView({
      online: Boolean(source.origin()), read: current()?.read ?? { state: "loading" }, registry: source.repositories(),
      registryRead: source.registryRead?.() ?? source.refreshTick() > 0, activity: source.devActivity(),
      questions: new Map(wanted.flatMap(id=>{const row=observed.get(id);return row?.cards===null||row===undefined?[]:[[id,row.cards] as const];})),
      reading: wanted.some(id=>{const row=observed.get(id);return row===undefined||row.state==="reading"&&Date.now()-row.startedAt<HOME_POLL_MS;}), now: Date.now(),
    });
  });
  return { view, wantedQuestions };
}
