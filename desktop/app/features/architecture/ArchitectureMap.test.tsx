import { describe, expect, open, test } from "nsh/test";
import type {
  ArchitectureConstraintChange,
  ArchitectureConstraintFindingV1,
  ArchitectureMapV1,
  ArchitectureWorktreeConstraintsV1,
} from "@rh/core/operator/architecture-map";
import { translate } from "../../i18n";
import type { ArchitectureContractDriftViewV1, ArchitectureIntentMeasurement } from "@rh/core/operator/architecture-steward";
import type { WorktreeState } from "./architecture-worktree";

describe("Architecture page", () => {
  test("the summary follows the chosen layer and says why a layer has no data", async () => {
    const app = await open("../../test-entries/Batch3CEntry.tsx", { width: 1440, height: 900 });
    await app.press("id:switch-arch");
    const noTests = translate("en", "architecture.layer.tests.no_daily_run");
    expect(app.texts()).not.toContain(noTests);
    await app.press("id:arch-layer-violations");
    expect(app.shows("id:arch-layer-summary-violations")).toBe(true);
    await app.press("id:arch-layer-tests");
    expect(app.shows("id:arch-layer-summary-violations")).toBe(false);
    expect(app.texts()).toContain(noTests);
    await app.press("id:arch-layer-pull_requests");
    expect(app.shows("id:arch-layer-summary-pull-requests")).toBe(true);
  });

  test("the map draws the sequence and the topology of the model", async () => {
    const app = await open("../../test-entries/Batch3CEntry.tsx", { width: 1440, height: 900 });
    await app.press("id:switch-arch");
    await app.press("id:arch-base-sequence");
    expect(app.shows("id:arch-flow-flow.dispatch")).toBe(true);

    await app.press("id:arch-base-topology");
    await app.press("id:arch-topology-base-process");
    // The model deploys both capabilities on the daemon, so each has a row in its box.
    const member = "id:arch-canvas-node-process.daemon/capability.core.board";
    expect(app.shows(member)).toBe(true);
    await app.press(member);
    expect(app.texts()).toContain(translate("en", "architecture.sequence.runsIn", { place: "rh-operator" }));

    await app.press("id:arch-topology-base-mount");
    expect(app.texts()).toContain(translate("en", "architecture.topology.none.mount"));
    await app.press("id:arch-topology-base-namespace");
    expect(app.shows("id:arch-canvas-node-namespace.store")).toBe(true);
  });

  test("the real parent-board sequence renders a connected frame and each branch note", async () => {
    const app = await open("../../test-entries/Batch3CEntry.tsx", { width: 1440, height: 900 });
    await app.press("id:switch-arch");
    await app.press("id:arch-base-sequence");
    await app.press("id:arch-flow-flow.board.attention");
    expect(app.shows("id:arch-canvas-group-alternatives")).toBe(true);
    expect(app.shows("id:arch-canvas-group-fragment:success")).toBe(true);
    expect(app.shows("id:arch-canvas-group-fragment:unavailable")).toBe(true);
    expect(app.shows("id:arch-canvas-group-terminal:success")).toBe(true);
    expect(app.shows("id:arch-canvas-group-terminal:unavailable")).toBe(true);
  });

  test("the inspector keeps its text when the language changes after a base map switch", async () => {
    const app = await open("../../test-entries/Batch3CEntry.tsx", { width: 1440, height: 900 });
    await app.press("id:switch-arch");
    await app.waitFor(`text:${translate("en", "architecture.steward.intent.readFailed")}`);
    await app.press("id:arch-base-topology");
    await app.press("id:switch-locale");
    expect(app.texts()).toContain(translate("zh", "architecture.steward.intent.readFailed"));
    expect(app.texts()).toContain(translate("zh", "architecture.layer.changes.history_starts_today"));
  });

  test("the history inspector follows the chosen node", async () => {
    const app = await open("../../test-entries/Batch3CEntry.tsx", { width: 1440, height: 900 });
    const node = "capability.core.operator";
    await app.press("id:switch-arch");
    await app.press("id:arch-tab-history");
    expect(app.texts()).toContain(node);
    await app.press("id:arch-canvas-surface", { position: { x: 5, y: 5 } });
    expect(app.texts()).not.toContain(node);
    await app.press(`id:arch-canvas-node-${node}`);
    expect(app.texts()).toContain(node);
  });
});

const HEAD = "a".repeat(40);
const NEXT_HEAD = "b".repeat(40);
const CAPABILITY = "capability.runtime.operator";
const CORE_FILE = "src/core/operator/architecture-map.ts";
const EFFECTS_FILE = "src/effects/operator/architecture-map-worker.ts";

const evidence = (tree: string, time: string) => ({
  workspace: "workspace.0123456789abcdef",
  worktree_digest: `sha256:${tree.repeat(64)}`,
  rules_digest: `sha256:${"f".repeat(64)}`,
  measured_at: `2026-12-27T09:0${time}:00.000Z`,
});
const BASELINE = evidence("1", "1");
const COMPLETE = { state: "complete" as const, ...evidence("2", "2") };

const finding = (
  change: ArchitectureConstraintChange,
  from_path = CORE_FILE,
  severity: "error" | "warning" = "warning",
): ArchitectureConstraintFindingV1 => ({
  change,
  constraint: "constraint.architecture.layer-direction",
  from_path,
  to_path: EFFECTS_FILE,
  source: "component.operator.projections",
  target: "component.operator.collectors",
  source_layer: "core",
  target_layer: "effects",
  severity,
  count: 1,
});

const constraints = (patch: Partial<ArchitectureWorktreeConstraintsV1> = {}): ArchitectureWorktreeConstraintsV1 => ({
  measurement: COMPLETE,
  baseline: BASELINE,
  findings: [],
  other_violations: 0,
  ...patch,
});

/** Both components are in one capability, and `effects` is above `core`. */
function liveMap(repository: string, worktree: ArchitectureWorktreeConstraintsV1, commit = HEAD): ArchitectureMapV1 {
  const node = (id: string, layer: string, parent: string | null) => ({
    id, kind: parent === null ? "capability" as const : "component" as const, name: id.slice(id.lastIndexOf(".") + 1), status: "active" as const,
    layer, parent, summary: id, domain: parent === null ? "runtime" : null, namespace: null, mount: null,
  });
  return {
    schema_version: "repo-harness.architecture-map.v8",
    repository_id: repository,
    commit,
    head_ref: "main",
    archctx_version: "0.22.0",
    collected_at: "2026-12-27T09:00:00.000Z",
    nodes: [
      node(CAPABILITY, "effects", null),
      node("capability.runtime.other", "core", null),
      node("component.operator.projections", "core", CAPABILITY),
      node("component.operator.collectors", "effects", CAPABILITY),
    ],
    relations: [],
    // The text of the flow changes with each commit; its shape does not.
    flows: [{
      id: "flow.collect", capability: CAPABILITY, name: `Collect ${commit}`, applicability: "required",
      participants: [{ id: "p1", node: "component.operator.collectors" }, { id: "p2", node: "component.operator.projections" }],
      steps: [{ id: "s1", from: "p1", to: "p2", label: `project ${commit}`, evidence: { entrypoint: "ep1", source_symbol: "collect", sink: "sk1" } }],
      outcomes: [],
    }],
    flow_evidence: [],
    sizes: { state: "unavailable", reason: "git_read_failed" },
    dependencies: { state: "ok", edges: [] },
    layer_order: { state: "ok", layers: ["effects", "core"] },
    layers: {
      changes: { state: "unavailable", reason: "history_starts_today" },
      violations: {
        debt: { state: "ok", items: [] },
        flows: { state: "ok", selectors: 0, proven: 0, unproven: 0, used_unproven: 0, evidence: [], unprovable: [] },
        anchors: { state: "ok", citations: 0, nodes: [] },
        dependencies: { state: "ok", edges: [] },
        layer_direction: { state: "ok", imports: 3, edges: [] },
      },
      worktree_constraints: worktree,
      pull_requests: { state: "ok", observed_at: "2026-12-27T09:00:00.000Z", pull_requests: [] },
      tests: { state: "unavailable", reason: "no_daily_run" },
      decisions: { state: "ok", items: [] },
    },
  };
}

interface Answer { readonly worktree: ArchitectureWorktreeConstraintsV1; readonly commit?: string; readonly delay?: number; readonly down?: boolean; readonly directionMissing?: boolean; readonly drift?: ArchitectureContractDriftViewV1 }

const drift = (measurement: ArchitectureIntentMeasurement, light: ArchitectureContractDriftViewV1["light"], digest: string): ArchitectureContractDriftViewV1 => ({
  protocol: 2, kind: "architecture_contract_drift", repository_id: "repo_0123456789abcdef", base_sha: HEAD, head_sha: HEAD, measurement, light,
  auto_extinguish_ready: light === "green",
  active_intents: measurement === "evaluated" ? [{ id: "local-first-desktop", title: "Local-First Desktop Isolation" }] : [],
  blockers: [], advisories: [],
  provenance: { comparison_scope: "head-to-worktree", projection_fresh: true, files_evaluated: 1, hunks_evaluated: 1 },
  packet_digest: `sha256:${digest.repeat(64)}`,
});

/** The open page, with the answers of the Operator map route. `answer` waits for the page's own next read. */
async function openLive(first: Answer) {
  let current = first;
  const app = await open("../../test-entries/Batch3CEntry.tsx", {
    width: 1440,
    height: 1100,
    clock: {},
    network: {
      "http://127.0.0.1:43123/api/v1/repositories/*/architecture/drift": () => (current.drift ? { body: current.drift } : { error: "offline" }),
      "http://127.0.0.1:43123/api/v1/repositories/*/architecture/map": (request) => {
        const repository = /repositories\/([^/]+)\//u.exec(request.url)![1]!;
        const { worktree, commit, delay, down, directionMissing } = current;
        if (down) return { error: "offline" };
        const map = liveMap(repository, worktree, commit);
        const violations = { ...map.layers.violations, layer_direction: { state: "unavailable", reason: "code_facts_worktree_dirty" } };
        return { body: directionMissing ? { ...map, layers: { ...map.layers, violations } } : map, delay };
      },
    },
  });
  await app.press("id:switch-arch-live");
  await app.waitFor("id:arch-worktree");
  return {
    app,
    set: (next: Answer) => { current = next; },
    answer: async (next: Answer) => { current = next; await app.clock!.runFor(5_100); },
    state: () => app.texts("id:arch-worktree-state").join(" "),
    text: () => app.texts().join("\n"),
    /** Presses the middle of the violation edge, which runs 18 px right of the boxes. */
    pressEdge: async () => {
      const surface = app.layout("id:arch-canvas-surface")!;
      const top = app.layout("id:arch-canvas-node-effects")!, bottom = app.layout("id:arch-canvas-node-core")!;
      // A board node keeps its size and scales around its centre.
      const zoom = (bottom.y - top.y) / 96;
      const centre = { x: top.x + top.width / 2 - surface.x, y: (top.y + bottom.y + top.height) / 2 - surface.y };
      await app.press("id:arch-canvas-surface", {
        position: { x: centre.x + (656 / 2 + 18) * zoom, y: centre.y },
      });
    },
  };
}

const label = (state: WorktreeState, locale: "en" | "zh" = "en") => translate(locale, `architecture.worktree.state.${state}`);

describe("Architecture page: working tree", () => {
  test("a new violation shows its edge and files on the open page, and a covered revert clears it", async () => {
    const other = "src/core/operator/older.ts";
    const { app, answer, state, text, pressEdge } = await openLive({ worktree: constraints({ findings: [finding("existing", other)] }) });
    expect(state()).toBe(label("violated"));
    await app.press("id:arch-base-layers");
    await app.press("id:arch-canvas-out");
    const before = app.layout("id:arch-canvas-node-core");

    await answer({ worktree: constraints({ findings: [finding("existing", other), finding("introduced")] }) });
    expect(app.layout("id:arch-canvas-node-core")).toEqual(before);
    expect(text()).toContain(HEAD.slice(0, 7));
    expect(text()).not.toContain(CORE_FILE);
    await pressEdge();
    expect(text()).toContain(CORE_FILE);
    expect(text()).toContain(EFFECTS_FILE);
    // The older violation keeps its own label beside the new one.
    expect(app.texts("id:arch-worktree-finding-0").join(" ")).toContain(translate("en", "architecture.worktree.change.introduced"));
    expect(app.texts("id:arch-worktree-finding-1").join(" ")).toContain(translate("en", "architecture.worktree.change.existing"));
    expect(text()).toContain("+1");

    // The baseline has no new violation, so a covered revert removes it and keeps the older one.
    await answer({ worktree: constraints({ findings: [finding("existing", other)] }) });
    expect(state()).toBe(label("violated"));
    expect(text()).not.toContain(CORE_FILE);
    expect(text()).not.toContain("+1");
    expect(app.texts("id:arch-worktree-finding-0").join(" ")).toContain(translate("en", "architecture.worktree.change.existing"));

    await answer({ worktree: constraints({ findings: [finding("resolved", other)] }) });
    expect(state()).toBe(label("verified"));
    expect(app.texts("id:arch-worktree-finding-0").join(" ")).toContain(translate("en", "architecture.worktree.change.resolved"));
    expect(app.layout("id:arch-canvas-node-core")).toEqual(before);
  });

  test("a violation inside one capability marks its module, and the module opens the files", async () => {
    const { app, answer, state, text } = await openLive({ worktree: constraints() });
    expect(state()).toBe(label("verified"));
    await answer({ worktree: constraints({ findings: [finding("introduced", CORE_FILE, "error")] }) });
    expect(app.texts(`id:arch-canvas-node-${CAPABILITY}`).join(" ")).toContain("+1");
    expect(app.texts("id:arch-canvas-node-capability.runtime.other").join(" ")).not.toContain("+1");
    await app.press(`id:arch-canvas-node-${CAPABILITY}`);
    expect(text()).toContain(CORE_FILE);
    expect(text()).toContain(EFFECTS_FILE);
    await app.press("id:arch-worktree-show-0");
    expect(app.shows("id:arch-view-layers")).toBe(true);
    expect(text()).toContain(CORE_FILE);
    await app.press("id:arch-worktree-finding-0");
    expect(text()).not.toContain(CORE_FILE);

    await answer({ worktree: constraints() });
    expect(state()).toBe(label("verified"));
    expect(app.shows("id:arch-worktree-finding-0")).toBe(false);
    expect(text()).not.toContain("+1");
  });

  test("a gap never shows a pass", async () => {
    const { app, answer, state, text } = await openLive({
      worktree: constraints({ measurement: { state: "unavailable", reason: "constraints_pending" }, baseline: null }),
    });
    expect(state()).toBe(label("unmeasured"));

    await answer({ worktree: constraints({ measurement: { state: "unavailable", reason: "layer_direction_undeclared" }, baseline: null }) });
    expect(state()).toBe(label("unconfigured"));

    await answer({ worktree: constraints({ baseline: null, findings: [finding("unmeasured")] }) });
    expect(state()).toBe(label("violated"));
    expect(app.texts(`id:arch-canvas-node-${CAPABILITY}`).join(" ")).toContain("1?");
    expect(text()).toContain(translate("en", "architecture.worktree.noBaseline", { commit: HEAD.slice(0, 7) }));

    await answer({ worktree: constraints({ measurement: { ...COMPLETE, state: "incomplete", reason_codes: ["code-facts-stale"] } }) });
    expect(state()).toBe(label("unmeasured"));
    expect(text()).toContain("rh arch index seed --json");

    await answer({ worktree: constraints({ measurement: { state: "unavailable", reason: "timeout" }, findings: [finding("stale")] }) });
    expect(state()).toBe(label("unconfirmed"));

    await answer({ worktree: constraints({ other_violations: 2 }) });
    expect(state()).toBe(label("violated"));
    expect(text()).toContain(translate("en", "architecture.worktree.other", { count: 2 }));

    await answer({ worktree: constraints() });
    expect(state()).toBe(label("verified"));
    await app.press("id:switch-locale");
    expect(state()).toBe(label("verified", "zh"));
    await answer({ worktree: constraints(), down: true });
    expect(state()).toBe(label("stale", "zh"));
    expect(text()).toContain(translate("zh", "architecture.worktree.notRefreshed"));
  });

  test("a kept resolved finding loses its success color when the refresh fails", async () => {
    const { app, answer, state } = await openLive({ worktree: constraints({ findings: [finding("resolved")] }) });
    const color = (id: string) => app.viewStyle(id)!.backgroundColor;
    const success = color("id:arch-worktree-state");
    expect(color("id:arch-worktree-change-0")).toEqual(success);
    await answer({ worktree: constraints(), down: true });
    expect(state()).toBe(label("stale"));
    expect(app.texts("id:arch-worktree-change-0").join(" ")).toBe(translate("en", "architecture.worktree.change.resolved"));
    expect(color("id:arch-worktree-state")).not.toEqual(success);
    expect(color("id:arch-worktree-change-0")).not.toEqual(success);
  });

  test("a return to a worktree waits for its new answer, and a refresh keeps the map", async () => {
    const { app, set, state } = await openLive({ worktree: constraints({ findings: [finding("introduced")] }) });
    set({ worktree: constraints(), delay: 3_000 });
    await app.press("id:arch-live-refresh");
    expect(state()).toBe(label("violated"));
    await app.press("id:arch-live-other");
    await app.press("id:arch-live-other");
    expect(app.shows("id:arch-worktree")).toBe(false);
    await app.clock!.runFor(4_000);
    expect(state()).toBe(label("verified"));
  });

  test("another repository never shows the docs run or the merge command of the last one", async () => {
    const run = "11111111-1111-4111-8111-111111111111";
    const app = await open("../../test-entries/Batch3CEntry.tsx", {
      width: 1440,
      height: 1100,
      clock: {},
      network: {
        "http://127.0.0.1:43123/api/v1/repositories/*/architecture/docs-status": (request) => {
          const repository = /repositories\/([^/]+)\//u.exec(request.url)![1]!;
          return {
            body: {
              protocol: 2, kind: "architecture_docs_status", repository_id: repository, head_sha: HEAD, delivery: "pull_request", adopted: true, model_valid: true, unapplied_adrs: 0, recommended_action: "up_to_date",
              active_run_id: repository === "repo_other" ? null : run,
            },
          };
        },
        "http://127.0.0.1:43123/api/v1/architecture/docs-runs/*": () => ({
          body: {
            protocol: 2, kind: "architecture_docs_run_view", run_id: run, repository_id: "repo_0123456789abcdef", action: "refresh_docs", mode: "agent",
            state: "completed", delivery: "local_branch", pr_url: null, branch: "archctx/docs-steward-11111111", commit_sha: HEAD, summary: "",
          },
        }),
      },
    });
    await app.press("id:switch-arch-live");
    await app.waitFor("id:arch-docs-run-merge");
    await app.press("id:arch-live-other");
    await app.waitFor("id:arch-docs-action-button");
    expect(app.shows("id:arch-docs-run-merge")).toBe(false);
    expect(app.texts("id:arch-docs-action-hint").join(" ")).toBe(translate("en", "architecture.docsAction.hint.agent.pull_request"));
  });

  test("a docs run that the server lost releases the button", async () => {
    const run = "11111111-1111-4111-8111-111111111111";
    let lost = false;
    const app = await open("../../test-entries/Batch3CEntry.tsx", {
      width: 1440,
      height: 1100,
      clock: {},
      network: {
        "http://127.0.0.1:43123/api/v1/repositories/*/architecture/docs-status": () => ({
          body: {
            protocol: 2, kind: "architecture_docs_status", repository_id: "repo_0123456789abcdef", head_sha: HEAD, delivery: "pull_request", adopted: true, model_valid: true, unapplied_adrs: 0, recommended_action: "up_to_date", active_run_id: run,
          },
        }),
        "http://127.0.0.1:43123/api/v1/architecture/docs-runs/*": () => lost
          ? { status: 404, body: { protocol: 1, kind: "error", error: { code: "run_not_found", message: "run not found" } } }
          : {
            body: {
              protocol: 2, kind: "architecture_docs_run_view", run_id: run, repository_id: "repo_0123456789abcdef", action: "refresh_docs", mode: "agent",
              state: "running", delivery: "none", pr_url: null, branch: null, commit_sha: null, summary: "",
            },
          },
      },
    });
    await app.press("id:switch-arch-live");
    await app.waitFor("id:arch-docs-action-button");
    await app.clock!.runFor(1_600);
    expect(app.shows("id:arch-docs-run-result")).toBe(false);
    lost = true;
    await app.clock!.runFor(120_000);
    await app.waitFor("id:arch-docs-run-result");
    expect(app.shows("id:arch-docs-action-error")).toBe(true);
  });

  test("a commit check that did not run never counts as zero violations", async () => {
    const { app, text } = await openLive({ worktree: constraints(), directionMissing: true });
    const name = translate("en", "architecture.layer.violations");
    expect(app.texts("id:arch-layer-violations").join(" ")).toBe(name);
    await app.press(`id:arch-canvas-node-${CAPABILITY}`);
    expect(text()).toContain(translate("en", "architecture.inspector.noneMeasured"));
  });

  test("the intent badge has a color only for an evaluated intent", async () => {
    const worktree = constraints();
    const { app, answer, text } = await openLive({ worktree, drift: drift("evaluated", "green", "1") });
    const intent = "id:arch-steward-intent";
    const color = () => app.viewStyle(intent)!.backgroundColor ?? null;
    const shows = (state: "green" | "yellow" | "red" | "unconfigured" | "unavailable" | "readFailed") =>
      expect(app.texts(intent).join(" ")).toBe(translate("en", `architecture.steward.intent.${state}`));
    await app.waitFor(intent);
    shows("green");
    expect(color()).toEqual(app.viewStyle("id:arch-worktree-state")!.backgroundColor);
    await answer({ worktree, drift: drift("evaluated", "yellow", "2") });
    shows("yellow");
    expect(color()).not.toBeNull();
    await answer({ worktree, drift: drift("evaluated", "red", "3") });
    shows("red");
    expect(color()).not.toBeNull();

    // archctx sends a light with each state; only an evaluated one is a result.
    await answer({ worktree, drift: drift("unconfigured", "yellow", "4") });
    shows("unconfigured");
    expect(color()).toBeNull();
    expect(text()).toContain(translate("en", "architecture.steward.intent.configure"));
    await answer({ worktree, drift: drift("unavailable", "red", "5") });
    shows("unavailable");
    expect(color()).toBeNull();
    await answer({ worktree });
    shows("readFailed");
    expect(color()).toBeNull();
  });

  test("a new violation stays visible beside an intent that is not configured", async () => {
    const { app, state } = await openLive({
      worktree: constraints({ findings: [finding("introduced")] }), drift: drift("unconfigured", "yellow", "1"),
    });
    await app.waitFor("id:arch-steward-intent");
    expect(app.texts("id:arch-steward-intent").join(" ")).toBe(translate("en", "architecture.steward.intent.unconfigured"));
    expect(state()).toBe(label("violated"));
    expect(app.texts(`id:arch-canvas-node-${CAPABILITY}`).join(" ")).toContain("+1");
    expect(app.texts("id:arch-worktree-finding-0").join(" ")).toContain(translate("en", "architecture.worktree.change.introduced"));
  });

  test("an unchanged map draws nothing again", async () => {
    const answered = { worktree: constraints({ findings: [finding("introduced")] }), drift: drift("unconfigured", "yellow", "1") };
    const { app, answer } = await openLive(answered);
    await app.press("id:arch-base-layers");
    await answer(answered);
    const reads = () => app.requests().filter((request) => request.url.endsWith("/architecture/map")).length;
    const [before, readBefore] = [app.workCounts(), reads()];
    await answer(answered);
    await answer(answered);
    expect(reads()).toBeGreaterThan(readBefore + 1);
    expect(app.workCounts()).toEqual(before);
  });

  test("a new commit of the same model keeps the selection and the zoom", async () => {
    const { app, answer, text } = await openLive({ worktree: constraints() });
    await app.press("id:arch-canvas-out");
    const node = `id:arch-canvas-node-${CAPABILITY}`;
    await app.press(node);
    const before = app.layout(node);
    await answer({ worktree: constraints(), commit: NEXT_HEAD });
    expect(text()).toContain(NEXT_HEAD.slice(0, 7));
    expect(app.shows("id:arch-module-details")).toBe(true);
    expect(app.layout(node)).toEqual(before);
  });

  test("a late answer never replaces a newer one or the next worktree", async () => {
    const { app, set, state } = await openLive({ worktree: constraints() });
    set({ worktree: constraints({ findings: [finding("introduced")] }), delay: 3_000 });
    await app.press("id:arch-live-refresh");
    set({ worktree: constraints() });
    await app.press("id:arch-live-refresh");
    // After the late answer, before the page's next read, which would hide a wrong replacement.
    await app.clock!.runFor(4_000);
    expect(state()).toBe(label("verified"));

    set({ worktree: constraints({ findings: [finding("introduced")] }) });
    await app.clock!.runFor(5_100);
    expect(state()).toBe(label("violated"));
    set({ worktree: constraints(), delay: 3_000 });
    await app.press("id:arch-live-other");
    expect(app.shows("id:arch-worktree")).toBe(false);
    await app.clock!.runFor(4_000);
    expect(state()).toBe(label("verified"));
    expect(app.shows("id:arch-worktree-finding-0")).toBe(false);
  });
});
