# runtime-harness/global-runtime-reconciliation 架構文檔

## 3. P3:設計決策與不變量

### 3.1 必须保持的不变量

1. **必选闭包先验证，后改 host。** `runGlobalRuntimeSetup` 按固定顺序执行步骤。Bun 版本、受保护 helper 平台、CLI 安装与依赖回读任一失败，函数立即返回（`global-runtime.ts:127-222`）。架构投影配置失败也立即返回（`global-runtime.ts:230-232`）。host adapter、skill、agent fleet 都在这些检查之后。
2. **回读只认精确版本。** `reconcileManagedRuntime` 从 Bun 全局包根读回 repo-harness、archctx、archctx-contracts 和 CodeGraph 的版本。不一致即失败。它不自动卸载重装。理由写在报错里：重装失败会删掉正在工作的 CLI（`src/cli/commands/global-runtime/managed-runtime.ts:209`）。
3. **新包验证自己的 runtime。** 父进程安装新包，并核对请求版本和候选包身份。随后立即通过候选包的绝对入口交接。依赖和 daemon 检查都在候选进程中执行，先于 host 写入（`runGlobalRuntimeSetup`、`runCandidateRuntimeReconciliation`）。旧进程不能用已加载的 renderer 或 Node 合约验证新包。候选入口仍核对父事务 token、包根、版本和包摘要。父进程持有锁和事务，并在候选验证失败时恢复原 CLI 和 host 状态。PR #628 的遗留检查同样在新包中运行。
4. **archctx 只通过包内 CLI 和精确版本运行。** `ARCHCTX_REQUIRED_VERSION` 是唯一的能力检查（`src/core/architecture/projection.ts:14`、`:55`；PR #617）。Node 运行时按三级顺序选择：`REPO_HARNESS_NODE_BIN`、PATH、受信任候选扫描。每一级都检查 `ARCHCONTEXT_NODE_RANGE`，全部失败时 fail closed（`src/effects/architecture/archctx-provider.ts:103-110`）。
5. **daemon 维护不回滚已验证的包。** 候选进程把 daemon 检查失败记为 `skipped`。候选通过 stderr 传回维护说明，父进程把说明加入 update 输出。protocol-1 receipt 的格式不变。`verifyInstalledManagedRuntime` 仍把 daemon 失败判为失败。
6. **诊断命令不改任何东西。** `doctor` 和 `setup check` 只读（文件头 `src/cli/commands/doctor.ts:1-7`、`src/cli/commands/setup-check.ts:1-8`）。修复动作只出现在 `update`、`install`、`upgrade` 这类显式命令里。
7. **apply 自己接受 major change。** `architecture-projection apply` 在同一次调用里接受 ArchContext 报告的 major change（PR #617）。人的关口是 PR review。daemon 和 replay cache 已退役。每次 apply 都由 `applyArchitectureProjection` 在进程内持有 ArchContext 写锁，于同一快照直接观察并应用（`src/effects/architecture/projection-apply.ts#applyArchitectureProjection`）。
8. **发布前先确认版本不存在。** `check-npm-release.sh` 先跑 `check:helpers`，再查询 npm。版本已存在时拒绝发布（`check-npm-release.sh:24-29`）。
9. **Desktop carries its own CLI.** The native host runs the packaged Bun and `desktop/cli.ts`. A fresh home can run the two Desktop commands without a global installation. Existing profiles retain their environment and plugin checks. The terminal installer verifies the native archive and binds the global package path to the app. Host refreshes verify bundled dependencies. Replacing the app updates the CLI.

### 3.2 关键权衡

| 决策 | 权衡 |
| --- | --- |
| 回读失败时不自动重装 | 不会因为重装失败而失去 CLI。代价是用户要按提示手动执行 `bun remove -g` 和 `bun add -g`（`src/cli/commands/global-runtime/managed-runtime.ts:209`）。 |
| 候选包接管 update 后半段 | 新目录格式和新 schema 由新代码解析，避免旧模块误读（PR #628 的事故）。代价是多一个进程和一次 token 交接。 |
| daemon 失败降级为 `skipped` | 包升级不会因为共享 daemon 的维护问题回退，避免 hoisted 依赖停在新版本而 CLI 回到旧版本。代价是 update 成功时 daemon 可能还没就绪，要等下一次严格检查发现。 |
| CLI 根集中在 `index.ts` | 所有命令在一个 commander 程序里注册（`buildProgram`，`src/cli/index.ts#buildProgram`），帮助和选项校验一致。代价是 `index.ts` 引用约 26 个 capability 的命令模块，成为单一 SCC 的原因之一（见 §3.3 和 Backlog）。 |
| update 事务归 CLI 根组件 | `runTransactionalSelectionProjection` 和 `runTransactionalRuntimeRefresh` 在 `src/cli/runtime-transaction.ts` 里开启 host 事务并捕获配置还原点，候选侧在 `src/cli/candidate-runtime-reconciliation.ts`。两个文件按需加载 architecture 和 MCP 插件，所以留在 composition tier，不放进 core tier 的 `src/cli/installer/**`。`index.ts` 只注册命令（#3209）。 |
| 发布门禁用 shell 脚本 | 门禁逻辑一个脚本两种模式（`--prepublish` 与完整模式），不分叉。代价是 CodeGraph 看不到 shell 调用，`release-packaging → cli-root` 关系只能凭文本证据声明（`check-tarball-install-smoke.sh:131-132`）。 |

### 3.3 组件拆分（2026-10-11）

数据来源：`archctx refactor scan --json`（archctx 0.7.0）。footprint 写在各 component 节点的 `source.include` 里。

| 组件 | footprint 摘要 | 文件 / 行 | 职责 |
| --- | --- | --- | --- |
| `component.global-runtime-reconciliation.primary`（Global Runtime Reconciler） | `commands/global-runtime.ts`、`src/cli/runtime/**`、`protected-helper-platform.ts`、`skill-tree-integrity.ts`、`commands/upgrade.ts`、`src/core/upgrade/**`、`check-managed-runtime.ts`、`sync-codex-installed-copies.sh`、`install.sh`、`install.ps1` | 11 / 4516 | 有序 setup、依赖回读、候选交接、遗留表面清理 |
| `component.global-runtime-reconciliation.cli-root`（CLI Root and Diagnostics） | `src/cli/index.ts`、`tty-prompt.ts`、`commands/{validators,doctor,setup-check}.ts` | 5 / 2540 | 命令树、update 事务、选项校验、只读诊断 |
| `component.global-runtime-reconciliation.archctx-closure`（ArchContext Closure） | `src/effects/architecture/**`、`core/architecture/projection.ts`、`commands/architecture-{projection,configuration}.ts`、`src/effects/configuration/**`、`node-candidates.ts`、`axr5-archctx-clean-room.ts` | 10 / 1434 | 包内 archctx、Node 选择、投影 apply、模型读取、全局配置 |
| `component.global-runtime-reconciliation.release-packaging`（Release Packaging） | `package.json`、`bun.lock`、`tsconfig.json`、`src/{core,effects}/release/**`、4 个发布脚本 | 9 / 2137（2026-10-16） | 发布门禁、tarball 冒烟、runtime 证据回执 |

与归属提议 §5 的两处偏差：

- `src/effects/configuration/**` 归 archctx-closure。它唯一的调用方是 `architecture-configuration.ts` 和 `projection-config.ts`（CodeGraph imports 边）。
- `src/effects/runtime/node-candidates.ts` 归 archctx-closure。它为 archctx 选择 Node。另一个调用方是 contract-assets 的 `helper-runner.ts`。放在 primary 会让 archctx-closure 与 primary 互相调用。

组件之间的关系：

| 关系 | 证据 |
| --- | --- |
| cli-root → primary | `runCandidateRuntimeReconciliation` 调用 `runGlobalRuntimeSetup`（`src/cli/candidate-runtime-reconciliation.ts:67`）；注册 update 与 upgrade |
| cli-root → archctx-closure | `buildProgram` 调用 `buildArchitectureProjectionCommand`（`src/cli/index.ts#buildProgram`） |
| primary → archctx-closure | `runGlobalRuntimeSetup` 调用 `configureArchitectureProjection`（`global-runtime.ts:230`、`src/cli/commands/global-runtime/managed-runtime.ts:214-220`） |
| release-packaging → cli-root | tarball 冒烟安装后运行 `repo-harness` 和 `repo-harness-hook`（`check-tarball-install-smoke.sh:123-124`；shell，无 CodeGraph 边） |

组件到其他 capability 的关系（生成区 §1.4 不显示组件级出向关系）：

| 来源组件 | 目标 capability | 证据 |
| --- | --- | --- |
| primary | `hook-adapters` | `installHostAdapters` 调用 `runInstall`（`global-runtime.ts:49-56`）；install-profile、skill-projection、runtime-host-lock |
| primary | `public-surface.adoption` | `upgrade.ts` 使用 FsTransaction manifest 与 `withTargetLock`；`legacy-inventory.ts` 使用 adoption 指纹 |
| primary | `workflow-engine.contract-assets` | `syncCrossReviewSkills`（`src/cli/commands/init.ts#syncCrossReviewSkills`） |
| primary | `task-agent-host` | `legacy-worktree-cleanup.ts` 读取 task session 记录（#1357 S6 的边） |
| archctx-closure | `hook-adapters` | `writePrivateConfiguration`（`architecture-configuration.ts:15`） |
| cli-root | 已有 capability | `buildProgram` 注册各命令（`src/cli/index.ts#buildProgram`）：hook-adapters、adoption、contract-assets、pm-dispatch、mcp-sidecar、refactor-program、operator、delegated-runs |

CLI 根的扇出是真实的组合根结构，所以如实建模。`index.ts` 另外注册约 12 个命令文件（state、sprint、fleet、publication、task-agent、herdr、review、chatgpt、strategy、docs、run）。集成步骤补上了这些命令的关系：workflow-state（state、sprint）、task-fleet、publication、task-agent-host（task-agent、herdr）、acceptance-review（review）、chatgpt-browser、strategy-reflection 与 root-router（docs）。run 归 contract-assets（原 `tools` 与 `codegraph-readiness` 已随 #4058 退役）。

反向边（未声明为关系，记入 Backlog）：

- primary → cli-root：`global-runtime/` 从 `../package-version` 引用 `compareVersions` 和 `readLatestPackageVersion`（`src/cli/commands/global-runtime/bun-runtime.ts:3`、`src/cli/commands/global-runtime/cli-install.ts:4`）。
- archctx-closure → primary：`architecture-configuration.ts:8` 只引用类型 `GlobalRuntimeStep`。

#### Board cosign command manifest

Board registers the local command and its output fields in
`src/cli/commands/board/cosign.ts#registerBoardCosign`. The CLI manifest
check uses the Board renderer for missing, unknown and collected results.
`scripts/check-cli-manifest.ts#checkBoardCosignCommand` checks the registered
options, JSON fields and one-line limit of 1,024 bytes for text and JSON.
The check starts no seat. Board reports the cosign verdict and review
publication status in separate fields.

### 3.4 开放问题

- `scripts/axr5-archctx-clean-room.ts` 归入 archctx-closure 的依据只有文件名和归属提议 §1d。它是否仍被 CI 或发布流程调用？没有记录。
- `package.json` 的版本被多个模块直接读取（`model-reader.ts:14`、`src/cli/commands/status.ts:37`、`install-profile.ts:1333`、`src/cli/commands/board/mailbox-mcp.ts:5`）。这些读取没有建模为关系。是否需要一个版本读取入口？没有记录。

### Pi package and shared host roots (2026-10-29, #1099)

`src/cli/commands/global-runtime.ts` calls `installPiPackage` only after the
mandatory setup steps succeed. It passes the installed candidate's package
directory and enables the Pi step for the combined host target when host
adapters are enabled. `flow.global-runtime-reconciliation.primary` records
that direct call. Host Installer owns `src/cli/installer/pi-package.ts` and
the native Pi list, install and remove operations. Only a newly created package
entry grants repo-harness removal ownership. Pi owns its settings and trust.

Global Runtime Reconciler owns `src/effects/host-skill-roots.ts`. Its
`hostSkillRoot` selects the Pi skills directory from `PI_CODING_AGENT_DIR` or
the user's `.pi/agent` directory. Install projections and doctor use this same
root authority. Doctor reports the Pi version, resolver capability, package
entry and skill projection; the setup snapshot projects these observations.

Release Packaging owns `scripts/check-pi-package-smoke.ts`. The check packs the
current package without lifecycle scripts and compares the extension metadata,
optional SDK peer, source files and hook bundle with the extracted tarball.
It does not read the skill catalog. The retired release-to-catalog relation and
the old Pi package sync script remain absent.
