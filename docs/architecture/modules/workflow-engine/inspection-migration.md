# workflow-engine/inspection-migration 架构文档

## 3. P3：设计决策与不变量

### 3.1 必须保持的不变量

1. **inspector 只读**。判定与变更彻底分离：`inspect-project-state.ts` 没有任何写路径，因此可以在任意脏仓库、任意 CI 阶段安全反复运行。`check-ci.sh` 正是靠这一点把它当 smoke 用。
2. **用户内容优先保全**。安全默认写死在 `safeDefaults`（`scripts/inspect-project-state.ts:109-114`）：保留 repo-local tasks-first 工作流、归档不确定的遗留内容而非覆盖、只删除 manifest 声明为 `known_generated` 的文件。契约里 `_ref/`、`_ops/`、`.codegraph/` 的动作是 `preserve` 且 `risk: high` / `ownership: user_local`——本仓库当前的 upgrade plan 里唯一一条就是它。
3. **根 `CLAUDE.md` / `AGENTS.md` 永不覆盖**。检测到两者分叉时只产出 required decision 让人处理。
4. **契约是唯一 inventory 权威**。helper 清单、legacy 路径、upgrade 动作全部来自 `assets/workflow-contract.v1.json`，脚本里不得再维护第二份平行清单。
5. **helper 解析 fail-closed**。不扫目录、不猜扩展名、不查 home、不认 legacy env alias；不合法条目直接抛错而不是跳过。
6. **下游不装 helper wrapper，也不留空目录或模板副本**。下游仓库统一走全局 repo-harness helper runtime；每个 runtime writer 自己建目录。
7. **dry-run 不碰用户级目录**。agent fleet 安装在非 apply 模式下只打印。

### 3.2 关键权衡

- **shell 与 TS 双语言实现**是能力边界的直接结果：判定与事务在 TS（inspector + adoption），脚手架与安装在 shell（`pi_*`）。合并成一种语言会把 adoption 能力的所有权拖进本能力，代价高于收益。
- **`init-project.sh` 会联网装依赖**（`bun create vite`、`npx shadcn` 等）。这是脚手架命令的本分，但也意味着它不能在离线 CI 里当检查用——所以 CI 只跑 inspector。
- **三级 JSON runtime 探测**换来的是在没有 node/bun 的机器上也能读契约。代价是 python3 分支与 node 分支是两份独立实现的 selector 解析逻辑（`scripts/lib/project-init-lib.sh:35-86`），语义漂移只能靠测试兜。

### 3.3 10x 规模下先垮的点

按危险度排序：

1. **selector 解析的双实现漂移**。python3 与 node 两条分支各写一遍嵌套取值。今天语义一致，但只要有人给 node 分支加一个数组索引语法而忘了 python3 分支，行为就会随机器而变。
2. **drift 探测的硬编码常量**。`ignoredReferenceOrSecretPaths`（`inspect-project-state.ts`）是 TS 里的字面量，不来自契约。契约里已有对应的 `reference-and-secret-surfaces-preserve` 动作，两边同时改才不漂移。第 4 条不变量在这一处还没有真正兑现。
3. **stack 分支的组合爆炸**。`init-project.sh` 的 5 个 stack 各自硬编码依赖列表。第 6 个 stack 的边际成本是线性的，但每个 stack 的依赖版本腐化是独立的，没有任何检查覆盖它们。

### 3.4 验证面

```bash
bun run test:files tests/migration-script.test.ts tests/init-project.settings.runtime.test.ts tests/workflow-contract.test.ts
bun src/cli/index.ts init --repo . --dry-run
bun scripts/inspect-project-state.ts --repo . --format text
```

前两条是 capability 节点 `extensions.verification` 的原文（`.archcontext/model/nodes/capability.workflow-engine.inspection-migration.yaml`）。脚手架的真实行为由 `init-project.settings.runtime.test.ts` 覆盖：`create_structure` 只写 `docs/CHANGELOG.md` 与 `.env.example`。

### 3.5 跨 capability 边界

- 本 capability 只读 contract-assets 的契约。`inspectRepo` 调用 `scripts/workflow-contract.ts` 的 `loadWorkflowContract`（`scripts/inspect-project-state.ts:3`、`:101`）。模型里对应关系是 `relation.inspection-migration.primary.contract-assets`（`reads`）。
- `rh init` 不属于本 capability。`src/cli/commands/init.ts` 归 contract-assets 的 template-projection 组件。#930 起 init 不再运行 inspector。inspector 由 `rh run inspect-project-state`（`src/effects/runtime/helper-runner.ts` 的 `runHelper`）、`scripts/check-ci.sh:192` 与 `scripts/run-skill-evals.ts:612` 当子进程运行，所以 CodeGraph 没有到 inspector 的调用边。
- 组件：只有 `component.inspection-migration.primary`，9 个文件、4,023 行（`archctx refactor scan`，2026-10-11）。
