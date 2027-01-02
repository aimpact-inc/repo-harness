import type { QuestionCardV1 } from "@rh/core/board/attention-inbox/ask-question";
import type { BbsHomeV1, BbsWaitV1 } from "@rh/core/board/bbs";
import type { DevActivitySnapshotV2 } from "@rh/core/dev-activity/types";
import { sha256Hex } from "@rh/core/evidence/sha256";
import type { OperatorRepositoryV1 } from "@rh/core/operator/repositories";
import type { BbsHomeRead } from "../../api/client";
import { ageWords, localTimeWords } from "../../api/reads";
import { t } from "../../i18n";
import { homeViewFromBbs, type HomeGap, type HomeView } from "./home-view";
import { waitItem, waitDecisionWords, waitPhrase } from "./wait-words";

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

type Problem = "offline" | "outdated" | "registry" | "none" | "service" | "key" | "agent" | "unreported" | "ended" | "failed";

const COMMAND: Partial<Record<Problem, string>> = {
  none: "rh init",
  service: "rh board supervisor",
  key: "rh board supervisor",
};

const REFUSAL: Readonly<Record<string, Problem>> = {
  server_unavailable: "offline",
  method_not_allowed: "outdated",
  supervisor_not_running: "service",
  supervisor_key_unreadable: "key",
  supervisor_key_rejected: "key",
  home_caller_forbidden: "agent",
  // The service grants the read only for repositories with a report that it can verify. Here there is none.
  home_access_denied: "unreported",
  home_access_ended: "ended",
};

function gapOf(source: HomeSources): HomeGap | null {
  const problem = (id: Problem): HomeGap => ({
    kind: "problem",
    title: id === "unreported"
      ? t("home.coverage", { reported: 0, total: source.registry?.length ?? 0 }) : t(`home.problem.${id}`),
    body: t(`home.problem.${id}.body`), command: COMMAND[id] ?? null,
  });
  if (!source.online) return problem("offline");
  if (source.registry === null) return source.registryRead ? problem("registry") : { kind: "loading" };
  if (!source.registry.length) return source.registryRead ? problem("none") : { kind: "loading" };
  if (source.read.state === "loading") return { kind: "loading" };
  return source.read.state === "refused" ? problem(REFUSAL[source.read.code] ?? "failed") : null;
}

/** The title of a pull request that a wait names. */
function pullTitle(source: HomeSources, repositoryId: string, number: number): string | null {
  const activity = source.activity;
  if (activity === null || activity.status === "unavailable") return null;
  return activity.items.find(item => item.repository_id === repositoryId && item.hidden === null && item.pull_request?.number === number)?.pull_request?.title ?? null;
}

/** Home from the live reads: the board read, the question cards, and Dev Activity for the titles. */
export function liveHomeView(source: HomeSources): HomeView {
  const { questions, now } = source;
  const registry = source.registry ?? [];
  const gap = gapOf(source);
  const time = (iso: string | null) => (iso === null ? null : localTimeWords(iso, now));
  const read = gap === null && source.read.state === "ok" ? source.read : null;
  const home: BbsHomeV1 = read?.home
    ?? { status: "", repositories: [], owner_waits: [], recent_merges: [], next_check_at: null };
  const operatorIds = new Map(home.repositories.map(card => [card.repository_id, card.operator_repository_id]));
  // The board names a question by the hash of its id, so that a private id never crosses it.
  const cards = new Map([...questions].flatMap(([id, rows]) =>
    rows.map(card => [`${id}:${card.repository_id}:${sha256Hex(card.question_id)}`, card] as const)));
  const question = (wait: BbsWaitV1) =>
    wait.target_kind === "question" ? cards.get(`${operatorIds.get(wait.repository_id)}:${wait.repository_id}:${wait.id}`) ?? null : null;
  const view = homeViewFromBbs(home, registry, {
    question,
    time,
    age: iso => t("home.age", { age: ageWords(iso, now) }),
    waitTitle: waitPhrase,
    waitContext: (wait, repository) => {
      const title = wait.target_kind === "pull_request" && wait.target_number !== null
        ? pullTitle(source, operatorIds.get(wait.repository_id) ?? "", wait.target_number) : null;
      const about = question(wait) === null ? title : wait.category === "ordinary" ? waitItem(wait) : waitPhrase(wait);
      return [repository, about].filter(Boolean).join(" · ");
    },
    decisionWords: waitDecisionWords,
  });
  return {
    ...view,
    gap,
    reading: source.reading,
    updated: read === null ? null : localTimeWords(read.at, now),
  };
}
