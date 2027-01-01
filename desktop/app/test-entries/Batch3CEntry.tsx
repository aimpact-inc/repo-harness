import "../theme/fonts";
import { mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "../ui";
import type { BoardAttentionV1 } from "@rh/core/board/attention";
import { BOARD_PROTOCOL, type BoardV1 } from "@rh/core/board/board-contract";
import type { BoardParentsV1, BoardSeatsV1 } from "@rh/core/board/board-snapshot/parents";
import type { ArchitectureRefactorDecisionsV1 } from "@rh/core/operator/architecture";
import type { ArchitectureMapV1 } from "@rh/core/operator/architecture-map";
import type { ModuleDetailV1, ModuleIndexV1 } from "@rh/core/architecture/module-view";
import { docsLines, type DocsFileV2, type DocsTreeV1 } from "@rh/core/operator/docs";
import { ArchitectureWorkspace } from "../features/architecture/ArchitectureWorkspace";
import type { Timeline } from "../features/architecture/ArchitectureHistory";
import {
  repositoryArchitecturePath,
  type ArchitectureConditionalReader,
  type ArchitectureMapReader,
} from "../features/architecture/architecture-api";
import { OfficeOverviewLive, OfficeRoomLive } from "../features/board/OfficeLive";
import type { OfficeRepositoryView } from "../features/board/office-model";
import type { OfficeSetupReads } from "../features/board/OfficeSetupChecklist";
import type { EntryPlan } from "../features/architecture/architecture-plan";
import type { DirectionReader } from "../features/direction/direction-api";
import { ProjectPmScope } from "../features/direction/PmChatScope";
import { DirectionView, type DirectionPage } from "../features/direction/DirectionView";
import { BOARD_TEXT } from "../features/direction/direction-board.fixture";
import { DocsPage } from "../features/docs/DocsPage";
import { toggleOperatorLocale } from "../i18n";

const REPO_ID = "repo_0123456789abcdef";
const COMMIT_A = "a".repeat(40);
const COMMIT_B = "b".repeat(40);

const SAMPLE_TREE: DocsTreeV1 = {
  protocol: 1,
  kind: "operator_docs_tree",
  repository_id: REPO_ID,
  ref: "refs/heads/main",
  commit: COMMIT_A,
  collected_at: "2026-12-04T10:00:00.000Z",
  files: [
    { path: "README.md", size: 120, sha256: "1".repeat(64) },
    { path: "docs/README.md", size: 256, sha256: "2".repeat(64) },
    { path: "src/index.ts", size: 64, sha256: "3".repeat(64) },
  ],
};

const MD_TEXT = "# Architecture Guide\n\nNative documentation reader.";
const SAMPLE_MD_FILE: DocsFileV2 = {
  protocol: 2,
  kind: "operator_docs_file",
  adr: null,
  repository_id: REPO_ID,
  ref: "refs/heads/main",
  commit: COMMIT_A,
  committed_at: "2026-12-04T10:00:00.000Z",
  path: "docs/README.md",
  size: MD_TEXT.length,
  sha256: "2".repeat(64),
  text: MD_TEXT,
  lines: docsLines(MD_TEXT),
  worktree_differs: false,
};

const SRC_TEXT = "export const version = 4;";
const SAMPLE_SRC_FILE: DocsFileV2 = {
  protocol: 2,
  kind: "operator_docs_file",
  adr: null,
  repository_id: REPO_ID,
  ref: "refs/heads/main",
  commit: COMMIT_A,
  committed_at: "2026-12-04T10:00:00.000Z",
  path: "src/index.ts",
  size: SRC_TEXT.length,
  sha256: "3".repeat(64),
  text: SRC_TEXT,
  lines: docsLines(SRC_TEXT),
  worktree_differs: false,
};

const SAMPLE_INTENT_TREE: DocsTreeV1 = {
  protocol: 1,
  kind: "operator_docs_tree",
  repository_id: REPO_ID,
  ref: "refs/heads/main",
  commit: COMMIT_B,
  collected_at: "2026-12-13T00:00:00.000Z",
  files: [
    { path: "docs/spec.md", size: 300, sha256: "4".repeat(64) },
    { path: "docs/adr/ADR-0006-seat-decoupling.md", size: 420, sha256: "5".repeat(64) },
    { path: "docs/architecture/archimap.html", size: 512, sha256: "6".repeat(64) },
    { path: "docs/CHANGELOG.md", size: 128, sha256: "7".repeat(64) },
  ],
};

const ADR_TEXT = [
  "---",
  "schemaVersion: archcontext.adr/v1",
  "title: Seat decoupling",
  "decidedAt: 2026-11-20",
  "appliesTo:",
  "  - capability.organization.board",
  "---",
  "",
  "# ADR-0006: Seat decoupling",
  "",
  "## Retired Options",
  "",
  "- **2026-12-11 (#4265) — Antigravity ACP provider:** Retired in favor of native agy.",
].join("\n");

const SAMPLE_ADR_FILE: DocsFileV2 = {
  protocol: 2,
  kind: "operator_docs_file",
  adr: { title: "Seat decoupling", decidedAt: "2026-11-20", appliesTo: ["capability.organization.board"] },
  repository_id: REPO_ID,
  ref: "refs/heads/main",
  commit: COMMIT_B,
  committed_at: "2026-12-13T00:00:00.000Z",
  path: "docs/adr/ADR-0006-seat-decoupling.md",
  size: ADR_TEXT.length,
  sha256: "5".repeat(64),
  text: ADR_TEXT,
  lines: docsLines(ADR_TEXT),
  worktree_differs: false,
};

const STALE_ARCHIMAP_TEXT =
  '<html><body><script type="application/json" id="archimap-meta">{"base":"a819074cb418eb23c9a2e9bcd13b4cc88f143fc2","generated":"2026-11-28"}</script></body></html>';
const SAMPLE_STALE_MAP_FILE: DocsFileV2 = {
  protocol: 2,
  kind: "operator_docs_file",
  adr: null,
  repository_id: REPO_ID,
  ref: "refs/heads/main",
  commit: COMMIT_B,
  committed_at: "2026-12-13T00:00:00.000Z",
  path: "docs/architecture/archimap.html",
  size: STALE_ARCHIMAP_TEXT.length,
  sha256: "6".repeat(64),
  text: STALE_ARCHIMAP_TEXT,
  lines: docsLines(STALE_ARCHIMAP_TEXT),
  worktree_differs: false,
};

const SAMPLE_BOARD: BoardV1 = {
  protocol: BOARD_PROTOCOL,
  kind: "repo-harness.board",
  observed_at: "2026-12-04T10:00:00.000Z",
  repository: "aimpact-inc/repo-harness",
  default_branch: "main",
  acceptance_merge: "on",
  parent: {
    number: 500,
    title: "Native NSH Console",
    url: "https://github.com/aimpact-inc/repo-harness/issues/500",
    state: "open",
    labels: ["batch"],
    milestone: null,
  },
  plan: { status: "absent", truncated: false },
  merge_hold: { status: "none" },
  items: [
    {
      number: 501,
      title: "Docs and Office 2D",
      url: "https://github.com/aimpact-inc/repo-harness/issues/501",
      state: "open",
      labels: ["tier:medium"],
      tier: "medium",
      milestone: null,
      blocked_by: [],
      claim: {
        status: "active",
        role: "worker",
        url: "https://github.com/aimpact-inc/repo-harness/issues/501#issuecomment-1",
        created_at: "2026-12-04T09:00:00.000Z",
        bundle: null,
        branch: "feat/batch-3c",
      },
      claim_status: { status_kind: "none" },
      writer_completion: null,
      open_questions: { status: "observed", questions: [] },
      pull_requests: [601],
      merge_hold: { status: "none" },
    },
  ],
  pull_requests: [
    {
      number: 601,
      url: "https://github.com/aimpact-inc/repo-harness/pull/601",
      state: "open",
      is_draft: false,
      base_ref: "main",
      base_sha: "0".repeat(40),
      head_ref: "feat/batch-3c",
      head_sha: "1".repeat(40),
      head_committed_at: "2026-12-04T09:50:00.000Z",
      merged_at: null,
      closes: [501],
      refs: [],
      files: ["app/features/docs/DocsPage.tsx"],
      cleared_hazard_paths: [],
      required_check: {
        status: "success",
        completed_at: "2026-12-04T09:55:00.000Z",
        contexts: [{ name: "Required / CI", status: "success" }],
      },
      acceptance: { status: "not_accepted" },
      review_fail: null,
      review_records: {
        status: "observed",
        gatekeeper: null,
        reviewer: null,
        head: { gatekeeper: false, reviewer: false },
      },
      open_questions: { status: "observed", questions: [] },
      merge_readiness: null,
      merge_readiness_observed_at: null,
      tier: "medium",
      dual_review: false,
      second_review: "not_required",
      gatekeeper_review: "none",
      writer_models: ["gpt-6.2-sol"],
      writer_family: "codex",
      merge_hold: { status: "none" },
    },
  ],
  path_owners: { status: "observed", owners: [] },
  execution: {
    status: "observed",
    terminals: [],
  },
  seat_liveness: { status: "observed", probes: [] },
  daily_run: {
    status: "observed",
    run_url: "https://github.com/aimpact-inc/repo-harness/actions/runs/2",
    conclusion: "success",
    created_at: "2026-12-04T06:00:00.000Z",
    open_repair_issues: [],
  },
  tooling: { hc: { status: "unavailable", reason: "hc_missing" }, herdr_app: { status: "not_pinned" } },
};

const SAMPLE_SEATS_DOC: BoardSeatsV1 = {
  protocol: 1,
  kind: "repo-harness.board-seats",
  observed_at: "2026-12-04T10:00:00.000Z",
  repository_id: REPO_ID,
  seats: [
    {
      address: "t-orch",
      name: "orchestrator",
      agent: "claude-code",
      state: "live",
      status: "idle",
      status_kind: "idle",
      status_msg: null,
      status_ms: 1733300000000,
      turn: 1,
      where: "space / tab 1",
      branch: null,
      seat_status: "observed",
      seat: "orchestrator",
      issue: null,
      pr: null,
      parent: "500",
    },
    {
      address: "t-w1",
      name: "worker-1",
      agent: "codex",
      state: "live",
      status: "working",
      status_kind: "working",
      status_msg: "Porting native UI",
      status_ms: 1733300000000,
      turn: 2,
      where: "space / tab 2",
      branch: "feat/batch-3c",
      seat_status: "observed",
      seat: "worker-opus-high",
      issue: 501,
      pr: 601,
      parent: "500",
    },
  ],
};

const SAMPLE_ATTENTION: BoardAttentionV1 = {
  protocol: 2,
  kind: "repo-harness.board-attention",
  parent: 500,
  observed_at: "2026-12-04T10:00:00.000Z",
  findings: [],
  unevaluated: [],
};

const SAMPLE_PARENTS_LIST: BoardParentsV1 = {
  protocol: 5 as const,
  kind: "repo-harness.board-parents" as const,
  observed_at: "2026-12-04T10:00:00.000Z",
  repository: "aimpact-inc/repo-harness",
  parents: [
    {
      number: 500,
      title: "Native NSH Console",
      url: "https://github.com/aimpact-inc/repo-harness/issues/500",
      updated_at: "2026-12-04T09:50:00.000Z",
      sub_issues: { total: 4, completed: 2 },
    },
  ],
};

const SAMPLE_OFFICE_VIEWS: ReadonlyMap<string, OfficeRepositoryView> = new Map([
  [
    REPO_ID,
    {
      kind: "ready",
      parents: { kind: "ready", list: SAMPLE_PARENTS_LIST },
      seats: SAMPLE_SEATS_DOC,
      boards: new Map([[SAMPLE_BOARD.parent.number, { state: "ok" as const, board: SAMPLE_BOARD }]]),
    },
  ],
]);

const SAMPLE_SETUP: OfficeSetupReads = {
  repositories: [],
  repositoriesError: null,
  devActivity: null,
  devActivityError: null,
  botAccess: null,
  botAccessReason: null,
};

const SAMPLE_MAP: ArchitectureMapV1 = {
  schema_version: "repo-harness.architecture-map.v8",
  repository_id: REPO_ID,
  commit: COMMIT_A,
  head_ref: "main",
  archctx_version: "0.9.0",
  collected_at: "2026-12-04T10:00:00.000Z",
  nodes: [
    {
      id: "capability.core.operator",
      kind: "capability",
      name: "Operator Console",
      status: "active",
      layer: "interface",
      parent: null,
      summary: "HTTP operator routes and snapshots",
      domain: "operator",
      namespace: null,
      mount: null,
    },
    {
      id: "capability.core.board",
      kind: "capability",
      name: "Board Engine",
      status: "active",
      layer: "domain",
      parent: null,
      summary: "Batch coordination and dispatch",
      domain: "coordination",
      namespace: null,
      mount: null,
    },
    {
      id: "process.daemon",
      kind: "process",
      name: "rh-operator",
      status: "active",
      layer: "interface",
      parent: null,
      summary: "Local operator daemon",
      domain: null,
      namespace: null,
      mount: null,
    },
    {
      id: "namespace.store",
      kind: "namespace",
      name: "State Store",
      status: "active",
      layer: "domain",
      parent: null,
      summary: "Persistent board store",
      domain: null,
      namespace: { type: "host" },
      mount: null,
    },
  ],
  relations: [
    {
      id: "rel.op.board",
      kind: "uses",
      source: "capability.core.operator",
      target: "capability.core.board",
      intent: "Reads board snapshot",
      protocol: "in-process",
    },
    {
      id: "rel.op.proc",
      kind: "deployed-on",
      source: "capability.core.operator",
      target: "process.daemon",
      intent: "Hosted inside daemon",
      protocol: null,
    },
    {
      id: "rel.board.proc",
      kind: "deployed-on",
      source: "capability.core.board",
      target: "process.daemon",
      intent: "Hosted inside daemon",
      protocol: null,
    },
    {
      id: "rel.board.ns",
      kind: "writes",
      source: "capability.core.board",
      target: "namespace.store",
      intent: "Writes claims",
      protocol: null,
    },
  ],
  flows: [
    {
      id: "flow.dispatch",
      capability: "capability.core.operator",
      name: "Dispatch Issue",
      applicability: "required",
      participants: [
        { id: "p1", node: "capability.core.operator" },
        { id: "p2", node: "capability.core.board" },
      ],
      steps: [
        {
          id: "s1",
          from: "p1",
          to: "p2",
          label: "dispatch work",
          evidence: { entrypoint: "ep1", source_symbol: "handleDispatch", sink: "sk1" },
        },
      ],
      outcomes: [],
    },
  ],
  flow_evidence: [],
  sizes: {
    state: "ok",
    nodes: [
      { id: "capability.core.operator", files: 4, lines: 1200 },
      { id: "capability.core.board", files: 6, lines: 2400 },
    ],
  },
  dependencies: {
    state: "ok",
    edges: [{ source: "capability.core.operator", target: "capability.core.board", imports: 7 }],
  },
  layer_order: { state: "ok", layers: ["interface", "domain"] },
  layers: {
    changes: { state: "unavailable", reason: "history_starts_today" },
    violations: {
      debt: { state: "ok", items: [] },
      flows: { state: "ok", selectors: 1, proven: 1, unproven: 0, used_unproven: 0, evidence: [], unprovable: [] },
      anchors: { state: "ok", citations: 1, nodes: [] },
      dependencies: { state: "ok", edges: [] },
      layer_direction: { state: "ok", imports: 7, edges: [] },
    },
    worktree_constraints: {
      measurement: { state: "unavailable", reason: "constraints_pending" },
      baseline: null,
      findings: [],
      other_violations: 0,
    },
    pull_requests: { state: "ok", observed_at: "2026-12-04T10:00:00.000Z",
      pull_requests: [{
        number: 601,
        title: "Queue notices",
        url: "https://github.com/aimpact-inc/repo-harness/pull/601",
        head_sha: COMMIT_B,
        impact: {
          state: "ok",
          paths: [],
          unowned_paths: [],
          nodes: [{ id: "capability.core.board", files: 2 }, { id: "namespace.store", files: 1 }],
          dependents: [],
          dependency_coverage: "complete",
          flow_steps: { status: "known", reason_codes: [], items: [] },
          truncated: { paths: false, nodes: false, relations: false, flow_steps: false, dependents: false, model: false },
        },
      }],
    },
    tests: { state: "unavailable", reason: "no_daily_run" },
    decisions: { state: "ok", items: [] },
  },
};

const SAMPLE_INDEX: ModuleIndexV1 = {
  schema_version: "repo-harness.architecture-modules.v1",
  commit: COMMIT_A,
  modules: [
    {
      id: "capability.core.operator",
      domain: "operator",
      name: "Operator Console",
      status: "active",
      components: 2,
      state: { model_valid: "valid", generated_summary: "fresh", section3: "present" },
    },
    {
      id: "capability.runtime-harness.global-runtime-reconciliation",
      domain: "runtime-harness",
      name: "Global Runtime Reconciliation",
      status: "active",
      components: 13,
      state: { model_valid: "valid", generated_summary: "unknown", section3: "present" },
    },
    {
      id: "capability.runtime-harness.herdr-notify-relay",
      domain: "runtime-harness",
      name: "Herdr Notify Relay and Events",
      status: "deprecated",
      components: 4,
      state: { model_valid: "invalid", generated_summary: "stale", section3: "pending" },
    },
  ],
};

const SAMPLE_DETAIL: ModuleDetailV1 = {
  schema_version: "repo-harness.architecture-module.v1",
  commit: COMMIT_A,
  module: {
    id: "capability.core.operator",
    name: "Operator Console",
    status: "active",
    summary: "HTTP operator routes and snapshots",
    responsibilities: ["Serve typed operator API responses"],
    notes: [],
    source: { include: ["src/operator/**"], exclude: [] },
    verification: ["bun test tests/operator/*.test.ts"],
    entrypoints: [],
    components: [],
  },
  graph: {
    center: "capability.core.operator",
    nodes: [
      { id: "capability.core.operator", kind: "capability", name: "Operator Console", role: "center" },
      { id: "capability.core.board", kind: "capability", name: "Board Engine", role: "callee" },
    ],
    edges: [
      {
        source: "capability.core.operator",
        target: "capability.core.board",
        intent: "Reads board",
        relation_kind: "uses",
        direction: "directed",
      },
    ],
  },
  flows: [],
  section3: "Section 3 specification body.",
  linked_docs: [{ path: "docs/README.md", kind: "contract", status: "accepted" }],
  state: { model_valid: "valid", generated_summary: "fresh", section3: "present" },
};

const SAMPLE_REFACTOR: ArchitectureRefactorDecisionsV1 = {
  schema_version: "repo-harness.architecture-refactor.v1",
  adopted: true,
  counts: { accepted: 1, acknowledged: 0, deferred: 0, resolved: 0, rejected: 0, waived: 0 },
  decisions: [
    {
      recommendation_id: "recommendation.0123456789abcdef",
      category: "refactor_proposal",
      kind: "god-file",
      subject: "Split large operator router",
      affected_node_ids: ["capability.core.operator"],
      status: "accepted",
      metrics: { lines: 900 },
      reason: "Keep route modules bounded",
      decided_at: "2026-12-04T09:00:00.000Z",
      head_sha: COMMIT_A,
      cli_verify_command: "rh arch refactor verify recommendation.0123456789abcdef",
    },
  ],
};

const SAMPLE_TIMELINE: Timeline = {
  head: COMMIT_B,
  total: 1,
  start: 0,
  milestones: [
    {
      rev: COMMIT_B,
      date: "2026-12-04T10:00:00Z",
      subject: "feat: add operator console",
      nodes: [
        { id: "capability.core.operator", name: "Operator Console", domain: "operator" },
      ],
      edges: [],
      delta: {
        baseRev: COMMIT_A,
        added: [{ id: "capability.core.operator", kind: "capability", capability: null }],
        removed: [],
        renamed: [],
        edgesChanged: { added: [], removed: [] },
      },
    },
  ],
};

type Tab =
  | "docs"
  | "docs-source"
  | "docs-refusal"
  | "docs-intent"
  | "docs-stale"
  | "office-overview"
  | "office-room"
  | "whiteboard"
  | "arch"
  | "arch-read"
  | "arch-pending"
  | "arch-live";

const UNADOPTED_REFACTOR: ArchitectureRefactorDecisionsV1 = {
  schema_version: "repo-harness.architecture-refactor.v1",
  adopted: false,
  counts: { accepted: 0, acknowledged: 0, deferred: 0, resolved: 0, rejected: 0, waived: 0 },
  decisions: [],
};

// Answers the workspace's refactor read after the first frame, as the server does.
const readRefactorLater: ArchitectureConditionalReader = (_origin, path) =>
  new Promise((resolve) =>
    setTimeout(() => resolve(path.endsWith("/refactor") ? { body: UNADOPTED_REFACTOR, etag: null } : null), 20),
  );

// The collector has no map yet, while the module index and the module detail read from the model.
const readMapPending: ArchitectureMapReader = async () => ({
  state: "unavailable",
  reason: "architecture_map_pending",
});
const readModelLater: ArchitectureConditionalReader = (_origin, path) => {
  const root = repositoryArchitecturePath(REPO_ID);
  const body =
    path === root ? SAMPLE_INDEX : path === `${root}/${SAMPLE_DETAIL.module.id}` ? SAMPLE_DETAIL : null;
  return new Promise((resolve) => setTimeout(() => resolve(body === null ? null : { body, etag: null }), 20));
};

const readDirection: DirectionReader = async (_origin, repositoryId) => ({
  state: "ok",
  value: {
    protocol: 1,
    kind: "operator_direction",
    repository_id: repositoryId,
    collected_at: "2026-12-30T01:00:00.000Z",
    issue: {
      number: 41,
      title: "Project direction",
      url: "https://github.com/owner/repo/issues/41",
      updated_at: "2026-12-30T00:00:00Z",
      body: BOARD_TEXT,
    },
  },
});

function Batch3CTestRoot() {
  const tab = signal<Tab>("docs");
  const docsPath = signal<string | null>("docs/README.md");
  const moduleId = signal<string | null>(null);
  const entry = signal<string | null>(null);
  const directionPage=signal<DirectionPage>("board");
  const plan = signal<EntryPlan | null>(null);
  const openedDoc = signal<string | null>(null);
  const pendingModuleId = signal<string | null>(null);
  const conversationOpened = signal(false);
  const liveRepository = signal(REPO_ID);
  const liveGeneration = signal(0);

  return (
    <View testID="batch3c-root" class="flex-1 bg-background p-4 gap-3">
      <View class="flex-row flex-wrap gap-2 border-b border-border pb-2">
        <Button testID="switch-docs" variant="outline" size="sm" onPress={() => tab.set("docs")}>Docs</Button>
        <Button
          testID="switch-docs-source"
          variant="outline"
          size="sm"
          onPress={() => tab.set("docs-source")}
        >
          Docs Source
        </Button>
        <Button
          testID="switch-docs-refusal"
          variant="outline"
          size="sm"
          onPress={() => tab.set("docs-refusal")}
        >
          Docs Refusal
        </Button>
        <Button
          testID="switch-docs-intent"
          variant="outline"
          size="sm"
          onPress={() => tab.set("docs-intent")}
        >
          Docs Intent
        </Button>
        <Button
          testID="switch-docs-stale"
          variant="outline"
          size="sm"
          onPress={() => tab.set("docs-stale")}
        >
          Docs Stale
        </Button>
        <Button
          testID="switch-office-overview"
          variant="outline"
          size="sm"
          onPress={() => tab.set("office-overview")}
        >
          Office Overview
        </Button>
        <Button
          testID="switch-office-room"
          variant="outline"
          size="sm"
          onPress={() => tab.set("office-room")}
        >
          Office Room
        </Button>
        <Button testID="switch-locale" size="sm" variant="outline" onPress={() => { toggleOperatorLocale(); }}>Language</Button>
        <Button testID="switch-whiteboard" variant="outline" size="sm" onPress={() => tab.set("whiteboard")}>Whiteboard</Button>
        <Button testID="switch-arch" variant="outline" size="sm" onPress={() => tab.set("arch")}>Architecture</Button>
        <Button testID="switch-arch-read" variant="outline" size="sm" onPress={() => tab.set("arch-read")}>Architecture read</Button>
        <Button testID="switch-arch-pending" variant="outline" size="sm" onPress={() => tab.set("arch-pending")}>
          Architecture pending
        </Button>
        <Button testID="switch-arch-live" variant="outline" size="sm" onPress={() => tab.set("arch-live")}>
          Architecture live
        </Button>
      </View>

      <If when={tab() === "docs"}>
        <DocsPage
          repositoryId={REPO_ID}
          path={docsPath()}
          origin="http://127.0.0.1:43123"
          refreshTick={0}
          initialTree={{ state: "ok", value: SAMPLE_TREE }}
          initialFile={{ state: "ok", value: SAMPLE_MD_FILE }}
          onOpen={(loc) => {
            docsPath.set(loc.item);
          }}
        />
      </If>

      <If when={tab() === "docs-source"}>
        <DocsPage
          repositoryId={REPO_ID}
          path="src/index.ts"
          origin="http://127.0.0.1:43123"
          refreshTick={0}
          initialTree={{ state: "ok", value: SAMPLE_TREE }}
          initialFile={{ state: "ok", value: SAMPLE_SRC_FILE }}
          onOpen={() => {}}
        />
      </If>

      <If when={tab() === "docs-refusal"}>
        <DocsPage
          repositoryId={REPO_ID}
          path={null}
          origin="http://127.0.0.1:43123"
          refreshTick={0}
          initialTree={{ state: "unavailable", reason: "docs_pending" }}
          onOpen={() => {}}
        />
      </If>

      <If when={tab() === "docs-intent"}>
        <DocsPage
          repositoryId={REPO_ID}
          path={null}
          origin="http://127.0.0.1:43123"
          refreshTick={0}
          initialTree={{ state: "ok", value: SAMPLE_INTENT_TREE }}
          initialFile={{ state: "ok", value: SAMPLE_ADR_FILE }}
          onOpen={() => {}}
        />
      </If>

      <If when={tab() === "docs-stale"}>
        <DocsPage
          repositoryId={REPO_ID}
          path="docs/architecture/archimap.html"
          origin="http://127.0.0.1:43123"
          refreshTick={0}
          initialTree={{ state: "ok", value: SAMPLE_INTENT_TREE }}
          initialFile={{ state: "ok", value: SAMPLE_STALE_MAP_FILE }}
          onOpen={() => {}}
        />
      </If>

      <If when={tab() === "office-overview"}>
        <OfficeOverviewLive
          repositories={[{ id: REPO_ID, label: "repo-harness" }]}
          origin="http://127.0.0.1:43123"
          refreshTick={0}
          bbs={null}
          setup={SAMPLE_SETUP}
          initialViews={SAMPLE_OFFICE_VIEWS}
          onOpen={() => {}}
        />
      </If>

      <If when={tab() === "office-room"}>
        <OfficeRoomLive
          repository="repo-harness"
          repositoryId={REPO_ID}
          repositories={[{ id: REPO_ID, label: "repo-harness" }]}
          parent={500}
          parents={SAMPLE_PARENTS_LIST}
          seats={SAMPLE_SEATS_DOC}
          active={{ board: SAMPLE_BOARD, attention: SAMPLE_ATTENTION }}
          reading={false}
          problem={null}
          bbs={null}
          origin="http://127.0.0.1:43123"
          refreshTick={0}
          setupRows={[]}
          showSetup={false}
          onOpen={() => {}}
          onOpenConversation={() => conversationOpened.set(true)}
          initialQuestions={[]}
        />
        <If when={conversationOpened()}>
          <Text testID="office-conversation-opened">conversation</Text>
        </If>
      </If>

      <If when={tab() === "whiteboard"}>
        <ProjectPmScope origin="http://127.0.0.1:43123" repositoryId={REPO_ID} render={(pm)=>
        <DirectionView
          pm={pm}
          page={directionPage()} onPage={(next)=>directionPage.set(next)}
          origin="http://127.0.0.1:43123"
          repositoryId={REPO_ID}
          refreshGeneration={0}
          read={readDirection}
          entry={entry()}
          onEntry={(id) => entry.set(id)}
          onPlan={(next) => {
            plan.set(next);
            tab.set("arch");
          }}
        />}/>
      </If>

      <If when={tab() === "arch"}>
        <ArchitectureWorkspace
          repositoryId={REPO_ID}
          github="aimpact-inc/repo-harness"
          origin="http://127.0.0.1:43123"
          moduleId={moduleId()}
          onModule={(id) => moduleId.set(id)}
          onOpenDoc={(path) => openedDoc.set(path)}
          refreshGeneration={0}
          initialMap={SAMPLE_MAP}
          initialIndex={SAMPLE_INDEX}
          initialDetail={SAMPLE_DETAIL}
          initialRefactor={SAMPLE_REFACTOR}
          initialHistory={SAMPLE_TIMELINE}
          plan={plan()}
          onPlanEnd={() => plan.set(null)}
          onBoard={() => {
            entry.set(plan()?.id ?? null);
            tab.set("whiteboard");
          }}
          initialDocsStatus={{
            protocol: 1,
            kind: "architecture_docs_status",
            repository_id: REPO_ID,
            head_sha: null,
            delivery: "pull_request",
            adopted: true,
            projection_fresh: false,
            archimap_present: true,
            stale_anchors: 0,
            unapplied_adrs: 0,
            recommended_action: "sync_projection",
            active_run_id: null,
          }}
          dispatchDocsRun={async (input) => ({
            state: "ok",
            value: {
              protocol: 1,
              kind: "architecture_docs_run_accepted",
              run_id: "11111111-1111-4111-8111-111111111111",
              repository_id: input.repository_id,
              action: input.action,
              mode: input.action === "sync_projection" ? "cli" : "agent",
            },
          })}
        />
        <If when={openedDoc()}>
          {(path) => <Text testID="arch-opened-doc">{path()}</Text>}
        </If>
      </If>

      <If when={tab() === "arch-read"}>
        <ArchitectureWorkspace
          repositoryId={REPO_ID}
          github={null}
          origin="http://127.0.0.1:43123"
          moduleId={null}
          onModule={() => {}}
          refreshGeneration={0}
          initialMap={SAMPLE_MAP}
          initialLayer="decisions"
          readConditional={readRefactorLater}
        />
      </If>

      <If when={tab() === "arch-pending"}>
        <ArchitectureWorkspace
          repositoryId={REPO_ID}
          github={null}
          origin="http://127.0.0.1:43123"
          moduleId={pendingModuleId()}
          onModule={(id) => pendingModuleId.set(id)}
          refreshGeneration={0}
          readMap={readMapPending}
          readConditional={readModelLater}
        />
      </If>

      {/* Reads the map over HTTP, so a test answers through the shared decoder. */}
      <If when={tab() === "arch-live"}>
        <View class="flex-row gap-2">
          <Button testID="arch-live-refresh" size="sm" variant="outline" onPress={() => liveGeneration.update((n) => n + 1)}>Refresh</Button>
          <Button testID="arch-live-other" size="sm" variant="outline" onPress={() => liveRepository.update((id) => (id === REPO_ID ? "repo_other" : REPO_ID))}>Other worktree</Button>
        </View>
        <ArchitectureWorkspace
          repositoryId={liveRepository()}
          github={null}
          origin="http://127.0.0.1:43123"
          moduleId={null}
          onModule={() => {}}
          refreshGeneration={liveGeneration()}
        />
      </If>
    </View>
  );
}

mount(() => (
  <Window id="main" title="Batch 3C Test Host" titleBar={{ style: "hidden" }}>
    <Batch3CTestRoot />
  </Window>
));
