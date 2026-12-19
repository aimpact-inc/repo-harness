# runtime-harness/task-agent-host 架構文檔

<!-- BEGIN ARCHCONTEXT:generated target="projection_target.entity.capability-runtime-harness-task-agent-host" rendererVersion="archcontext.docs-renderer/v6" outputDigest="sha256:ec0bff7a71a4d6fbacd4e61888bffe410c696fed09b3bfec78956b3697356cbe" -->
> **狀態**:`active`
> **Capability ID**:`capability.runtime-harness.task-agent-host`(kind `capability`)
> **Matched Prefixes**:`src/effects/terminal/task-session.ts`、`src/effects/terminal/task-runtime-observation.ts`、`assets/herdr/**`、`src/effects/terminal/native-task-session.ts`、`src/effects/review-runner/**`
> **Local Contracts**:`AGENTS.md`、`CLAUDE.md`
> **事實優先級**:倉庫當前狀態 > 本文檔機器區 > 本文檔人工區。機器區(引言、§1、§2)由 ArchContext 從架構模型與源碼度量投影生成,手改會在下次投影被覆蓋。本文檔不記錄出處;本次投影所驗證的 commit 見 `docs/architecture/.projection-manifest.json`。

Hosts persistent task-agent participants in hc terminals with role profiles, request send, request-bound result collection and OAR runtime observation, and installs the notify relay.

## 1. P1:能力架構地圖

### 1.1 架構圖

```mermaid
flowchart LR
  p1_capability_runtime_harness_task_agent_host_d81dadb6["Task Agent Host"]:::component
  p1_component_task_agent_host_events_cli_05ad084f["Bot Events Command (cli)"]:::component
  p1_component_task_agent_host_primary_d8453f09["Herdr Task Session Host"]:::component
  p1_component_task_agent_host_primary_assets_5212098e["Herdr Task Session Host (assets)"]:::component
  p1_component_task_agent_host_primary_cli_1076e150["Herdr Task Session Host (cli)"]:::component
  p1_component_task_agent_host_review_runner_c2379e1e["Reviewer Runner"]:::component
  p1_capability_runtime_harness_task_agent_host_d81dadb6 -->|"Start send and collect persistent Herdr task agents"| p1_component_task_agent_host_primary_d8453f09
  p1_capability_runtime_harness_task_agent_host_d81dadb6 -->|"Run the reviewer session#44; its OAR review host and its pre-prompt inbox companion for acceptance review"| p1_component_task_agent_host_review_runner_c2379e1e
  p1_component_task_agent_host_review_runner_c2379e1e -->|"Start#44; send to#44; collect from and close the reviewer task session#44; and read its binding and OAR observations"| p1_component_task_agent_host_primary_d8453f09
  classDef actor fill:#111827,color:#ffffff,stroke:#f9fafb,stroke-width:2px
  classDef component fill:#075985,color:#ffffff,stroke:#bae6fd,stroke-width:2px
  classDef datastore fill:#3f6212,color:#ffffff,stroke:#d9f99d,stroke-width:2px
  classDef external fill:#7c2d12,color:#ffffff,stroke:#fed7aa,stroke-width:2px
```

- Proof: `proven` (`sha256:727af34c75978aaef8cb8f03eb4ef69c1bb7dfc738c9452587568f4198446db5`).
- Semantic nodes: `6`; declared relations: `3`.

### 1.2 模組職責表

| 宣告入口 | 錨點 | 職責 |
| --- | --- | --- |
| `entrypoint.task-agent-host.session` | `src/effects/terminal/task-session.ts#startTaskApplicationHost` | `sink.task-agent-host.start` → `src/effects/terminal/task-session.ts#startTaskAgent` |
| `entrypoint.task-agent-host.session` | `src/effects/terminal/task-session.ts#sendTaskRequest` | `sink.task-agent-host.send` → `src/effects/terminal/task-session-io.ts#nextSessionRound` |
| `entrypoint.task-agent-host.session` | `src/effects/terminal/task-session.ts#collectTaskResult` | `sink.task-agent-host.collect` → `src/effects/terminal/runtime-closeout.ts#readTaskRequestResult` |
| `entrypoint.task-agent-host.native-session` | `src/effects/terminal/native-task-session.ts#bindNativeTaskSession` | `sink.task-agent-host.native-session-record` → `src/effects/terminal/task-session-io.ts#writeSessionArtifact` |
| `entrypoint.task-agent-host.review-runner` | `src/effects/review-runner/task-review-runner.ts#send` | `sink.task-agent-host.reserve-inbox` → `src/effects/review-runner/task-pre-prompt-inbox.ts#preparePrePromptInbox` |
| `entrypoint.task-agent-host.review-runner` | `src/effects/review-runner/task-review-runner.ts#settleCompanion` | `sink.task-agent-host.commit-inbox` → `src/effects/review-runner/task-pre-prompt-inbox.ts#commitPrePromptInbox` |
| `entrypoint.task-agent-host.review-runner` | `src/effects/review-runner/task-review-runner.ts#recoverCompanions` | `sink.task-agent-host.recover-inbox` → `src/effects/review-runner/task-pre-prompt-inbox.ts#commitPrePromptInbox` |
| `entrypoint.task-agent-host.inbox-host` | `src/effects/review-runner/task-oar-host.ts#runHostFileRequest` | `sink.task-agent-host.consume-inbox` → `src/effects/review-runner/task-pre-prompt-inbox-consumer.ts#consumePrePromptInbox`、`sink.task-agent-host.accepted-inbox` → `src/effects/review-runner/task-pre-prompt-inbox-consumer.ts#recordPrePromptInboxAccepted` |
| `entrypoint.task-agent-host.inbox-proof` | `src/effects/review-runner/task-pre-prompt-inbox-consumer.ts#recordPrePromptInboxAccepted` | `sink.task-agent-host.persist-inbox-proof` → `src/effects/terminal/task-session-io.ts#writeSessionArtifact` |
| `entrypoint.task-agent-host.inbox-commit` | `src/effects/review-runner/task-pre-prompt-inbox.ts#commitPrePromptInbox` | `sink.task-agent-host.inbox-session` → `src/effects/terminal/task-session-record.ts#readTaskAgent`、`sink.task-agent-host.inbox-oar-proof` → `src/effects/terminal/task-runtime-observation.ts#readOarObservation`、`sink.task-agent-host.deliver-inbox` → `src/effects/fleet/task-inbox.ts#deliverTaskInbox` |

組件入口:

- 組件均未宣告 `source.entrypoints`。

### 1.3 規模信號

- 規模量級:`10–20` 個文件 / `1000–2000` 行
- 匹配前綴:`src/effects/terminal/task-session.ts`、`src/effects/terminal/task-runtime-observation.ts`、`assets/herdr/**`、`src/effects/terminal/native-task-session.ts`、`src/effects/review-runner/**`
- 排除前綴:`assets/herdr/github-events/bot-event.mjs`、`assets/herdr/github-events/bot-event.d.mts`
- 推導:掃描 `source.include` 減 `source.exclude`,跳過 `.git/` 與 `node_modules/`,再按 1–2–5 階梯分桶。精確計數不入本文檔:量級足以回答「這個能力有多大」,而逐行計數會讓覆蓋範圍內任何一次源碼改動都改寫本文檔。

### 1.4 依賴邊界

出向關係:

- `calls` → `capability.verification.acceptance-review` — Plugin → core: bind task sessions to the active review admission and its source, resolve the policy review base of the diff fingerprint, implement the reviewer runner port, and apply the review isolation policy in the OAR review host
- `deployed-on` → `process.notify-relay` — The notify relay process runs the task-agent-host relay code.
- `deployed-on` → `process.oar-review-host` — The reviewer runner builds and runs the OAR review host bundle.
- `calls` → `capability.runtime-harness.evidence-ledger` — Hash request context and result bytes with the evidence canonical JSON
- `depends-on` → `external.herdr-app` — Own the one herdr-app do argv for tab.new, pane.split, pane.close and terminal.keep. The console prints the terminal.keep command for the person to run.
- `calls` → `external.herdr-core` — Run labeled task-agent, review-host and notify relay terminals with hc run, and get and list them. Kill and remove notify relay terminals. Follow hc events in the notify relay.
- `depends-on` → `capability.organization.board` — Read board blocked-turn classification, notification channel rules, autopilot park categories and recommended model overrides.
- `depends-on` → `capability.runtime-harness.hook-adapters` — Resolve the Pi executable for task review sessions.
- `depends-on` → `capability.workflow-engine.workflow-state` — Read admitted sessions and task session lists through the shared core selector and session types
- `calls` → `component.task-agent-host.primary` — Start send and collect persistent Herdr task agents
- `calls` → `component.task-agent-host.review-runner` — Run the reviewer session, its OAR review host and its pre-prompt inbox companion for acceptance review

入向關係:

- `calls` ← `component.acceptance-review.primary` — Drive the persistent reviewer session through the runner port that task-agent-host implements; the CLI root injects a loader and guards the four runtime operations with peer-runtime, so core review admission and publication load no task-agent-host module
- `depends-on` ← `capability.verification.evals-checks` — Test Task Agent Host behavior through its source modules.
- `calls` ← `component.global-runtime-reconciliation.cli-root` — Load the herdr and events action bodies and the review runner after the peer-runtime selection guards

組件出向關係:

- `component.task-agent-host.events-cli`:
  - `calls` → `capability.organization.publication` — Publish the GitHub App hook config through core publication after explicit deployment approval.
- `component.task-agent-host.primary`:
  - `calls` → `capability.workflow-engine.execution-primitives` — Resolve the task repository and record task worktrees through the Git primitives. Hold task session locks, read and write immutable session artifacts, run hc through the hc client, read the notify secret key names, read the notify config, the delivery record and the notify file paths through the notify read contract, and build the next delivery record with its channel names, record types and empty record
  - `calls` → `component.execution-primitives.runtime-closeout` — Read core session identity and request results, and register worktree runtime bindings.
- `component.task-agent-host.primary-assets`:
  - 無。
- `component.task-agent-host.primary-cli`:
  - 無。
- `component.task-agent-host.review-runner`:
  - `reads` → `capability.workflow-engine.contract-assets` — Plugin → core: read the fleet role profile frontmatter rules and target overrides for the review host
  - `calls` → `capability.workflow-engine.execution-primitives` — Read and write immutable session artifacts, including the accepted-input proof, and read the host process identity
  - `calls` → `component.task-agent-host.primary` — Start, send to, collect from and close the reviewer task session, and read its binding and OAR observations
  - `calls` → `component.execution-primitives.runtime-closeout` — Check runtime identity and close or cancel the recorded review task session.
  - `calls` → `capability.organization.task-fleet` — Reserve admitted inbox context through read-only listing and commit exact delivery receipts only after positive accepted OAR input proof; unknown acceptance leaves delivery pending

### 1.5 組件結構

| 組件 | 名稱 | 規模量級 | 宣告入口 |
| --- | --- | --- | --- |
| `component.task-agent-host.events-cli` | Bot Events Command (cli) | `1–2` 個文件 / `100–200` 行 | 未宣告 |
| `component.task-agent-host.primary` | Herdr Task Session Host | `2–5` 個文件 / `1000–2000` 行 | 未宣告 |
| `component.task-agent-host.primary-assets` | Herdr Task Session Host (assets) | `2–5` 個文件 / `100–200` 行 | 未宣告 |
| `component.task-agent-host.primary-cli` | Herdr Task Session Host (cli) | `1–2` 個文件 / `100–200` 行 | 未宣告 |
| `component.task-agent-host.review-runner` | Reviewer Runner | `2–5` 個文件 / `500–1000` 行 | 未宣告 |

## 2. P2:端到端數據流

> **Proof**: `proven` (`sha256:727af34c75978aaef8cb8f03eb4ef69c1bb7dfc738c9452587568f4198446db5`); selectors `3/3`.

```mermaid
%%{init: {"theme":"base","themeVariables":{"background":"#0d1117","actorBkg":"#312e81","actorBorder":"#c4b5fd","actorTextColor":"#ffffff","signalColor":"#e5e7eb","signalTextColor":"#e5e7eb","labelBoxBkgColor":"#4c1d95","labelBoxBorderColor":"#c4b5fd","labelTextColor":"#ffffff","noteBkgColor":"#78350f","noteBorderColor":"#fcd34d","noteTextColor":"#ffffff","sequenceNumberColor":"#ffffff"}}}%%
sequenceDiagram
  autonumber
  participant p2_host_e62c1c09 as Task Agent Host
  participant p2_session_d4cd9053 as Herdr Task Session Host
  p2_host_e62c1c09->>p2_session_d4cd9053: Start the task agent hc terminal for one task and role and record its binding
  p2_host_e62c1c09->>p2_session_d4cd9053: Save the numbered request and its round marker before the prompt is delivered
  alt The provider writes the exact request result
  p2_host_e62c1c09->>p2_session_d4cd9053: Validate and ingest only the request-bound TaskResult
    Note over p2_host_e62c1c09: Return the collected result without acceptance authority
  else The send response is lost or delivery is unknown
  p2_host_e62c1c09->>p2_session_d4cd9053: Record the delivery as unknown and refuse a new round until the same request is inspected
    Note over p2_host_e62c1c09: Keep delivery unknown and never resend launch or accept
  end
```
<!-- END ARCHCONTEXT:generated target="projection_target.entity.capability-runtime-harness-task-agent-host" -->

## 3. P3:設計決策與不變量

### 3.1 必须保持的不变量

1. **Notify relay owns its terminal and install record.** `rh herdr notify install|start|uninstall` writes and reads the owner-only install record and `notify.env`; the relay runs as `rh-notify-relay` in an hc terminal with repo-harness labels (`src/effects/terminal/herdr-notify-install.ts`, `src/effects/terminal/notify-relay.ts`).
2. **Delivery follows labeled terminal events.** The relay reads the hc event stream, classifies blocked and done turns, and sends configured channel notifications without starting a model or exposing secret values (`src/effects/terminal/notify-relay.ts`).
3. **Peer-runtime guards action bodies.** The CLI root guards `herdr` and `events` with the `peer-runtime` selection before loading their action bodies (`src/cli/commands/herdr-actions.ts`, `src/cli/commands/events-actions.ts`). `events install` deploys the GitHub events Worker and publishes the App hook config through core publication.
4. **The review writer is retired.** The former review runner, OAR host, task-session writer and pre-prompt inbox are removed (#4359). Persisted task-session and workspace records keep their closeout readers under execution-primitives and workflow-state; the operator task execution view is removed.
5. **Shared event envelope.** The bot-event contract under `assets/herdr/github-events/` is owned by `component.execution-primitives.bot-event-contract`; this capability consumes it and defines no second envelope.

### 3.2 关键权衡

| 决策 | 权衡 |
| --- | --- |
| Notify relay runs as its own hc terminal process | Terminal completion events reach configured channels without the caller staying alive. Cost is a persistent labeled terminal that operators start and stop through `rh herdr notify`. |
| The herdr and events action bodies stay behind the peer-runtime guard | Core commands load no peer-runtime action module. Cost is an explicit selection or `rh update` when all plugins are recorded. |
| GitHub Events deployment uses core publication | The App hook config follows the same publication path as other hook configs. Cost is that deployment needs the explicit approval path. |

### 3.3 组件

| 组件 | 规模 | 职责 |
| --- | --- | --- |
| `component.task-agent-host.primary` | notify relay files | Owns the notify relay and its install record. |
| `component.task-agent-host.primary-cli` | `src/cli/commands/herdr-actions.ts` | Holds the guarded notify action bodies. |
| `component.task-agent-host.primary-assets` | `assets/herdr/**` except bot-event | Holds the hc event bridge assets. |
| `component.task-agent-host.events-cli` | `src/cli/commands/events-actions.ts` | Deploys the events Worker and publishes the App hook config. |

### 3.4 未決問題

- No open question is recorded for the notify relay and events command scope.

## 4. 歷史決策記錄(append-only)

### 从无 owner 到独立能力 (2026-10-11)

- P1：这些文件此前没有 capability owner。`src/effects/terminal/` 中只有 pm-dispatch 的 3 个文件有 owner。
- P2：主要提交：`d8c082b1`（tmux → Herdr）、`10764112`（共享的持久 task agent 生命周期）、#476（OAR 上的 generic review）、#500（notify 插件）、#582（release-matched Herdr skill）、#610（只读 reconcile）。
- P3：共享目录用显式单文件 include，不认领其他能力将要拥有的文件。

### Reviewer runner port (2026-11-02，#1352 slice B，PR #1375)

- 新建 `component.task-agent-host.review-runner`，include `src/effects/review-runner/**`。`oar-review-host.ts`、`pre-prompt-inbox.ts` 与 `pre-prompt-inbox-consumer.ts` 从 acceptance-review 移入，文件名改为 `task-*`。
- Acceptance review 的 pre-prompt inbox 职责移到本能力。`flow.acceptance-review.pre-prompt-inbox` 保留 ID，参与者改为 runner、task session、execution primitives 与 task fleet。
- 新增 relation：`relation.task-agent-host.review-runner`、`relation.task-agent-host.review-runner.primary`、`relation.task-agent-host.review-runner.execution-primitives`、`relation.task-agent-host.review-runner.task-fleet` 与 `relation.task-agent-host.deployed-on.oar-review-host`。
- `nextSessionRound` 与 `ensureSessionDirectory` 移到 `task-session-io.ts`。`locked` 移到锁模块，名为 `withCallerLock`。

### Retire the review round and OAR host (2026-12-20, #4359)

- Removed the acceptance-review round commands, reviewer runner, OAR review host, pre-prompt inbox, task-session writer, native-session writer and task runtime observation. `component.task-agent-host.review-runner` and its relations are deleted.
- This capability now owns the notify relay, its install record, the peer-runtime guarded herdr and events command bodies and the `assets/herdr` event bridge.

## Optimization Backlog

- Keep notify relay secret redaction and install-record writes in the effects primitive so every channel inherits them.
- No open optimization item is recorded for the retired task-session and review-runner paths.
