import type { BbsHomeV1, BbsWaitV1 } from "@rh/core/board/bbs";
import type { OperatorRepositoryV1 } from "@rh/core/operator/repositories";

/** The coding agent family of one worker. The office and the worker tiles draw it. */
export type WorkerFamily = "claude" | "codex" | "pi" | "agy";

export interface HomeStat {
  readonly id: "waits" | "busy" | "merged" | "stuck";
  readonly value: number | null;
  /** One short line under the number: the oldest wait, the repositories, the stuck item. */
  readonly detail: string | null;
}

export interface HomeChoice {
  readonly id: string;
  readonly label: string;
}

interface WaitBase {
  readonly id: string;
  readonly title: string;
  /** Repository, issue or PR, and age, as one line. */
  readonly context: string;
}

/** An ordinary question. With choices, the owner answers it here; without, the row opens the question. */
export interface HomeQuestionWait extends WaitBase {
  readonly kind: "question";
  readonly choices: readonly HomeChoice[];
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

export type HomeRepositoryState = "waits" | "running" | "stuck" | "idle" | "stale";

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
  readonly waiting: number;
  readonly running: number;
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

/**
 * Maps the BBS home read into the Home model. It keeps only what the BBS says.
 * The BBS has no worker tiles, doing line, stuck count or question choices yet, so those stay empty.
 * An empty field is not drawn; it is never filled with a guess.
 */
export function homeViewFromBbs(
  home: BbsHomeV1,
  registry: readonly OperatorRepositoryV1[],
  format: HomeViewFormat,
): HomeView {
  const names = new Map(registry.map(repo => [repo.repository_id, repo.display_name]));
  const cards = home.repositories.filter(card => names.has(card.operator_repository_id));
  const nameOf = new Map(cards.map(card => [card.repository_id, names.get(card.operator_repository_id)!]));
  const waits: HomeWait[] = home.owner_waits.flatMap((wait): HomeWait[] => {
    const repository = nameOf.get(wait.repository_id);
    if (!repository) return [];
    const base = { id: wait.id, title: format.waitTitle(wait), context: format.waitContext(wait, repository) };
    if (wait.target_kind === "question" && wait.category === "ordinary") return [{ ...base, kind: "question", choices: [] }];
    return [{ ...base, kind: "authorization", words: format.paneWords(wait) }];
  });
  const repositories: HomeRepository[] = cards.map(card => {
    const state: HomeRepositoryState = card.freshness !== "fresh" ? "stale"
      : card.owner_waits ? "waits"
      : card.active_assignments ? "running"
      : "idle";
    const count = state === "waits" ? card.owner_waits : state === "running" ? card.active_assignments : null;
    return {
      id: card.operator_repository_id,
      name: nameOf.get(card.repository_id)!,
      state,
      count,
      doing: null,
      workers: [],
      progress: card.parents.length ? `parent #${card.parents[0]!.parent}` : null,
    };
  });
  const running = cards.reduce((sum, card) => sum + (card.active_assignments ?? 0), 0);
  const next = home.next_check_at === null ? null : format.time(home.next_check_at);
  return {
    updated: null,
    waiting: waits.length,
    running,
    stats: [
      { id: "waits", value: waits.length, detail: null },
      { id: "busy", value: running, detail: null },
    ],
    waits,
    nextCheck: next === null ? null : { at: next, cadence: null, plan: null },
    merges: home.recent_merges.flatMap(row => {
      const repository = nameOf.get(row.repository_id);
      return repository
        ? [{ id: `${row.repository_id}:${row.pr}`, pr: row.pr, title: null, repository, at: format.time(row.merged_at) }]
        : [];
    }),
    repositories,
  };
}
