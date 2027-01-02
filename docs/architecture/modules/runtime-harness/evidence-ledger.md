# runtime-harness/evidence-ledger 架構文檔

## 3. P3:設計決策與不變量

### 3.1 必须保持的不变量

1. **先 genesis，后 append。** 第一次 append 之前必须有 genesis 记录，否则 fail closed（`src/effects/evidence/event-log.ts:2-6`、`:54-58`）。每个事件都经过 `buildEvidenceEvent` 这一条构造路径（`event-log.ts:99-101`）。
2. **损坏尾部截断，不跳过。** 第一条无法解析的记录之后的所有行都是损坏尾部。系统从不跳过损坏的中间记录再继续（`src/core/evidence/fold.ts:92-97`）。
3. **修复持有日志锁。** Genesis、append 与尾部修复共用一个按 ledger 的锁。修复在锁内重读，先写隔离副本，再截断（`event-log.ts:20-24`、`:140-152`，#547）。只读观察不能修复（`event-log.ts:159`）。
4. **Accepted 集合是纯函数。** 全序是 append 位置。按幂等键去重，先出现者胜。被 supersede 的事件排除（`fold.ts:112-118`）。
5. **信任等级默认拒绝。** 没有显式允许时，`external_attested` 对门禁等同 `observed`（`src/core/evidence/types.ts:13`）。Attested import 只有两条映射：`external_pass` → `external_attested`，`user_waiver` → `human_acceptance`（`src/effects/evidence/attested-import.ts:2-7`）。
6. **Payload 与 blob 二选一。** 每个事件恰好有其中一个（`types.ts:41-45`）。Blob 按 sha256 命名，只写一次，不解引用 symlink（`src/effects/evidence/blob-store.ts:2-5`、`:32`）。
7. **秘密从不以原文落盘。** 脱敏按构造拒绝（`src/core/evidence/redaction.ts:2-6`）。
8. **Era-1 Checkpoint 已退役（#4657）。** 原 checkpoint 发布与 `last-published` marker 读取路径已随 #4657 删除；当前账本权威为事件日志与只读 fold（`src/effects/evidence/event-log.ts`、`src/core/evidence/fold.ts`）。
9. **恢复视图单跳。** 视图中的每条证据都来自已验证的 checkpoint 投影。工作流上下文每次从仓库重新读取。Handoff 已有两个 producer，禁止第三个（[PRD](https://github.com/Ancienttwo/repo-harness/blob/1072bbfb91fac8a9f26bdd4feb09fd933a4e1437/docs/prds/20260822-0405-fleet-acquire-publication-readiness.prd.md#L53)）。

### 3.2 关键权衡

| 决策 | 权衡 |
| --- | --- |
| 截断损坏尾部，不跳过后继续 | Replay 可重现。代价：坏行之后的合法行也离开 accepted 集合。它们进入隔离副本，不被删除 |
| 干净读取不加锁，只有修复加锁（#547） | 读路径成本低。代价：修复必须在锁内重读 |
| 退役 `checks/latest.json` 链（#523） | 证据只有一个来源。代价：调用方必须给出显式的原生报告 |
| Checkpoint 保留只在成功发布时运行，另有按需的 `evidence-gc`（#405） | Ledger 被重置的仓库仍可回收积压（#405 记录过 9.7 GB）。代价：回收需要操作员触发 |
| Verification-plan 执行器暂留本能力（brief 规则 6） | 不新增显式文件列表来绕过缺失的 `source.exclude`。代价：本能力同时包含存储与执行器 |

### 3.3 组件

| 组件 | 文件 / 行 | 职责 |
| --- | --- | --- |
| `component.evidence-ledger.primary` | 27 / 5,300（2026-10-13） | 事件日志、fold、blob、脱敏、checkpoint、attested importer、恢复视图、verification-plan 执行器 |

该组件可展开。其中 `verification-plan.ts` 与 `verification-execution.ts` 共 2 个文件、1,499 行。

### 3.4 未决问题

- 无。原问题问 PostBash 与 attested importer 是否可以合并私有辅助函数。#695 删除了 PostBash importer，这个问题不再存在。
