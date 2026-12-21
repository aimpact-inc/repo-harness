import type { QuestionCardV1 } from "@rh/core/board/attention-inbox/ask-question";
import type { BbsHomeV1, BbsWaitV1 } from "@rh/core/board/bbs";
import type { DevActivityPullRequest, DevActivitySnapshotV2 } from "@rh/core/dev-activity/types";
import { sha256Hex } from "@rh/core/evidence/sha256";
import type { OperatorRepositoryV1 } from "@rh/core/operator/repositories";
import type { BbsHomeRead } from "../../api/client";
import { localTimeWords, registeredLabel, repositoryById, truncatedCategories } from "../../api/reads";
import { t, type OperatorMessageKey } from "../../i18n";
import { homeViewFromBbs, type HomeGap, type HomeMerge, type HomeStat, type HomeView } from "./home-view";

export type HomeRead =
  | { readonly state: "loading" }
  | (Extract<BbsHomeRead, { state: "ok" }> & { readonly at: number })
  | Extract<BbsHomeRead, { state: "refused" }>;

export interface HomeSources {
  /** False while the local service has no address. */
  readonly online: boolean;
  readonly read: HomeRead;
  /** Only a verified list may join the read: null when the list was not read. */
  readonly registry: readonly OperatorRepositoryV1[] | null;
  /** An empty list is final only after a completed read. */
  readonly registryRead: boolean;
  readonly activity: DevActivitySnapshotV2 | null;
  /** Question cards by the registry id of their repository. */
  readonly questions: ReadonlyMap<string, readonly QuestionCardV1[]>;
  readonly reading: boolean;
  readonly now: number;
}

type Problem = "offline" | "outdated" | "registry" | "none" | "service" | "key" | "agent" | "denied" | "ended" | "failed";

const COMMAND: Partial<Record<Problem, string>> = {
  offline: "rh operator serve",
  outdated: "rh update",
  none: "rh init",
  service: "rh board supervisor",
  key: "rh board supervisor",
};

const REFUSAL: Readonly<Record<string, Problem>> = {
  server_unavailable: "offline",
  // An `rh` from before this read has no POST here.
  method_not_allowed: "outdated",
  supervisor_not_running: "service",
  supervisor_key_unreadable: "key",
  supervisor_key_rejected: "key",
  home_caller_forbidden: "agent",
  home_access_denied: "denied",
  home_access_ended: "ended",
};

function gapOf(source: HomeSources): HomeGap | null {
  const problem = (id: Problem): HomeGap => ({
    kind: "problem", title: t(`home.problem.${id}`), body: t(`home.problem.${id}.body`), command: COMMAND[id] ?? null,
  });
  if (!source.online) return problem("offline");
  if (source.registry === null) return problem("registry");
  if (!source.registry.length) return source.registryRead ? problem("none") : { kind: "loading" };
  if (source.read.state === "loading") return { kind: "loading" };
  return source.read.state === "refused" ? problem(REFUSAL[source.read.code] ?? "failed") : null;
}

const WORDS: Readonly<Record<BbsWaitV1["category"], "answer" | "risk" | "scope" | "release" | "deploy" | "hold">> = {
  ordinary: "answer",
  owner_question: "answer",
  i1: "risk",
  i2: "risk",
  high_security_uncertain: "risk",
  wider_scope: "scope",
  release: "release",
  release_set_go: "release",
  deployment: "deploy",
  deployment_request: "deploy",
  blocking_hold: "hold",
};

function waitItem(wait: BbsWaitV1): string {
  if (wait.target_number === null) return t("home.item.repository");
  return wait.target_kind === "pull_request" ? `PR #${wait.target_number}` : `#${wait.target_number}`;
}

type MergedPull = DevActivityPullRequest & { readonly merged_at: string };

interface Activity {
  readonly merged: readonly (MergedPull & { readonly repository_id: string })[];
  /** Null when a registered repository has no complete list of merged PRs: a partial sum is never the total. */
  readonly today: number | null;
  readonly todayRepositories: number;
  readonly pull: (repositoryId: string, number: number) => DevActivityPullRequest | null;
  /** The open PR with the newest change. */
  readonly moving: (repositoryId: string) => DevActivityPullRequest | null;
}

function activityOf(source: HomeSources): Activity | null {
  const { activity, now } = source;
  const registry = source.registry ?? [];
  if (activity === null || activity.status === "unavailable") return null;
  const ids = new Set(registry.map(repo => repo.repository_id));
  const pulls = activity.items.flatMap(item =>
    item.hidden === null && item.pull_request !== null && ids.has(item.repository_id)
      ? [{ ...item.pull_request, repository_id: item.repository_id }] : []);
  const newest = (key: "merged_at" | "updated_at") => (a: DevActivityPullRequest, b: DevActivityPullRequest) =>
    Date.parse(b[key] ?? "") - Date.parse(a[key] ?? "") || b.number - a.number;
  const merged = pulls
    .filter((pull): pull is MergedPull & { repository_id: string } => pull.state === "merged" && pull.merged_at !== null)
    .sort(newest("merged_at"));
  const day = new Date(now).toDateString();
  const today = merged.filter(pull => new Date(pull.merged_at).toDateString() === day);
  const complete = registry.every(repo => {
    const row = repositoryById(activity, repo.repository_id);
    if (row === null) return false;
    return row.github === null || row.sources.some(health => health.kind === "github"
      && (health.status === "ok" || truncatedCategories(health)?.every(category => category !== "merged") === true));
  });
  return {
    merged,
    today: complete ? today.length : null,
    todayRepositories: new Set(today.map(pull => pull.repository_id)).size,
    pull: (id, number) => pulls.find(pull => pull.repository_id === id && pull.number === number) ?? null,
    moving: id => pulls.filter(pull => pull.repository_id === id && pull.state === "open").sort(newest("updated_at"))[0] ?? null,
  };
}

/** Home from the live reads: the board read, the question cards and Dev Activity. */
export function liveHomeView(source: HomeSources): HomeView {
  const { questions, now } = source;
  const registry = source.registry ?? [];
  const gap = gapOf(source);
  const activity = activityOf(source);
  const time = (iso: string | null) => (iso === null ? null : localTimeWords(iso, now));
  const read = gap === null && source.read.state === "ok" ? source.read : null;
  const home: BbsHomeV1 = read?.home
    ?? { status: "", repositories: [], owner_waits: [], recent_merges: [], next_check_at: null };
  const operatorIds = new Map(home.repositories.map(card => [card.repository_id, card.operator_repository_id]));
  // The board names a question by the hash of its id, so that a private id never crosses it.
  const cards = new Map([...questions].flatMap(([id, rows]) =>
    rows.map(card => [`${id}:${sha256Hex(card.question_id)}`, card] as const)));
  const question = (wait: BbsWaitV1) =>
    wait.target_kind === "question" ? cards.get(`${operatorIds.get(wait.repository_id)}:${wait.id}`) ?? null : null;
  const phrase = (wait: BbsWaitV1) => t(`home.wait.${wait.category}`, { item: waitItem(wait) });
  const view = homeViewFromBbs(home, registry, {
    question,
    time,
    past: iso => iso !== null && Date.parse(iso) <= now,
    waitTitle: phrase,
    waitContext: (wait, repository) => {
      const title = wait.target_kind === "pull_request" && wait.target_number !== null
        ? activity?.pull(operatorIds.get(wait.repository_id) ?? "", wait.target_number)?.title : null;
      const about = question(wait) === null ? title : wait.category === "ordinary" ? waitItem(wait) : phrase(wait);
      return [repository, about].filter(Boolean).join(" · ");
    },
    paneWords: wait => t(`home.pane.${WORDS[wait.category]}` as OperatorMessageKey, { item: waitItem(wait) }),
  });
  const known = view.waiting === null && view.waits.length ? t("home.stat.known", { count: view.waits.length }) : null;
  const stats: HomeStat[] = [
    ...view.stats.map(stat => (stat.id === "waits" ? { ...stat, detail: known } : stat)),
    {
      id: "merged", value: activity?.today ?? null,
      detail: activity?.today ? t("home.stat.repositories", { count: activity.todayRepositories }) : null,
    },
  ];
  const lastMerge = (id: string) => activity?.merged.find(pull => pull.repository_id === id) ?? null;
  const doing = (id: string): string | null => {
    const moving = activity?.moving(id);
    if (moving) return `#${moving.number} ${moving.title}`;
    const last = lastMerge(id);
    return last ? t("home.repo.lastMerge", { number: last.number, time: localTimeWords(last.merged_at, now) }) : null;
  };
  return {
    ...view,
    gap,
    reading: source.reading,
    updated: read === null ? null : localTimeWords(read.at, now),
    stats,
    merges: (activity?.merged ?? []).slice(0, 4).map((pull): HomeMerge => ({
      id: `${pull.repository_id}:${pull.number}`, pr: pull.number, title: pull.title,
      repository: registeredLabel(registry, pull.repository_id), at: time(pull.merged_at),
    })),
    repositories: view.repositories.map(repo => ({ ...repo, doing: doing(repo.id) })),
  };
}
