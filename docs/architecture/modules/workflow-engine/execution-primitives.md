# workflow-engine/execution-primitives 架構文檔

## 3. P3:設計決策與不變量

### 3.1 必须保持的不变量

1. **本 capability 不持有工作流策略。** 它提供进程、锁与 Git 读取原语，以及 core 与插件共用的 repository registry、account home 根目录与密钥模式（#1343）。调用方决定超时类别、锁路径与重试。`src/` 与 `scripts/` 下有 54 个文件导入这些原语（`git grep`，2026-10-11）。
2. **每个子进程都有截止时间和输出上限。** 默认超时 120 s，默认输出上限 64 KiB（`src/effects/process-runner.ts:43-44`）。命令行与输出都经过密钥脱敏（`:73-82`、`:135-140`）。
3. **监督者回执必须与退出状态一致。** 监督者的回执、退出码或信号不一致时，`runSupervisedProcess` 终止被遗弃的进程组，并把结果改为失败（`process-runner.ts:209-230`）。
4. **未确认进程组已死时不释放 expensive-run 锁。** 清理被异常打断时，监督者设置 `preserveExpensiveRunLock`，`supervise()` 不释放锁（`src/effects/process-supervisor.ts:17-22`）。
5. **只凭死 PID 不能回收 expensive-run 锁。** 回收要求 owner 记录中登记的进程组 PID，并且该进程组已排空（`src/effects/expensive-run-lock.ts:42-56`）。Windows 无法证明进程组为空，所以那里从不回收（`:31-40`）。
6. **目录锁逐级校验祖先。** 锁目录的每一级祖先都要是真实目录，身份（dev/ino）不能变化，符号链接直接失败（`src/effects/locking/exclusive-directory-lock.ts:139-197`）。
7. **锁争用是可分类的错误。** 等待超时与失去所有权都抛 `ExclusiveLockContentionError`，调用方按类型决定是否重试（`exclusive-directory-lock.ts:29-40`）。
8. **Git 是 worktree 拓扑的唯一权威。** `readWorktreeTopology` 只读 `git worktree list --porcelain`（`src/effects/git/worktree-topology.ts:102-111`）。`resolveGitCommonDirectory` 返回 realpath（`src/effects/git/common-directory.ts:6-17`）。

### 3.2 关键权衡

| 决策 | 权衡 |
| --- | --- |
| 进程组监督放在独立的 supervisor 与 launcher 进程里（PR #83，CRG-01） | 父进程被杀时仍能 TERM 后 KILL 整个进程组。代价是每次受监督调用多两个进程，并通过回执文件交换结果 |
| expensive-run 锁放在 Git common dir（PR #83） | 一个 clone 的所有 linked worktree 共用一把锁，昂贵的发布与基准测试不会重叠。代价是同一 clone 的并行 worktree 必须排队 |
| 目录锁用 mkdir 加 owner 文件，而不是 OS 文件锁 | 在 Bun 与 Node 上可移植，不需要原生依赖。owner 记录保存 PID 与 OS 进程表中的启动时间（`src/effects/locking/process-start-time.ts`），PID 被复用时启动时间不同，锁判为过期（#915）。代价是每个进程第一次加锁时读一次进程表：Linux 读 `/proc`，macOS 运行一次 `/bin/ps`，Windows 运行一次 PowerShell |
| 只回收“死 owner + 精确 token”的 owner；空目录默认不回收（`exclusive-directory-lock.ts`） | 死 owner 指 PID 不存在，或该 PID 的启动时间与记录不同。没有启动时间的 owner 记录（旧版本留下的锁）从不自动回收，要人工清理。活进程永远不会被抢锁，崩溃的 owner 可以被回收。空目录无法区分崩溃的创建者与暂停的创建者，所以只有调用方显式开启时，超过 30 s 的空目录才会被移除（`:18`、`:323-343`）。代价是默认等待只有 5 s（`:19`），争用方要自己重试 |
| Git 读取经过 `readonly-observation` 的可选 IO 能力（PR #604） | strategy 等只读观察可以在一个作用域内拒绝写入并验证路径。该能力在 `src/effects/readonly-observation.ts`，属于本 capability，所以 Git 读取不导入 workflow-state（#907） |

### 3.3 组件

`component.execution-primitives.primary`：8 个文件、1,755 行（`archctx refactor scan`，2026-10-11）。源码里有进程生命周期（runner、supervisor、launcher、expensive-run 锁）、目录锁、Git 读取与 account home 解析（`src/effects/repo-harness-home.ts`，2026-11-25 移入）等职责。它们目前都很小，所以没有拆分。

#1343 增加两个组件：

| 组件 | 层 | footprint | 职责 |
| --- | --- | --- | --- |
| `component.execution-primitives.repository-registry`（Repository Registry and Account Home） | effects | `src/effects/repo-registry.ts`（859 行） | 注册仓库记录、read_write 授权与授权 revision |
| `component.execution-primitives.secret-patterns`（Secret Patterns） | core | `src/core/security/**`（1 个文件，32 行） | 脱敏与只读投影共用的密钥 token 模式 |

`repo-registry.ts` 只导入 Node 内置模块、`./locking/exclusive-directory-lock`、`./git/runner` 与 `./repo-harness-home`。`repo-harness-home.ts` 只导入 `node:path`。`secret-patterns.ts` 没有 import。所以 #1343 没有新增出向边。

#1352 slice A added the task message claim and session artifact components. The
Task Inbox codecs and `component.execution-primitives.task-message-claim` were
removed with the Task Inbox (#4359). The remaining session artifact components
are:

| 组件 | 层 | footprint | 职责 |
| --- | --- | --- | --- |
| `component.execution-primitives.session-artifact-io`（Immutable Session Artifact I/O） | effects | `src/effects/terminal/task-session-io.ts` | 持久写入与读取 session JSON 产物，读取进程身份 |
| `component.execution-primitives.task-session-record`（Task Session Record） | effects | `src/effects/terminal/task-session-record.ts` | task session 与 task workspace 的记录类型、`HerdrEndpoint` 记录字段、不连接 Herdr 的 binding reader，以及 `taskWorktreeRuntimeClosed` |

`task-session-io.ts` 只导入 Node 内置模块。`task-session-record.ts` 导入 acceptance-review 的 runner port 类型（`relation.execution-primitives.task-session-record.acceptance-review`），只有类型导入。

### 3.4 10x 规模下先垮的点

1. **expensive-run 锁的排队。** 所有昂贵运行共用一把 clone 级锁。并行 worktree 数增加时，排队时间线性增长。
2. **`process-supervisor.ts` 494 行。** 超时、信号转发、父进程丢失检测与锁保留都在一个文件里。
3. **入向依赖面宽。** 54 个文件直接导入这些原语。任何签名变化都会波及大多数 capability。
