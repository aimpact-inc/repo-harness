# runtime-harness/operator 架構文檔

<!-- BEGIN ARCHCONTEXT:generated target="projection_target.entity.capability-runtime-harness-operator" rendererVersion="archcontext.docs-renderer/v6" outputDigest="sha256:2645d606225296c021d422abbf8c0df0ee207c9a9745ac6add51a4b64bc3eade" -->
> **狀態**:`active`
> **Capability ID**:`capability.runtime-harness.operator`(kind `capability`)
> **Matched Prefixes**:`desktop/**`、`docs/kanban-runtime-status.md`、`docs/design/operator-console/design-system/**`、`src/effects/operator/**`、`src/effects/setup/**`、`src/effects/dev-activity/**`
> **Local Contracts**:`AGENTS.md`、`CLAUDE.md`
> **事實優先級**:倉庫當前狀態 > 本文檔機器區 > 本文檔人工區。機器區(引言、§1、§2)由 ArchContext 從架構模型與源碼度量投影生成,手改會在下次投影被覆蓋。本文檔不記錄出處;本次投影所驗證的 commit 見 `docs/architecture/.projection-manifest.json`。

Provides bounded read-only HTTP views of the registered repositories and provider issues.

## 1. P1:能力架構地圖

### 1.1 架構圖

```mermaid
flowchart LR
  p1_capability_runtime_harness_operator_00133dd3["Operator Board"]:::component
  p1_component_architecture_model_reader_a34f9503["Architecture Model Reader"]:::component
  p1_component_operator_activity_feeds_00325b96["Setup and Activity Feeds"]:::component
  p1_component_operator_activity_feeds_cli_322d3e7b["Setup and Activity Feeds (cli)"]:::component
  p1_component_operator_activity_feeds_effects_f3a498fb["Setup and Activity Feeds (effects)"]:::component
  p1_component_operator_agents_configuration_14959e57["Agents Configuration"]:::component
  p1_component_operator_architecture_thread_root_04ad9888["Operator Architecture Read Thread Root"]:::component
  p1_component_operator_assets_layer_7dafa4e8["Operator Board (assets)"]:::component
  p1_component_operator_board_observer_af875547["Board Observer"]:::component
  p1_component_operator_cli_layer_6969b5f0["Operator Board (cli)"]:::component
  p1_component_operator_console_collectors_1f8d9a20["Console Collectors"]:::component
  p1_component_operator_core_layer_995d28e9["Operator Board (core)"]:::component
  p1_component_operator_herdr_runtime_transport_98c44267["Herdr Runtime Transport"]:::component
  p1_component_operator_primary_d8da79ba["Operator HTTP Reader"]:::component
  p1_component_operator_primary_cli_7531f69e["Operator HTTP Reader (cli)"]:::component
  p1_component_operator_view_projections_ca31e3bc["Operator View Projections"]:::component
  p1_component_operator_activity_feeds_00325b96 -->|"Reuse public agent-config text filtering and runtime source freshness rules"| p1_component_operator_view_projections_ca31e3bc
  p1_component_operator_board_observer_af875547 -->|"Take a terminal snapshot scoped to the repository to refresh the observed seats."| p1_component_operator_herdr_runtime_transport_98c44267
  p1_component_operator_console_collectors_1f8d9a20 -->|"Read the GitHub name and default branch of each repository from the Dev Activity cache for the docs ref and the daily CI run#44; read the open pull requests' heads and changed files for the architecture map's PR impact layer."| p1_component_operator_activity_feeds_00325b96
  p1_component_operator_console_collectors_1f8d9a20 -->|"Check the core version against the pin and read the task-session terminal snapshot for Bot access."| p1_component_operator_herdr_runtime_transport_98c44267
  p1_component_operator_console_collectors_1f8d9a20 -->|"Build cache values with the strict Bot access#44; docs and tests decoders and the JUnit and projection parsers. Redact public architecture map values."| p1_component_operator_view_projections_ca31e3bc
  p1_component_operator_primary_d8da79ba -->|"Start the bounded background collectors once and serve only their cached#44; re-decoded snapshots"| p1_component_operator_activity_feeds_00325b96
  p1_component_operator_primary_d8da79ba -->|"Start the notify#44; Bot access#44; docs and tests collectors once#44; serve only the re-decoded Bot access#44; docs and tests caches#44; and send a docs file GET as one object request to the resident cat-file worker."| p1_component_operator_console_collectors_1f8d9a20
  p1_component_operator_primary_d8da79ba -->|"Read the committed architecture model through the shared ArchitectureModelReader"| p1_component_architecture_model_reader_a34f9503
  p1_component_operator_primary_d8da79ba -->|"Parse closed route requests#44; redact public architecture values and project or re-decode observations before they leave the server."| p1_component_operator_view_projections_ca31e3bc
  p1_capability_runtime_harness_operator_00133dd3 -->|"Return a read-only HTTP observation."| p1_component_operator_primary_d8da79ba
  p1_component_operator_primary_d8da79ba -->|"Start one board observer per server#44; serve its seats#44; parents and board documents from memory with an ETag for each document version and close its streams and worker with the server."| p1_component_operator_board_observer_af875547
  p1_component_operator_primary_d8da79ba -->|"Read the Herdr core identity and terminal snapshot for the live runtime adapter."| p1_component_operator_herdr_runtime_transport_98c44267
  classDef actor fill:#111827,color:#ffffff,stroke:#f9fafb,stroke-width:2px
  classDef component fill:#075985,color:#ffffff,stroke:#bae6fd,stroke-width:2px
  classDef datastore fill:#3f6212,color:#ffffff,stroke:#d9f99d,stroke-width:2px
  classDef external fill:#7c2d12,color:#ffffff,stroke:#fed7aa,stroke-width:2px
```

- Proof: `proven` (`sha256:a779066ceb42c5d10bd6bb1100e5076ce1d4a4143ef74eca0b7fb3e72149f67d`).
- Semantic nodes: `16`; declared relations: `12`.

### 1.2 模組職責表

| 宣告入口 | 錨點 | 職責 |
| --- | --- | --- |
| `entrypoint.operator.primary` | `src/effects/operator/architecture.ts#readArchitecture` | `sink.operator.primary` → `src/core/operator/architecture.ts#decodeArchitectureModuleIndex`、`sink.operator.model-reader-list` → `src/effects/architecture/model-reader.ts#list` |

組件入口:

| 組件 | 宣告入口 | 錨點 | 職責 |
| --- | --- | --- | --- |
| `component.operator.primary` | `entrypoint.operator.http-server` | `src/effects/operator/server.ts#startOperatorServer` | `sink.operator.dev-activity-collector` → `src/effects/dev-activity/collector.ts#startDevActivityCollector`、`sink.operator.notify-collector` → `src/effects/operator/notify-collector.ts#startNotifyCollector`、`sink.operator.bot-access-collector` → `src/effects/operator/bot-access.ts#startBotAccessCollector`、`sink.operator.docs-collector` → `src/effects/operator/docs-collector.ts#startDocsCollector`、`sink.operator.tests-collector` → `src/effects/operator/tests-collector.ts#startTestsCollector`、`sink.operator.architecture-map-collector` → `src/effects/operator/architecture-map-collector.ts#startArchitectureMapCollector` |
| `component.operator.primary` | `entrypoint.operator.home-reads` | `src/effects/operator/home-reads.ts#handleHomeRead` | `sink.operator.dev-activity-decode` → `src/core/dev-activity/decode.ts#decodeDevActivitySnapshot`、`sink.operator.dev-activity-unavailable` → `src/core/dev-activity/decode.ts#unavailableDevActivitySnapshot` |
| `component.operator.primary` | `entrypoint.operator.architecture-reads` | `src/effects/operator/architecture-reads.ts#handleArchitectureRead` | `sink.operator.architecture-request` → `src/core/operator/architecture.ts#parseArchitectureRequest` |
| `component.operator.primary` | `entrypoint.operator.architecture-read` | `src/effects/operator/architecture.ts#readArchitecture` | `sink.operator.architecture-read-decode` → `src/core/operator/architecture.ts#decodeArchitectureModuleIndex` |
| `component.operator.primary` | `entrypoint.operator.diagram-readback` | `src/effects/operator/diagram-readback.ts#readbackDiagram` | `sink.operator.diagram-readback-probe` → `src/effects/operator/diagram-render.ts#probeRenderCapability` |
| `component.operator.primary` | `entrypoint.operator.worktree-cleanup` | `src/effects/operator/worktree-cleanup.ts#runWorktreeCleanup` | `sink.operator.worktree-cleanup-remove` → `src/effects/state/coordination-worktree-topology.ts#removeGreenWorktrees` |
| `component.operator.primary` | `entrypoint.operator.write-run` | `src/effects/operator/write-run.ts#runOperatorWrite` | `sink.operator.write-run-state-dir` → `src/effects/operator/write-audit.ts#prepareOperatorStateDir` |

### 1.3 規模信號

- 規模量級:`200–500` 個文件 / `50k–100k` 行
- 匹配前綴:`desktop/**`、`docs/kanban-runtime-status.md`、`docs/design/operator-console/design-system/**`、`src/effects/operator/**`、`src/effects/setup/**`、`src/effects/dev-activity/**`
- 排除前綴:`desktop/cli.ts`、`desktop/scripts/package.mjs`、`desktop/scripts/smoke-cli.mjs`
- 推導:掃描 `source.include` 減 `source.exclude`,跳過 `.git/` 與 `node_modules/`,再按 1–2–5 階梯分桶。精確計數不入本文檔:量級足以回答「這個能力有多大」,而逐行計數會讓覆蓋範圍內任何一次源碼改動都改寫本文檔。

### 1.4 依賴邊界

出向關係:

- `depends-on` → `capability.verification.acceptance-review` — Read the operator server defaults and the review runtime ids. Parse host session logs for the conversation view with the shared session-log parser; the view reads no review evidence and its display filter does not change that parser.
- `deployed-on` → `process.operator-server` — The operator board runs in the operator server process.
- `reads` → `external.github` — Collect pull request and CI activity, the newest daily CI run with its JUnit and test projection artifacts, and the open CI repair issues through gh in background collectors.
- `depends-on` → `capability.public-surface.action-commands` — Read the skill catalog for the setup snapshot.
- `depends-on` → `capability.public-surface.adoption` — Build the adoption plan for language settings.
- `depends-on` → `capability.organization.board` — Serve and show the board of one parent issue: decode the board and parent documents that the board observer worker reads, and evaluate the attention rules in the browser. Read the seat, quota and agent settings contracts, read quota through the core readers, and save seats through the core writer. For the home board, read the Supervisor key to get one temporary read grant, read the BBS home through the mailbox client and decode it with the board contract. For the conversation, use that key to get one separate grant for one repository, read the live seat bindings and send ordinary feedback through the mailbox client, and reuse the seat terminal checks, the orchestrator session record and the board redaction rules.
- `depends-on` → `component.evals-checks.ci-report-core` — Read the test result types, the test projection parser and the run command for the tests board and its snapshot decoder.
- `depends-on` → `capability.runtime-harness.evidence-ledger` — Plugin → core: canonicalize digests and use the JSON value types for worktree cleanup and the operator write audit
- `depends-on` → `capability.workflow-engine.execution-primitives` — Read Git topology for development activity and worktree cleanup. Use the hc client for hc server status, hc ls, hc events, the terminal labels and its error type. Read the notify install record, the notify config and the relay delivery record through the notify read contract, and use its relay channel names and record types in the notify status and the notifications block of the environment page. For the conversation, read the terminal and its visible pane with the hc client, focus the orchestrator pane, and locate the Pi and Antigravity session logs.
- `depends-on` → `component.contract-assets.tool-catalog` — List the skill entries of the tool catalog in the skills and hooks block of the environment page.
- `depends-on` → `capability.workflow-engine.workflow-state` — Read state types and artifacts for Operator projections.
- `calls` → `component.operator.primary` — Return a read-only HTTP observation.

入向關係:

- `depends-on` ← `capability.verification.evals-checks` — Test Operator Board behavior through its source modules.
- `calls` ← `component.global-runtime-reconciliation.cli-root` — Guard the operator, worktrees and catch-up commands on the operator selection and load their actions after the guard

組件出向關係:

- `component.operator.activity-feeds`:
  - `reads` → `capability.runtime-harness.hook-adapters` — Read the hook route registry for the runtime and the skills and hooks blocks of the environment page
  - `calls` → `component.operator.view-projections` — Reuse public agent-config text filtering and runtime source freshness rules
- `component.operator.activity-feeds-cli`:
  - 無。
- `component.operator.activity-feeds-effects`:
  - 無。
- `component.operator.agents-configuration`:
  - `reads` → `capability.verification.acceptance-review` — Plugin → core: validate review runtime ids against the declared review runtimes
  - `calls` → `capability.runtime-harness.global-runtime-reconciliation` — Plugin → core: change the agents section through the shared global configuration transaction
- `component.operator.architecture-thread-root`:
  - 無。
- `component.operator.assets-layer`:
  - 無。
- `component.operator.board-observer`:
  - `calls` → `component.board.effects` — In the resident worker, collect each observed board through one keyed source store per board and the parent list of each registered repository; acts keep their own fresh reads.
  - `calls` → `component.execution-primitives.hc-client` — Read repository hc streams and snapshots, read agent values from hc ls, and use the one seat-terminal mapping shared with closeout.
  - `calls` → `component.operator.herdr-runtime-transport` — Take a terminal snapshot scoped to the repository to refresh the observed seats.
- `component.operator.cli-layer`:
  - 無。
- `component.operator.console-collectors`:
  - `reads` → `component.operator.activity-feeds` — Read the GitHub name and default branch of each repository from the Dev Activity cache for the docs ref and the daily CI run, read the open pull requests' heads and changed files for the architecture map's PR impact layer.
  - `reads` → `external.archctx` — Read the committed model and decisions with archctx export native, file ownership with archctx resolve, capability import counts with archctx deps, ref impact with archctx impact --base/--head, PR path impact with archctx impact --paths-from, architecture debt, doc anchors and flow proofs with flows check --no-sync. Flow-step facts use the existing worktree CodeGraph index and must match the requested commit. The working-tree layer check uses archctx constraints check; archctx index seed refreshes its code facts.
  - `reads` → `component.execution-primitives.bot-registry` — Read the Bot registry for Bot access
  - `reads` → `external.git` — Read remote URLs from local config, docs blobs through a resident cat-file worker on local refs only, line counts of a commit for the architecture map, and worktree topology and status. Worktree merge proof uses the shared sweep authority.
  - `reads` → `external.github` — Read the newest daily CI run, download its JUnit and test projection artifacts, and list open CI repair issues with gh.
  - `reads` → `external.herdr-core` — Run hc ls for the notify relay terminal on each notify cycle, and hc server status for the core id of each execution cycle and terminal socket.
  - `calls` → `component.operator.herdr-runtime-transport` — Check the core version against the pin and read the task-session terminal snapshot for Bot access.
  - `reads` → `component.execution-primitives.notify-read` — Read the notify install record, notify.env and the relay delivery record through the notify read contract on each notify cycle.
  - `reads` → `component.execution-primitives.repository-registry` — Read the strict repository registry snapshot and the account home for Bot access, docs and tests.
  - `calls` → `component.operator.view-projections` — Build cache values with the strict Bot access, docs and tests decoders and the JUnit and projection parsers. Redact public architecture map values.
  - `depends-on` → `capability.workflow-engine.workflow-state` — Reuse inspectWorktree and the sweep merge predicates for the read-only worktree inventory.
- `component.operator.core-layer`:
  - 無。
- `component.operator.herdr-runtime-transport`:
  - `calls` → `component.execution-primitives.hc-client` — Read core status and take the initial snapshot from a typed hc events stream.
- `component.operator.primary`:
  - `calls` → `component.operator.activity-feeds` — Start the bounded background collectors once and serve only their cached, re-decoded snapshots
  - `calls` → `capability.runtime-harness.global-runtime-reconciliation` — Plugin → core: read the architecture history, the hand edits and the history timeout through the architecture read module
  - `calls` → `component.operator.console-collectors` — Start the notify, Bot access, docs and tests collectors once, serve only the re-decoded Bot access, docs and tests caches, and send a docs file GET as one object request to the resident cat-file worker.
  - `calls` → `component.architecture.model-reader` — Read the committed architecture model through the shared ArchitectureModelReader
  - `reads` → `component.execution-primitives.repository-registry` — Resolve a registered repository root from the strict repo-harness registry snapshot
  - `calls` → `component.operator.view-projections` — Parse closed route requests, redact public architecture values and project or re-decode observations before they leave the server.
  - `calls` → `component.operator.board-observer` — Start one board observer per server, serve its seats, parents and board documents from memory with an ETag for each document version and close its streams and worker with the server.
  - `calls` → `component.workflow-state.coordination-plane` — Remove green worktrees under the worktree topology lock of their clone.
  - `reads` → `component.execution-primitives.primary` — Read the managed worktree root and its naming rule for the worktree cleanup.
  - `reads` → `external.herdr-core` — Follow the task-session hc events stream for runtime capture.
  - `calls` → `component.operator.herdr-runtime-transport` — Read the Herdr core identity and terminal snapshot for the live runtime adapter.
- `component.operator.primary-cli`:
  - 無。
- `component.operator.view-projections`:
  - `depends-on` → `component.architecture.module-view` — Decode the module index and module detail shapes that the module view contract declares
  - `reads` → `component.execution-primitives.notify-read-core` — Key the notify status and the Bot access notify channels by the relay channel names, and project the relay delivery record into the public delivery status.
  - `reads` → `component.execution-primitives.secret-patterns` — Read the shared secret token rules that refuse a secret in the agents section and cleanup plans, and type the notify channel secret key names.

### 1.5 組件結構

| 組件 | 名稱 | 規模量級 | 宣告入口 |
| --- | --- | --- | --- |
| `component.operator.activity-feeds` | Setup and Activity Feeds | `5–10` 個文件 / `1000–2000` 行 | 未宣告 |
| `component.operator.activity-feeds-cli` | Setup and Activity Feeds (cli) | `2–5` 個文件 / `100–200` 行 | 未宣告 |
| `component.operator.activity-feeds-effects` | Setup and Activity Feeds (effects) | `5–10` 個文件 / `500–1000` 行 | 未宣告 |
| `component.operator.agents-configuration` | Agents Configuration | `1–2` 個文件 / `100–200` 行 | 未宣告 |
| `component.operator.architecture-thread-root` | Operator Architecture Read Thread Root | `1–2` 個文件 / `20–50` 行 | 未宣告 |
| `component.operator.assets-layer` | Operator Board (assets) | `0` 個文件 / `0` 行 | 未宣告 |
| `component.operator.board-observer` | Board Observer | `2–5` 個文件 / `500–1000` 行 | 未宣告 |
| `component.operator.cli-layer` | Operator Board (cli) | `2–5` 個文件 / `200–500` 行 | 未宣告 |
| `component.operator.console-collectors` | Console Collectors | `10–20` 個文件 / `2000–5000` 行 | 未宣告 |
| `component.operator.core-layer` | Operator Board (core) | `0` 個文件 / `0` 行 | 未宣告 |
| `component.operator.herdr-runtime-transport` | Herdr Runtime Transport | `1–2` 個文件 / `20–50` 行 | 未宣告 |
| `component.operator.primary` | Operator HTTP Reader | `20–50` 個文件 / `5000–10000` 行 | `entrypoint.operator.http-server`、`entrypoint.operator.home-reads`、`entrypoint.operator.architecture-reads`、`entrypoint.operator.architecture-read`、`entrypoint.operator.diagram-readback`、`entrypoint.operator.worktree-cleanup`、`entrypoint.operator.write-run` |
| `component.operator.primary-cli` | Operator HTTP Reader (cli) | `2–5` 個文件 / `200–500` 行 | 未宣告 |
| `component.operator.view-projections` | Operator View Projections | `20–50` 個文件 / `5000–10000` 行 | 未宣告 |

### 1.6 架構決策 (ADR)

- [Surface contract for read-only projections of core state](../../../adr/ADR-0002-surface-contract.md) (`ADR-0002-surface-contract`)
- [Operator health protocol for desktop integration](../../../adr/ADR-0003-desktop-health-protocol.md) (`ADR-0003-desktop-health-protocol`)
- [Decouple issue-flow seat roles, Magpie-vs-native model catalog, sub-agent topology, and pre-dispatch bundling](../../../adr/ADR-0006-issue-flow-seat-model-decoupling.md) (`ADR-0006-issue-flow-seat-model-decoupling`)

## 2. P2:端到端數據流

> **Proof**: `proven` (`sha256:a779066ceb42c5d10bd6bb1100e5076ce1d4a4143ef74eca0b7fb3e72149f67d`); selectors `6/6`.

```mermaid
%%{init: {"theme":"base","themeVariables":{"background":"#0d1117","actorBkg":"#312e81","actorBorder":"#c4b5fd","actorTextColor":"#ffffff","signalColor":"#e5e7eb","signalTextColor":"#e5e7eb","labelBoxBkgColor":"#4c1d95","labelBoxBorderColor":"#c4b5fd","labelTextColor":"#ffffff","noteBkgColor":"#78350f","noteBorderColor":"#fcd34d","noteTextColor":"#ffffff","sequenceNumberColor":"#ffffff"}}}%%
sequenceDiagram
  autonumber
  participant p2_http_reader_b98e0942 as Operator HTTP Reader
  participant p2_activity_feeds_9511dd1f as Setup and Activity Feeds
  p2_http_reader_b98e0942->>p2_activity_feeds_9511dd1f: Start the background collector once at server start#59; cycles never overlap
  alt Cache holds a valid snapshot
  p2_http_reader_b98e0942->>p2_activity_feeds_9511dd1f: GET /api/v1/dev-activity re-decodes the cached snapshot and starts no work
    Note over p2_http_reader_b98e0942: Return 200 with the decoded snapshot and no writes
  else Cache is missing or invalid
  p2_http_reader_b98e0942->>p2_activity_feeds_9511dd1f: Replace a missing or invalid cache with the unavailable snapshot
    Note over p2_http_reader_b98e0942: Return 200 with an unavailable snapshot and no writes
  end
```

```mermaid
%%{init: {"theme":"base","themeVariables":{"background":"#0d1117","actorBkg":"#312e81","actorBorder":"#c4b5fd","actorTextColor":"#ffffff","signalColor":"#e5e7eb","signalTextColor":"#e5e7eb","labelBoxBkgColor":"#4c1d95","labelBoxBorderColor":"#c4b5fd","labelTextColor":"#ffffff","noteBkgColor":"#78350f","noteBorderColor":"#fcd34d","noteTextColor":"#ffffff","sequenceNumberColor":"#ffffff"}}}%%
sequenceDiagram
  autonumber
  participant p2_http_reader_b98e0942 as Operator HTTP Reader
  participant p2_view_projections_b9b4ee4d as Operator View Projections
  participant p2_model_reader_8b0ba6e4 as Architecture Model Reader
  p2_http_reader_b98e0942->>p2_view_projections_b9b4ee4d: Parse the closed architecture route request before any process starts
  p2_http_reader_b98e0942->>p2_model_reader_8b0ba6e4: List modules from the committed model through the shared reader
  alt Read completes
  p2_http_reader_b98e0942->>p2_view_projections_b9b4ee4d: Validate and return the public module index
    Note over p2_http_reader_b98e0942: Return data without writes
  else Read fails
  p2_http_reader_b98e0942->>p2_view_projections_b9b4ee4d: Reject an invalid public module index
    Note over p2_http_reader_b98e0942: Return a failure without writes
  end
```

### 2.1 狀態機

#### The cycle of a resident collector over two repositories

- ID:`state-machine.operator.resident-collector`
- 檢查:`180` 個可達全域狀態 / `377` 次轉移

```mermaid
stateDiagram-v2
  direction LR
  state "The first cycle" as region___boot {
    state "Waits for the first Dev Activity cycle" as boot__pending
    state "Started or skipped" as boot__done
    [*] --> boot__pending
    boot__pending --> boot__done: the first Dev Activity cycle settles [when The collector is Closed by operator serve] / the first Dev Activity cycle settles [when The collector is Open] [when The cycle is No cycle runs or A cycle runs] [when The published state is Nothing published, a GET gets pending] [when The first repository in the published map is Not in the published map or A map or A failure] [when The second repository in the published map is Not in the published map or A map or A failure] [when The published state changed after the last close is No or Yes] / the first Dev Activity cycle settles [when The collector is Open] [when The cycle is No cycle runs or A cycle runs]
  }
  state "The collector" as region___closed {
    state "Open" as closed__open
    state "Closed by operator serve" as closed__closed
    [*] --> closed__open
    closed__open --> closed__closed: operator serve closes the collector [when The gap timer is No timer or Armed] [when A child started after the last close is No or Yes] [when The published state changed after the last close is No or Yes]
    closed__closed --> [*]
  }
  state "The gap timer" as region___timer {
    state "No timer" as timer__off
    state "Armed" as timer__armed
    [*] --> timer__off
    timer__armed --> timer__off: the gap ends, or a request ends it [when The cycle is No cycle runs or A cycle runs] [when The published state is Nothing published, a GET gets pending or A repository map] [when The first repository in the published map is Not in the published map or A map or A failure] [when The second repository in the published map is Not in the published map or A map or A failure] [when The published state changed after the last close is No or Yes] / the gap ends, or a request ends it [when The cycle is No cycle runs or A cycle runs] / operator serve closes the collector [when The collector is Open] [when A child started after the last close is No or Yes] [when The published state changed after the last close is No or Yes]
    timer__off --> timer__armed: the cycle settles [when The collector is Open] [when The cycle is A cycle runs] [when The child process is No child runs] [when The result of the first repository in this cycle is No child returned in this cycle or A map or A failure] [when The result of the second repository in this cycle is No child returned in this cycle or A map or A failure]
  }
  state "The cycle" as region___inflight {
    state "No cycle runs" as inflight__no
    state "A cycle runs" as inflight__yes
    [*] --> inflight__no
    inflight__no --> inflight__yes: the first Dev Activity cycle settles [when The first cycle is Waits for the first Dev Activity cycle] [when The collector is Open] [when The published state is Nothing published, a GET gets pending] [when The first repository in the published map is Not in the published map or A map or A failure] [when The second repository in the published map is Not in the published map or A map or A failure] [when The published state changed after the last close is No or Yes] / the first Dev Activity cycle settles [when The first cycle is Waits for the first Dev Activity cycle] [when The collector is Open] / the gap ends, or a request ends it [when The gap timer is Armed] [when The published state is Nothing published, a GET gets pending or A repository map] [when The first repository in the published map is Not in the published map or A map or A failure] [when The second repository in the published map is Not in the published map or A map or A failure] [when The published state changed after the last close is No or Yes] / the gap ends, or a request ends it [when The gap timer is Armed]
    inflight__yes --> inflight__no: the cycle settles [when The collector is Open] [when The gap timer is No timer or Armed] [when The child process is No child runs] [when The result of the first repository in this cycle is No child returned in this cycle or A map or A failure] [when The result of the second repository in this cycle is No child returned in this cycle or A map or A failure] / the cycle settles [when The collector is Closed by operator serve] [when The child process is No child runs] [when The result of the first repository in this cycle is No child returned in this cycle or A map or A failure] [when The result of the second repository in this cycle is No child returned in this cycle or A map or A failure]
  }
  state "The child process" as region___running {
    state "No child runs" as running__none
    state "The child of the first repository" as running__r1
    state "The child of the second repository" as running__r2
    [*] --> running__none
    running__none --> running__r1: the cycle picks the next repository, a changed or awaited one first [when The collector is Open] [when The cycle is A cycle runs] [when A child started after the last close is No or Yes]
    running__none --> running__r2: the cycle picks the next repository, a changed or awaited one first [when The collector is Open] [when The cycle is A cycle runs] [when A child started after the last close is No or Yes]
    running__r1 --> running__none: the child of a repository returns [when The collector is Closed by operator serve] / the child of a repository returns [when The collector is Open] [when The result of the first repository in this cycle is No child returned in this cycle or A map or A failure] [when The published state is Nothing published, a GET gets pending or The registry read failed, a GET gets registry unavailable] [when The first repository in the published map is Not in the published map or A map or A failure] [when The published state changed after the last close is No or Yes] / the child of a repository returns [when The collector is Open] [when The result of the first repository in this cycle is No child returned in this cycle or A map or A failure] [when The published state is A repository map] [when The first repository in the published map is Not in the published map or A failure] [when The published state changed after the last close is No or Yes] / the child of a repository returns [when The collector is Open] [when The result of the first repository in this cycle is No child returned in this cycle or A map or A failure] [when The published state is A repository map] [when The first repository in the published map is A map] / the child of a repository returns [when The collector is Open] [when The result of the first repository in this cycle is No child returned in this cycle or A map or A failure] [when The published state is Nothing published, a GET gets pending or The registry read failed, a GET gets registry unavailable] [when The first repository in the published map is Not in the published map or A map or A failure] [when The published state changed after the last close is No or Yes] / the child of a repository returns [when The collector is Open] [when The result of the first repository in this cycle is No child returned in this cycle or A map or A failure] [when The published state is A repository map] [when The first repository in the published map is Not in the published map or A map] [when The published state changed after the last close is No or Yes] / the child of a repository returns [when The collector is Open] [when The result of the first repository in this cycle is No child returned in this cycle or A map or A failure] [when The published state is A repository map] [when The first repository in the published map is A failure]
    running__r2 --> running__none: the child of a repository returns [when The collector is Closed by operator serve] / the child of a repository returns [when The collector is Open] [when The result of the second repository in this cycle is No child returned in this cycle or A map or A failure] [when The published state is Nothing published, a GET gets pending or The registry read failed, a GET gets registry unavailable] [when The second repository in the published map is Not in the published map or A map or A failure] [when The published state changed after the last close is No or Yes] / the child of a repository returns [when The collector is Open] [when The result of the second repository in this cycle is No child returned in this cycle or A map or A failure] [when The published state is A repository map] [when The second repository in the published map is Not in the published map or A failure] [when The published state changed after the last close is No or Yes] / the child of a repository returns [when The collector is Open] [when The result of the second repository in this cycle is No child returned in this cycle or A map or A failure] [when The published state is A repository map] [when The second repository in the published map is A map] / the child of a repository returns [when The collector is Open] [when The result of the second repository in this cycle is No child returned in this cycle or A map or A failure] [when The published state is Nothing published, a GET gets pending or The registry read failed, a GET gets registry unavailable] [when The second repository in the published map is Not in the published map or A map or A failure] [when The published state changed after the last close is No or Yes] / the child of a repository returns [when The collector is Open] [when The result of the second repository in this cycle is No child returned in this cycle or A map or A failure] [when The published state is A repository map] [when The second repository in the published map is Not in the published map or A map] [when The published state changed after the last close is No or Yes] / the child of a repository returns [when The collector is Open] [when The result of the second repository in this cycle is No child returned in this cycle or A map or A failure] [when The published state is A repository map] [when The second repository in the published map is A failure]
  }
  state "The result of the first repository in this cycle" as region___result_r1 {
    state "No child returned in this cycle" as result_r1__none
    state "A map" as result_r1__ready
    state "A failure" as result_r1__unavailable
    [*] --> result_r1__none
    result_r1__none --> result_r1__ready: the child of a repository returns [when The collector is Open] [when The child process is The child of the first repository] [when The published state is Nothing published, a GET gets pending or The registry read failed, a GET gets registry unavailable] [when The first repository in the published map is Not in the published map or A map or A failure] [when The published state changed after the last close is No or Yes] / the child of a repository returns [when The collector is Open] [when The child process is The child of the first repository] [when The published state is A repository map] [when The first repository in the published map is Not in the published map or A failure] [when The published state changed after the last close is No or Yes] / the child of a repository returns [when The collector is Open] [when The child process is The child of the first repository] [when The published state is A repository map] [when The first repository in the published map is A map]
    result_r1__unavailable --> result_r1__ready: the child of a repository returns [when The collector is Open] [when The child process is The child of the first repository] [when The published state is Nothing published, a GET gets pending or The registry read failed, a GET gets registry unavailable] [when The first repository in the published map is Not in the published map or A map or A failure] [when The published state changed after the last close is No or Yes] / the child of a repository returns [when The collector is Open] [when The child process is The child of the first repository] [when The published state is A repository map] [when The first repository in the published map is Not in the published map or A failure] [when The published state changed after the last close is No or Yes] / the child of a repository returns [when The collector is Open] [when The child process is The child of the first repository] [when The published state is A repository map] [when The first repository in the published map is A map]
    result_r1__none --> result_r1__unavailable: the child of a repository returns [when The collector is Open] [when The child process is The child of the first repository] [when The published state is Nothing published, a GET gets pending or The registry read failed, a GET gets registry unavailable] [when The first repository in the published map is Not in the published map or A map or A failure] [when The published state changed after the last close is No or Yes] / the child of a repository returns [when The collector is Open] [when The child process is The child of the first repository] [when The published state is A repository map] [when The first repository in the published map is Not in the published map or A map] [when The published state changed after the last close is No or Yes] / the child of a repository returns [when The collector is Open] [when The child process is The child of the first repository] [when The published state is A repository map] [when The first repository in the published map is A failure]
    result_r1__ready --> result_r1__unavailable: the child of a repository returns [when The collector is Open] [when The child process is The child of the first repository] [when The published state is Nothing published, a GET gets pending or The registry read failed, a GET gets registry unavailable] [when The first repository in the published map is Not in the published map or A map or A failure] [when The published state changed after the last close is No or Yes] / the child of a repository returns [when The collector is Open] [when The child process is The child of the first repository] [when The published state is A repository map] [when The first repository in the published map is Not in the published map or A map] [when The published state changed after the last close is No or Yes] / the child of a repository returns [when The collector is Open] [when The child process is The child of the first repository] [when The published state is A repository map] [when The first repository in the published map is A failure]
    result_r1__ready --> result_r1__none: the cycle settles [when The collector is Open] [when The gap timer is No timer or Armed] [when The cycle is A cycle runs] [when The child process is No child runs] [when The result of the second repository in this cycle is No child returned in this cycle or A map or A failure] / the cycle settles [when The collector is Closed by operator serve] [when The cycle is A cycle runs] [when The child process is No child runs] [when The result of the second repository in this cycle is No child returned in this cycle or A map or A failure]
    result_r1__unavailable --> result_r1__none: the cycle settles [when The collector is Open] [when The gap timer is No timer or Armed] [when The cycle is A cycle runs] [when The child process is No child runs] [when The result of the second repository in this cycle is No child returned in this cycle or A map or A failure] / the cycle settles [when The collector is Closed by operator serve] [when The cycle is A cycle runs] [when The child process is No child runs] [when The result of the second repository in this cycle is No child returned in this cycle or A map or A failure]
  }
  state "The result of the second repository in this cycle" as region___result_r2 {
    state "No child returned in this cycle" as result_r2__none
    state "A map" as result_r2__ready
    state "A failure" as result_r2__unavailable
    [*] --> result_r2__none
    result_r2__none --> result_r2__ready: the child of a repository returns [when The collector is Open] [when The child process is The child of the second repository] [when The published state is Nothing published, a GET gets pending or The registry read failed, a GET gets registry unavailable] [when The second repository in the published map is Not in the published map or A map or A failure] [when The published state changed after the last close is No or Yes] / the child of a repository returns [when The collector is Open] [when The child process is The child of the second repository] [when The published state is A repository map] [when The second repository in the published map is Not in the published map or A failure] [when The published state changed after the last close is No or Yes] / the child of a repository returns [when The collector is Open] [when The child process is The child of the second repository] [when The published state is A repository map] [when The second repository in the published map is A map]
    result_r2__unavailable --> result_r2__ready: the child of a repository returns [when The collector is Open] [when The child process is The child of the second repository] [when The published state is Nothing published, a GET gets pending or The registry read failed, a GET gets registry unavailable] [when The second repository in the published map is Not in the published map or A map or A failure] [when The published state changed after the last close is No or Yes] / the child of a repository returns [when The collector is Open] [when The child process is The child of the second repository] [when The published state is A repository map] [when The second repository in the published map is Not in the published map or A failure] [when The published state changed after the last close is No or Yes] / the child of a repository returns [when The collector is Open] [when The child process is The child of the second repository] [when The published state is A repository map] [when The second repository in the published map is A map]
    result_r2__none --> result_r2__unavailable: the child of a repository returns [when The collector is Open] [when The child process is The child of the second repository] [when The published state is Nothing published, a GET gets pending or The registry read failed, a GET gets registry unavailable] [when The second repository in the published map is Not in the published map or A map or A failure] [when The published state changed after the last close is No or Yes] / the child of a repository returns [when The collector is Open] [when The child process is The child of the second repository] [when The published state is A repository map] [when The second repository in the published map is Not in the published map or A map] [when The published state changed after the last close is No or Yes] / the child of a repository returns [when The collector is Open] [when The child process is The child of the second repository] [when The published state is A repository map] [when The second repository in the published map is A failure]
    result_r2__ready --> result_r2__unavailable: the child of a repository returns [when The collector is Open] [when The child process is The child of the second repository] [when The published state is Nothing published, a GET gets pending or The registry read failed, a GET gets registry unavailable] [when The second repository in the published map is Not in the published map or A map or A failure] [when The published state changed after the last close is No or Yes] / the child of a repository returns [when The collector is Open] [when The child process is The child of the second repository] [when The published state is A repository map] [when The second repository in the published map is Not in the published map or A map] [when The published state changed after the last close is No or Yes] / the child of a repository returns [when The collector is Open] [when The child process is The child of the second repository] [when The published state is A repository map] [when The second repository in the published map is A failure]
    result_r2__ready --> result_r2__none: the cycle settles [when The collector is Open] [when The gap timer is No timer or Armed] [when The cycle is A cycle runs] [when The child process is No child runs] [when The result of the first repository in this cycle is No child returned in this cycle or A map or A failure] / the cycle settles [when The collector is Closed by operator serve] [when The cycle is A cycle runs] [when The child process is No child runs] [when The result of the first repository in this cycle is No child returned in this cycle or A map or A failure]
    result_r2__unavailable --> result_r2__none: the cycle settles [when The collector is Open] [when The gap timer is No timer or Armed] [when The cycle is A cycle runs] [when The child process is No child runs] [when The result of the first repository in this cycle is No child returned in this cycle or A map or A failure] / the cycle settles [when The collector is Closed by operator serve] [when The cycle is A cycle runs] [when The child process is No child runs] [when The result of the first repository in this cycle is No child returned in this cycle or A map or A failure]
  }
  state "The published state" as region___published {
    state "Nothing published, a GET gets pending" as published__pending
    state "The registry read failed, a GET gets registry unavailable" as published__registry_failed
    state "A repository map" as published__map
    [*] --> published__pending
    published__pending --> published__registry_failed: the first Dev Activity cycle settles [when The first cycle is Waits for the first Dev Activity cycle] [when The collector is Open] [when The cycle is No cycle runs or A cycle runs] [when The first repository in the published map is Not in the published map or A map or A failure] [when The second repository in the published map is Not in the published map or A map or A failure] [when The published state changed after the last close is No or Yes] / the gap ends, or a request ends it [when The gap timer is Armed] [when The cycle is No cycle runs or A cycle runs] [when The first repository in the published map is Not in the published map or A map or A failure] [when The second repository in the published map is Not in the published map or A map or A failure] [when The published state changed after the last close is No or Yes]
    published__map --> published__registry_failed: the gap ends, or a request ends it [when The gap timer is Armed] [when The cycle is No cycle runs or A cycle runs] [when The first repository in the published map is Not in the published map or A map or A failure] [when The second repository in the published map is Not in the published map or A map or A failure] [when The published state changed after the last close is No or Yes]
    published__pending --> published__map: the child of a repository returns [when The collector is Open] [when The child process is The child of the first repository] [when The result of the first repository in this cycle is No child returned in this cycle or A map or A failure] [when The first repository in the published map is Not in the published map or A map or A failure] [when The published state changed after the last close is No or Yes] / the child of a repository returns [when The collector is Open] [when The child process is The child of the first repository] [when The result of the first repository in this cycle is No child returned in this cycle or A map or A failure] [when The first repository in the published map is Not in the published map or A map or A failure] [when The published state changed after the last close is No or Yes] / the child of a repository returns [when The collector is Open] [when The child process is The child of the second repository] [when The result of the second repository in this cycle is No child returned in this cycle or A map or A failure] [when The second repository in the published map is Not in the published map or A map or A failure] [when The published state changed after the last close is No or Yes] / the child of a repository returns [when The collector is Open] [when The child process is The child of the second repository] [when The result of the second repository in this cycle is No child returned in this cycle or A map or A failure] [when The second repository in the published map is Not in the published map or A map or A failure] [when The published state changed after the last close is No or Yes]
    published__registry_failed --> published__map: the child of a repository returns [when The collector is Open] [when The child process is The child of the first repository] [when The result of the first repository in this cycle is No child returned in this cycle or A map or A failure] [when The first repository in the published map is Not in the published map or A map or A failure] [when The published state changed after the last close is No or Yes] / the child of a repository returns [when The collector is Open] [when The child process is The child of the first repository] [when The result of the first repository in this cycle is No child returned in this cycle or A map or A failure] [when The first repository in the published map is Not in the published map or A map or A failure] [when The published state changed after the last close is No or Yes] / the child of a repository returns [when The collector is Open] [when The child process is The child of the second repository] [when The result of the second repository in this cycle is No child returned in this cycle or A map or A failure] [when The second repository in the published map is Not in the published map or A map or A failure] [when The published state changed after the last close is No or Yes] / the child of a repository returns [when The collector is Open] [when The child process is The child of the second repository] [when The result of the second repository in this cycle is No child returned in this cycle or A map or A failure] [when The second repository in the published map is Not in the published map or A map or A failure] [when The published state changed after the last close is No or Yes]
  }
  state "The first repository in the published map" as region___pub_r1 {
    state "Not in the published map" as pub_r1__none
    state "A map" as pub_r1__ready
    state "A failure" as pub_r1__unavailable
    [*] --> pub_r1__none
    pub_r1__ready --> pub_r1__none: the first Dev Activity cycle settles [when The first cycle is Waits for the first Dev Activity cycle] [when The collector is Open] [when The cycle is No cycle runs or A cycle runs] [when The published state is Nothing published, a GET gets pending] [when The second repository in the published map is Not in the published map or A map or A failure] [when The published state changed after the last close is No or Yes] / the gap ends, or a request ends it [when The gap timer is Armed] [when The cycle is No cycle runs or A cycle runs] [when The published state is Nothing published, a GET gets pending or A repository map] [when The second repository in the published map is Not in the published map or A map or A failure] [when The published state changed after the last close is No or Yes]
    pub_r1__unavailable --> pub_r1__none: the first Dev Activity cycle settles [when The first cycle is Waits for the first Dev Activity cycle] [when The collector is Open] [when The cycle is No cycle runs or A cycle runs] [when The published state is Nothing published, a GET gets pending] [when The second repository in the published map is Not in the published map or A map or A failure] [when The published state changed after the last close is No or Yes] / the gap ends, or a request ends it [when The gap timer is Armed] [when The cycle is No cycle runs or A cycle runs] [when The published state is Nothing published, a GET gets pending or A repository map] [when The second repository in the published map is Not in the published map or A map or A failure] [when The published state changed after the last close is No or Yes]
    pub_r1__none --> pub_r1__ready: the child of a repository returns [when The collector is Open] [when The child process is The child of the first repository] [when The result of the first repository in this cycle is No child returned in this cycle or A map or A failure] [when The published state is Nothing published, a GET gets pending or The registry read failed, a GET gets registry unavailable] [when The published state changed after the last close is No or Yes] / the child of a repository returns [when The collector is Open] [when The child process is The child of the first repository] [when The result of the first repository in this cycle is No child returned in this cycle or A map or A failure] [when The published state is A repository map] [when The published state changed after the last close is No or Yes]
    pub_r1__unavailable --> pub_r1__ready: the child of a repository returns [when The collector is Open] [when The child process is The child of the first repository] [when The result of the first repository in this cycle is No child returned in this cycle or A map or A failure] [when The published state is Nothing published, a GET gets pending or The registry read failed, a GET gets registry unavailable] [when The published state changed after the last close is No or Yes] / the child of a repository returns [when The collector is Open] [when The child process is The child of the first repository] [when The result of the first repository in this cycle is No child returned in this cycle or A map or A failure] [when The published state is A repository map] [when The published state changed after the last close is No or Yes]
    pub_r1__none --> pub_r1__unavailable: the child of a repository returns [when The collector is Open] [when The child process is The child of the first repository] [when The result of the first repository in this cycle is No child returned in this cycle or A map or A failure] [when The published state is Nothing published, a GET gets pending or The registry read failed, a GET gets registry unavailable] [when The published state changed after the last close is No or Yes] / the child of a repository returns [when The collector is Open] [when The child process is The child of the first repository] [when The result of the first repository in this cycle is No child returned in this cycle or A map or A failure] [when The published state is A repository map] [when The published state changed after the last close is No or Yes]
    pub_r1__ready --> pub_r1__unavailable: the child of a repository returns [when The collector is Open] [when The child process is The child of the first repository] [when The result of the first repository in this cycle is No child returned in this cycle or A map or A failure] [when The published state is Nothing published, a GET gets pending or The registry read failed, a GET gets registry unavailable] [when The published state changed after the last close is No or Yes] / the child of a repository returns [when The collector is Open] [when The child process is The child of the first repository] [when The result of the first repository in this cycle is No child returned in this cycle or A map or A failure] [when The published state is A repository map] [when The published state changed after the last close is No or Yes]
  }
  state "The second repository in the published map" as region___pub_r2 {
    state "Not in the published map" as pub_r2__none
    state "A map" as pub_r2__ready
    state "A failure" as pub_r2__unavailable
    [*] --> pub_r2__none
    pub_r2__ready --> pub_r2__none: the first Dev Activity cycle settles [when The first cycle is Waits for the first Dev Activity cycle] [when The collector is Open] [when The cycle is No cycle runs or A cycle runs] [when The published state is Nothing published, a GET gets pending] [when The first repository in the published map is Not in the published map or A map or A failure] [when The published state changed after the last close is No or Yes] / the gap ends, or a request ends it [when The gap timer is Armed] [when The cycle is No cycle runs or A cycle runs] [when The published state is Nothing published, a GET gets pending or A repository map] [when The first repository in the published map is Not in the published map or A map or A failure] [when The published state changed after the last close is No or Yes]
    pub_r2__unavailable --> pub_r2__none: the first Dev Activity cycle settles [when The first cycle is Waits for the first Dev Activity cycle] [when The collector is Open] [when The cycle is No cycle runs or A cycle runs] [when The published state is Nothing published, a GET gets pending] [when The first repository in the published map is Not in the published map or A map or A failure] [when The published state changed after the last close is No or Yes] / the gap ends, or a request ends it [when The gap timer is Armed] [when The cycle is No cycle runs or A cycle runs] [when The published state is Nothing published, a GET gets pending or A repository map] [when The first repository in the published map is Not in the published map or A map or A failure] [when The published state changed after the last close is No or Yes]
    pub_r2__none --> pub_r2__ready: the child of a repository returns [when The collector is Open] [when The child process is The child of the second repository] [when The result of the second repository in this cycle is No child returned in this cycle or A map or A failure] [when The published state is Nothing published, a GET gets pending or The registry read failed, a GET gets registry unavailable] [when The published state changed after the last close is No or Yes] / the child of a repository returns [when The collector is Open] [when The child process is The child of the second repository] [when The result of the second repository in this cycle is No child returned in this cycle or A map or A failure] [when The published state is A repository map] [when The published state changed after the last close is No or Yes]
    pub_r2__unavailable --> pub_r2__ready: the child of a repository returns [when The collector is Open] [when The child process is The child of the second repository] [when The result of the second repository in this cycle is No child returned in this cycle or A map or A failure] [when The published state is Nothing published, a GET gets pending or The registry read failed, a GET gets registry unavailable] [when The published state changed after the last close is No or Yes] / the child of a repository returns [when The collector is Open] [when The child process is The child of the second repository] [when The result of the second repository in this cycle is No child returned in this cycle or A map or A failure] [when The published state is A repository map] [when The published state changed after the last close is No or Yes]
    pub_r2__none --> pub_r2__unavailable: the child of a repository returns [when The collector is Open] [when The child process is The child of the second repository] [when The result of the second repository in this cycle is No child returned in this cycle or A map or A failure] [when The published state is Nothing published, a GET gets pending or The registry read failed, a GET gets registry unavailable] [when The published state changed after the last close is No or Yes] / the child of a repository returns [when The collector is Open] [when The child process is The child of the second repository] [when The result of the second repository in this cycle is No child returned in this cycle or A map or A failure] [when The published state is A repository map] [when The published state changed after the last close is No or Yes]
    pub_r2__ready --> pub_r2__unavailable: the child of a repository returns [when The collector is Open] [when The child process is The child of the second repository] [when The result of the second repository in this cycle is No child returned in this cycle or A map or A failure] [when The published state is Nothing published, a GET gets pending or The registry read failed, a GET gets registry unavailable] [when The published state changed after the last close is No or Yes] / the child of a repository returns [when The collector is Open] [when The child process is The child of the second repository] [when The result of the second repository in this cycle is No child returned in this cycle or A map or A failure] [when The published state is A repository map] [when The published state changed after the last close is No or Yes]
  }
  state "A child started after the last close" as region___child_since_close {
    state "No" as child_since_close__none
    state "Yes" as child_since_close__started
    [*] --> child_since_close__none
    child_since_close__none --> child_since_close__started: the cycle picks the next repository, a changed or awaited one first [when The collector is Open] [when The cycle is A cycle runs] [when The child process is No child runs] / the cycle picks the next repository, a changed or awaited one first [when The collector is Open] [when The cycle is A cycle runs] [when The child process is No child runs]
    child_since_close__started --> child_since_close__none: operator serve closes the collector [when The collector is Open] [when The gap timer is No timer or Armed] [when The published state changed after the last close is No or Yes]
  }
  state "The published state changed after the last close" as region___publish_since_close {
    state "No" as publish_since_close__none
    state "Yes" as publish_since_close__changed
    [*] --> publish_since_close__none
    publish_since_close__none --> publish_since_close__changed: the first Dev Activity cycle settles [when The first cycle is Waits for the first Dev Activity cycle] [when The collector is Open] [when The cycle is No cycle runs or A cycle runs] [when The published state is Nothing published, a GET gets pending] [when The first repository in the published map is Not in the published map or A map or A failure] [when The second repository in the published map is Not in the published map or A map or A failure] / the gap ends, or a request ends it [when The gap timer is Armed] [when The cycle is No cycle runs or A cycle runs] [when The published state is Nothing published, a GET gets pending or A repository map] [when The first repository in the published map is Not in the published map or A map or A failure] [when The second repository in the published map is Not in the published map or A map or A failure] / the child of a repository returns [when The collector is Open] [when The child process is The child of the first repository] [when The result of the first repository in this cycle is No child returned in this cycle or A map or A failure] [when The published state is Nothing published, a GET gets pending or The registry read failed, a GET gets registry unavailable] [when The first repository in the published map is Not in the published map or A map or A failure] / the child of a repository returns [when The collector is Open] [when The child process is The child of the first repository] [when The result of the first repository in this cycle is No child returned in this cycle or A map or A failure] [when The published state is A repository map] [when The first repository in the published map is Not in the published map or A failure] / the child of a repository returns [when The collector is Open] [when The child process is The child of the first repository] [when The result of the first repository in this cycle is No child returned in this cycle or A map or A failure] [when The published state is Nothing published, a GET gets pending or The registry read failed, a GET gets registry unavailable] [when The first repository in the published map is Not in the published map or A map or A failure] / the child of a repository returns [when The collector is Open] [when The child process is The child of the first repository] [when The result of the first repository in this cycle is No child returned in this cycle or A map or A failure] [when The published state is A repository map] [when The first repository in the published map is Not in the published map or A map] / the child of a repository returns [when The collector is Open] [when The child process is The child of the second repository] [when The result of the second repository in this cycle is No child returned in this cycle or A map or A failure] [when The published state is Nothing published, a GET gets pending or The registry read failed, a GET gets registry unavailable] [when The second repository in the published map is Not in the published map or A map or A failure] / the child of a repository returns [when The collector is Open] [when The child process is The child of the second repository] [when The result of the second repository in this cycle is No child returned in this cycle or A map or A failure] [when The published state is A repository map] [when The second repository in the published map is Not in the published map or A failure] / the child of a repository returns [when The collector is Open] [when The child process is The child of the second repository] [when The result of the second repository in this cycle is No child returned in this cycle or A map or A failure] [when The published state is Nothing published, a GET gets pending or The registry read failed, a GET gets registry unavailable] [when The second repository in the published map is Not in the published map or A map or A failure] / the child of a repository returns [when The collector is Open] [when The child process is The child of the second repository] [when The result of the second repository in this cycle is No child returned in this cycle or A map or A failure] [when The published state is A repository map] [when The second repository in the published map is Not in the published map or A map]
    publish_since_close__changed --> publish_since_close__none: operator serve closes the collector [when The collector is Open] [when The gap timer is No timer or Armed] [when A child started after the last close is No or Yes]
  }
```

| 規則 | 類型 | 結果 | 最短路徑 | 守衛 | 追蹤 |
| --- | --- | --- | --- | --- | --- |
| `no-overlap` NoOverlap. The gap timer is armed only while no cycle runs | `never` | `holds` | — | the first Dev Activity cycle settles #2 / The first cycle、the first Dev Activity cycle settles #3 / The first cycle、the gap ends, or a request ends it #1 / The gap timer、the gap ends, or a request ends it #2 / The gap timer、the cycle settles #1 / The cycle | — |
| `no-child-after-close` NoChildAfterClose. A closed collector starts no child | `never` | `holds` | — | the cycle picks the next repository, a changed or awaited one first #1 / The collector、the cycle picks the next repository, a changed or awaited one first #2 / The collector | — |
| `no-publish-after-close` NoPublishAfterClose. A closed collector publishes nothing | `never` | `holds` | — | the first Dev Activity cycle settles #2 / The collector、the gap ends, or a request ends it #1 / The gap timer、the child of a repository returns #2 / The collector、the child of a repository returns #3 / The collector、the child of a repository returns #5 / The collector、the child of a repository returns #6 / The collector、the child of a repository returns #8 / The collector、the child of a repository returns #9 / The collector、the child of a repository returns #11 / The collector、the child of a repository returns #12 / The collector、the cycle settles #1 / The collector | — |
| `closed-is-quiet` ClosedIsQuiet. A closed collector with no cycle has no timer | `never` | `holds` | — | the cycle settles #1 / The collector | — |
| `collected-result-is-served-r1-ready` CollectedResultIsServed. A GET serves the map that the first child returned | `never` | `holds` | — | the first Dev Activity cycle settles #2 / The first cycle、the first Dev Activity cycle settles #3 / The first cycle、the gap ends, or a request ends it #1 / The gap timer、the gap ends, or a request ends it #2 / The gap timer、the cycle picks the next repository, a changed or awaited one first #1 / The cycle、the child of a repository returns #2 / The child process、the child of a repository returns #3 / The child process、the child of a repository returns #4 / The child process、the cycle settles #1 / The cycle、the cycle settles #1 / The child process | — |
| `collected-result-is-served-r1-unavailable` CollectedResultIsServed. A GET serves the failure that the first child returned | `never` | `holds` | — | the first Dev Activity cycle settles #2 / The first cycle、the first Dev Activity cycle settles #3 / The first cycle、the gap ends, or a request ends it #1 / The gap timer、the gap ends, or a request ends it #2 / The gap timer、the cycle picks the next repository, a changed or awaited one first #1 / The cycle、the child of a repository returns #5 / The child process、the child of a repository returns #6 / The child process、the child of a repository returns #7 / The child process、the cycle settles #1 / The cycle、the cycle settles #1 / The child process | — |
| `collected-result-is-served-r2-ready` CollectedResultIsServed. A GET serves the map that the second child returned | `never` | `holds` | — | the first Dev Activity cycle settles #2 / The first cycle、the first Dev Activity cycle settles #3 / The first cycle、the gap ends, or a request ends it #1 / The gap timer、the gap ends, or a request ends it #2 / The gap timer、the cycle picks the next repository, a changed or awaited one first #2 / The cycle、the child of a repository returns #8 / The child process、the child of a repository returns #9 / The child process、the child of a repository returns #10 / The child process、the cycle settles #1 / The cycle、the cycle settles #1 / The child process | — |
| `collected-result-is-served-r2-unavailable` CollectedResultIsServed. A GET serves the failure that the second child returned | `never` | `holds` | — | the first Dev Activity cycle settles #2 / The first cycle、the first Dev Activity cycle settles #3 / The first cycle、the gap ends, or a request ends it #1 / The gap timer、the gap ends, or a request ends it #2 / The gap timer、the cycle picks the next repository, a changed or awaited one first #2 / The cycle、the child of a repository returns #11 / The child process、the child of a repository returns #12 / The child process、the child of a repository returns #13 / The child process、the cycle settles #1 / The cycle、the cycle settles #1 / The child process | — |

| 事件 | 來源 |
| --- | --- |
| `boot` the first Dev Activity cycle settles | `src/effects/observation-loop.ts#startObservationLoop` |
| `timer-fires` the gap ends, or a request ends it | `src/effects/observation-loop.ts#startObservationLoop.cycle` |
| `child-starts` the cycle picks the next repository, a changed or awaited one first | `src/effects/operator/architecture-map-collector.ts#startArchitectureMapCollector` |
| `child-returns` the child of a repository returns | `src/effects/operator/architecture-map-collector.ts#startArchitectureMapCollector` |
| `cycle-settles` the cycle settles | `src/effects/observation-loop.ts#startObservationLoop.cycle` |
| `close` operator serve closes the collector | `src/effects/observation-loop.ts#startObservationLoop` |
<!-- END ARCHCONTEXT:generated target="projection_target.entity.capability-runtime-harness-operator" -->

## 3. P3:設計決策與不變量

The console has no worktree page and no worktree route (removed 2026-12-10).
`rh worktrees list` collects the inventory: one child process per registered
repository and one orphan child read Git topology, process cwd, merge proof and
disk size (`src/effects/operator/worktree-collector.ts`). The shared
`inspectWorktree` predicate also gates live sweep selection. Unknown process state,
unpublished commits and non-rebuildable ignored data prevent a green judgment.
The output has stable opaque ids and directory names. Orphans without a retained
Git pointer stay unassigned.

Green cleanup has one effect, `runWorktreeCleanup`
(`src/effects/operator/worktree-cleanup.ts`). `rh worktrees clean` sends `ids[]`
and `expected_digest` through the operator write run (`runOperatorWrite`) and runs
the effect in its own process. The digest is SHA-256 over the canonical decision fields of the
selected rows only (`src/core/operator/worktree-cleanup.ts`); sizes, process counts
and times are not part of it. The effect builds fresh rows with the collector's row
builder. It refuses the whole request before any removal: an unknown id is 409
`digest_changed`, a red row is 422 `in_use`, a yellow row is 422 `not_approved`, a
changed digest is 409 `digest_changed`, and an unreadable inventory is 503
`inventory_unavailable`. Each removal then goes through the sweep's own recovery,
`inspectWorktree` and `commitSweepRemoval` (`removeGreenWorktrees`). Inside the
topology barrier, before the trash receipt, `commitSweepRemoval` runs
`inspectWorktree` again with a fresh process inventory for every first removal, the
sweep's included; a checkout that is no longer green is kept. The effect then also
builds the row again and requires it to equal the checked row; a changed row is
skipped and kept. The local branch goes with
the worktree; remote branches stay. Trash recovery, shared by the sweep and the cleanup,
finishes a removal from its receipt only when the payload was already renamed. A
receipt whose live source was never renamed is discarded durably, with the sweep note
`unused approval discarded; source kept for fresh selection`; that source is removed
only by a later fresh selection under the full green predicate. A non-green row has
no removal path here; contract closeout and `contract-worktree sweep` keep their own
rules.

Creation paths write lifecycle records in the clone's common Git directory under
`repo-harness/worktree-records`. Contract recovery metadata and MCP/session bindings
retain their operational fields; they do not supply the Console lifecycle view.
Closeout records the end state. New MCP checkouts use `REPO_HARNESS_WORKTREE_ROOT`
and the same naming rule as sweep. The retired MCP-specific root setting now fails
with an instruction to use the shared setting. Existing paths remain readable.

### 3.1 必须保持的不变量

环境页（`#environment`）是唯一的设置入口，按顺序分六个区块：运行时、席位、技能与 hooks、MCP 与通知、仓库设置、可回收空间。可回收空间只有一行 `rh worktrees list` 命令：没有读取路由给出可回收字节数，清理在终端里做。环境页右侧有环境 chat 抽屉（G40，D18），不是导航页：每条 `needs_agent` 检查旁的「让 agent 修」只把问题、期望状态和建议命令填进输入区，用户按发送才写入；修复轮结束后服务端重跑 setup check，没通过的检查显示「仍未修好」。旧的 `#agents`、`#skills`、`#hooks`、`#bots`、`#antigravity-acp` 和 `#worktrees` 片段落到默认位置，没有别名。环境页复用 setup 的缓存，只有读 setup 快照的区块（运行时、技能与 hooks）显示等待和失败。hooks 部分按事件、路由和宿主显示次数，guard 拒绝单独列出。技能部分的宿主状态仍来自 setup check，推荐项来自 catalog 的 `skill` 类别。

1. **写入只走已注册的操作。** 文档只读。运行时设置只保留启用列表和评审用途。`rh update` 在首次写入前备份配置，并移除已退役的文档用途和默认值。清理 worktree 走 `rh worktrees clean`。桌面对话的两个写入入口是 `conversation_feedback`（`POST /api/v1/conversation/feedback`）和 `conversation_focus`（`POST /api/v1/conversation/focus`），规则见第 11 条。环境对话有两个写入入口。`environment_chat_messages`（`POST /api/v1/environment/chat/messages`）发一轮，`environment_chat_abort`（`POST /api/v1/environment/chat/<id>/abort`）中止本轮；两条都走同一条写通道和意图、结果审计，同一个会话同时只有一轮（409 `turn_active`）。会话只用能限制到 rh 工具的运行时：现在只有 claude，不带内置工具、`--permission-mode dontAsk`、只开 `rh_environment` MCP server，没有新增确认绕过参数；其他运行时返回 422 `runtime_not_restrictable`（`src/core/operator/environment-chat.ts`、`src/effects/operator/environment-chat-host.ts`）。rh 工具只运行用户本轮发出的那条修复动作，只写白名单里的本机配置文件并留旧文件备份；代码仓库、操作服务状态和凭据文件被拒绝，登录、凭据、权限和删除只回命令（`src/effects/operator/environment-chat-tools.ts`）。席位分级和已审核的安全发现先预览，再在用户之后输入的一轮里写入，只写最后一次预览的内容；写文件的工具不能改 `~/.repo-harness/config.json` 的 `security`。每个写入请求先过 Origin、`Sec-Fetch-Site`、`X-Repo-Harness-Write-Token` 写 token、封闭 schema、幂等、锁和前置条件，先写意图审计再执行（[PRD](../../../../docs/prds/20261026-2310-operator-console-uiux.prd.md)「写入与权限边界」「写入 API」）。代码现状：`OPERATOR_ROUTES` 是冻结的生产路由表（`src/effects/operator/server.ts`），其中 `write: true` 的条目是生产写路由，例如 `settings_agents_write`（`POST /api/v1/settings/agents`）。`settings_agents_write` 只改 `~/.repo-harness/config.json` 的 `agents` 一节，其他键原样保留；请求带读到的 revision，revision 过期返回 409，文件不变（`src/effects/operator/agents-settings-route.ts`、`src/effects/configuration/agents-configuration.ts`）。原生桌面端设置页通过一次 POST 把草稿全部改动、读到的 revision、`request_id` 与 `X-Repo-Harness-Write-Token` header 发往服务端；无回应或返回 `busy`、`audit_unavailable` 时沿用同一 `request_id`；返回 409 `reconcile_required` 时锁住表单直至重新加载（retired `operator-web` settings client 已迁移到 `repo-harness-desktop`）。`startOperatorServer` 要求每个写处理和路由清单里 `method: 'POST'`、`write: true` 的条目一一对应，否则拒绝启动；只有测试按 id 换掉同名的生产写路由（`src/effects/operator/server.ts#startOperatorServer`）。`handleRequest` 只在 POST 带本服务的 Origin、`Sec-Fetch-Site: same-origin` 与匹配写 token 并命中写路由时放行；GET 和 HEAD 不变，其他方法返回 405（`src/effects/operator/server.ts#handleRequest`）。`tests/effects/operator-write-boundary.test.ts:49` 固定写路由集合。
2. **请求先过身份检查，再进路由。** `server.ts` 统一检查请求并处理写入。Home、Progress、Architecture、Docs 和 Environment 的读取分别交给 `src/effects/operator/` 下对应的 `*-reads.ts`。 Host 必须等于 loopback authority，否则返回 421（`src/effects/operator/server.ts#handleRequest`）。Origin 不匹配返回 403（`src/effects/operator/server.ts#handleRequest`）。`/api/*` 的 `Sec-Fetch-Site` 只接受 `same-origin` 和 `none`（`src/effects/operator/server.ts#handleRequest`）。
3. **GET 不启动工作。** 开发活动、setup、Bot access、notify 状态、docs 和每日测试结果都来自后台 collector 的内存缓存。`startOperatorServer` 只在启动时创建这些 collector（`src/effects/operator/server.ts#startOperatorServer`）。Agent 设置（`/api/v1/settings/agents`）读配置文件和 setup collector 的 runtime 探测缓存。运行时安装探测只在 setup collector 的周期里运行：setup check 之后，在一个 60 秒期限的受监督子进程里探测一次；探测失败时保留上一次成功的结果，标为 stale（`src/effects/setup/collector.ts`、`src/effects/setup/agent-runtime-probe.ts`）。Bot access 读 notify collector 的缓存，不自己探测 notify relay。notify collector 每个周期读 `herdr notify install` 写的安装记录（`src/effects/terminal/herdr-notify-install.ts`），再用记录里的 relay 标签运行 `hc ls`。没有记录是 `notify_session_missing`，记录读不出是 `notify_session_invalid`，hc 不应答是 `hc_unavailable`，没有 live 的 relay 终端是 `relay_stopped`。Bot access 的 hc 一节用共享的 Herdr 运行时读取（`src/effects/operator/herdr-runtime-transport.ts`）：先用 `hc server status` 的版本对照 hc pin，再读带 task-session 标签的 `hc events` 快照。docs 和 tests collector 只从开发活动缓存取每个仓库的 GitHub 名称和默认分支。collector 的 `read` 只读缓存（`src/effects/dev-activity/collector.ts:384`）。周期不重叠（`src/effects/dev-activity/collector.ts:372-381`）。docs 树也只读 collector 缓存（`src/effects/operator/docs-collector.ts`）。docs 文件读取向 docs collector 持有的常驻 `git cat-file` 进程发一个对象请求（PRD G7）。GET 不启动也不重启这个进程。进程不在时返回 503 `docs_reader_unavailable`。这个请求有并发上限（503 `docs_busy`）和期限（504 `docs_timeout`），客户端断开时服务端放弃它。架构底图（`/api/v1/repositories/<id>/architecture/map`）也只读缓存（`src/effects/operator/architecture-map-collector.ts`）。collector 为每个注册仓库运行一个子进程，同样用 `runSetupProcess`：`archctx export native` 给出已提交的模型，`git grep -c` 给出这个提交里每个已跟踪文本文件的行数，`archctx resolve` 给出每个文件的归属节点，`archctx deps` 给出 capability 之间的 import 数。行数沿模型的 `parent` 链累加。工作区里的模型有改动时，`archctx resolve` 读的不是这个提交的模型，所以行数是 `model_worktree_dirty`。CodeGraph 索引缺失、不完整或属于另一个提交时，import 数不可用并写原因。子进程先读工作区的层方向检查；代码事实缺失或过期时，它运行一次 `archctx index seed` 再读一次。这是 Operator 里唯一的索引刷新，只写 archctx 的状态目录；projection provider 关闭时不刷新。
   架构底图的五个图层来自同一个子进程和同一个周期。今日变更是这个提交从本地零点起的 first-parent 提交（git）。子进程取零点前最近的 first-parent 提交作基准，运行 `archctx impact --base <基准> --head <提交> --json`，用 archctx 发布的 `ref-impact` schema 解码，并核对两个快照就是请求的提交。改动路径和行数、归属节点、没有 owner 的路径、沿 `calls` 和 `depends-on` 关系的依赖方、flow 步骤和模型改动（节点、关系、flow）都直接来自这个回答，map 不在本地累加或对比。改动路径、归属节点、依赖方和模型改动只读提交，不要求干净的检出。`flow_steps` 还依赖工作区的 CodeGraph 索引；archctx 核对索引事实与目标提交，索引缺失或不匹配时返回 `unknown` 和 `ref-code-facts-unavailable`，`dependency_coverage` 也可能是 `partial`。archctx 失败时（例如基准提交的模型不合 schema）图层不可用，保留 archctx 的错误码（`archctx_error`），没有本地兜底。archctx 在路径数等上限处截断回答时，图层标出被截断的部分，浏览器说明这些数字是下限。违规与漂移来自 `archctx debt`、`docs anchors`、`archctx flows check --no-sync` 和 `archctx deps` 里标为未声明的行。`flows check --no-sync` 只读已有 CodeGraph 索引的私有快照，不写索引。索引缺失、过期或仓库布局不支持快照时，archctx 返回 `AC_CODE_FACTS_UNAVAILABLE`，flow 证明是 `code_facts_unavailable`。其他 archctx 错误保留 archctx 的错误码和 reason code（`archctx_error`），map 只检查它们的形状。层方向来自 `archctx constraints check --json`。模型没有声明有序的 `model.layers` 时，层方向是 `model_layers_undeclared`；提交里没有 `rule.type: layer-direction` 的约束文件时是 `layer_direction_undeclared`。约束 id 从提交的 `.archcontext/model/constraints/` 读，因为 archctx 的回答不带规则类型。检查要求模型干净和与提交一致的 CodeGraph 索引；archctx 回答 `undetermined` 时，图层保留它的 reason code（`code_facts_unavailable`、`code_facts_incomplete` 或 `layer_endpoint_unclassified`）。通过时，map 按归属节点对把这些约束的违规合并成边，每条边带 import 数和两端的层。底图的层顺序也来自同一次 `archctx export native` 的 `model.layers`（第一层在最上面），archctx 校验它声明了每个节点的层。有层顺序时，dagre 把每个顶层节点排在它的层带里，层带之间留一行空 rank 放层标签；第一屏是 85% 缩放下最上面一层的最左节点，"全图"按钮显示整张图。模型没有声明 `model.layers` 时，底图保持不分带的布局，并显示 `layer_order` 缺口 `model_layers_undeclared`。测试覆盖由 collector 在服务进程里读 tests collector 的缓存。读工作区模型或 CodeGraph 索引的事实要求 HEAD 是这个提交、模型或整个工作区干净，周期结束时再查一次。PR 影响面来自 Dev Activity 缓存：开发活动的 open 查询（`gh pr list --author @me`）同时读每个 PR 的 head 提交、`changedFiles` 和 `files`。gh 最多列 100 个文件，列出的文件比 `changedFiles` 少时这个 PR 是 `files_truncated`，不显示部分列表。map collector 把一个仓库的 open PR 写进一个 0600 临时文件交给子进程，子进程退出后删掉文件。子进程把每个 PR 的文件列表写进临时文件，运行 `archctx impact --paths-from`，得到这个提交的工作区模型下的归属、依赖方和 flow 步骤。它读工作区模型，所以要求模型干净，并核对回答的 head 来自工作区、`headSha` 等于这个提交。路径列表没有行数和模型改动。每个 PR 的事实标着它的 head 提交；浏览器只显示 archctx 给出的依赖方，不自己遍历模型关系。Dev Activity 还没读过 GitHub 时是 `dev_activity_pending`，这个仓库的 GitHub 读取不是 ok 时是 `dev_activity_unavailable`。决策图层来自同一次 `archctx export native` 的 `decisions`：每条 ADR 的标题、状态、路径和适用节点。archctx 拒绝适用于未知节点的导出，模型读不出时整张 map 不可用，所以决策图层没有单独的缺失原因。时序底图的数据也来自这次导出：`flows` 是模型的 flow（参与者、步骤、成功与失败分支），`flow_evidence` 是每个步骤 selector（entrypoint id、源符号、sink id，与 archctx 的键相同）在节点 `source.entrypoints` 里声明的路径和符号。只有一个节点声明的 selector 才有记录；路径过不了公开路径检查时记为 null。`flows check` 的 `evidence` 给出这些 selector 的 archctx 证明状态；索引缺失时整段不可用，浏览器写「未知」和原因。impact 回答里的 flow 步骤必须是 map 里某条 flow 的步骤，否则这个图层或这个 PR 是 `archctx_failed`。
4. **一个 schema 只有一个 decoder。** `src/core/**` 下的严格 decoder 同时服务服务端与原生桌面端（`repo-harness-desktop` 通过契约同步复用同一组 core decoder）。服务端在发送前重新 decode 缓存（`src/effects/operator/server.ts`），decode 失败时返回 unavailable 快照，不合成替代值。
5. **CLI 和 HTTP 输出一致。** `module list` 与 architecture 的模块路由使用同一个 `ArchitectureModelReader`。`tests/cli/operator-serve.test.ts:1490` 比较 GET、HEAD 与 CLI 的 digest。来源：PR #590、plan-20261005-0405 不变量 I7。review prompt 只由 CLI `module review-prompt` 给出；HTTP 没有 review prompt 路由，`/architecture/modules/<id>/review-prompt` 返回 404 `not_found`（2026-12-10）。diff 模式通过 ownership port 读路径归属。CLI 根只在安装选择包含 architecture 时注册这个 port。未选择时，diff 模式返回 `diff_owner_resolution_failed`，不启动 `archctx resolve`。来源：#1670。
6. **UI 只触发第 1 条的有界写入。** 其他动作只显示链接或可复制的命令。环境 chat 的预填不是写入，只有用户按发送才发出。宿主投影（install、update、profile 切换）、registry 清理和卸载 CLI 只给命令。派活保持 Bot → CLI → herdr，不经 MCP（D9）。控制台只通过第 1 条登记的写操作向编码会话送内容，不停止用户 harness 里的会话。桌面对话只新增普通反馈。反馈进入编排者的邮箱，不写进终端，见第 11 条。来源：PR #609、plan-20261005-0405 不变量 I9（2026-10-27 修订）。
7. **不泄露 secret 和本机路径。** 本机文本经过 `publicAgentConfigText`（`src/core/operator/agent-config.ts#publicAgentConfigText`）或 `publicDevActivityText` 过滤。architecture 读取在返回前用 `publicValue` 把 secret、仓库根路径和本机路径换成 `[redacted]`（`src/core/operator/architecture-public-value.ts`）。桌面对话的文本经过 `src/core/operator/conversation-text.ts#publicConversationField` 过滤，范围和限制见第 11 条。文档会话只显示仓库内的相对路径。环境页的 MCP 与通知区块只读 `/api/v1/bot-access`，客户端使用 `decodeBotAccessSnapshot` 校验快照；快照多出字段或值不合语法时，整份快照被拒绝，区块不显示其中任何值（`src/core/operator/bot-access.ts`）。
8. **开发活动不推断 Agent 任务身份。** 它只投影 Git、GitHub 事实和 runtime 源健康。没有 task binding 时，不输出任务级 Agent 状态。
9. **Protocol 4 纯 API 服务（无静态 Web bundle）。** `rh operator serve` 通过 stdout 输出 Protocol 4 JSON 握手（`{ protocol: 4, url, write_token }`），仅提供 `/api/*` 与 `/healthz`；已退役静态浏览器 bundle 打包与静态资源托管，UI 完全运行在独立的 NSH 原生桌面壳（`repo-harness-desktop`）内。
   The native host owns the local service lifetime. It resolves the packaged Bun and Desktop CLI from the application directory for both service startup and worktree lookup. A missing runtime requires a complete app package.
10. **The home board is an authenticated read on POST.** `POST /api/v1/home/bbs` (`home_bbs`) has `write: false` in `OPERATOR_ROUTES`. It changes no repository, mailbox message or setting, and it does not enter the write run or its audit. POST carries the Protocol 4 token; no new handshake field or protocol version exists.
    - **Admission.** The route refuses a request with `Origin` or `Sec-Fetch-Site`, then a query. `src/effects/operator/write-channel.ts#admitOperatorBody` then checks the media type, body size, token and JSON, as it does for writes. The body must be `{}`. All these checks, the concurrency limit and the seat-context refusal come before key access.
    - **Access.** `src/effects/operator/bbs-home.ts#createOperatorBbsHome` uses the Supervisor key to get one read grant of at most five minutes. It keeps the grant in memory and revokes it at close. The reply never contains a key, a path or a service error text.
    - **Freshness.** This route is an exception to item 3, which covers GET. Each request reads the mailbox service again, so the service checks the current scope each time. The route starts no Supervisor, collector or GitHub read. An absent service returns 503 `supervisor_not_running`.
    - **Owner.** Board owns the projection, the grant and `decodeBbsHome`. The Operator owns only HTTP admission and transport.
11. **The conversation has its own grant and one message channel.** The `conversation_*` routes let the native Desktop show the current sessions of one registered repository, send ordinary feedback to its orchestrator, and open and end shells in its checkout. [ADR-0008](../../../adr/ADR-0008-seat-mailbox-supervisor.md#desktop-conversation) sets these rights.
    - **Two grants.** The home grant of item 10 stays read-only and reads summaries. The conversation grant covers one repository for at most five minutes. The Operator holds both in memory, and neither can run an operation of the other. Close, expiry, a repository switch, a failed read or Operator shutdown ends the conversation grant (`src/effects/operator/conversation.ts#createOperatorConversation`).
    - **Read mode.** `conversation_read` takes exactly `repository_id` and `mode`. Desktop sends `open` only when the user enters the conversation, selects a repository or connects again. Only `open` can acquire a grant or switch the repository. Each periodic read sends `refresh`, which needs the live grant of the same repository. Otherwise the route returns 403 `conversation_access_ended`, and Desktop stops until the user connects again. A timer therefore cannot restore access after a close, an expiry, a failed first read or an Operator restart.
    - **Admission.** The checks of item 10 apply. The route refuses `Origin`, `Sec-Fetch-Site`, a query and a seat context, and it requires the write token and a closed body. `conversation_read` and `conversation_close` have `write: false`. Feedback and focus enter the write run and its audit. The audit stores a digest that binds the request, never the message text.
    - **Identity.** A request names the public registry id, and an action also names the opaque `binding` of the page that the user saw. The Operator finds the checkout in the registry. The mailbox service finds the GitHub repository id and lists the live orchestrator and worker bindings. Role, host, session id and pane address come from that list, never from the request. The seat reports its host, session and pane when it binds, so these values alone prove nothing. The live pane labels, the foreground program and the Git link between the checkout and the registered repository must agree with them before a read. The one current registered checkout, its verified remote and an active bound native foreground are sufficient. A home board observation is not required, and a conversation adds none. A worker needs no generated hc name. A leftover interactive shell is not a recipient and cannot take focus.
    - **Seat of a thread.** Each thread carries `seat_ref`, a digest of the public registry id and the pane address (`src/core/operator/conversation.ts#conversationSeatRef`). Desktop makes the same digest from the address of each board seat. A thread row and an office desk then show the state, the pull request and the plan of one terminal. The issue number is not a join, because more than one worker can have the same issue. A thread without a matching seat has no state and no pull request.
    - **Change of identity.** The `binding` is a digest of the registration, the assignment, the session, the host, the pane and the open view. The Operator checks the list again around each session read and before it returns the page. A change discards the page. A late answer cannot replace a newer view in Desktop.
    - **Session read.** `src/effects/operator/conversation-session.ts#readConversationSession` matches the live pane with the repository, the seat and the checkout, then reads at most the last 256 KiB of the log of that session. For Pi and Codex it also checks the session header at the start of the log. For Codex, a reset record that belongs to another session is ignored. The Operator locates the rollout from the creation time in the current native id and accepts it only when the header names the current native id and checkout directory and is not a fork. A reset record for the current session must agree with the located rollout. It reads the visible pane only when that log is absent or empty. A log that fails a check gives `unavailable`. Pane text with one unsafe fragment is withheld whole. The thread carries `source_truncated` as a boolean when earlier log bytes were not read and `omitted_messages` as the exact count of messages omitted from the page. Desktop shows the two markers separately and does not show the empty-thread marker when `source_truncated` is true.
    - **Worker reports.** No host log holds a worker report as a message, so the orchestrator thread shows each report as an entry of its own (`src/core/operator/conversation.ts#projectConversationMessages`). The mailbox service lists the reports of the exact current orchestrator session without their bodies. Desktop gets an opaque id, the public thread id and the issue number. The storage time puts the entry between the timed rows of the log, and no time crosses. No thread comes from message text. A pane and a log with an untimed row show no report.
    - **Shared parser, separate use.** The Operator imports `src/core/review/session-log.ts#parseSessionLog`, which review collection also uses. The Operator removes hidden records before the parser and filters text after it. The parser and the review evidence stay unchanged, and a displayed message is not evidence.
    - **Display filter.** The service filters text before the reply. The Desktop decoder runs the same filter and refuses a page that the filter would change. Tool results, thinking text, full paths, links, accounts and session or pane ids do not cross. Tool calls show a name and a category. Code changes show a base name and a filtered diff. The filter checks both sides of a code change, and a change that moves or names a credential file is withheld. The filter works on known patterns and known values, so it cannot prove that free prose holds no secret.
    - **Feedback.** One press sends one request. The service accepts it only for the assignment and session that the user saw. It stores ordinary mail with the sender `desktop-feedback`, and the usual mailbox wake can follow. The message answers no question and carries no approval, dispatch or merge. A `busy` or `audit_unavailable` refusal happens before execution, and a relaunch refusal stores no message. Desktop keeps the draft unsent for a deliberate retry. An unknown outcome returns 409 `reconcile_required`, and nothing sends the message again.
    - **Focus.** When a step needs the owner's authority, Desktop opens the orchestrator pane with `pane.focus` after a new check of that pane. It sends no key and no text. A `busy` or `audit_unavailable` refusal happens before focus and allows a deliberate retry. A missing confirmation leaves the focus result uncertain. The owner types in Herdr.
    - **Shells.** `conversation_shell_open` starts the login shell of the machine in the registered checkout (`src/effects/terminal/herdr-core.ts#hcOpenShellAsync`), and `conversation_shell_end` ends one that the page lists. Both need the live grant and a repository with write access, and both enter the write run and its audit. The request names no program, directory or address, and no reply of these routes or of the page has an address. The labels `repo-harness.service=shell` and `repo-harness.checkout=<registry id>` mark a shell. The service label keeps it out of the board, the seats, the mailbox and the attention list. A shell has no seat to check, so each renewal of its view checks the two labels and pins the core, the address, the creation time and the process of the shell, not the foreground program. The end of the grant, of the window or of the app ends the view and never the shell. Exit in the shell or `End terminal` ends it.
    - **Owner.** Board owns the grant, the binding list, the report list, the feedback admission and the message store. The Operator owns HTTP admission, the session read, the projection and the display filter. Acceptance Review owns the parser.

### 3.2 关键权衡

| 决策 | 权衡 |
| --- | --- |
| 后台 collector 加内存缓存，GET 只读缓存 | GET 延迟固定，也不会因为请求启动 git 或 gh。代价是数据有延迟：开发活动最多 60 秒（`src/effects/dev-activity/collector.ts:31`），setup 最多 10 分钟（`src/effects/setup/collector.ts:19`），notify 和 docs 最多 60 秒，Bot access 最多 5 分钟，每日测试结果最多 15 分钟，架构底图最多 5 分钟加一个周期的运行时间；页面正在读取底图的检出有改动时，几秒内就开始只读该仓库的周期（`src/effects/operator/architecture-map-watch.ts`）。快照里的 `collected_at` 显示数据年龄。 |
| tests collector 只为新的每日运行下载 artifact | `gh run download` 把 JUnit 和测试投影写到 repo-harness home 下，GET 只读解析后的内存值。代价是数据只到最新一次完成的每日运行，运行的 channel 固定为 `daily_full`。 |
| setup check builder 在子进程里运行 | builder 是同步代码。子进程让服务端事件循环保持空闲（PR #611）。代价是每个周期启动一个进程。子进程是新进程组的组长。90 秒期限或服务关闭时，整个进程组被 kill（`setup/collector.ts:8`）。 |
| 慢读取放进受监督的 worker 进程 | 慢 git 不阻塞事件循环（PR #590 有对应测试）。代价是进程管理代码集中在 `server.ts`。该文件现在有 1766 行。 |
| 严格 decoder 放在 core，前后端共用 | 一个契约，没有漂移。代价是 schema 版本升级时前后端必须同时修改，旧 schema 被拒绝（PR #606 的 overlay v4）。 |
| 独立 NSH 原生桌面壳（已退役预构建 `operator-web` 静态 bundle） | 核心包保留单包 API 与 CLI 边界，不再构建或托管静态 Web 资源；代价是桌面 UI 发布与协议演进在 `repo-harness-desktop` 独立推进，需通过 Protocol 4 握手与 `sync-contracts` 对齐。 |
| 开发活动 collector 只看当前 gh 用户的 PR | 范围与"一个人看自己的 agent 工作"一致（`src/effects/dev-activity/collector.ts:61-67`）。代价是看不到别人的 PR。 |

### 3.3 组件拆分（2026-10-11）

数据来源：`archctx refactor scan --json`（archctx 0.7.0）。组件 footprint 写在各 component 节点的 `source.include` 里。

| 组件 | footprint | 文件 / 行 | 职责 |
| --- | --- | --- | --- |
| `component.operator.primary`（HTTP Reader） | `src/effects/operator/**`、`src/cli/commands/operator.ts`、`assets/operator/**` | 23 / 4599 | 路由、身份检查、worker 监督、collector 启动、herdr-core 观测 |
| `component.operator.console-collectors`（2026-10-27） | `src/effects/operator/` 下的 `bot-access.ts`、`notify-collector.ts`、`notify-status.ts`、`docs-collector.ts`、`docs-reader.ts`、`tests-collector.ts`；primary 用 `source.exclude` 排除这 6 个文件 | 6 / 1488 | Bot access、notify、docs 和 tests collector；仓库解析到唯一 GitHub remote 和有效 ref 后，才有一个常驻 `git cat-file` 进程 |
| `component.operator.view-projections` | `src/core/operator/**` | 16 / 2112 | 纯投影、请求解析、严格 decoder |
| `component.operator.activity-feeds` | `src/core/setup/**`、`src/effects/setup/**`、`src/cli/commands/setup-snapshot.ts`、`src/cli/commands/setup-check-child.ts`、`src/core/dev-activity/**`、`src/effects/dev-activity/**` | 10 / 1948 | 开发活动和 setup 的 collector 与投影 |
| `component.operator.architecture-view` | `module-view.ts`、`src/cli/commands/module.ts` | 2 / 182 | 模块视图、module CLI |
| `component.operator.web-console`（已退役） | — | — | The native console lives in `desktop/`. |

依赖方向：独立桌面端（`repo-harness-desktop`）通过 HTTP + Protocol 4 写 token 调用 primary，并同步复用 view-projections 和 activity-feeds 的 decoder。primary 调用 view-projections、activity-feeds 和 console-collectors，不调用 architecture-view。console-collectors 读 activity-feeds 的开发活动缓存，用 view-projections 的 decoder 构建缓存值。架构底图用 view-projections 的 `publicValue` 遮盖敏感内容。Bot access、board-observer 和 primary 共用 Herdr 运行时读取（`src/effects/operator/herdr-runtime-transport.ts`）。Bot access 对照 hc pin 检查 `hc server status` 版本，再读带 task-session 标签的终端快照。运行时订阅由 primary 的 `src/effects/operator/herdr-runtime-source.ts` 管理。view-projections 不调用 primary。scan 中 `view-projections` 的入向模块边是 73，`primary` 的出向模块边是 69。

### 3.4 开放问题

- `src/cli/commands/module.ts` 归入本 capability 的置信度是 MEDIUM（归属提议 §5）。它和 architecture 路由共用 builder，但它是独立的 CLI 入口。它是否应该归入架构工具类 capability？没有记录。

### Pi setup observations (2026-10-29, #1099)

Setup and Activity Feeds owns `src/core/setup/**`, `src/effects/setup/**` and
the setup snapshot commands. The pure projection includes Pi beside Claude
and Codex. It projects Pi doctor facts, selected skill destinations and hook
usage whose telemetry host is `pi`. Collectors observe these surfaces; setup
GET routes read the snapshot and do not install packages or change host files.
The host installer, shared skill roots and catalog retain those responsibilities.

### 2026-12-20 Task execution state and Task Inbox views retired (#4359)

- Removed the `/api/v1/repositories/<id>/execution` and `/api/v1/repositories/<id>/tasks/<task_id>/messages` routes, their collector and worker, the Task messages projections, and the Desktop task execution and inbox sections. The task execution collector read the task session records that only the retired review round wrote.
- Operator terminal reads still use the shared Herdr runtime and worktree reads keep their existing routes.

## 4. 歷史決策記錄(append-only)

### Environment chat (2026-12-10, PR8)

- The Environment page has a right-side chat drawer (G40, D18). An Ask agent to fix button on each `needs_agent` check fills the input. Only Send posts the message.
- Three routes are added to `OPERATOR_ROUTES` (44 routes, 14 writes): `environment_chat_messages` and `environment_chat_abort` are writes; `environment_chat` (`GET /api/v1/environment/chat/<id>`) returns the redacted chat view. The view holds tool names, categories, `~` file paths and refusal codes, never raw arguments, commands, terminal output or absolute paths.
- The host runs OAR 0.153.0 in the operator server process. Each session has its own `serveMcpTools` server and a private working directory under the operator state directory. Only claude is allowed, because only its adapter can turn off built-in tools without a bypass flag. Codex has no built-in tool deny channel and Pi cannot prove its tool deny, so both are refused.
- A repair turn runs the repair action only when its `action_id` is a `needs_agent` check of the current setup snapshot and the user sent it in that turn. After the turn a fresh setup check gives `passed`, `still_failing` or `unavailable`; the setup collector then wakes.
- ChangeSet `pr8-environment-chat` updates `component.operator.primary` (host and routes) and `component.operator.view-projections` (the chat contract), and moves `src/core/operator/environment-chat.ts` out of `component.operator.core-layer`.

### Map and history views; review prompt route removed (2026-12-10)

- The desktop architecture page has two views: map and history. The map switches between the module base map and the layer base map. The five layers (today's changes, violations and drift, PR impact, test coverage, decisions) stay on the module base map. Refactor decisions show in the side panel of the decision layer.
- The module drawer opens from a module card, a refactor node or `#architecture/<capability>`. It holds the module list, the module page and the sequence map of the flows of that module. The topology map and the review prompt panel are deleted.
- `architecture_review_prompt` is removed from `OPERATOR_ROUTES` (41 routes, 12 writes). `/architecture/modules/<id>/review-prompt` returns 404 `not_found`. The HTTP decoder of the prompt and the failure codes that only it used are deleted. The CLI `rh arch module review-prompt` keeps the shared `ArchitectureModelReader` and the prompt builder.
- ChangeSet `changeset-pr6-review-prompt-route` updates `component.architecture.module-view`: the module CLI is the only reader of the prompt builder.

### Protocol 4 handshake and operator-web retirement (2026-12-05)

- `rh operator serve` cuts over to Protocol 4 JSON stdout (`{ protocol: 4, url, write_token }`) and `X-Repo-Harness-Write-Token` header auth, with no static browser bundle, static asset serving, or `repo-harness-operator-web` package.
- ChangeSet `changeset.operator-retire-web-console` removes `component.operator.web-console`, its three outgoing relations, and the five retired browser UI state machines (`architecture-first-map`, `architecture-tabs-segment`, `boss-command-room`, `office-room`, `read-loop`); moves `docs/design/operator-console/design-system/**` ownership to `capability.runtime-harness.operator`; and keeps `flow.operator.dev-activity` server-side (`http-reader` -> `activity-feeds`) and `state-machine.operator.resident-collector`.

### Change check and intent state (2026-12-27, issue #4557)

- A background check finds an edit in a checkout whose map a page reads. Every 2 s it runs one `git status` and reads the size and time of the changed files. It runs no archctx, no index refresh and no map child.
- The operator knows that a page is open from its map GET. The GET records the time only. The check drops a repository 45 s after its last map GET.
- The collector reads the same state before each map child. When a check sees another state, the checkout counts as changed until two checks in a row see the same state and ask for a cycle that reads only that repository. A return to the earlier state still asks, because the child can have read the edit. An unchanged tree asks for nothing.
- The full cycle keeps its own 5 minute interval, so edits in one repository do not postpone the others. During a full cycle a changed repository goes first, and at least every second child reads a repository that the cycle still owes.
- A failed `git status` says nothing about the tree. It asks for nothing, and the full cycle reads the checkout. Output over 1 MiB is such a failure.
- The drift view (`architecture_contract_drift`) is protocol 2. It carries archctx's `measurement`: `evaluated`, `unconfigured` or `unavailable`. The repair views stay at protocol 1.
- The intent state and the constraint verdict are two facts. The drift view has the first, and `layers.worktree_constraints` of the map has the second. Neither route derives the other.
- A repair is `verified_green` only when archctx evaluated the intent profiles, reports the packet ready and the constraint verdict passes. A known violation gives `still_drifting` also when the intent state is a gap. A model that archctx could not parse is a gap, not a violation.

### Map contract v8 (2026-12-27, issue #4557)

- The map route serves `repo-harness.architecture-map.v8`. It replaces v7 in one change, with no alias and no second decoder.
- `layers.worktree_constraints` compares the layer-direction violations of the working tree, by file pair, with the clean evaluation of the same checkout, commit, rules digest and archctx version. `layers.violations` stays the count of the commit.
- `measurement` is the newest evaluation: `complete`, `incomplete` with archctx's reason codes, or `unavailable` with a reason. An evaluation is complete only when coverage is complete and there is no reason code, because archctx reports complete coverage together with an unresolved import.
- Only a complete evaluation classifies a violation as `introduced`, `existing` or `resolved`. Without a clean baseline a violation is `unmeasured`. After a gap or an incomplete evaluation, a violation that was not seen again is `stale`; it is never cleared.
- `other_violations` is a field of the section. It counts the violations of all other constraints, which have no file pair on the map. A complete evaluation sets it. An incomplete evaluation can only increase it, and a gap keeps it.
- The server process keeps the baseline and the newest evaluation of each checkout in memory. An evaluation also counts when the map of the same child fails; the map then stays unavailable. A restart, a new commit or a rules change drops them. A checkout that is dirty at the first read has no baseline until its next clean evaluation.
- `constraintVerdict` and `constraintRecovery` in `src/core/operator/architecture-map-constraints.ts` own the verdict and the recovery command. A browser calls them and derives neither.
- Repair verification waits for the next map cycle and binds the drift read to the snapshot that this cycle evaluated. A violation that touches the repair gives `still_drifting`. `other_violations` decides only after a complete evaluation, because an older count can predate the repair. Missing, incomplete or stale evidence gives `unavailable`.

### Map contract v7 (2026-11-04, issue #1692)

- The map route serves `repo-harness.architecture-map.v7`. It replaces v6 in one change, with no alias and no second decoder. The collector cache is in memory, so a restart drops every v6 map. A browser that still runs v6 code refuses a v7 body as `architecture_map_invalid` until a reload.
- The header adds `head_ref` (the branch that HEAD names, from `git symbolic-ref` in the checkout read; null for a detached HEAD) and `archctx_version` (`ARCHCTX_REQUIRED_VERSION`, the only version that `ArchctxClient` runs).
- Nodes add `domain` from the capability profile of the same `export native` read, and the model's `namespace` and `mount`. Each is non-null exactly on its own node kind. A mount source or target that the prose guard would change is null, so an absolute target in the mount namespace is withheld. Relations add `protocol`, masked like model prose.
- `changes.commits` lists each first-parent commit of the window, newest first, from one `git log` read. A commit names the owners that archctx `impact` gives to the paths it changed, so the join has one owner authority. A path that changed back inside the window names no node. When `truncated.paths` is true, the list is a lower bound.
- `anchors.nodes[].findings` lists each stale citation: archctx's kind as an opaque token, the origin, the document path and line, and the masked citation text. A path that the public-path guard refuses is null.

### Retire the repository snapshot route (2026-11-02, issue #1345)

- Delete the repository snapshot route, its worker, and the Planning and Organization views. The engineer-scheduling, engineering-overlay and integration-acceptance clusters that fed them are deleted.
- Remove the runtime delivery fields from the fleet inbox card. The observation tabs are Attention and Delivery.
- Remove `flow.operator.organization-validation` and its entrypoint.

### Sequence and topology base maps (2026-10-29, issue #1145)

- The architecture page switches between four views: the module map, the sequence map, the topology map and the module list. The layered view is the module map: it bands nodes by `model.layers` and the violations layer draws the layer-direction edges, so there is no separate layered canvas.
- Both new maps read the same map route. A participant or a code node runs in the process that its nearest self-or-ancestor `deployed-on` relation names; with none, or with two, the console states "process unknown" and the reason. The topology map draws a model relation between the boxes of its two ends and counts the relations that start at a node with no process.
- The sequence layout is positioned columns and rows on React Flow; dagre cannot keep message order. The topology layout is a dagre compound graph with namespaces as clusters.
- The three base maps open at one readable zoom (0.85) on their top-left content; Fit shows the whole map. A fit of this repository's topology (23 boxes, 2266 × 1032) opened at about 45%, below reading size. A step's inspector lists the call sites that archctx found for its selector.

### Flows on the map (2026-10-29, issue #1145)

- The map route serves `repo-harness.architecture-map.v6`. It adds `flows` and `flow_evidence` from the same `archctx export native` read, and `evidence` (one archctx status per step selector) to the `flows` violations part. The sequence base map reads them; the module route keeps its own flow copy for the module page.
- A step joins its declared code and its proof by archctx's selector key (entrypoint id, source symbol, sink id), the key archctx uses for `impact` flow steps. The map has no second selector resolver.
- The copy command for a violation is the archctx read that the collector ran (`ARCHITECTURE_VIOLATION_READS`). The worker and the console use the same constant.

### Layer-direction check on the map (2026-10-29, issue #1118)

- ChangeSet journal `changeset_051c7f5d-b9fe-401b-ab93-fd0ec8467e95` adds `constraint.architecture.layer-direction` with severity warning. On this repository archctx 0.9.4 gives status pass: 5635 import edges, 0 violations.
- The map route serves `repo-harness.architecture-map.v5`. The `layer_direction` violations part holds one edge per source and target owner, with both layers and the import count. `layer_direction_not_read` is removed.
- The collector reads the constraint ids from the committed constraint files, because `DependencyConstraintEvaluationV1` names constraints but not their rule types. A report that does not name every committed layer-direction constraint fails closed as `archctx_failed`.

### Layer order for layer-direction (2026-10-29, issue #1118)

- ChangeSet `changeset.1118-model-layers-order-d` sets `model.layers` to `tests, scripts, cli, effects, web, core, assets, external`. It replaces the #1013 order, so the map bands follow the new list.
- archctx `constraints check` reads `model.layers` as the allowed import direction: a layer imports only the layers below it. With this order the directory-level dry run and the node-level run after the #1125 split both give 0 violations.
- web is below effects because operator-web imports only core and lower. assets is at the bottom because `src/core` imports `assets/*.json`.

### Layered architecture map (2026-10-29, issue #1013)

- The map route serves `repo-harness.architecture-map.v4`. It adds `layer_order`: archctx's `model.layers` from the same `export native` read, or `model_layers_undeclared`. No local layer list and no name-based order.
- The layout ranks each top-level node in its layer's band, first layer at the top. A relation against the order still pulls its ends together but cannot reorder the bands. The model's unlayered top-level nodes take a band below the last layer.
- The manifest declares this repository's order through one archctx ChangeSet: `assets, tests, scripts, web, cli, effects, core, external`. The order follows the layered-architecture view (mount surface, entry, effects, core, external) and the measured import direction: scripts and tests import the entry, effects and core code.
- A banded map opens at 85% zoom on the top band, because the whole map of this model is about 6100 × 5100 px. Fit still shows the whole map.

### Architecture map on archctx 0.9.4 (2026-10-28, issue #1014)

- The map route serves `repo-harness.architecture-map.v3`.
- Decisions come from `decisions` of the same `archctx export native` read as the model (Ancienttwo/arch-context#407). No new archctx call.
- Flow proofs come from `archctx flows check --no-sync --json` under the clean-tree gate (Ancienttwo/arch-context#421). It writes no index. `AC_CODE_FACTS_UNAVAILABLE` is `code_facts_unavailable`; any other archctx error keeps its codes as `archctx_error`.
- Layer direction states that the model declares no `model.layers` (`model_layers_undeclared`). Layer constraint checks (Ancienttwo/arch-context#408) stay out of scope.
- Today's changes and PR impact come from `archctx impact` (Ancienttwo/arch-context#409), decoded with the published `ref-impact` schema and bound to the requested snapshots. The local `diff --numstat` and `resolve` roll-up, the local model delta and the browser's dependent walk are removed. Dependents follow archctx: `calls` and `depends-on` relations of the head model.
- Today's changes read only commits, so they lose the clean-model gate. PR impact keeps it, because `--paths-from` reads the worktree model.
- An archctx refusal keeps its codes (`archctx_error`). A truncated answer names the parts archctx cut.

### Architecture map PR impact (2026-10-28, issue #1014)

- The user chose the source: the existing Dev Activity `gh pr list` open query also reads `headRefOid`, `changedFiles` and `files`. Dev Activity stays the one GitHub reader; no new reader or token.
- An open PR record carries `head_sha` and `changed_files` (a complete list, or `files_missing`, `files_truncated` or `files_invalid`). A partial list never leaves the collector.
- The map collector hands each repository's open PRs to its child in a private temporary file, because `runSetupProcess` gives the child no stdin. Owners come from `archctx resolve` at the map commit's model, under the same clean-model gate as today's changes.
- Dependents come from the map's model relations in the browser. Flow-step impact stays `change_impact_not_exported` (Ancienttwo/arch-context#409): archctx 0.9.4 `impact` reports it, the collector does not call it.

### Architecture map layers (2026-10-28, issue #1014)

- The map route serves `repo-harness.architecture-map.v2` with five layers. The map collector child reads today's changes, the model delta and the violations in the same cycle; the collector adds the tests layer from the tests collector cache.
- Widen the console-collectors responsibility and the archctx relation intent. No new node, relation or route.
- PR impact has no source on main (`pr_files_unavailable`). Decisions wait on the collector reading the exported `appliesTo` nodes (`decisions_not_exported`, Ancienttwo/arch-context#407).
- The collector does not run `archctx flows check`: without `--no-sync` it runs `codegraph sync` on an existing index. Flow proofs show `flows_check_writes_index`.

### Architecture base map (2026-10-27, issue #1013)

- Add the architecture map GET route. It reads only the map collector cache.
- Add the map collector and its child to `component.operator.console-collectors`. Primary excludes the two files. Add one collector sink to `startOperatorServer` and the relation from console-collectors to archctx.
- The map shows the layer as a node attribute and does not order by layer (Ancienttwo/arch-context#408).

### Console collectors (2026-10-27, PR #1047, #1048, #1049, #1051, #1054)

- Add the Bot access, CLI inventory, notify, docs and tests GET routes. Each route reads only a collector cache.
- Add `component.operator.console-collectors` for the Bot access, notify, docs and tests collectors. The CLI inventory collector stays in `component.operator.activity-feeds`.
- Add five collector sinks to `startOperatorServer` and seven relations: from primary, to activity-feeds, view-projections, the MCP sidecar, Herdr, Git and GitHub.

### Retire the docs graph reader (2026-10-25, issue #910)

- Delete the docs graph reader (`createDocsGraphReader`) and its pure builder (`buildDocsGraph`). No route or production caller read them after PR #609 removed the Docs page.
- Remove `src/core/docs/**` from the capability and architecture-view includes. Remove `relation.operator.http-reader.architecture-view`, because the docs graph reader was its only code edge.

### Retire unused observations (2026-10-16, issue #769)

- Remove Work Exchange and the pipeline observer.
- Keep Planning, Organization and Decision under the repository snapshot route.
- Keep strict identity checks, bounded workers and source failure isolation.
- Keep native runtime capture and unbound Herdr observations. Since #1478 these are hc reads: `hc server status` and the task-session `hc events` snapshot.


### 只读边界（2026-09-05 → 2026-10-04）

- PR #317 把唯一的浏览器写入口做成结构化边界，并加固了传输。
- PR #482 删除这个写入口。从此服务端只接受 GET 和 HEAD，浏览器没有 composer。

### Architecture 工作区和 capability 节点（2026-10-06，PR #590）

- 增加三条 architecture GET 路由、ETag/304 和 `Sec-Fetch-Site` 检查。
- 第一次建立 `capability.runtime-harness.operator`、`component.operator.primary` 和 `flow.operator.primary`。flow 的 selector 是真实调用 `readArchitecture → decodeArchitectureModuleIndex`。

### 原生 runtime 观测（2026-10-09，PR #606）

- runtime service 在 HTTP 启动前采集，然后按定时器刷新缓存。GET 只读缓存。
- capture 只用于调用方自己拥有的新运行，不接管已有会话。

### Kumo 控制台和开发活动看板（2026-10-11，PR #609、PR #611）

- 控制台基于 `@cloudflare/kumo` 重建。看板默认显示五个阶段列。
- 增加 `/api/v1/dev-activity` 和 `/api/v1/setup`。两者都只读缓存。

### 组件拆分（2026-10-11）

- 一个 ChangeSet 增加 4 个组件、18 条关系和 1 条 flow（`flow.operator.dev-activity`），并更新 capability、`component.operator.primary` 和 `flow.operator.primary`。
- capability 的 include 增加了此前无归属的 setup、dev-activity、docs、module-view、review prompt、`module.ts`、Herdr 观测、`assets/operator` 和 Vite 配置。无归属文件数从 653 降到 637。多归属文件数保持 45。
- `flow.operator.primary` 的参与者从"capability → component"改为"HTTP Reader → View Projections / 共享模型读取器"。selector 仍是真实调用。

### review prompt builder 移到 acceptance-review（2026-10-11）

- `src/core/review/**` 整个目录归 `capability.verification.acceptance-review`（brief 规则 6：一个目录先只给一个 owner）。
- 本 capability 的 include 和 architecture-view 组件删除了 `src/core/review/module-review-prompt.ts`。这个条目只在本分支上加过，main 上没有。
- 新增 3 条关系到 acceptance-review：primary 和 architecture-view 使用 `ModuleReadError`，view-projections 使用 `ModuleReviewPromptV1` 类型。

### 架构读取器、review prompt builder 与 agents 配置归 operator（2026-11-02，#1365）

- 三个文件归 operator，文件路径不变：`src/effects/architecture/model-reader.ts` 归新的 `component.operator.architecture-reader`，`src/effects/configuration/agents-configuration.ts` 归新的 `component.operator.agents-configuration`，`src/core/review/module-review-prompt.ts` 归 `component.operator.architecture-view-core`。三个文件的导入方都是 operator 文件。
- `flow.operator.primary` 的 `model-reader` 参与者改为 `component.operator.architecture-reader`。`read-model` 步骤由新的 `relation.operator.http-reader.architecture-reader` 证明。
- 本 capability 读 global-runtime-reconciliation、contract-assets、acceptance-review、evidence-ledger 与 execution-primitives 的边都是 plugin → core。删除 `relation.operator.architecture-view.model-reader`、`relation.operator.http-reader.model-reader` 与 `relation.operator.view-projections.acceptance-review`。

## Optimization Backlog

- `startOperatorServer` 仍集中处理路由、repository observation 队列、Fleet 队列和任务读取监督。拆分需要改动频率或性能证据。
- `ModuleReadError` 现在在 `src/core/architecture/module-view.ts` 声明（#907）。architecture-view 与 primary 不再导入 acceptance-review。`relation.operator.architecture-view.acceptance-review` 与 `relation.operator.http-reader.acceptance-review` 没有源码边，需要删除。view-projections 仍导入 `ModuleReviewPromptV1` 类型。
- `src/core/review/module-review-prompt.ts` 已归 architecture-view-core（#1365）。view-projections 导入 `ModuleReviewPromptV1` 现在是本 capability 内部的边。
