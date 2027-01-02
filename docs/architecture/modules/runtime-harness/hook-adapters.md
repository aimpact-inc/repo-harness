# runtime-harness/hook-adapters 架构文档

## 3. P3：设计决策与不变量

### 3.1 必须保持的不变量

1. **一条公开 tuple → 一个 typed handler → 一个 host-output 边界。** `Route` 接口（`route-registry.ts:54`）根本没有 `scripts` 字段，结构上排除了第二 dispatcher。
2. **adapter 命令是信封，不是逻辑。** 任何写进 `~/.claude/settings.json` / `~/.codex/hooks.json` 的分支判断都是回归 —— host 配置无法被测试、无法被原子替换。
3. **ROUTES 顺序是稳定契约。** Codex 按 `(absolute-path, event-snake, i, j)` 哈希 adapter 条目，重排会重新弹出信任提示（`route-registry.ts:14-16`）。新增 route 只能追加。
4. **handler 不碰 fd。** typed `HookHandlerResult` 是 handler 的唯一出口。`hook-protocol.ts` 的 `HOST_RENDERERS` 表是唯一入海口。Claude 与 Codex 的输出语义差异只能在这张表里表达。
5. **opt-in marker 是硬门。** 没有 `.ai/harness/policy.json` 就静默退出 —— 装了 CLI 的用户在非 harness 仓库不应付出任何代价。
6. **没有 shell operator library。** [archived hooks](https://github.com/Ancienttwo/repo-harness/tree/13a589c0c07f886891add648f0a54852dede7323/assets/hooks) 已删除。operator helper 经 `rh run <helper>` 运行，policy 路径由 `resolveHarnessPaths` 一处解析，failure log 用 edit guard 写入的同一个 `FAILURE_LOG_FILE`（#696）。
7. **遥测非安全权威，但消费者 fail-closed。** 字段缺失、畸形、重复或混协议时消费者必须停，不得补零。
8. **Hook 不做架构工作。** Hook 不记录架构漂移，不运行投影，不写 capability 块。架构更新在 PR 里显式完成：ChangeSet 加 `architecture-projection apply`。
9. **payload 与 identity 只解析一次。** host event 的 payload 解析一次，identity 只来自 payload 的 `session_id`、`run_id`、`turn_id`。缺失保持 null。hook 不生成 identity，handler 不读 session、run 或 turn 环境变量。`HOOK_HOST` 缺失、route 未知或该 host 未安装 route 时，在 handler 运行前停止。
10. **handler 失败语义固定。** handler 返回 typed result；throw 的 handler 退出 1，edit guard 例外：throw 在 Claude 与 Codex 都退出 2（fail closed）。handler 不写 host 文件描述符。
11. **subagent 上下文不带 provider 看板。** `PreToolUse.subagent` 只处理 Claude `Agent`，附加 return-channel 契约和 standing orders。`SubagentStart.context` 只装进 Codex，附加 standing orders、native role routing、执行边界说明（按 sandbox 模式）和 long-command guardrail。return channel 只在 Claude 一侧。看板切片已删除（#1507）：它只是 advisory，不授予 scope 或权限，也不决定验收。父任务 packet 与 host 权限仍是 scope 权威。
12. **`PreToolUse.edit` 不做 lease 检查。** `LeaseOwnershipGuard` 已删除。lease authority 只在 `start-task`、`complete-task` 和 `contract-worktree finish`。
13. **迁移只在 adoption transaction 内。** `managed-entries.ts` 把 registry 投影成 user-level adapter entries，并保留 host trust boundary。`standard-plan.ts` 是唯一的 adoption planner。旧 repo-local adapter command 只由一次性迁移识别和删除，runtime dispatch 不读它们。未匹配字节和 custom sibling hooks 保持不动。
14. **架构债通知是 advisory。** `agent-notice` 选择 citation debt；checkpoint 只接收 owned changed paths。每次 archctx ownership 或 checkpoint 调用有 3 s deadline。模型文本最多 3 条、800 UTF-8 字节；SessionStart section 保持 mandatory。失败只在 exit 0 输出一条诊断，不阻断事件。

#### Codex orchestrator session evidence

At SessionStart, `src/cli/hook/handler-registry.ts#sessionSeat` checks the
Supervisor binding for the orchestrator role, thread, repository and exact
event session. Any remaining launch labels must agree. A nested startup
that retains the parent session cannot claim the parent's seat.

The route uses that identity for the judgment card and the private Board
session record. It passes a valid absolute transcript path to
`src/effects/board/seats-dispatch/seat-reset-store.ts#recordSeatSession`
and leaves the Codex model and effort unset. This record starts no reset.
`src/effects/review/cosign-initiator.ts#readCosignInitiator` checks the
live terminal and reads the current model from the native turn.

### 3.2 关键权衡

| 决策 | 权衡 |
| --- | --- |
| 退役 routes 与 managed command 在同一 release 删除（#705） | Codex 只重新信任一次。旧 adapter 在 reinstall 前会收到 exit 2。 |
| 两条 subagent route 各有一个 handler（`return-channel`、`subagent-context`） | `PreToolUse.subagent` 只处理 Claude `Agent`。`SubagentStart.context` 只装进 Codex。runtime 统一检查 host。 |
| `hook-entry.ts` 与完整 commander CLI 分离 | 热路径不冷加载非 hook 命令模块（文件头 `:5` 明写理由），代价是子命令分派在 entry 里手写成一串 `if` |
| 删除 `workflow-state.sh`，helper 改调 TypeScript | 路径与 stem 只有一个 TypeScript 实现。代价：`prepare-handoff` 与 `summarize-failures` 现在需要 Bun，旧的 `hook-lib path` 下游调用方要改成 `rh run <helper>` |
| 空 lifecycle hooks 已移除 | Scaffold 和 template assembly 直接执行各自任务。它们不再调用空 runner。 |

### 3.3 组件职责

组件的源码归属以各节点的 `source.include` 为准。文件数量和行数见生成区。

| 组件 | 主要文件 | 职责 |
| --- | --- | --- |
| `component.hook-adapters.primary`（Hook Route Runtime） | `hook/{runtime,handler-registry,event-telemetry}.ts` | 选择 route、绑定 handler、检查 opt-in、编排 host 输出和遥测 |
| `component.hook-adapters.contracts`（Hook Contracts） | `hook/{route-registry,handler-contract,hook-input,hook-protocol,session-context-budget,guard-denial,mutation-protected-dirs}.ts` | 定义 route、payload、identity、handler、host 输出、上下文预算、拒绝结构和受保护目录 |
| `component.hook-adapters.edit-guards`（Edit Guard Handlers） | `hook/{mutation-guard,mutation-bash,safety-hook,shell-words}.ts` | 检查 edit 和 Bash 路径及凭据访问 |
| `component.hook-adapters.session-lifecycle`（Session Lifecycle Handlers） | `hook/{session-context,stop-handler,return-channel,subagent-context,state-snapshot,mailbox-inbox,mailbox-format}.ts` | SessionStart、Stop 恢复视图、subagent route 与 `UserPromptSubmit.inbox` 邮件增量 |
| `component.hook-adapters.host-installer`（Host Adapter Installer） | `src/cli/installer/**`、`src/pi/**`、`commands/{install,status,security}.ts` | 构建 managed entries，选择插件，注册 Pi，检查安装与安全状态 |

组件之间的关系：

| 关系 | 类型 | 证据 |
| --- | --- | --- |
| host-installer → contracts | calls | `buildManagedHooks` 调用 `routesForHost`（`managed-entries.ts`） |
| route-runtime → edit-guards | calls | `handlers` 绑定 `runMutationGuard` 和 `runBashMutationGuard`（`handler-registry.ts`） |
| route-runtime → session-lifecycle | calls | `handlers` 绑定 Stop、SessionStart、subagent 和 inbox handler（`handler-registry.ts`） |
| route-runtime、edit-guards、session-lifecycle → contracts | depends-on | runtime 和 handler 共用 input、结果类型和上下文结构。Stop 的路径通知读取目录清单。两个 guard 模块共用拒绝契约 |
| hook-root → edit-guards | calls | `hook-entry.ts` 为 safety guard 注册 install ledger reader |

组件到其他 capability 的关系（生成区 §1.4 不显示组件级出向关系，所以列在这里）：

| 关系 | 证据 |
| --- | --- |
| host-installer → `public-surface.adoption` | `managed-entries.ts`、`uninstall.ts` 引用 `core/adoption/managed-hook-config.ts` |
| host-installer → `global-runtime-reconciliation` | `status.ts:242` 调用 `inspectArchitectureProjectionReadiness` |
| route-runtime → `execution-primitives` | `hook-entry.ts` 与 `runtime.ts` 用 `src/effects/write-all-sync.ts` 写 host 输出（#3504 从 global-runtime-reconciliation 移出，去掉 capability 级回边） |
| session-lifecycle → `session-lifecycle-effects` | `src/cli/hook/protected-path-notice.ts` 通过 `src/effects/hook-state-file.ts` 写入受保护路径清单（原一次性清理路径已随 #4657 退役） |

host-installer 有 14 个文件、3670 行（2026-10-16），标记为 expandable。可以拆成 installer 与 asset projection 两块。现在不拆。

### 3.4 10x 规模下先垮的点

排序依据是本仓库自己的 dispatch 遥测 `.ai/harness/runs/hook-events.jsonl`：44,301 条记录，窗口 `2026-07-23T09:05Z` → `2026-08-20T08:26Z`，按 `event.route_id` 聚合 `metrics.elapsed_ms`。占比是该 route 在实测总 hook 墙钟时间中的份额，不是猜测。

| route | 调用数 | 时间占比 | p50 | p95 | p99 / max |
| --- | --- | --- | --- | --- | --- |
| `Stop.default` | 675 | 48.7% | 549ms | 18.4s | 24.4s / 27.4s |
| `PostToolUse.bash` | 16,398 | 26.7% | 52ms | 113ms | 244ms / 1.2s |
| `PreToolUse.edit` | 2,219 | 16.5% | 253ms | 437ms | 873ms / 10.9s |
| `SessionStart.default` | 492 | 4.6% | 304ms | 711ms | 1.2s / 2.1s |
| `PostToolUse.always` | 21,217 | 2.6% | 3.2ms | 11.2ms | — / 386ms |
| 其余 6 条 route 合计 | 3,300 | <1.0% | — | — | — |

按实测的可证伪顺序：

1. **Stop 的延迟工作。** 旧采样里 Stop 是唯一贴到硬上限的 route：675 次 Stop 里 93 次超过 5s、77 次超过 10s，p99 24.4s。当时的主要成本是架构 cascade 和投影 drain。二者已删除（2026-10-10）。refactor recommendation observer 也已移出 Stop（2026-10-10），改由 Bot 按需读取证据。#695 又删除了 journal pass、run summary、状态解析、readiness 行与 140 s deadline。Stop 现在只发布 checkpoint 并渲染 handoff 与 resume。需要重新采样，再判断 Stop 是否仍是最先垮的点。
2. **`PostToolUse.bash` 的单位成本 × 调用量。** p50 52ms 单看不贵，但它是第二高频 route（16,398 次），乘出来就是 26.7% 的总时间。它没有尾延迟问题（p99 244ms），垮的方式是稳态吞吐：命令密度上去后每次 Bash 调用都固定付这 50ms。#695 删除了 importer、输出捕获与 `post-bash-latest.json`，#705 又删除了 Claude/Codex 的这条 route。#766 删除了 Pi 的这条 route 与 command observer。现在没有这项成本。
3. **`PreToolUse.edit` 阻塞编辑热路径。** mutation-guard 是**同步前置**门，p50 253ms 直接计入用户可感知的编辑延迟，且 max 10.9s 说明它在状态解析退化时会长尾。#692 删除了状态解析、lease 检查、circuit breaker 与 advisory。现在只剩路径边界，以及 owned path 的一次 `git status`。需要重新采样。
4. **SessionStart 上下文预算（#693 已修正）。** 旧实现把五个 provider 拼成一整块 section，超预算时一起消失。现在每个 provider 是独立 section，各有 id 与 source。`budgetSessionContext` 按 priority 排序，保留 mandatory section，放不下的 optional section 变成 `[ContextRef:<id>] <source>` 指针。#770 删除了 resume 与 active-sprint 两个 provider。`[HarnessState]` 只保留 `references.resume` 指针。它不再输出 sprint 指针。延迟本身不是瓶颈（4.6%、p95 711ms）。
5. **只读解析的 stability 重读耗尽。** `runtime.ts` 的 `resolveHookEffectiveState` 是唯一的重试策略。它调用不取锁、不写状态的 `resolveEffectiveStateReadOnly`，最多三次（`EFFECTIVE_STATE_RESOLUTION_MAX_ATTEMPTS = 3`），只重试 `StateResolutionUnstableError`。一次 SessionStart 的快乐路径是两次解析，最坏十二次。2026-10-25 前 hook 走写路径，这两个数是三次和三十次。权威源被并发改写时，重试耗尽会把 SessionStart 推进 `[HarnessStateUnavailable]` 分支 —— 这是正确的 fail-closed，但用户侧表现为上下文突然消失。
6. **`install-profile.ts` 1,576 行的单点（2026-11-03 实测；2026-10-11 为 1,441 行）。** 插件 owner 与 install state 规则继续增长时，这里是最先需要拆分的文件。不在 dispatch 热路径上。
7. **同步遥测 append 与不完整测量。** 10x 事件量下，第一个压力点是每条 route 完成后同步 append 的竞争或测量缺失，不是第二次 handler invocation。遥测保持非安全权威；证据消费者在必需字段缺失时 fail closed。

两个 sink 不是同一个东西，早期版本把它们混为一谈：

- `.ai/harness/runs/hook-events.jsonl` 由 dispatcher 的 `createHookEventTelemetry().finalize`（`event-telemetry.ts`）在**每条 route** 完成后经 `appendSegmentedLog`（`src/effects/segmented-log.ts:92`）同步追加一条，因此它是上表的数据来源，也是唯一全 route 覆盖的写入。
- `.claude/.trace.jsonl` 的 writer `trace-observer.ts` 已删除（#695）。`PostToolUse.always` 已退役（#705）。

`PostToolUse.always` 确实是调用量最大的 route（21,217 次，超过 bash）。旧实测里它是**最便宜**的高频路径：p50 3.2ms、总占比 2.6%。#705 已删除这条 route。现在没有这项进程启动成本。

注意遥测本身的边界：`metrics.child_processes` 在全部 44,301 条记录里都是 `0`，它属于 `measurement.incomplete_metrics`，不能用来反推 Stop 的子进程数量；上表只依赖 `elapsed_ms` 这个被标记为 complete 的字段。

遥测保留有界。下一次 append 前，达到或超过 8 MiB 的 active 文件原子改名为 `hook-events.jsonl.archive/` 中的 segment。archive 最多保留 32 个自有 segment、256 MiB，先删最旧的。rotation/retention 与 snapshot 文件打开共用 owner-fenced 锁；append 保持 O_APPEND，改名后的 inode 不会被截断。foreign archive 文件名和 symlink target 不会被清理。记录的 `blocked` 只在 exit 2 或 deny 时为真；`reason` 区分 `handler-failed`、`invalid-payload`、`blocked` 和 `handler-exit`。遥测写入失败不能改变 hook 安全性。

### 3.5 安装范围与归属

- #698 移除 `--location local`。CLI 在读取安装状态或取得 host lock 前拒绝该值。`src/cli/commands/install.ts` 也拒绝直接传入的 local 值。Claude target 只解析 user-level `~/.claude/settings.json`。Global uninstall 继续使用 ownership receipt。`AgentTarget` 接口保留，`Location` 只接受 `global`。
- 本文档旧版 P1 把 `standard-plan.ts` / `fs-transaction.ts` 列为本 capability 模块。[archived capabilities.json](https://github.com/Ancienttwo/repo-harness/blob/1eaf63019aadd2129376987957170d8310b35c3f/.ai/context/capabilities.json) 已不存在。registry 现在只读 `.archcontext/model/nodes/` 里的 capability 节点（`src/core/capabilities/registry.ts:643`）。`capability-resolver match` 把这两个文件解析到 `public-surface-adoption`（2026-10-11 实测）。它们仍是跨 capability 的一次性迁移依赖。dispatch 路径不消费它们的结论。

### 3.6 Typed durable-effect failure boundary (2026-08-14)

- P1: `src/cli/hook/handler-registry.ts` is the sole declaration point for
  bounded effect contracts. Only `mutation-observed` (one post-edit journal
  phase) and `stop` (handoff, resume, event, run-summary) declare one; every
  other typed handler remains uninstrumented rather than being inferred as
  effect-free. `src/cli/hook/runtime.ts` owns the invocation-local observation
  and removes handler-ID completeness branches.
- P2: existing post-commit observers feed an additive
  `effect_observation` field in `loop-engine-hook-event/v1`. A thrown targeted
  handler is recorded as `unknown_partial` when no observer phase was seen,
  `committed_partial` for an observed prefix, and `committed_complete` after
  the declared bounded phases. A successful no-op is `none_committed`.
  Telemetry is diagnostic only; the journal and Stop projection files remain
  recovery authority and the public `RunHookResult` vocabulary is unchanged.
- P3: the next host-delivered same-route event is the only production retry
  operation. Fault tests inject throws after each named post-commit phase and
  compare normalized durable artifacts with a no-fault baseline. Stop's append
  event uses a timestamp-free projection key over every non-volatile rendering
  input and compares only the latest Stop inside a bounded reconciliation
  window; an unprovable latest event fails closed as reconcile-required. This
  is handler-local idempotency, not a generic transaction or rollback layer.
  Missing observer evidence fails closed as unknown and never authorizes
  cleanup.
- 2026-10-13（#691）：effect contract、tracker 与 `effect_observation` 字段已删除。遥测协议升到 `loop-engine-hook-event/v2`，不再携带 steps、metrics、measurement 或 effect observation。恢复权威仍是 post-edit journal 与 Stop projection 的 handler 内幂等。
- 2026-10-13（#692、#695）：post-edit journal 已删除。Stop 的 events.jsonl 追加与 run summary 也已删除。Stop 只渲染 handoff 与 resume，每次替换整个文件，所以重试会收敛。

### 3.7 开放问题

- 已解决（#693）：SessionStart 不再调用 `runSecurityScan`。session-lifecycle 不再依赖 CLI 命令文件。
- `edit-guards` 与 `session-lifecycle` 依赖的 state、locking、evidence、fleet 模块目前没有归属。它们的关系等其他分组建立 `workflow-state`、`execution-primitives`、`evidence-ledger`、`task-fleet` 后再补。
