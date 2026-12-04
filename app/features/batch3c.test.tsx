import { describe, expect, open, test } from "nsh/test";
import type { BoardAttentionV1 } from "../contracts/src/core/board/attention";
import type { BoardV1 } from "../contracts/src/core/board/board";
import type { BoardSeatsV1 } from "../contracts/src/core/board/parents";
import type { ArchitectureMapV1 } from "../contracts/src/core/operator/architecture-map";
import type { ArchitectureSelect } from "./architecture/ArchitectureMap";
import { historyShape } from "./architecture/ArchitectureHistory";
import { hitTestScene, type SceneBoxVisual } from "./architecture/ArchitectureSceneCanvas";
import { reviewPromptCommand } from "./architecture/architecture-api";
import { layoutLayers } from "./architecture/architecture-layers-layout";
import { layoutArchitectureMap } from "./architecture/architecture-map-layout";
import { layoutModules } from "./architecture/architecture-modules-layout";
import { routePath, sceneSvg } from "./architecture/architecture-scene";
import { officeCard, officeCardRank, officeLit, officeRoom } from "./board/office-model";
import { composeMiniRoom, composeRoom, type SceneMiniRoom, type SceneRoom } from "./board/office-scene";
import { sceneAgent } from "./board/office-sprites";
import { directoryTree, docsLink } from "./docs/docs-api";

const REPO_ID = "repo_0123456789abcdef";
const COMMIT_A = "a".repeat(40);
const COMMIT_B = "b".repeat(40);

const MIN_MAP: ArchitectureMapV1 = {
  schema_version: "repo-harness.architecture-map.v7",
  repository_id: REPO_ID,
  commit: COMMIT_A,
  head_ref: "main",
  archctx_version: "0.9.0",
  collected_at: "2026-12-04T10:00:00.000Z",
  nodes: [
    {
      id: "capability.core.a",
      kind: "capability",
      name: "Alpha",
      status: "active",
      layer: "interface",
      parent: null,
      summary: "Alpha cap",
      domain: "core",
      namespace: null,
      mount: null,
    },
    {
      id: "capability.core.b",
      kind: "capability",
      name: "Beta",
      status: "active",
      layer: "domain",
      parent: null,
      summary: "Beta cap",
      domain: "core",
      namespace: null,
      mount: null,
    },
  ],
  relations: [
    {
      id: "rel.a.b",
      kind: "uses",
      source: "capability.core.a",
      target: "capability.core.b",
      intent: "calls beta",
      protocol: null,
    },
  ],
  flows: [],
  flow_evidence: [],
  sizes: { state: "ok", nodes: [{ id: "capability.core.a", files: 2, lines: 300 }] },
  dependencies: { state: "ok", edges: [{ source: "capability.core.a", target: "capability.core.b", imports: 3 }] },
  layer_order: { state: "ok", layers: ["interface", "domain"] },
  layers: {
    changes: { state: "unavailable", reason: "history_starts_today" },
    violations: {
      debt: { state: "ok", items: [] },
      flows: { state: "ok", selectors: 0, proven: 0, unproven: 0, used_unproven: 0, evidence: [], unprovable: [] },
      anchors: { state: "ok", citations: 0, nodes: [] },
      dependencies: { state: "ok", edges: [] },
      layer_direction: { state: "ok", imports: 3, edges: [] },
    },
    pull_requests: { state: "ok", observed_at: "2026-12-04T10:00:00.000Z", pull_requests: [] },
    tests: { state: "unavailable", reason: "no_daily_run" },
    decisions: { state: "ok", items: [] },
  },
};

describe("Batch 3C pure helpers", () => {
  test("docsLink resolves relative markdown paths inside repo and directoryTree builds sorted tree", () => {
    const resolved = docsLink("../README.md#top", "docs/architecture/overview.md");
    expect(resolved.kind).toBe("doc");
    if (resolved.kind === "doc") {
      expect(resolved.path).toBe("docs/README.md");
    }

    const external = docsLink("https://example.com", "docs/README.md");
    expect(external.kind).toBe("external");

    const tree = directoryTree({
      protocol: 1,
      kind: "operator_docs_tree",
      repository_id: REPO_ID,
      ref: "refs/heads/main",
      commit: COMMIT_A,
      collected_at: "2026-12-04T10:00:00.000Z",
      files: [
        { path: "docs/b.md", size: 10, sha256: "a".repeat(64) },
        { path: "docs/sub/a.md", size: 30, sha256: "c".repeat(64) },
      ],
    });
    expect([...tree.directories.keys()]).toEqual(["sub"]);
    expect(tree.files).toEqual(["docs/b.md"]);
    expect(tree.directories.get("sub")!.files).toEqual(["docs/sub/a.md"]);
  });

  test("office-model and office-scene compose deterministic pixel room scenes", () => {
    const seatsDoc: BoardSeatsV1 = {
      protocol: 1,
      kind: "repo-harness.board-seats",
      observed_at: "2026-12-04T10:00:00.000Z",
      repository_id: REPO_ID,
      seats: [
        {
          address: "w1",
          name: "worker-1",
          agent: "claude-code",
          state: "live",
          status: "working",
          status_kind: "working",
          status_msg: null,
          status_ms: 1733300000000,
          turn: 1,
          where: "space / tab 1",
          branch: "feat/test",
          seat_status: "observed",
          seat: "worker",
          issue: null,
          pr: null,
          parent: "500",
        },
      ],
    };
    const board = {
      protocol: 16,
      kind: "repo-harness.board",
      observed_at: "2026-12-04T10:00:00.000Z",
      repository: "aimpact-inc/repo-harness",
      default_branch: "main",
      acceptance_merge: "on",
      parent: {
        number: 500,
        title: "Test",
        url: "https://github.com/aimpact-inc/repo-harness/issues/500",
        state: "open",
        labels: [],
        milestone: null,
      },
      plan: { status: "absent", truncated: false },
      merge_hold: { status: "none" },
      items: [],
      pull_requests: [],
      path_owners: { status: "observed", owners: [] },
      execution: { status: "observed", terminals: [] },
      seat_liveness: { status: "observed", probes: [] },
      daily_run: { status: "missing" },
      tooling: { hc: { status: "unavailable", reason: "hc_missing" }, herdr_app: { status: "not_pinned" } },
    } as unknown as BoardV1;
    const attention: BoardAttentionV1 = {
      protocol: 2,
      kind: "repo-harness.board-attention",
      parent: 500,
      observed_at: "2026-12-04T10:00:00.000Z",
      findings: [],
      unevaluated: [],
    };

    const room = officeRoom(seatsDoc, { board, attention });
    expect(officeLit(room)).toBe(true);
    const card = officeCard({
      kind: "ready",
      parents: {
        kind: "ready",
        list: {
          protocol: 5,
          kind: "repo-harness.board-parents",
          observed_at: "2026-12-04T10:00:00.000Z",
          repository: "aimpact-inc/repo-harness",
          parents: [
            {
              number: 500,
              title: "Test",
              url: "https://github.com/aimpact-inc/repo-harness/issues/500",
              updated_at: "2026-12-04T10:00:00.000Z",
              sub_issues: { total: 1, completed: 0 },
            },
          ],
        },
      },
      seats: seatsDoc,
      board: { state: "ok", board },
    });
    expect(officeCardRank(card)).toBe(2);

    const claude = sceneAgent("claude-code");
    const sceneRoom: SceneRoom = {
      name: "repo-harness",
      parent: 500,
      lit: true,
      orchestrator: claude,
      advisor: claude,
      plan: null,
      desks: [
        {
          key: "w1",
          agent: claude,
          state: "coding",
          number: "501",
          label: "coding",
        },
      ],
      limit: 5,
      queue: [],
      tray: 0,
      mergeWait: null,
      mines: new Map(),
      text: {
        noParent: "—",
        orchestrator: "Orch",
        advisor: "Adv",
        tray: "Tray",
        queue: "Queue",
        seat: (i) => `S${i}`,
        free: "Free",
        roped: "Roped",
        mine: (r) => r,
        say: (c) => c,
      },
    };
    const composed = composeRoom(sceneRoom, { frame: 0, night: false, advisorBusy: false, effect: null });
    expect(composed.width).toBeGreaterThan(0);
    expect(composed.paths.length).toBeGreaterThan(0);
    expect(composed.hits.length).toBeGreaterThan(0);

    const miniRoom: SceneMiniRoom = {
      orchestrator: claude,
      advisor: claude,
      plan: true,
      needsYou: false,
      desks: [{ agent: claude, state: "coding" }],
      limit: 5,
      queue: 0,
      idle: false,
    };
    const mini = composeMiniRoom(miniRoom, { frame: 0, night: false });
    expect(mini.length).toBeGreaterThan(0);
  });

  test("architecture layout, sceneSvg, hitTestScene, historyShape, and reviewPromptCommand work end-to-end", () => {
    const modLayout = layoutModules(MIN_MAP);
    expect(modLayout.capabilities.length).toBe(2);
    expect(modLayout.scene.boxes.length).toBeGreaterThanOrEqual(2);

    const layerLayout = layoutLayers(MIN_MAP, ["interface", "domain"]);
    expect(layerLayout.bands.length).toBe(2);

    const mapLayout = layoutArchitectureMap({
      nodes: [{ id: "capability.core.a", kind: "capability", name: "Alpha", parent: null }],
      relations: [],
    });
    const svg = sceneSvg(mapLayout.scene, (box) => [box.id]);
    expect(svg).toContain("<svg");
    expect(svg).toContain("capability.core.a");

    const d = routePath([
      [0, 0],
      [20, 0],
      [20, 20],
    ]);
    expect(d).toContain("M0 0");

    const visuals = new Map<string, SceneBoxVisual>(
      modLayout.scene.boxes.map((b) => [
        b.id,
        {
          role: "module",
          selection: b.id.startsWith("capability.") ? b.id : null,
          title: b.id,
        },
      ]),
    );
    const firstBox = modLayout.scene.boxes.find((b) => b.id === "capability.core.a")!;
    const hit = hitTestScene(
      modLayout.scene,
      visuals,
      () => null,
      firstBox.x + 10,
      firstBox.y + 10,
    );
    expect(hit).toBe("capability.core.a");

    const shape = historyShape([], {
      rev: COMMIT_B,
      date: "2026-12-04T10:00:00Z",
      subject: "init",
      nodes: [{ id: "capability.core.a", name: "Alpha", domain: "core" }],
      edges: [],
      delta: {
        baseRev: COMMIT_A,
        added: [{ id: "capability.core.a", kind: "capability", capability: null }],
        removed: [],
        renamed: [],
        edgesChanged: { added: [], removed: [] },
      },
    });
    expect(shape.nodes.get("capability.core.a")).toBe("added");

    expect(
      reviewPromptCommand({
        capability_id: "capability.core.a",
        shard: { index: 2, count: 3, bytes: 500 },
        mode: "diff",
        base: COMMIT_A,
        head: COMMIT_B,
      }),
    ).toContain("--shard 2 --base");

    const action: ArchitectureSelect = { view: "modules", scope: "", id: "capability.core.a" };
    expect(action.id).toBe("capability.core.a");
  });
});

describe("Batch 3C headless native views", () => {
  test("DocsPage renders tree, markdown preview, source viewer, and refusal state", async () => {
    const app = await open("../test-entries/Batch3CEntry.tsx", { width: 1440, height: 900 });
    expect(app.shows("id:docs-page")).toBe(true);
    expect(app.shows("id:docs-markdown-body")).toBe(true);
    expect(app.texts().join(" ")).toContain("Architecture Guide");

    await app.press("id:switch-docs-source");
    expect(app.shows("id:docs-source")).toBe(true);
    expect(app.texts().join(" ")).toContain("version");

    await app.press("id:switch-docs-refusal");
    expect(app.shows("id:docs-refusal")).toBe(true);
  });

  test("BoardOfficeOverview and BoardOfficeRoom render scenes, boss confirmation, and advisor dialog", async () => {
    const app = await open("../test-entries/Batch3CEntry.tsx", { width: 1440, height: 900 });
    await app.press("id:switch-office-overview");
    expect(app.shows("id:board-office-overview")).toBe(true);
    expect(app.shows(`id:office-card-${REPO_ID}`)).toBe(true);

    await app.press("id:switch-office-room");
    expect(app.shows("id:board-office-room")).toBe(true);
    expect(app.shows("id:office-boss-rage")).toBe(true);

    await app.press("id:office-boss-rage");
    expect(app.shows("id:boss-confirm-rage")).toBe(true);
    await app.press("id:boss-confirm-send");
    expect(app.shows("id:boss-confirm-rage")).toBe(false);

    await app.press("id:office-hit-advisor");
    await app.press("id:office-advisor-chat");
    expect(app.shows("id:advisor-dialog")).toBe(true);
    expect(app.texts().join(" ")).toContain("Ready for review.");
  });

  test("ArchitectureWorkspace navigates all 7 tabs and ModulePage details", async () => {
    const app = await open("../test-entries/Batch3CEntry.tsx", { width: 1440, height: 900 });
    await app.press("id:switch-arch");
    expect(app.shows("id:architecture-workspace")).toBe(true);
    expect(app.shows("id:arch-view-modules")).toBe(true);

    await app.press("id:arch-tab-layers");
    expect(app.shows("id:arch-view-layers")).toBe(true);

    await app.press("id:arch-tab-sequence");
    expect(app.shows("id:arch-view-sequence")).toBe(true);

    await app.press("id:arch-tab-topology");
    expect(app.shows("id:arch-view-topology")).toBe(true);

    await app.press("id:arch-tab-history");
    expect(app.shows("id:arch-history")).toBe(true);

    await app.press("id:arch-tab-refactor");
    expect(app.shows("id:arch-refactor-view")).toBe(true);

    await app.press("id:arch-tab-modules");
    expect(app.shows("id:arch-module-list")).toBe(true);
    await app.press("id:arch-open-module-capability.core.operator");
    expect(app.shows("id:arch-module-page")).toBe(true);
    expect(app.shows("id:module-graph")).toBe(true);
    expect(app.shows("id:arch-review-prompt")).toBe(true);

    await app.press("id:arch-back-modules");
    expect(app.shows("id:arch-view-tabs")).toBe(true);
  });

  test("Docs, BoardOfficeRoom, and ArchitectureWorkspace render in dark colorScheme", async () => {
    const app = await open("../test-entries/Batch3CEntry.tsx", {
      width: 1440,
      height: 900,
      colorScheme: "dark",
    });
    expect(app.shows("id:docs-page")).toBe(true);
    expect(app.shows("id:docs-markdown-body")).toBe(true);

    await app.press("id:switch-office-room");
    expect(app.shows("id:board-office-room")).toBe(true);

    await app.press("id:switch-arch");
    expect(app.shows("id:architecture-workspace")).toBe(true);
    expect(app.shows("id:arch-view-modules")).toBe(true);

    await app.press("id:arch-tab-layers");
    expect(app.shows("id:arch-view-layers")).toBe(true);
  });
});
