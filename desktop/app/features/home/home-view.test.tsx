import { describe, expect, test } from "nsh/test";
import type { BbsHomeV1 } from "@rh/core/board/bbs";
import type { OperatorRepositoryV1 } from "@rh/core/operator/repositories";
import { HOME_BOARD } from "../../test-entries/home-board.fixture";
import { homeSummary } from "./HomeOverview";
import { homeViewFromBbs, type HomeViewFormat } from "./home-view";

const FORMAT: HomeViewFormat = {
  time: (iso) => iso,
  waitTitle: (wait) => `wait ${wait.target_number}`,
  waitContext: (_wait, repository) => repository,
  paneWords: () => "pane",
};

const REGISTRY: readonly OperatorRepositoryV1[] = [
  { repository_id: "repo_0123456789abcdef", display_name: "alpha", access_mode: "read_write" },
  { repository_id: "repo_fedcba9876543210", display_name: "beta", access_mode: "read_write" },
];

const onlyCard = (index: number, patch: Partial<BbsHomeV1["repositories"][number]>): BbsHomeV1 => {
  const card = { ...HOME_BOARD.repositories[index]!, ...patch };
  return {
    ...HOME_BOARD,
    repositories: [card],
    owner_waits: HOME_BOARD.owner_waits.filter(row => card.owner_waits ? row.repository_id === card.repository_id : false),
    recent_merges: [],
  };
};

describe("homeViewFromBbs keeps unknown counts unknown", () => {
  test("a stale card with unmeasured counts shows no zero", () => {
    const view = homeViewFromBbs(onlyCard(1, { owner_waits: null, active_assignments: null }), REGISTRY, FORMAT);
    expect(view.waiting).toBe(null);
    expect(view.running).toBe(null);
    expect(view.repositories[0]!.state).toBe("stale");
    expect(view.stats.map(stat => stat.value)).toEqual([null, null]);
    expect(homeSummary(view)).toBe("Some repositories have not reported yet");
  });

  test("a fresh card with unmeasured counts is not idle", () => {
    const view = homeViewFromBbs(onlyCard(0, { owner_waits: null, active_assignments: null }), REGISTRY, FORMAT);
    expect(view.repositories[0]!.state).toBe("unknown");
    expect(view.waiting).toBe(null);
  });

  test("a fresh card measured at zero is idle and counts zero", () => {
    const view = homeViewFromBbs(onlyCard(0, { owner_waits: 0, active_assignments: 0 }), REGISTRY, FORMAT);
    expect(view.repositories[0]!.state).toBe("idle");
    expect(view.waiting).toBe(0);
    expect(view.stats).toEqual([{ id: "waits", value: 0, detail: null }, { id: "seats", value: 0, detail: null }]);
    // The BBS counts active seats, not running workers.
    expect(view.running).toBe(null);
  });

  test("an active orchestrator seat is an active seat, not a running worker", () => {
    const view = homeViewFromBbs(onlyCard(0, { owner_waits: 0, active_assignments: 1, held_slots: 0 }), REGISTRY, FORMAT);
    expect(view.repositories[0]!.state).toBe("active");
    expect(view.repositories[0]!.count).toBe(1);
    expect(view.running).toBe(null);
    expect(view.stats.find(stat => stat.id === "busy")).toBe(undefined);
    expect(homeSummary(view)).toBe("0 waiting for you");
  });

  test("an unknown observation stays apart from a stale one and keeps its time", () => {
    const parents = [{ parent: 120, observed_at: "2026-12-20T03:15:00.000Z", freshness: "unknown" as const }];
    const view = homeViewFromBbs(onlyCard(0, { freshness: "unknown", parents }), REGISTRY, FORMAT);
    expect(view.repositories[0]!.state).toBe("unobserved");
    expect(view.repositories[0]!.observed).toBe("2026-12-20T03:15:00.000Z");
    const stale = homeViewFromBbs(HOME_BOARD, REGISTRY, FORMAT);
    expect(stale.repositories[1]!.state).toBe("stale");
    expect(stale.waits.map(wait => wait.freshness)).toEqual(["fresh", "stale"]);
  });

  test("the next check is hidden when the registry removed a repository from the page", () => {
    const only77 = REGISTRY.filter(repo => repo.repository_id === "repo_fedcba9876543210");
    expect(homeViewFromBbs(HOME_BOARD, only77, FORMAT).nextCheck).toBe(null);
    expect(homeViewFromBbs(HOME_BOARD, REGISTRY, FORMAT).nextCheck?.at).toBe(HOME_BOARD.next_check_at);
  });

  test("two repositories with one basename keep distinct labels", () => {
    const twins = REGISTRY.map(repo => ({ ...repo, display_name: "same" }));
    const view = homeViewFromBbs(HOME_BOARD, twins, FORMAT);
    const names = view.repositories.map(repo => repo.name);
    expect(new Set(names).size).toBe(2);
    expect(names[0]).toBe("same · repo_0123456789abcdef");
    expect(view.waits.map(wait => wait.context)).toEqual(["same · repo_0123456789abcdef", "same · repo_fedcba9876543210"]);
  });

  test("a page without an observed card has null totals and no repository rows", () => {
    const view = homeViewFromBbs({ ...HOME_BOARD, repositories: [], owner_waits: [], recent_merges: [] }, REGISTRY, FORMAT);
    expect(view.waiting).toBe(null);
    expect(view.running).toBe(null);
    expect(view.repositories).toEqual([]);
  });

  test("a mixed page never presents a partial sum as the total", () => {
    const view = homeViewFromBbs(HOME_BOARD, REGISTRY, FORMAT);
    expect(view.waiting).toBe(null);
    expect(view.running).toBe(null);
    expect(view.waits.length).toBe(2);
    expect(view.repositories.map(repo => repo.state)).toEqual(["waits", "stale"]);
  });
});
