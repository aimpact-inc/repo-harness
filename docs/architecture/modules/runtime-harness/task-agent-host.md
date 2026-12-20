# runtime-harness/task-agent-host 架構文檔

<!-- BEGIN ARCHCONTEXT:generated target="projection_target.entity.capability-runtime-harness-task-agent-host" rendererVersion="archcontext.docs-renderer/v6" outputDigest="sha256:0db6311c1e6bb452b3152237a48302ca31a7b58ab6b1ad92b33d1faf75e7017a" -->
> **狀態**:`active`
> **Capability ID**:`capability.runtime-harness.task-agent-host`(kind `capability`)
> **Matched Prefixes**:`assets/herdr/**`、`src/effects/terminal/herdr-notify-install.ts`、`src/effects/terminal/notify-relay.ts`、`src/cli/commands/herdr-actions.ts`、`src/cli/commands/events-actions.ts`
> **Local Contracts**:`AGENTS.md`、`CLAUDE.md`
> **事實優先級**:倉庫當前狀態 > 本文檔機器區 > 本文檔人工區。機器區(引言、§1、§2)由 ArchContext 從架構模型與源碼度量投影生成,手改會在下次投影被覆蓋。本文檔不記錄出處;本次投影所驗證的 commit 見 `docs/architecture/.projection-manifest.json`。

Installs and runs the notify relay in hc terminals and owns the peer-runtime guarded herdr and events command bodies and assets/herdr event bridge.

## 1. P1:能力架構地圖

### 1.1 架構圖

```mermaid
flowchart LR
  p1_capability_runtime_harness_task_agent_host_d81dadb6["Herdr Notify Relay and Events"]:::component
  p1_component_task_agent_host_events_cli_05ad084f["Bot Events Command (cli)"]:::component
  p1_component_task_agent_host_primary_d8453f09["Herdr Notify Relay"]:::component
  p1_component_task_agent_host_primary_assets_5212098e["Herdr Notify Relay and Events (assets)"]:::component
  p1_component_task_agent_host_primary_cli_1076e150["Herdr Notify Relay (cli)"]:::component
  p1_external_herdr_core_ae42db47["herdr-core (hc)"]:::external
  p1_capability_runtime_harness_task_agent_host_d81dadb6 -->|"Run the notify relay with hc run#44; read and list its terminal#44; kill and remove it#44; and follow hc events in the relay"| p1_external_herdr_core_ae42db47
  p1_capability_runtime_harness_task_agent_host_d81dadb6 -->|"Install and run the notify relay and its install record"| p1_component_task_agent_host_primary_d8453f09
  classDef actor fill:#111827,color:#ffffff,stroke:#f9fafb,stroke-width:2px
  classDef component fill:#075985,color:#ffffff,stroke:#bae6fd,stroke-width:2px
  classDef datastore fill:#3f6212,color:#ffffff,stroke:#d9f99d,stroke-width:2px
  classDef external fill:#7c2d12,color:#ffffff,stroke:#fed7aa,stroke-width:2px
```

- Proof: `proven` (`sha256:99a4ce5cc6fa5b2c64914700561ed19d9308931a6b1836dbb3f3b132bd87ca90`).
- Semantic nodes: `6`; declared relations: `2`.

### 1.2 模組職責表

| 宣告入口 | 錨點 | 職責 |
| --- | --- | --- |
| `entrypoint.task-agent-host.notify-install` | `src/cli/commands/herdr-actions.ts#startRelay` | `sink.task-agent-host.relay-start` → `src/effects/terminal/herdr-core.ts#hcRun`、`sink.task-agent-host.install-record` → `src/effects/terminal/herdr-notify-install.ts#writeNotifyInstallRecord` |
| `entrypoint.task-agent-host.notify-relay` | `src/effects/terminal/notify-relay.ts#runNotifyRelay` | `sink.task-agent-host.create-relay` → `src/effects/terminal/notify-relay.ts#createNotifyRelay` |
| `entrypoint.task-agent-host.notify-relay` | `src/effects/terminal/notify-relay.ts#createNotifyRelay` | `sink.task-agent-host.deliver-event` → `src/effects/terminal/notify-relay.ts#sendTargetBodies` |
| `entrypoint.task-agent-host.notify-relay-cli` | `src/cli/commands/herdr-actions.ts#relayNotify` | `sink.task-agent-host.run-relay` → `src/effects/terminal/notify-relay.ts#runNotifyRelay` |

組件入口:

- 組件均未宣告 `source.entrypoints`。

### 1.3 規模信號

- 規模量級:`5–10` 個文件 / `1000–2000` 行
- 匹配前綴:`assets/herdr/**`、`src/effects/terminal/herdr-notify-install.ts`、`src/effects/terminal/notify-relay.ts`、`src/cli/commands/herdr-actions.ts`、`src/cli/commands/events-actions.ts`
- 排除前綴:`assets/herdr/github-events/bot-event.mjs`、`assets/herdr/github-events/bot-event.d.mts`
- 推導:掃描 `source.include` 減 `source.exclude`,跳過 `.git/` 與 `node_modules/`,再按 1–2–5 階梯分桶。精確計數不入本文檔:量級足以回答「這個能力有多大」,而逐行計數會讓覆蓋範圍內任何一次源碼改動都改寫本文檔。

### 1.4 依賴邊界

出向關係:

- `deployed-on` → `process.notify-relay` — The notify relay process runs the live relay code
- `calls` → `capability.runtime-harness.evidence-ledger` — Hash secret and redaction values with the shared evidence sha256 helper
- `calls` → `external.herdr-core` — Run the notify relay with hc run, read and list its terminal, kill and remove it, and follow hc events in the relay
- `depends-on` → `capability.organization.board` — Read board blocked-turn classification and autopilot park categories for notification delivery
- `calls` → `component.task-agent-host.primary` — Install and run the notify relay and its install record

入向關係:

- `depends-on` ← `capability.verification.evals-checks` — Test Task Agent Host behavior through its source modules.
- `calls` ← `component.global-runtime-reconciliation.cli-root` — Load the herdr and events action bodies after the peer-runtime selection gates

組件出向關係:

- `component.task-agent-host.events-cli`:
  - `calls` → `capability.organization.publication` — Publish the GitHub App hook config through core publication after explicit deployment approval.
- `component.task-agent-host.primary`:
  - `calls` → `capability.workflow-engine.execution-primitives` — Read the notify config and secret key names, build delivery records, and run hc through the hc client
- `component.task-agent-host.primary-assets`:
  - 無。
- `component.task-agent-host.primary-cli`:
  - 無。

### 1.5 組件結構

| 組件 | 名稱 | 規模量級 | 宣告入口 |
| --- | --- | --- | --- |
| `component.task-agent-host.events-cli` | Bot Events Command (cli) | `1–2` 個文件 / `100–200` 行 | 未宣告 |
| `component.task-agent-host.primary` | Herdr Notify Relay | `2–5` 個文件 / `500–1000` 行 | 未宣告 |
| `component.task-agent-host.primary-assets` | Herdr Notify Relay and Events (assets) | `2–5` 個文件 / `100–200` 行 | 未宣告 |
| `component.task-agent-host.primary-cli` | Herdr Notify Relay (cli) | `1–2` 個文件 / `100–200` 行 | 未宣告 |

## 2. P2:端到端數據流

> **Proof**: `proven` (`sha256:99a4ce5cc6fa5b2c64914700561ed19d9308931a6b1836dbb3f3b132bd87ca90`); selectors `5/5`.

```mermaid
%%{init: {"theme":"base","themeVariables":{"background":"#0d1117","actorBkg":"#312e81","actorBorder":"#c4b5fd","actorTextColor":"#ffffff","signalColor":"#e5e7eb","signalTextColor":"#e5e7eb","labelBoxBkgColor":"#4c1d95","labelBoxBorderColor":"#c4b5fd","labelTextColor":"#ffffff","noteBkgColor":"#78350f","noteBorderColor":"#fcd34d","noteTextColor":"#ffffff","sequenceNumberColor":"#ffffff"}}}%%
sequenceDiagram
  autonumber
  participant p2_capability_4262990f as Herdr Notify Relay and Events
  participant p2_relay_7541331c as Herdr Notify Relay
  participant p2_hc_56be19f0 as herdr-core (hc)
  p2_capability_4262990f->>p2_hc_56be19f0: Start the labeled notify relay in an hc terminal with hc run
  p2_capability_4262990f->>p2_relay_7541331c: Write the notify install record for the running relay
  p2_capability_4262990f->>p2_relay_7541331c: Run the relay command in the notify terminal
  p2_capability_4262990f->>p2_relay_7541331c: Create the relay state machine that receives hc terminal events
  p2_capability_4262990f->>p2_relay_7541331c: Send one blocked or done terminal event to each configured channel
  alt The relay delivers one terminal event to the configured channels
  p2_capability_4262990f->>p2_relay_7541331c: Post the event bodies to the selected channel targets
    Note over p2_capability_4262990f: Record the delivery attempt and keep following hc events
  else The relay command reports an invalid home or an ended hc event stream
  p2_capability_4262990f->>p2_relay_7541331c: Exit with status 1 when the home is not absolute or the hc event stream ends
    Note over p2_capability_4262990f: Report the error and stop the relay without restarting it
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

- 新建 `component.task-agent-host.review-runner`，include `src/effects/review-runner/**`。`oar-review-host.ts`、`pre-prompt-inbox.ts` 与 `pre-prompt-inbox-consumer.ts` 从 acceptance-review 移入，文件名改为 `task-*`。（这些文件和组件已在 #4359 删除。）
- Acceptance review 的 pre-prompt inbox 职责移到本能力。`flow.acceptance-review.pre-prompt-inbox` 保留 ID，参与者改为 runner、task session、execution primitives 与 task fleet。（该 flow 已在 #4359 删除。）
- 新增 relation：`relation.task-agent-host.review-runner`、`relation.task-agent-host.review-runner.primary`、`relation.task-agent-host.review-runner.execution-primitives`、`relation.task-agent-host.review-runner.task-fleet` 与 `relation.task-agent-host.deployed-on.oar-review-host`。（这些 relation 已在 #4359 删除。）
- `nextSessionRound` 与 `ensureSessionDirectory` 移到 `task-session-io.ts`。`locked` 移到锁模块，名为 `withCallerLock`。

### Retire the review round and OAR host (2026-12-20, #4359)

- Removed the acceptance-review round commands, reviewer runner, OAR review host, pre-prompt inbox, task-session writer, native-session writer and task runtime observation. `component.task-agent-host.review-runner` and its relations are deleted.
- This capability now owns the notify relay, its install record, the peer-runtime guarded herdr and events command bodies and the `assets/herdr` event bridge.

## Optimization Backlog

- Keep notify relay secret redaction and install-record writes in the effects primitive so every channel inherits them.
- No open optimization item is recorded for the retired task-session and review-runner paths.
