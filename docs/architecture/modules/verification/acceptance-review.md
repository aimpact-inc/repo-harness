# verification/acceptance-review 架構文檔

<!-- BEGIN ARCHCONTEXT:generated target="projection_target.entity.capability-verification-acceptance-review" rendererVersion="archcontext.docs-renderer/v6" outputDigest="sha256:d944bce684f6a82e9ccb9d786629e08f535bf4806c1d53aa30e53ab2089ad682" -->
> **狀態**:`active`
> **Capability ID**:`capability.verification.acceptance-review`(kind `capability`)
> **Matched Prefixes**:`src/core/review/**`、`src/effects/review/**`、`src/cli/commands/review.ts`、`scripts/acceptance-receipt.ts`、`scripts/change-assessment.ts`、`src/effects/admission/admission-store.ts`、`src/effects/admission/admission-source.ts`、`src/effects/admission/issue-goal.ts`、`src/effects/admission/control-admission.ts`、`src/effects/github/issues.ts`、`src/effects/github/policy.ts`
> **Local Contracts**:`AGENTS.md`、`CLAUDE.md`
> **事實優先級**:倉庫當前狀態 > 本文檔機器區 > 本文檔人工區。機器區(引言、§1、§2)由 ArchContext 從架構模型與源碼度量投影生成,手改會在下次投影被覆蓋。本文檔不記錄出處;本次投影所驗證的 commit 見 `docs/architecture/.projection-manifest.json`。

Verifies and publishes structured acceptance receipts under policy-scoped review admissions and collects receipts from review seats.

## 1. P1:能力架構地圖

### 1.1 架構圖

```mermaid
flowchart LR
  p1_capability_verification_acceptance_review_f80a24d6["Acceptance Review"]:::component
  p1_component_acceptance_review_primary_b86fb286["Acceptance Review"]:::component
  p1_component_acceptance_review_primary_cli_16f323d1["Acceptance Review (cli)"]:::component
  p1_component_acceptance_review_primary_core_dad45fa1["Acceptance Review (core)"]:::component
  p1_component_acceptance_review_primary_scripts_fb66eb00["Acceptance Review (scripts)"]:::component
  p1_capability_verification_acceptance_review_f80a24d6 -->|"Publish#44; collect#44; admit and revoke acceptance review receipts"| p1_component_acceptance_review_primary_b86fb286
  classDef actor fill:#111827,color:#ffffff,stroke:#f9fafb,stroke-width:2px
  classDef component fill:#075985,color:#ffffff,stroke:#bae6fd,stroke-width:2px
  classDef datastore fill:#3f6212,color:#ffffff,stroke:#d9f99d,stroke-width:2px
  classDef external fill:#7c2d12,color:#ffffff,stroke:#fed7aa,stroke-width:2px
```

- Proof: `proven` (`sha256:fef866d45b0da0768dff1efae27e415e287ae729c4d388a5d3616fc2aca5c580`).
- Semantic nodes: `5`; declared relations: `1`.

### 1.2 模組職責表

| 宣告入口 | 錨點 | 職責 |
| --- | --- | --- |
| `entrypoint.acceptance-review.primary` | `src/cli/commands/review.ts#buildReviewCommand` | `sink.acceptance-review.admit` → `src/effects/admission/control-admission.ts#approveDelegatedReviewAdmission`、`sink.acceptance-review.revoke` → `src/effects/admission/admission-store.ts#revokeActiveReviewAdmission`、`sink.acceptance-review.publish` → `src/effects/review/review-publish.ts#publishReview`、`sink.acceptance-review.collect` → `src/effects/review/review-collect.ts#collectReview` |

組件入口:

- 組件均未宣告 `source.entrypoints`。

### 1.3 規模信號

- 規模量級:`20–50` 個文件 / `5000–10000` 行
- 匹配前綴:`src/core/review/**`、`src/effects/review/**`、`src/cli/commands/review.ts`、`scripts/acceptance-receipt.ts`、`scripts/change-assessment.ts`、`src/effects/admission/admission-store.ts`、`src/effects/admission/admission-source.ts`、`src/effects/admission/issue-goal.ts`、`src/effects/admission/control-admission.ts`、`src/effects/github/issues.ts`、`src/effects/github/policy.ts`
- 排除前綴:`src/core/review/module-review-prompt.ts`
- 推導:掃描 `source.include` 減 `source.exclude`,跳過 `.git/` 與 `node_modules/`,再按 1–2–5 階梯分桶。精確計數不入本文檔:量級足以回答「這個能力有多大」,而逐行計數會讓覆蓋範圍內任何一次源碼改動都改寫本文檔。

### 1.4 依賴邊界

出向關係:

- `reads` → `external.github` — Read the GitHub repository identity and the admitted issue goal through gh under the manual external_sources policy
- `calls` → `capability.runtime-harness.hook-adapters` — Declare the review command environment and its local or both-host execution scope
- `depends-on` → `capability.organization.board` — Read seat settings and Board review sources for collection and publication. Reuse the Board proposal resolver, launch format, seat session record and private worktree input checks for cosign. Ask the Supervisor through the mailbox client to verify scope growth for a seat.
- `depends-on` → `capability.organization.publication` — Read merge policy and required check coverage for acceptance receipts.
- `calls` → `component.acceptance-review.primary` — Publish, collect, admit and revoke acceptance review receipts

入向關係:

- `depends-on` ← `component.architecture.module-view` — Plugin → core: apply the shared review finding rules in module review prompts
- `depends-on` ← `capability.organization.board` — Resolve model families for review selection. Use the cosign contract and replay verified decision evidence during review planning.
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
- `depends-on` ← `capability.runtime-harness.operator` — Read the operator server defaults and the review runtime ids. Parse host session logs for the conversation view with the shared session-log parser; the view reads no review evidence and its display filter does not change that parser.
- `reads` ← `component.operator.agents-configuration` — Plugin → core: validate review runtime ids against the declared review runtimes
- `depends-on` ← `capability.workflow-engine.workflow-state` — Read the diff fingerprint for Effective State.

組件出向關係:

- `component.acceptance-review.primary`:
  - `calls` → `capability.runtime-harness.evidence-ledger` — Canonicalize review records and load verification execution results
  - `calls` → `capability.workflow-engine.execution-primitives` — Read hc board ports and hold publication directory locks. Check private cosign files and lock each subject for exclusive creation.
  - `reads` → `capability.workflow-engine.workflow-state` — Resolve the workflow profile and policy for change assessment and review publication
- `component.acceptance-review.primary-cli`:
  - `depends-on` → `capability.workflow-engine.execution-primitives` — Supply native Antigravity session access to the review collector at the CLI boundary.
- `component.acceptance-review.primary-core`:
  - `depends-on` → `capability.workflow-engine.execution-primitives` — Refuse secrets and private text in a cosign document with the shared review input redaction and public text checks.
- `component.acceptance-review.primary-scripts`:
  - 無。

### 1.5 組件結構

| 組件 | 名稱 | 規模量級 | 宣告入口 |
| --- | --- | --- | --- |
| `component.acceptance-review.primary` | Acceptance Review | `20–50` 個文件 / `5000–10000` 行 | 未宣告 |
| `component.acceptance-review.primary-cli` | Acceptance Review (cli) | `1–2` 個文件 / `50–100` 行 | 未宣告 |
| `component.acceptance-review.primary-core` | Acceptance Review (core) | `10–20` 個文件 / `2000–5000` 行 | 未宣告 |
| `component.acceptance-review.primary-scripts` | Acceptance Review (scripts) | `2–5` 個文件 / `200–500` 行 | 未宣告 |

### 1.6 架構決策 (ADR)

- [Decouple issue-flow seat roles, Magpie-vs-native model catalog, sub-agent topology, and pre-dispatch bundling](../../../adr/ADR-0006-issue-flow-seat-model-decoupling.md) (`ADR-0006-issue-flow-seat-model-decoupling`)

## 2. P2:端到端數據流

> **Proof**: `proven` (`sha256:fef866d45b0da0768dff1efae27e415e287ae729c4d388a5d3616fc2aca5c580`); selectors `4/4`.

```mermaid
%%{init: {"theme":"base","themeVariables":{"background":"#0d1117","actorBkg":"#312e81","actorBorder":"#c4b5fd","actorTextColor":"#ffffff","signalColor":"#e5e7eb","signalTextColor":"#e5e7eb","labelBoxBkgColor":"#4c1d95","labelBoxBorderColor":"#c4b5fd","labelTextColor":"#ffffff","noteBkgColor":"#78350f","noteBorderColor":"#fcd34d","noteTextColor":"#ffffff","sequenceNumberColor":"#ffffff"}}}%%
sequenceDiagram
  autonumber
  participant p2_capability_4262990f as Acceptance Review
  participant p2_review_fe82cb22 as Acceptance Review
  p2_capability_4262990f->>p2_review_fe82cb22: Apply the trusted delegated review admission under the upstream authorization
  p2_capability_4262990f->>p2_review_fe82cb22: Revoke the exact active review grant requested by the upstream Bot
  p2_capability_4262990f->>p2_review_fe82cb22: Publish one receipt as an acceptance claim#44; COMMENT review and acceptance record
  p2_capability_4262990f->>p2_review_fe82cb22: Collect the last receipt block of a review seat session and publish it through the same path
  alt The admission#44; revocation or receipt publication succeeds
  p2_capability_4262990f->>p2_review_fe82cb22: Publish the receipt or apply the admission change
    Note over p2_capability_4262990f: Return the admission#44; revocation or published receipt result
  else The admission#44; revocation or receipt operation is refused
  p2_capability_4262990f->>p2_review_fe82cb22: Refuse the operation without applying an admission change or publishing a receipt
    Note over p2_capability_4262990f: Return the typed refusal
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
7. **receipt 库代码在 `src`。** 纯规则在 `src/core/review/acceptance-receipt.ts`。存储、上下文观察和 CLI 逻辑在 `src/effects/review/acceptance-receipt.ts`。`scripts/acceptance-receipt.ts` 是薄 CLI 外壳，只调用 `runAcceptanceReceiptCli`。`src` 不导入 `scripts/`（`rh rules check StateBoundaries` 检查这条规则）。`assets/templates/helpers/` 只投影 `capability-resolver.ts`。
8. **没有 reviewer 进程由本 capability 启动。** 旧的 review round、runner port、packet、隔离与 OAR host 已删除（#4359）；board review 启动 seat，receipt 经 publish 或 collect 进入同一校验路径。

#### Local cosign evidence

[Board](../organization/board.md#33-local-cosign-and-review-planning) launches
the seat. Acceptance Review binds the repository ID, PR, head, decision kind,
scope and the URLs and body digests of the proposal and evidence.
`src/effects/review/cosign-prepare.ts#prepareCosignLaunch` writes the private
input in the verified worktree and reserves one launch per subject. A combined
launch also pins the original review packet. An uncertain submission keeps
the reservation.

The first collection requires a finished turn in the bound live terminal.
The native log must show one exact launch, one reply turn and one observed
model. The signer must use a different session and model family from the
initiator. A combined signer must also use a different family from the writer.
On replay, `src/effects/review/cosign-collect.ts#replayCosign` rechecks the
private input and reads the recorded session again, even after the seat closes.
`src/core/review/cosign.ts#verifyCosignReceipt` compares the stored result
with a fresh attestation against the live subject.

A seat sandbox can hide the session records. The Supervisor therefore reads them.
`src/effects/review/cosign-initiator.ts#readSupervisorCosignInitiator` takes the
bound session and terminal from the caller assignment. It requires a live working
turn in the registered repository and one known model. It selects the transcript
by the bound session ID and opens no other transcript. The service environment
never identifies the caller.
`src/effects/review/cosign-scope.ts#readScopeCosign` sends the digest of the live
subject from a seat. It accepts only the same digest in the reply. A missing key,
a refusal or a different digest keeps the scope refusal.

The signer uses existing evidence for the decision. A combined turn returns
`COSIGN-JSON` and `RECEIPT-JSON` separately. Ordinary review collection
refuses that launch. Explicit cosign collection records the local decision
first. `src/effects/review/review-collect.ts#collectCombinedReview` verifies
it before publishing the review. A rejection does not imply a code finding.
A cosign does not count toward the required independent High review.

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
