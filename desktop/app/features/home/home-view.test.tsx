import { describe, expect, test } from "nsh/test";
import type { BbsHomeV1 } from "@rh/core/board/bbs";
import type { OperatorRepositoryV1 } from "@rh/core/operator/repositories";
import { HOME_BOARD, homeActivity } from "../../test-entries/home-board.fixture";
import { homeSummary } from "./HomeOverview";
import { liveHomeView, type HomeSources } from "./home-live";
import { homeViewFromBbs, type HomeViewFormat } from "./home-view";

const FORMAT: HomeViewFormat = {
  question: () => null,
  time: (iso) => iso,
  age: (iso) => `for ${iso}`,
  oldest: (iso) => `oldest ${iso}`,
  past: () => false,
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
    expect(stale.waits.map(wait => [wait.freshness, wait.age])).toEqual([["fresh", "for 2026-12-20T01:15:00.000Z"], ["stale", null]]);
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
    // The repository that did not report can hold an older wait.
    expect(view.stats[0]).toEqual({ id: "waits", value: null, detail: null });
    expect(view.running).toBe(null);
    expect(view.waits.length).toBe(2);
    expect(view.repositories.map(repo => repo.state)).toEqual(["waits", "stale"]);
  });
});

describe("liveHomeView joins Dev Activity", () => {
  const NOW = Date.parse("2026-12-20T15:00:00");
  const live = (patch: Partial<HomeSources> = {}) => liveHomeView({
    online: true, read: { state: "ok", home: HOME_BOARD, at: NOW }, registry: REGISTRY, registryRead: true,
    activity: homeActivity(NOW), questions: new Map(), reading: false, now: NOW, ...patch,
  });
  const merged = (activity: HomeSources["activity"]) => live({ activity }).stats.find(stat => stat.id === "merged")!.value;

  test("counts the PRs merged since local midnight and lists the newest first", () => {
    const view = live();
    expect(merged(homeActivity(NOW))).toBe(2);
    expect(view.merges.map(row => [row.pr, row.at])).toEqual([[217, "00:00"], [123, "00:00"], [216, "12-19 23:59"]]);
  });

  test("the merged count is unknown when a registered repository has no complete list of merges", () => {
    const activity = homeActivity(NOW);
    const health = (status: "unavailable" | "not_configured", reason: string, github = activity.repositories[0]!.github) => ({
      ...activity,
      repositories: activity.repositories.map((repo, index) => (
        index ? repo : { ...repo, github, sources: repo.sources.map(source => ({ ...source, status, reason })) }
      )),
    });
    expect(merged(null)).toBe(null);
    // Only a list that is too long keeps the GitHub name of a repository.
    expect(merged(health("unavailable", "gh_failed", null))).toBe(null);
    expect(merged(health("not_configured", "no_github_remote", null))).toBe(2);
    expect(merged(health("unavailable", "github_truncated_merged"))).toBe(null);
    expect(merged(health("unavailable", "github_truncated_open"))).toBe(2);
    expect(merged({ ...activity, repositories: activity.repositories.slice(1) })).toBe(null);
  });

  test("a card says the newest open change, or the last merge when nothing is open", () => {
    expect(live().repositories.map(repo => repo.doing)).toEqual(["#125 Ship the console", "Last merge #217 · 00:00"]);
    expect(live({ activity: null }).repositories.map(repo => repo.doing)).toEqual([null, null]);
  });

  test("a failed board read keeps the merges and names every repository without a state", () => {
    const view = live({ read: { state: "refused", code: "supervisor_not_running" } });
    expect(view.waits).toEqual([]);
    expect(view.repositories).toEqual([]);
    expect(view.unreported.map(repo => repo.name)).toEqual(["alpha", "beta"]);
    expect(view.stats.map(stat => stat.value)).toEqual([null, null, 2]);
    expect(view.merges.length).toBe(3);
  });

  test("each refusal names its own cause and command, and an unknown one stays general", () => {
    const command = (code: string) => {
      const { gap } = live({ read: { state: "refused", code } });
      return gap?.kind === "problem" ? [gap.title, gap.command] : null;
    };
    expect(command("supervisor_not_running")).toEqual(["The message service is not running", "rh board supervisor"]);
    expect(command("method_not_allowed")).toEqual(["The installed rh is older than this app", "rh update"]);
    expect(command("server_unavailable")).toEqual(["The local service is not running", "rh operator serve"]);
    expect(command("something_new")).toEqual(["The message service did not answer correctly", null]);
  });

  test("the oldest wait shows only when every registered repository reported its count", () => {
    const home = onlyCard(0, {});
    const detail = (patch: Partial<HomeSources>) =>
      live({ read: { state: "ok", home, at: NOW }, now: Date.parse("2026-12-20T04:15:00.000Z"), ...patch })
        .stats.find(stat => stat.id === "waits");
    expect(detail({ registry: REGISTRY.slice(0, 1) })).toEqual({ id: "waits", value: 1, detail: "Oldest 3h ago" });
    // The second repository has no observation yet, so it can hold an older wait.
    expect(detail({})).toEqual({ id: "waits", value: 1, detail: "1 known" });
  });

  test("a schedule in the past is not the next check", () => {
    expect(live().nextCheck?.past).toBe(false);
    expect(live({ read: { state: "ok", home: { ...HOME_BOARD, next_check_at: "2026-12-20T03:15:00.000Z" }, at: NOW } }).nextCheck?.past)
      .toBe(true);
  });
});
