import { questionFingerprint, type QuestionCardV1 } from "@rh/core/board/attention-inbox/ask-question";
import type { BbsFreshness, BbsHomeV1, BbsWaitV1 } from "@rh/core/board/bbs";
import type { OperatorRepositoryV1 } from "@rh/core/operator/repositories";
import { t } from '../../i18n';
import { registeredLabel } from "../../api/reads";

/** The coding agent family of one worker. Worker tiles identify it. */
export type WorkerFamily = "claude" | "codex" | "pi" | "agy";

export interface HomeStat {
  /** `busy` counts running workers; `seats` counts every active seat, the orchestrator included. */
  readonly id: "waits" | "busy" | "seats" | "merged" | "stuck";
  readonly value: number | null;
  /** One short line under the number: the oldest wait, the repositories, the stuck item. */
  readonly detail: string | null;
}

export interface HomeChoice {
  readonly id: string;
  readonly label: string;
}

export type HomeFreshness = "fresh" | "stale" | "unobserved";

interface WaitBase {
  readonly id: string;
  /** The registry id of the repository, for the actions of the row. */
  readonly repository: string;
  readonly title: string;
  /** Repository and issue or PR, as one line. */
  readonly context: string;
  /** How long the wait stands. Null when its observation is not fresh. */
  readonly age: string | null;
  /** Freshness of the observation that reported this wait. */
  readonly freshness: HomeFreshness;
}

/** An ordinary question. With choices, the owner answers it here; without, the row opens the question. */
export interface HomeQuestionWait extends WaitBase {
  readonly kind: "question";
  /** The question that an answer names. Null while its card is not read. */
  readonly question_id: string | null;
  readonly expected_sha256?:string;
  readonly choices: readonly HomeChoice[];
  /** The confirmed answer, once the source records one. */
  readonly answer: string | null;
}

/** An item that needs the owner's own words in the orchestrator pane. The screen shows the words, never an approve button. */
export interface HomeAuthorizationWait extends WaitBase {
  readonly kind: "authorization";
  readonly words: string;
  readonly logical_question?:true;
}

/** A plan or page to read before the owner decides. */
export interface HomeReviewWait extends WaitBase {
  readonly kind: "review";
}

export type HomeWait = HomeQuestionWait | HomeAuthorizationWait | HomeReviewWait;

export interface HomeWorker {
  readonly id: string;
  readonly family: WorkerFamily;
  /** Family and thread, for example "Codex · #4350". */
  readonly label: string;
  readonly running: boolean;
}

/**
 * `running` counts workers; `active` counts every active seat, the orchestrator included.
 * `unknown`: the source has not measured this repository's waits or seats. `idle` needs both measured as zero.
 * `stale` and `unobserved` follow the observation's freshness.
 */
export type HomeRepositoryState = "waits" | "running" | "active" | "stuck" | "idle" | "stale" | "unobserved" | "unknown";

export interface HomeRepository {
  readonly id: string;
  readonly name: string;
  readonly state: HomeRepositoryState;
  /** The number behind the state ("1 等你", "2 在跑"). Null for idle. */
  readonly count: number | null;
  /** What the repository does now, in one line. Null when the source does not say. */
  readonly doing: string | null;
  readonly workers: readonly HomeWorker[];
  /** Parent progress, for example "#4348 · 3/8". */
  readonly progress: string | null;
  /** When the newest parent observation was made, for a stale or unobserved card. */
  readonly observed: string | null;
}

export interface HomeMerge {
  readonly id: string;
  readonly pr: number;
  readonly title: string | null;
  readonly repository: string;
  readonly at: string | null;
}

export interface HomeNextCheck {
  readonly at: string;
  /** The scheduled time is over and no newer schedule is known. */
  readonly past: boolean;
  readonly cadence: string | null;
  readonly plan: string | null;
}

/** Why the waits and the repository states are not known. */
export type HomeGap =
  | { readonly kind: "loading" }
  | { readonly kind: "problem"; readonly title: string; readonly body: string; readonly command: string | null };

/** Everything Home draws. A live source maps into this model; the view never reads the network. */
export interface HomeView {
  readonly updated: string | null;
  /** Optional high-rate local Factory snapshot; absent outside its active view. */
  readonly factory?: BbsHomeV1["factory"];
  /** Null when the waits and the repository states are read. With a gap they are unknown, never zero. */
  readonly gap: HomeGap | null;
  /** The text of the questions is still on its way, so a title can still change. */
  readonly reading: boolean;
  /** Null while any repository's count is unknown: a partial sum is never shown as the total. */
  readonly waiting: number | null;
  readonly running: number | null;
  readonly stats: readonly HomeStat[];
  readonly waits: readonly HomeWait[];
  readonly nextCheck: HomeNextCheck | null;
  readonly merges: readonly HomeMerge[];
  readonly repositories: readonly HomeRepository[];
  /** Registered repositories without an observation. The screen says so one time, not on each row. */
  readonly unreported: readonly { readonly id: string; readonly name: string }[];
}

/** Whether every registered repository reported its count. Without one, a wait that no list shows can stand, also an older one. */
export const allWaitsKnown = ({ waiting, unreported }: Pick<HomeView, "waiting" | "unreported">): boolean =>
  waiting !== null && unreported.length === 0;

/**
 * The number of waits, as the sidebar and the Dock show it: "" for a known zero, null when nothing is known to wait but
 * a repository has not reported its count. While one has not, the known waits are "2+".
 */
export function waitingLabel({ waiting, waits, unreported }: Pick<HomeView, "waiting" | "waits" | "unreported">): string | null {
  const count = waiting ?? waits.length;
  if (!allWaitsKnown({ waiting, unreported })) return count > 0 ? `${count}+` : null;
  return count > 0 ? String(count) : "";
}

export interface HomeViewFormat {
  /** The card of a question wait, or null when it is not read. */
  readonly question: (wait: BbsWaitV1) => QuestionCardV1 | null;
  readonly time: (iso: string | null) => string | null;
  readonly age: (iso: string) => string;
  /** The line under the number of waits. */
  readonly oldest: (iso: string) => string;
  readonly past: (iso: string | null) => boolean;
  readonly waitTitle: (wait: BbsWaitV1) => string;
  readonly waitContext: (wait: BbsWaitV1, repository: string) => string;
  readonly paneWords: (wait: BbsWaitV1) => string;
}

const FRESHNESS: Readonly<Record<BbsFreshness, HomeFreshness>> = { fresh: "fresh", stale: "stale", unknown: "unobserved" };

/**
 * Maps the BBS home read into the Home model. It keeps only what the BBS says.
 * The BBS has no worker tiles, doing line, stuck count or running-worker count, so those stay empty.
 * Merges stay empty too: Dev Activity owns them (`liveHomeView`). Waits keep the BBS order, the oldest first.
 * An empty field is not drawn; it is never filled with a guess.
 */
export function homeViewFromBbs(
  home: BbsHomeV1,
  registry: readonly OperatorRepositoryV1[],
  format: HomeViewFormat,
): HomeView {
  const registered = new Set(registry.map(repo => repo.repository_id));
  const cards = home.repositories.filter(card => registered.has(card.operator_repository_id));
  // Two roots can share a basename; registeredLabel adds the registry id to keep them apart.
  const byRepo = new Map(cards.map(card => [card.repository_id, {
    id: card.operator_repository_id,
    name: registeredLabel(registry, card.operator_repository_id),
    freshness: FRESHNESS[card.freshness],
  }]));
  const waits: HomeWait[] = home.owner_waits.flatMap((wait): HomeWait[] => {
    const repo = byRepo.get(wait.repository_id);
    if (!repo) return [];
    const card = format.question(wait);
    const base = {
      // Two parents of one repository can report the same item.
      id: `${wait.repository_id}-${wait.parent ?? 0}-${wait.id}`, repository: repo.id,
      title: card?.question ?? format.waitTitle(wait), context: format.waitContext(wait, repo.name), freshness: repo.freshness,
      age: repo.freshness === "fresh" ? format.age(wait.created_at) : null,
    };
    if (wait.target_kind === "question" && wait.category === "ordinary" && (card?.answerable_by_card ?? true)) {
      const answer = card?.choices.find(choice => choice.id === card.selected_choice_id)?.label ?? null;
      return [{ ...base, kind: "question", question_id: card?.question_id ?? null, ...(card?.delivery==='pm_inbox'&&{expected_sha256:questionFingerprint(card)}), choices: card?.choices ?? [], answer }];
    }
    return [{ ...base, kind: "authorization", words: card?.delivery==='pm_inbox'?t('questions.ownerDecision'):format.paneWords(wait), ...(card?.delivery==='pm_inbox'&&{logical_question:true as const}) }];
  });
  const repositories: HomeRepository[] = cards.map(card => {
    const waiting = card.owner_waits;
    const seats = card.active_assignments;
    const freshness = FRESHNESS[card.freshness];
    const state: HomeRepositoryState = freshness !== "fresh" ? freshness
      : waiting !== null && waiting > 0 ? "waits"
      : seats !== null && seats > 0 ? "active"
      : waiting === 0 && seats === 0 ? "idle"
      : "unknown";
    const count = state === "waits" ? waiting : state === "active" ? seats : null;
    const observed = card.parents.map(p => p.observed_at).filter((at): at is string => at !== null).sort().pop() ?? null;
    return {
      id: card.operator_repository_id,
      name: byRepo.get(card.repository_id)!.name,
      state,
      count,
      doing: null,
      workers: [],
      progress: card.parents.length ? `#${card.parents[0]!.parent}` : null,
      observed: freshness === "fresh" ? null : format.time(observed),
    };
  });
  // A total is known only when the page has an observed card and every card is fresh and measured its own count.
  const total = (read: (card: typeof cards[number]) => number | null): number | null => {
    if (!cards.length) return null;
    let sum = 0;
    for (const card of cards) {
      const value = read(card);
      if (card.freshness !== "fresh" || value === null) return null;
      sum += value;
    }
    return sum;
  };
  const waiting = total(card => card.owner_waits);
  const unreported = registry
    .filter(repo => !cards.some(card => card.operator_repository_id === repo.repository_id))
    .map(repo => ({ id: repo.repository_id, name: registeredLabel(registry, repo.repository_id) }));
  const oldest = allWaitsKnown({ waiting, unreported })
    ? home.owner_waits.find(wait => byRepo.has(wait.repository_id)) : undefined;
  const seats = total(card => card.active_assignments);
  // The aggregate schedule may belong to a repository that the registry filter removed.
  const scoped = cards.length === home.repositories.length;
  const next = scoped && home.next_check_at !== null ? format.time(home.next_check_at) : null;
  return {
    updated: null,
    ...(home.factory && {factory:{...home.factory,repositories:home.factory.repositories.filter(row=>registered.has(row.operator_repository_id))}}),
    gap: null,
    reading: false,
    waiting,
    running: null,
    stats: [
      { id: "waits", value: waiting, detail: oldest ? format.oldest(oldest.created_at) : null },
      { id: "seats", value: seats, detail: null },
    ],
    waits,
    nextCheck: next === null ? null : { at: next, past: format.past(home.next_check_at), cadence: null, plan: null },
    merges: [],
    repositories,
    unreported,
  };
}
