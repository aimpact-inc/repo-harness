import type { BbsFreshness, BbsHomeV1, BbsWaitV1 } from "@rh/core/board/bbs";
import type { OperatorRepositoryV1 } from "@rh/core/operator/repositories";
import { registeredLabel } from "../../api/reads";

/** The coding agent family of one worker. The office and the worker tiles draw it. */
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
  readonly title: string;
  /** Repository, issue or PR, and age, as one line. */
  readonly context: string;
  /** Freshness of the observation that reported this wait. */
  readonly freshness: HomeFreshness;
}

/** An ordinary question. With choices, the owner answers it here; without, the row opens the question. */
export interface HomeQuestionWait extends WaitBase {
  readonly kind: "question";
  readonly choices: readonly HomeChoice[];
  /** The confirmed answer, once the source records one. */
  readonly answer: string | null;
}

/** An item that needs the owner's own words in the orchestrator pane. The screen shows the words, never an approve button. */
export interface HomeAuthorizationWait extends WaitBase {
  readonly kind: "authorization";
  readonly words: string;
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
  /** Parent progress, for example "parent #4348 · 3/8". */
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
  readonly cadence: string | null;
  readonly plan: string | null;
}

/** Everything Home draws. A live source maps into this model; the view never reads the network. */
export interface HomeView {
  readonly updated: string | null;
  /** Null while any repository's count is unknown: a partial sum is never shown as the total. */
  readonly waiting: number | null;
  readonly running: number | null;
  readonly stats: readonly HomeStat[];
  readonly waits: readonly HomeWait[];
  readonly nextCheck: HomeNextCheck | null;
  readonly merges: readonly HomeMerge[];
  readonly repositories: readonly HomeRepository[];
}

export interface HomeViewFormat {
  readonly time: (iso: string | null) => string | null;
  readonly waitTitle: (wait: BbsWaitV1) => string;
  readonly waitContext: (wait: BbsWaitV1, repository: string) => string;
  readonly paneWords: (wait: BbsWaitV1) => string;
}

const FRESHNESS: Readonly<Record<BbsFreshness, HomeFreshness>> = { fresh: "fresh", stale: "stale", unknown: "unobserved" };

/**
 * Maps the BBS home read into the Home model. It keeps only what the BBS says.
 * The BBS has no worker tiles, doing line, stuck count, running-worker count, question choices or wait ages,
 * so those stay empty. Waits keep the BBS order (repository, parent, subject), not age.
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
    name: registeredLabel(registry, card.operator_repository_id),
    freshness: FRESHNESS[card.freshness],
  }]));
  const waits: HomeWait[] = home.owner_waits.flatMap((wait): HomeWait[] => {
    const repo = byRepo.get(wait.repository_id);
    if (!repo) return [];
    const base = {
      id: wait.id, title: format.waitTitle(wait), context: format.waitContext(wait, repo.name), freshness: repo.freshness,
    };
    if (wait.target_kind === "question" && wait.category === "ordinary") {
      return [{ ...base, kind: "question", choices: [], answer: null }];
    }
    return [{ ...base, kind: "authorization", words: format.paneWords(wait) }];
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
      progress: card.parents.length ? `parent #${card.parents[0]!.parent}` : null,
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
  const seats = total(card => card.active_assignments);
  // The aggregate schedule may belong to a repository that the registry filter removed.
  const scoped = cards.length === home.repositories.length;
  const next = scoped && home.next_check_at !== null ? format.time(home.next_check_at) : null;
  return {
    updated: null,
    waiting,
    running: null,
    stats: [
      { id: "waits", value: waiting, detail: null },
      { id: "seats", value: seats, detail: null },
    ],
    waits,
    nextCheck: next === null ? null : { at: next, cadence: null, plan: null },
    merges: home.recent_merges.flatMap(row => {
      const repo = byRepo.get(row.repository_id);
      return repo
        ? [{ id: `${row.repository_id}:${row.pr}`, pr: row.pr, title: null, repository: repo.name, at: format.time(row.merged_at) }]
        : [];
    }),
    repositories,
  };
}
