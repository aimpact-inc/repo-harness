# public-surface/action-commands 架构文档

## 3. P3：设计决策与不变量

用户选择的是意图（plan、check、ship、architecture）。执行步骤属于 CLI 和 hooks。本 capability 只拥有意图的目录、目录背后的技能包，以及把目录投影到各 host 的选择器。

### 3.1 必须保持的不变量

1. **manifest 是唯一的发现权威。** `assets/skill-commands/manifest.json` 声明全部 24 个 package。每个 package 写明它的 `owner`（`core` 或一个插件 id）、`explicitOnly` 和 host（claude、codex、pi）。其余表示都是投影。
2. **投影只从 package 字段计算。** catalog 不保存声明的投影表。选择规则只有一份：package 不是 `explicitOnly`，并且它的 owner 是 `core` 或已选插件（`src/core/skill-surface/catalog.ts:199-202` 的 `selected`）。`facadesForSelection`、`hostSkillPlacements` 和 `externalSkillsForSelection` 共用这条规则（`catalog.ts:654-685`）。未知 owner 报 `INVALID_OWNER`（`catalog.ts:278`）。
3. **catalog 是纯函数。** `catalog.ts` 只 import 纯数据模块 `plugin-manifest.ts`，不碰文件系统和进程。调用方负责读取 `manifest.json`（`catalog.ts:1-7`）。`src/core/skill-surface/plugin-manifest.ts` 是插件 id 与 owner 词表的唯一来源。catalog、installer 和 shell adapter 都读它（`plugin-manifest.ts:1-6`）。
4. **shell 不复制选择逻辑与根规则。** 同步脚本调用一次 `scripts/skill-surface-select.ts selection-projection`（`--plugins <ids>` 或 `--all-plugins`），用它的输出决定各 host 的 skill 根、copy 或 link 的默认方式、facade 与 host placement。根规则只在 `src/effects/host-skill-roots.ts`。
5. **内部步骤永远不是公共命令。** `hooks-init` 与 `docs-init` 列在 `nonPublicInternalSteps`（`manifest.json:466-470`）。`tests/action-command-skills.test.ts:84`、`:267` 钉住这一点。
6. **写 host skill 目录之前先证明归属。** 同步脚本只接受三种证明：指向包内目标的 symlink、三项全中的 owner marker（`owner`、`surface`、`content_hash`），或与包内源逐字节相同的目录。最后一种是 marker 引入前的一次性迁移分支（`scripts/sync-codex-installed-copies.sh:182-203`）。所选 host 根目录的 `preflight_skill_root` 在任何写入之前执行。未知或被改动的目录让整个同步以 exit 1 结束。
7. **facade 必须编排多个 CLI 能力，或携带超出单个命令的领域规则。** 只给一个 CLI 子命令改名的 skill 不允许。每个 engine verb 一个 skill 也不允许。`repo-harness-chatgpt` 是 ChatGPT engine 唯一的 facade（`assets/skill-commands/CLAUDE.md:7-9`）。
8. **退役是数据。** `retiredPackages` 每条指向替代者，或者是 `null`（详见 `assets/skill-commands/manifest.json`）。它不参与投影，只回答"这个名字去哪了"，并给出清理动作和历史指纹。

### 3.2 关键权衡

| 决策 | 权衡 |
| --- | --- |
| 每个 package 必须显式写 `owner` 和 `explicitOnly`（#1601 删除了 `expectedProjections`） | 新命令没有默认的可发现性，作者必须选择 owner。代价是 PR diff 不再显示投影表的变化；评审者要从 owner 字段推出投影。 |
| `kind: judge` 的 `merge-gate` 用空 `hosts` 和 `explicitOnly: true` 表示"不可选" | 所有 selector 先检查 `explicitOnly`。空 `hosts` 使它在任何 host 都没有 placement。代价是读者要知道两个字段一起表达这个含义。 |
| 安装面是 core 加 8 个插件（`PLUGIN_IDS`） | 用户可以只装 core（`--no-plugins`），也可以指定插件。代价是每个插件 id 必须拥有真实的安装面或 host 探测（`plugin-manifest.ts:8`），压力先落在插件词表上。 |
| `tests/action-command-skills.test.ts` 用 `toContain` 钉住 facade 措辞 | boundary 不会被悄悄放宽。代价是每次改 prose 都要同步改测试。 |
| 同步脚本对每个带 marker 的目标重算 `managed_tree_hash`（`sync-codex-installed-copies.sh:121`） | 归属证明不依赖时间戳。代价是 facade 数量增长时，每次 `init` 的哈希成本线性增长。 |

### 3.3 组件拆分（2026-10-11）

数据来源：`archctx refactor scan --json`（archctx 0.7.0）。组件 footprint 写在各 component 节点的 `source.include` 里。

| 组件 | footprint | 文件 / 行 | 职责 |
| --- | --- | --- | --- |
| `component.action-commands.primary`（Command Facades and Manifest） | `assets/skill-commands/**` | 13 / 1094 | manifest 与薄 facade |
| `component.action-commands.bundled-skills` | `assets/skills/**` | 34 / 2340 | manifest 以 `source` 指向的技能包 |
| `component.action-commands.skill-surface-catalog` | `src/core/skill-surface/**`、`scripts/skill-surface-select.ts`、`scripts/run-skill-routing-eval.ts`、`scripts/check-skill-version.ts`、`assets/skill-version.json`、`.claude/.skill-version` | 7 / 3339 | 解析目录、计算投影、检查 skill 版本 |

依赖方向：catalog 读取 primary 的 `manifest.json`。primary 的 manifest 以 `source` 字段指向 bundled-skills 的包目录（例如 `manifest.json:34`）。bundled-skills 不调用任何组件。

catalog 的消费者分布在多个 capability：`src/cli/commands/init.ts` 和 `global-runtime.ts`、`src/cli/installer/install-profile.ts` 和 `skill-projection.ts`、`src/cli/commands/doctor.ts`、`src/effects/upgrade/legacy-inventory.ts`、`src/cli/commands/setup-snapshot.ts`。

`.claude/.skill-version` 和 `assets/skill-version.json` 是版本 pin，由 `scripts/check-skill-version.ts` 检查。它们与 catalog 一起变化，所以放在 catalog 组件。

### 3.4 开放问题

- `scripts/run-skill-routing-eval.ts`（1603 行）调用 evals-checks 的 `scripts/run-skill-evals.ts`。它归 catalog 还是归 evals-checks？归属提议 §1d 放在本 capability，理由是"Skill surface"。这个选择的置信度没有记录。
- `scripts/skill-surface-select.ts` 动态 import `src/cli/installer/install-profile.ts`（hook-adapters）来计算树哈希。catalog 组件因此依赖 hook-adapters。这是否应该改为依赖一个共享的树哈希模块？没有记录。

### Pi skill placement (2026-10-29, #1099)

The Skill Surface Catalog selects packages and placements for Claude, Codex
and Pi from the same manifest and owner selection rule. It does not select filesystem
roots or write host configuration. Host Installer computes the owned
destinations in `src/cli/installer/skill-projection.ts`, using the catalog's
`hostSkillPlacements` and Global Runtime's `hostSkillRoot`.

Pi receives the selected skills through that owned projection. The package's
`pi.extensions` entry loads the event adapter; there is no `pi.skills` entry
that would load the same skills twice. The restored Pi host adds no separate
skill catalog or visibility rule.
