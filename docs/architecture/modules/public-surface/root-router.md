# public-surface/root-router 架构文档

## 3. P3：设计决策与不变量

工作流里可由机器检查的不变量太多，prose 无法保持它们正确。所以 policy 放在 contract、script 和 test 里。根文档只做路由和定向。`SKILL.md` 只给命令名和 reference 名，协议在被指向的文件里。

### 3.1 必须保持的不变量

1. **根 router 有 2048 字节的常驻预算。** 每个 host 在每个 session 选择动作之前都加载 `SKILL.md`。测试注释写明这是常驻成本预算，不是风格规则（`tests/bootstrap-files.test.ts:48-52`）。当前正文 1999 字节（含 frontmatter）。
2. **五个动作封闭。** setup、plan、execute、verify、handoff 的序号和加粗格式被逐字断言。新增公开命令不能变成第六个动作，只能挂在现有动作下作为 facade。
3. **状态权威唯一。** `rh state resolve --json` 是唯一入口。其他文件只在这个 JSON 指向时才读。router 不缓存也不复述状态。
4. **`AGENTS.md` 与 `CLAUDE.md` 是两份独立的普通文件，共享规则逐字相同。** 两个文件在 host 专属章节（`## Codex` 与 `## Claude Code`）之前的部分必须相等（`tests/bootstrap-files.test.ts:160-162`）。两者不能是 symlink，也不能用 `@` 引用对方（`:153-155`）。PR #486 恢复了这个形状。
5. **内部步骤不是公共命令。** `hooks-init` 与 `docs-init` 永远不公开。
6. **专用 skill 不进入隐式发现。** `repo-harness-setup` 的 `explicitOnly: true` 加上 `cli-reference` 的 discoverability，使任何插件选择都不投影它。它只能经 router 或显式安装到达。
7. **没有兼容回落。** install state 只读 protocol 3。0.26.0 起，protocol 1 与 protocol 2 都以 `install_state_protocol_retired` 失败，写入前停止。protocol 2（0.11.1 到 0.25.3）先经 0.25.4 桥接：`bun add -g repo-harness@0.25.4 --no-cache`，再 `repo-harness update --version 0.25.4`，然后装回当前版本：`bun add -g repo-harness@<version> --no-cache && repo-harness update`。protocol 1 先走 0.25.3 的 protocol 1 迁移，再走 0.25.4 桥接。越界一律失败。

### 3.2 关键权衡

| 决策 | 权衡 |
| --- | --- |
| router 做薄，细节放到 `references/*.md` 和 reference configs | 常驻上下文小，并且与命令数无关。代价是 agent 要多读一次被指向的文件。 |
| 公开命令要在 manifest、README 和 `tests/action-command-skills.test.ts` 三处同步 | 新命令不会悄悄进入默认发现面。代价是每个新命令有固定的摩擦。 |
| `AGENTS.md` 与 `CLAUDE.md` 重复共享规则，不互相引用（PR #486） | 每个 host 可以独立读懂自己的文件。代价是共享规则有两份，靠测试保持一致。历史 inspection 仍按全文差异给出 `root-agent-context-divergent` advisory（PR #486 风险段）。 |
| 规划只有一个生命周期所有者：父 agent | `geju` 在 contract 之前扩展设计空间。P1/P2/P3 和最终计划仍由父 agent 负责。不需要依赖 host 的外部规划门。 |

### 3.3 10x 规模下先垮的点

先垮的是发现面，文件大小不会先垮。公开命令从约 10 个涨到 100 个时：

- `SKILL.md` 不受影响。五个动作是常数，2048 字节预算与命令数无关。
- `assets/skill-commands/manifest.json` 的 owner 词表先出问题。selector 从每个 package 的 `owner` 和 `explicitOnly` 计算投影，没有手写投影表（#1601）。命令数增长后，压力落在 core 加 8 个插件的划分上：每个新命令都要选一个 owner，并决定是否 `explicitOnly`。
- `retiredPackages` 只增不减（当前 20 条）。它最终会比 `packages` 本身大。

### 3.4 已知漂移

| 项 | 声明 | 工作树事实 | 判定 |
| --- | --- | --- | --- |
| verify 命令形态 | `docs/spec.md:58`、`:182` 规定 canonical helper 调用是 `rh run <helper>` | `README.md:117` 写 `bash scripts/check-task-workflow.sh` | 本自托管仓库两种都能运行。README 是下游读者的入口，它展示的是非 canonical 形态。 |

### 3.5 归属与开放问题（2026-10-11）

- include 增加原本没有归属的路径：四个 README 译本、`references/arch/**` 和 `src/cli/commands/docs.ts`。没有删除任何条目。
- `src/cli/commands/docs.ts` 列出并读取 `assets/reference-configs/*.md`（`docs.ts:15`）。归属提议说它解析 `references/*.md`，这与源码不符。它的数据归 contract-assets。命令归本 capability，是因为 `rh docs` 是面向用户的文档入口。这个选择的置信度是 MEDIUM。
- `references/arch/**`（7 个技术栈推荐文档，来自 2026-03-19 的初始提交）在仓库里没有任何引用者。已决定：退役。#768 删除这些文件，并从 include 删除这一条。
- `SKILL.md` links `references/bot-control.md`, `references/pm-boundary.md` and `references/handoff.md`. The coordinator boundary belongs to this capability. The other loose references have no model owner. Dot PM control and PM operations references are retired.
