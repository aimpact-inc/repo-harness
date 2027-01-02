# verification/acceptance-review 架構文檔

## 3. P3:設計決策與不變量

### 3.1 必须保持的不变量

1. **一个验收来源。** `acceptancePolicySource()` 只返回 `'generic-review'`（`src/core/review/acceptance-receipt.ts#acceptancePolicySource`）。旧的 direct cross-review 运行路径已删除，没有 alias（PR #484）。
2. **Receipt 只在当前 review admission 与 issue goal 下记录。** `review admit` 写入上游 Bot 已授权的 approval，`review revoke` 按 `expectedRevision` 与预期 `grant_sha256` 撤销它（`src/effects/admission/admission-store.ts#revokeActiveReviewAdmission`）。`recordAcceptance` 与 `verifyAcceptance` 重新观察 protected admission 与 GitHub issue goal（`src/effects/review/acceptance-receipt.ts`）；缺失、过期、撤销、替换或 goal 改变时失败。
3. **Receipt 验证是关闭的。** `validateAcceptanceReceiptAgainstPolicy` 校验协议字段、仓库、策略、base、required-check coverage 与验证证据，任何身份缺失都失败。
4. **每个 receipt 有一条不可变记录。** 每次后来的 review 替换 `acceptance.latest.json`；`persistAcceptanceReceiptRecord` 用该 receipt 自己的字节写一条记录，路径是 `~/.repo-harness/gates/<hash>/acceptance-receipts/<digest>.json`（`src/effects/review/acceptance-receipt-store.ts#acceptanceReceiptRecordPath`）。写入只创建新文件；`readAcceptanceReceiptRecord` 拒绝非普通文件、symlink 和超过 1 MiB 的记录，并检查字节摘要。
5. **模型关系来自唯一家族表。** `modelRelation` 与 Receipt 的 `model_relation` 使用 `src/core/review/model-family.ts#modelFamily`；只有 `different-family` 算跨模型 review，未观测模型或家族表外的模型为 `unknown`。`rh review collect` 从 seat session log 取该 review turn 的模型并写入 receipt，无法唯一观察时记录 null，日志值覆盖 reviewer 自报值。
6. **Publish 与 collect 共用同一路径。** `rh review publish` 与 `rh review collect` 写出一条 COMMENT PR review 和一条 acceptance record；两者在每步前确认 live PR head，未知或部分发布以出口码 5 失败（`src/effects/review/review-publish.ts`、`src/effects/review/review-publish-gh.ts`、`src/effects/review/review-collect.ts`）。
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
