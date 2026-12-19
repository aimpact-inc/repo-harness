# verification/acceptance-review 架構文檔

<!-- BEGIN ARCHCONTEXT:generated target="projection_target.entity.capability-verification-acceptance-review" rendererVersion="archcontext.docs-renderer/v6" outputDigest="sha256:e08003e0188ac3cc3b038342e1e4126ba85acd5ac4104d94de49d8e64bba5d72" -->
> **狀態**:`active`
> **Capability ID**:`capability.verification.acceptance-review`(kind `capability`)
> **Matched Prefixes**:`src/core/review/**`、`src/effects/review/**`、`src/cli/commands/review.ts`、`scripts/acceptance-receipt.ts`、`scripts/change-assessment.ts`、`src/effects/admission/admission-store.ts`、`src/effects/admission/admission-source.ts`、`src/effects/admission/issue-goal.ts`、`src/effects/admission/control-admission.ts`、`src/effects/github/issues.ts`、`src/effects/github/policy.ts`
> **Local Contracts**:`AGENTS.md`、`CLAUDE.md`
> **事實優先級**:倉庫當前狀態 > 本文檔機器區 > 本文檔人工區。機器區(引言、§1、§2)由 ArchContext 從架構模型與源碼度量投影生成,手改會在下次投影被覆蓋。本文檔不記錄出處;本次投影所驗證的 commit 見 `docs/architecture/.projection-manifest.json`。

Runs the generic acceptance review through a persistent reviewer task agent and records one structured acceptance receipt.

## 1. P1:能力架構地圖

### 1.1 架構圖

```mermaid
flowchart LR
  p1_capability_organization_task_fleet_134b5125["Task Fleet"]:::component
  p1_capability_runtime_harness_hook_adapters_75a11743["Hook Adapters"]:::component
  p1_capability_runtime_harness_task_agent_host_d81dadb6["Task Agent Host"]:::component
  p1_capability_verification_acceptance_review_f80a24d6["Acceptance Review"]:::component
  p1_capability_workflow_engine_execution_primitives_b3033934["Execution Primitives"]:::component
  p1_component_acceptance_review_primary_b86fb286["Generic Review Round"]:::component
  p1_component_acceptance_review_primary_cli_16f323d1["Generic Review Round (cli)"]:::component
  p1_component_acceptance_review_primary_core_dad45fa1["Generic Review Round (core)"]:::component
  p1_component_acceptance_review_primary_scripts_fb66eb00["Generic Review Round (scripts)"]:::component
  p1_component_task_agent_host_primary_d8453f09["Herdr Task Session Host"]:::component
  p1_component_task_agent_host_review_runner_c2379e1e["Reviewer Runner"]:::component
  p1_capability_verification_acceptance_review_f80a24d6 -->|"Admit at most one persistent semantic review session per work package through the circuit breaker"| p1_capability_runtime_harness_hook_adapters_75a11743
  p1_capability_verification_acceptance_review_f80a24d6 -->|"Run one generic acceptance review round for an admitted review campaign"| p1_component_acceptance_review_primary_b86fb286
  p1_component_acceptance_review_primary_cli_16f323d1 -->|"Supply native Antigravity session access to the review collector at the CLI boundary."| p1_capability_workflow_engine_execution_primitives_b3033934
  p1_component_acceptance_review_primary_b86fb286 -->|"Hold an exclusive directory lock around one generic review run#44; and read and write immutable session artifacts and the reviewer process identity"| p1_capability_workflow_engine_execution_primitives_b3033934
  p1_component_acceptance_review_primary_b86fb286 -->|"Drive the persistent reviewer session through the runner port that task-agent-host implements#59; the CLI root injects a loader and guards the four runtime operations with peer-runtime#44; so core review admission and publication load no task-agent-host module"| p1_capability_runtime_harness_task_agent_host_d81dadb6
  p1_capability_runtime_harness_hook_adapters_75a11743 -->|"Read the diff fingerprint for mutation guards."| p1_capability_verification_acceptance_review_f80a24d6
  p1_capability_runtime_harness_task_agent_host_d81dadb6 -->|"Plugin → core: bind task sessions to the active review admission and its source#44; resolve the policy review base of the diff fingerprint#44; implement the reviewer runner port#44; and apply the review isolation policy in the OAR review host"| p1_capability_verification_acceptance_review_f80a24d6
  p1_capability_runtime_harness_task_agent_host_d81dadb6 -->|"Resolve the Pi executable for task review sessions."| p1_capability_runtime_harness_hook_adapters_75a11743
  p1_capability_runtime_harness_task_agent_host_d81dadb6 -->|"Start send and collect persistent Herdr task agents"| p1_component_task_agent_host_primary_d8453f09
  p1_component_task_agent_host_primary_d8453f09 -->|"Resolve the task repository and record task worktrees through the Git primitives. Hold task session locks#44; read and write immutable session artifacts#44; run hc through the hc client#44; read the notify secret key names#44; read the notify config#44; the delivery record and the notify file paths through the notify read contract#44; and build the next delivery record with its channel names#44; record types and empty record"| p1_capability_workflow_engine_execution_primitives_b3033934
  p1_capability_runtime_harness_task_agent_host_d81dadb6 -->|"Run the reviewer session#44; its OAR review host and its pre-prompt inbox companion for acceptance review"| p1_component_task_agent_host_review_runner_c2379e1e
  p1_component_task_agent_host_review_runner_c2379e1e -->|"Read and write immutable session artifacts#44; including the accepted-input proof#44; and read the host process identity"| p1_capability_workflow_engine_execution_primitives_b3033934
  p1_component_task_agent_host_review_runner_c2379e1e -->|"Start#44; send to#44; collect from and close the reviewer task session#44; and read its binding and OAR observations"| p1_component_task_agent_host_primary_d8453f09
  p1_component_task_agent_host_review_runner_c2379e1e -->|"Reserve admitted inbox context through read-only listing and commit exact delivery receipts only after positive accepted OAR input proof#59; unknown acceptance leaves delivery pending"| p1_capability_organization_task_fleet_134b5125
  p1_capability_organization_task_fleet_134b5125 -->|"Read the active review admission and verify the session and claim before sending or acknowledging task messages."| p1_capability_verification_acceptance_review_f80a24d6
  classDef actor fill:#111827,color:#ffffff,stroke:#f9fafb,stroke-width:2px
  classDef component fill:#075985,color:#ffffff,stroke:#bae6fd,stroke-width:2px
  classDef datastore fill:#3f6212,color:#ffffff,stroke:#d9f99d,stroke-width:2px
  classDef external fill:#7c2d12,color:#ffffff,stroke:#fed7aa,stroke-width:2px
```

- Proof: `proven` (`sha256:1a64d34acf60a74e0e322505ca9d7823c7110bc2e914a2925f34636148c65ee0`).
- Semantic nodes: `11`; declared relations: `15`.

### 1.2 模組職責表

| 宣告入口 | 錨點 | 職責 |
| --- | --- | --- |
| `entrypoint.acceptance-review.primary` | `src/cli/commands/review.ts#buildReviewCommand` | `sink.acceptance-review.primary` → `src/effects/review/generic-review.ts#runReviewRound`、`sink.acceptance-review.circuit-admission` → `src/cli/hook/circuit-breaker.ts#recordCircuitAttempt` |
| `entrypoint.acceptance-review.round` | `src/effects/review/generic-review.ts#runReviewRound` | `sink.acceptance-review.observe-admission` → `src/effects/review/acceptance-receipt.ts#acceptanceContext`、`sink.acceptance-review.packet` → `src/core/review/review-packet.ts#composeReviewPacket`、`sink.acceptance-review.validate-output` → `src/core/review/generic-review.ts#validateReviewOutput`、`sink.acceptance-review.record-receipt` → `src/effects/review/acceptance-receipt.ts#recordAcceptance`、`sink.acceptance-review.recover-companions` → `src/core/review/runner-port.ts#recoverCompanions` |
| `entrypoint.acceptance-review.round` | `src/effects/review/generic-review.ts#commitInbox` | `sink.acceptance-review.settle-companion` → `src/core/review/runner-port.ts#settleCompanion` |

組件入口:

- 組件均未宣告 `source.entrypoints`。

### 1.3 規模信號

- 規模量級:`20–50` 個文件 / `5000–10000` 行
- 匹配前綴:`src/core/review/**`、`src/effects/review/**`、`src/cli/commands/review.ts`、`scripts/acceptance-receipt.ts`、`scripts/change-assessment.ts`、`src/effects/admission/admission-store.ts`、`src/effects/admission/admission-source.ts`、`src/effects/admission/issue-goal.ts`、`src/effects/admission/control-admission.ts`、`src/effects/github/issues.ts`、`src/effects/github/policy.ts`
- 排除前綴:`src/core/review/module-review-prompt.ts`
- 推導:掃描 `source.include` 減 `source.exclude`,跳過 `.git/` 與 `node_modules/`,再按 1–2–5 階梯分桶。精確計數不入本文檔:量級足以回答「這個能力有多大」,而逐行計數會讓覆蓋範圍內任何一次源碼改動都改寫本文檔。

### 1.4 依賴邊界

出向關係:

- `calls` → `external.claude-code` — Run Claude Code as a sandboxed reviewer in the OAR review host.
- `calls` → `external.codex` — Run Codex as a sandboxed reviewer in the OAR review host.
- `deployed-on` → `process.oar-review-host` — Acceptance review runs review sessions in the OAR review host.
- `reads` → `external.github` — Read the GitHub repository identity and the admitted issue goal through gh under the manual external_sources policy
- `calls` → `capability.runtime-harness.hook-adapters` — Admit at most one persistent semantic review session per work package through the circuit breaker
- `depends-on` → `capability.organization.board` — Read seat settings and board review sources for review collection and publication.
- `depends-on` → `capability.workflow-engine.contract-assets` — Read task role profiles for review endpoints.
- `depends-on` → `capability.organization.publication` — Read merge policy and required check coverage for acceptance receipts.
- `calls` → `component.acceptance-review.primary` — Run one generic acceptance review round for an admitted review campaign

入向關係:

- `depends-on` ← `component.architecture.module-view` — Plugin → core: apply the shared review finding rules in module review prompts
- `depends-on` ← `capability.organization.board` — Resolve review model families for board review selection.
- `calls` ← `component.contract-assets.contract-worktree-lifecycle` — Locate the acceptance receipt and the protected Git runtime
- `calls` ← `component.contract-assets.planning-helpers` — Read the acceptance policy for planning helpers
- `depends-on` ← `capability.verification.evals-checks` — Test Acceptance Review behavior through its source modules.
- `depends-on` ← `capability.runtime-harness.evidence-ledger` — Read acceptance receipts and admission sources for attested evidence imports.
- `calls` ← `component.execution-primitives.runtime-closeout` — Validate the task claim reference of a session binding, and type requests, results and cleanup results with the runner port types
- `reads` ← `component.execution-primitives.task-session-record` — Type the task session record fields with the review runner port types: process proof, task agent spec and task session admission
- `depends-on` ← `capability.runtime-mcp.general-repo-access` — Use acceptance receipt and change assessment contracts in MCP tests.
- `calls` ← `component.global-runtime-reconciliation.cli-root` — Register the review command
- `depends-on` ← `capability.runtime-harness.hook-adapters` — Read the diff fingerprint for mutation guards.
- `reads` ← `component.mcp-sidecar.primary` — Read the check records and the change assessment record
- `depends-on` ← `capability.runtime-harness.operator` — Read and reobserve protected current review admission for exact session discovery and current goal context
- `reads` ← `component.operator.agents-configuration` — Plugin → core: validate review runtime ids against the declared review runtimes
- `calls` ← `capability.runtime-harness.task-agent-host` — Plugin → core: bind task sessions to the active review admission and its source, resolve the policy review base of the diff fingerprint, implement the reviewer runner port, and apply the review isolation policy in the OAR review host
- `calls` ← `capability.organization.task-fleet` — Read the active review admission and verify the session and claim before sending or acknowledging task messages.
- `depends-on` ← `capability.workflow-engine.workflow-state` — Read the diff fingerprint for Effective State.

組件出向關係:

- `component.acceptance-review.primary`:
  - `calls` → `capability.runtime-harness.evidence-ledger` — Canonicalize review records and load verification execution results
  - `calls` → `capability.workflow-engine.execution-primitives` — Hold an exclusive directory lock around one generic review run, and read and write immutable session artifacts and the reviewer process identity
  - `calls` → `capability.runtime-harness.task-agent-host` — Drive the persistent reviewer session through the runner port that task-agent-host implements; the CLI root injects a loader and guards the four runtime operations with peer-runtime, so core review admission and publication load no task-agent-host module
  - `reads` → `capability.workflow-engine.workflow-state` — Observe Git and files read-only and resolve the workflow profile for the review subject
- `component.acceptance-review.primary-cli`:
  - `depends-on` → `capability.workflow-engine.execution-primitives` — Supply native Antigravity session access to the review collector at the CLI boundary.
- `component.acceptance-review.primary-core`:
  - 無。
- `component.acceptance-review.primary-scripts`:
  - 無。

### 1.5 組件結構

| 組件 | 名稱 | 規模量級 | 宣告入口 |
| --- | --- | --- | --- |
| `component.acceptance-review.primary` | Generic Review Round | `10–20` 個文件 / `2000–5000` 行 | 未宣告 |
| `component.acceptance-review.primary-cli` | Generic Review Round (cli) | `1–2` 個文件 / `100–200` 行 | 未宣告 |
| `component.acceptance-review.primary-core` | Generic Review Round (core) | `10–20` 個文件 / `2000–5000` 行 | 未宣告 |
| `component.acceptance-review.primary-scripts` | Generic Review Round (scripts) | `2–5` 個文件 / `200–500` 行 | 未宣告 |

## 2. P2:端到端數據流

> **Proof**: `proven` (`sha256:1a64d34acf60a74e0e322505ca9d7823c7110bc2e914a2925f34636148c65ee0`); selectors `16/16`.

```mermaid
%%{init: {"theme":"base","themeVariables":{"background":"#0d1117","actorBkg":"#312e81","actorBorder":"#c4b5fd","actorTextColor":"#ffffff","signalColor":"#e5e7eb","signalTextColor":"#e5e7eb","labelBoxBkgColor":"#4c1d95","labelBoxBorderColor":"#c4b5fd","labelTextColor":"#ffffff","noteBkgColor":"#78350f","noteBorderColor":"#fcd34d","noteTextColor":"#ffffff","sequenceNumberColor":"#ffffff"}}}%%
sequenceDiagram
  autonumber
  participant p2_round_ef1b7069 as Generic Review Round
  participant p2_host_e62c1c09 as Task Agent Host
  participant p2_runner_4c5ce8b1 as Reviewer Runner
  participant p2_session_d4cd9053 as Herdr Task Session Host
  participant p2_artifacts_6f1976ed as Execution Primitives
  participant p2_inbox_44cb8de0 as Task Fleet
  p2_host_e62c1c09->>p2_runner_4c5ce8b1: When review sends a request through the runner port#44; reserve exact bounded request and native-session context without writing a delivery receipt
  p2_host_e62c1c09->>p2_runner_4c5ce8b1: Read and validate the reserved companion before prompting#59; consumption does not deliver messages
  p2_host_e62c1c09->>p2_runner_4c5ce8b1: Pass input-scoped OAR snapshots to the accepted-proof recorder#59; ACK alone is not proof
  alt The exact native host accepted this request and companion under current admission
  p2_runner_4c5ce8b1->>p2_artifacts_6f1976ed: Persist the immutable accepted-input proof only after exact request#44; native identity and OAR control checks
  p2_round_ef1b7069->>p2_host_e62c1c09: The owner asks the runner to settle the request's companion during and after the round
  p2_round_ef1b7069->>p2_host_e62c1c09: A later round recovers accepted companions of earlier rounds without resending the prompt
  p2_host_e62c1c09->>p2_runner_4c5ce8b1: The runner resumes the bounded commit for the settled request
  p2_runner_4c5ce8b1->>p2_session_d4cd9053: Read the exact OAR observation and compare accepted input#44; native provider#44; request and proof sequence before delivery
  p2_runner_4c5ce8b1->>p2_inbox_44cb8de0: Commit the existing inbox delivery receipt with the exact controlled-request reference and reobserve its result
    Note over p2_inbox_44cb8de0: Return committed delivery receipts#59; provider claim and issue authority remain unchanged
  else Positive acceptance proof is absent or the send outcome remains unknown
  p2_runner_4c5ce8b1->>p2_session_d4cd9053: Resolve the exact bound session#59; without an accepted proof return pending before any delivery write
    Note over p2_round_ef1b7069: Leave messages pending#59; do not replay the prompt or infer delivery from ACK#44; timeout or a missing result
  end
```

```mermaid
%%{init: {"theme":"base","themeVariables":{"background":"#0d1117","actorBkg":"#312e81","actorBorder":"#c4b5fd","actorTextColor":"#ffffff","signalColor":"#e5e7eb","signalTextColor":"#e5e7eb","labelBoxBkgColor":"#4c1d95","labelBoxBorderColor":"#c4b5fd","labelTextColor":"#ffffff","noteBkgColor":"#78350f","noteBorderColor":"#fcd34d","noteTextColor":"#ffffff","sequenceNumberColor":"#ffffff"}}}%%
sequenceDiagram
  autonumber
  participant p2_capability_4262990f as Acceptance Review
  participant p2_round_ef1b7069 as Generic Review Round
  participant p2_circuit_breaker_205713e7 as Hook Adapters
  p2_capability_4262990f->>p2_round_ef1b7069: The review command starts one round for the admitted review campaign and verification evidence
  p2_capability_4262990f->>p2_circuit_breaker_205713e7: Admit at most one persistent semantic review session per work package
  p2_capability_4262990f->>p2_round_ef1b7069: Compose and save the complete review packet before the reviewer starts
  alt Reviewer output is valid
  p2_capability_4262990f->>p2_round_ef1b7069: Record the AcceptanceReceipt with the PASS or FAIL disposition
    Note over p2_capability_4262990f: Return accepted or rejected with the receipt
  else Review admission or issue goal is not current
  p2_capability_4262990f->>p2_round_ef1b7069: Read the protected admission and reobserve the provider issue goal before the packet and again before the request is sent
    Note over p2_capability_4262990f: Refuse the round without a review request or a receipt when the admission is missing#44; expired#44; revoked or replaced#44; or the goal changed
  else Reviewer output is malformed or inconsistent
  p2_capability_4262990f->>p2_round_ef1b7069: Reject output that breaks the closed schema or leaves a prior finding unaddressed
    Note over p2_capability_4262990f: Fail the round without a receipt
  end
```
<!-- END ARCHCONTEXT:generated target="projection_target.entity.capability-verification-acceptance-review" -->

## 3. P3:設計決策與不變量

### 3.1 必须保持的不变量

1. **一个验收来源。** `acceptancePolicySource()` 只返回 `'generic-review'`（`src/core/review/acceptance-receipt.ts#acceptancePolicySource`）。旧的 direct cross-review 运行路径已删除，没有 alias（PR #484）。
2. **Receipt 只在当前 review admission 与 issue goal 下记录。** `review admit` 写入上游 Bot 已授权的 approval，`review revoke` 按 `expectedRevision` 与预期 `grant_sha256` 撤销它（`src/effects/admission/admission-store.ts#revokeActiveReviewAdmission`）。`recordAcceptance` 与 `verifyAcceptance` 重新观察 protected admission 与 GitHub issue goal（`src/effects/review/acceptance-receipt.ts`）；缺失、过期、撤销、替换或 goal 改变时失败。
3. **Receipt 验证是关闭的。** `validateAcceptanceReceiptAgainstPolicy` 校验协议字段、仓库、策略、base、required-check coverage 与验证证据，任何身份缺失都失败。
4. **每个 receipt 有一条不可变记录。** 每次后来的 review 替换 `acceptance.latest.json`；`persistAcceptanceReceiptRecord` 用该 receipt 自己的字节写一条记录，路径是 `~/.repo-harness/gates/<hash>/acceptance-receipts/<digest>.json`（`src/effects/review/acceptance-receipt-store.ts#acceptanceReceiptRecordPath`）。写入只创建新文件；`readAcceptanceReceiptRecord` 拒绝非普通文件、symlink 和超过 1 MiB 的记录，并检查字节摘要。
5. **模型关系来自唯一家族表。** `modelRelation` 与 Receipt 的 `model_relation` 使用 `src/core/review/model-family.ts#modelFamily`；只有 `different-family` 算跨模型 review，未观测模型或家族表外的模型为 `unknown`。`rh review collect` 从 seat session log 取该 review turn 的模型并写入 receipt，无法唯一观察时记录 null，日志值覆盖 reviewer 自报值。
6. **Publish 与 collect 共用同一路径。** `rh review publish` 与 `rh review collect` 写出 acceptance claim、一条 COMMENT PR review 和 acceptance record；两者在每步前确认 live PR head，未知或部分发布以出口码 5 失败（`src/effects/review/review-publish.ts`、`src/effects/review/review-publish-gh.ts`、`src/effects/review/review-collect.ts`）。
7. **receipt 库代码在 `src`。** 纯规则在 `src/core/review/acceptance-receipt.ts`。存储、上下文观察和 CLI 逻辑在 `src/effects/review/acceptance-receipt.ts`。`scripts/acceptance-receipt.ts` 是薄 CLI 外壳：它重新导出 effects 模块，并调用 `runAcceptanceReceiptCli`。`src` 不导入 `scripts/`（`rh rules check StateBoundaries` 检查这条规则）。`assets/templates/helpers/` 只投影 `capability-resolver.ts`。
8. **没有 reviewer 进程由本 capability 启动。** 旧的 review round、runner port、packet、隔离与 OAR host 已删除（#4359）；board review 启动 seat，receipt 经 publish 或 collect 进入同一校验路径。

### 3.2 关键权衡

| 决策 | 权衡 |
| --- | --- |
| Acceptance review starts no reviewer process | The round commands, runner, packet, isolation and OAR host are removed (#4359); `rh board review` starts the seat and `rh review publish` or `rh review collect` publishes its receipt. Cost is that collection needs a seat session record. |
| 每个 receipt 一条不可变记录，latest 指针替换 | 保留每次核查证据与摘要；代价是目录有界扫描与清理需要策略。 |
| change assessment 只用最终 subject 和 policy base | 选择结果可以复算，hook 历史和模型输出不能改变路由（`evals-checks.md` 的 Change Assessment v1 小节）。代价是缺少 policy 或 base 时验证直接失败。 |
| module review prompt builder 归 operator（#1365） | 本 capability 与 `component.acceptance-review.primary-core` 用 `source.exclude` 去掉 `src/core/review/module-review-prompt.ts`，文件归 `component.operator.architecture-view-core`。operator 对本 capability 只剩 plugin → core 依赖：finding 规则与 severity bar。 |

### 3.3 开放问题

- `src/effects/review/acceptance-receipt.ts` 约 1,200 行。它包含 receipt、waiver、archive projection 和 verification evidence 四类权威，还包含 CLI 逻辑。这些职责为什么在一个文件里，没有记录。

## 4. 歷史決策記錄(append-only)

### Generic review 取代 Claude 专用 review 命令（2026-10-03，PR #476、PR #484）

- `rh review` 通过 Herdr task-agent 和 OAR SDK 运行 fleet `deep-reasoner` 角色。
- 旧的 Claude 专用 review 命令只留下 fail-closed stub。PR #484 删除三个 direct cross-review 文件。

### packet 先于 reviewer 启动保存（2026-10-06，PR #578）

- P2 顺序：生成 packet，保存，准备隔离和凭据，启动 reviewer，复查 context，然后提交请求。
- 不重放未知的投递。

### 建立 capability 节点（2026-10-11）

- 新建 `capability.verification.acceptance-review` 和 `component.acceptance-review.primary`。
- include 使用 `src/core/review/**` 和 `src/effects/review/**` 两个目录 glob。在 main 上，这两个目录的文件都没有 owner。operator 分支上有一个未合并的 `module-review-prompt.ts` 显式条目。该条目已删除，文件归本 capability。
- flow `flow.acceptance-review.primary` 的 5 个 selector 都是 CodeGraph 中的直接调用。

### module review prompt builder 归 operator（2026-11-02，#1365）

- `src/core/review/module-review-prompt.ts` 归 `component.operator.architecture-view-core`，文件路径不变。capability 删除"为 module CLI 与 operator 架构视图构建有界 module review prompt"这条职责，该职责移到 architecture-view-core。
- 删除 `relation.acceptance-review.imports.secret-patterns`：本 capability 只有这个文件导入 secret patterns。

### reviewer runner port（2026-11-02，#1352 slice B，PR #1375）

- 新增 `src/core/review/runner-port.ts`，只有类型。Task 线上类型、`ReviewHostSpec` 和隔离类型在这里只有一个定义。
- 曾经的 reviewer host、pre-prompt inbox 与 runner 文件归 task-agent-host 的 review-runner 目录（已在 #4359 删除）。
- 删除 entrypoint `inbox-host`、`inbox-proof`、`inbox-commit` 和 round 的两个 inbox sink。Round 新增 sink `recover-companions` 和 `settle-companion`，两者指向 port。
- 删除 `relation.acceptance-review.primary.task-fleet`：本能力不再调用 task fleet。`relation.acceptance-review.primary.task-agent-host` 保留，intent 改为经过 port 的运行时调用。
- 决策要求删除 `runtime.status`。它保留为 port 操作 `status`，因为 `review status` 用它输出 `lifecycle`，测试断言这个字段（#1352 评论）。

### Retire the review round and OAR host (2026-12-20, #4359)

- Removed the review round, status, close and cancel commands, the runner port implementation, the review packet, the isolation policy, the task-session writer and the OAR review host.
- Removed `component.task-agent-host.review-runner`, `process.oar-review-host`, the pre-prompt inbox flow and the task-agent-host request flow. Added live entrypoint sinks for admit, revoke, publish and collect; `rh review publish` and `rh review collect` remain the receipt publication path.
- `REVIEW_MAX_ROUNDS`, `REVIEW_TIMEOUT_MS`, `validateReviewOutput` and `composeReviewPacket` are retired with their callers.

## Optimization Backlog

- `src/effects/review/diff-fingerprint.ts` 可以归 workflow-state（归属提议 §4）。`src/core/review/module-review-prompt.ts` 已归 operator（#1365）。
- `src/effects/review/acceptance-receipt.ts` 可以按 receipt、waiver、archive projection 和 verification observation 拆分。拆分前需要先确认 §3.3 的原因。
- 本 capability 现在只有一个组件。源码有三个可分的职责：change assessment（`src/*/review/change-assessment.ts`）、receipt（`src/core/review/acceptance-receipt.ts`、`src/effects/review/acceptance-receipt.ts`）与 receipt publication（`src/effects/review/review-publish.ts`、`review-publish-gh.ts`、`review-collect.ts`）。需要独立 owner 时再拆。
