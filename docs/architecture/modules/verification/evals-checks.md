# verification/evals-checks 架构文档

## 3. P3：设计决策与不变量
### 3.1 必须保持的不变量

1. **PR 只跑 typecheck 和受影响测试，main 每天跑全量。** `ci.yml` 的 `affected` 模式运行 `bash scripts/check-ci.sh affected`（`.github/workflows/ci.yml:154`）。`schedule` 每天触发一次（`ci.yml:8`）。来源：PR #483、PR #625。文档路径只选 `scripts/ci-documentation-consumers.ts` 扫出的测试。PR 的类型、边界、架构和 ledger 检查在一个 `static-checks` job 里运行。HOME isolation、Windows 和 Desktop 打包 job 只在 daily 运行。
2. **覆盖选择不确定时失败。** `selectCoverage` 是纯函数（`scripts/select-ci-coverage.ts`）。缺少端点、diff 不可用和 checkout 不匹配时，selection 失败。没有消费者的未知路径也失败（`selectAffectedTests`）。selection 不用全量覆盖代替未知覆盖。
3. **一个测试清单和一个分片计划。** `scripts/select-test-suite.ts` 拥有本地和 CI 的测试清单与分片计划（PR #504、#2242）。selection job 只计算一次计划：`scripts/select-ci-coverage.ts` 把 `.ci-affected-tests.json` 写成 `CI_SHARD_TOTAL` 个数组，各数组互不重叠，并集等于选中的测试，否则以 `Invalid shard plan` 失败。权重来自 daily `functional` job 存入 `actions/cache` 的实测时长（`test-durations-<run_id>-<run_attempt>`，只在 `refs/heads/main` 保存），selection 用 `TEST_DURATIONS_FILE` 读取；没有记录的文件取中位数，没有表时权重相等。时长只改变平衡和运行顺序，不改变运行的文件。PR 的 `verify` 是四个 matrix shard，每个 shard 只跑计划里自己的数组（`CI_SHARD`，`scripts/check-ci.sh`）；测试后每个 shard 用 JUnit 报告证明自己的文件都已运行，缺报告时以 `[ci] missing test report: <file>` 失败。
4. **每个测试文件都在隔离的 HOME 和 TMPDIR 里运行。** `bunfig.toml` 预加载 `tests/preload-home-isolation.ts`。HOME 或 TMPDIR 不在临时目录时，预加载拒绝运行（`preload-home-isolation.ts:37`）。来源：PR #518。
5. **本地显式验证只做两件事。** `verify-sprint.sh` 先运行 typecheck，再运行调用方给出的测试文件。测试路径必须在 `tests/` 下，不能逃出仓库（`scripts/verify-sprint.sh:28`）。`--base` 交给 `merge-gate.ts` 消费可信 PR 检查，不重跑命令（`verify-sprint.sh:22`）。
6. **protected path 检查是只读门禁。** `scripts/check-protected-paths.ts` 读取受保护目录的暂存或跟踪路径，报告冲突；它不改文件，也不运行测试。
7. **agent tooling gate 只做诊断。** `check-agent-tooling.sh` 检查外部工具和 hook 配置，并报告 JSON 诊断。旧的 task workflow 和 task sync gate 已随 helper 删除（#1182）。
8. **昂贵 benchmark 串行。** profile benchmark 在执行前获取 expensive-run lock（`scripts/run-harness-profile-benchmark.ts:1501`）。
9. **有界命令按进程组回收。** Verification Plan 执行器把一个绝对截止时间传给 `runProcess({ processGroup: true, deadlineMs })`（`src/effects/evidence/verification-execution.ts#executeCheck`）。进程组监督器在截止时间终止整个进程组，并在组长退出后继续等待进程组消失（`src/effects/process-supervisor.ts:279-281,312-337`）。

### 3.2 关键权衡

| 决策 | 权衡 |
| --- | --- |
| 全量测试从 PR 移到每日 main | PR 等待时间短。代价是没被影响面选中的回归要到每日运行才发现。修复任务和可回滚 commit 兜底（PR #483 风险说明）。 |
| 8 个 file worker 按实测时长从长到短调度 | 全量运行 459 个文件用时约 13 分钟（PR #504）。代价是新文件没有时长数据，排在已测文件之后。 |
| 所有测试归一个组件（`tests/**`） | 不需要约 700 个显式条目，也不需要移动测试树（归属提议 §3）。代价是测试与被测 capability 的关系不在模型里。有 13 个测试文件同时被其他 capability 声明，仍是多归属文件。 |
| workflow gate 降为诊断 | 普通任务不再被阶段工件阻塞（PR #483）。代价是脚本名仍叫 "check"，但它们不能阻止任何操作。 |
| 验证执行代码暂归 evidence 目录 | `src/*/evidence/**` 整体归 evidence-ledger（brief 规则 6）。代价是本 capability 的 P2 selector 指向 evidence 目录里的代码（见 §3.4）。 |

### 3.3 组件拆分（2026-10-11）

数据来源：`archctx refactor scan --json`（archctx 0.7.0）。footprint 写在各 component 节点的 `source.include` 里。

| 组件 | footprint | 文件 / 行 | 职责 |
| --- | --- | --- | --- |
| `component.evals-checks.primary`（Verification Check Execution） | `verification-plan.ts`、`verify-sprint.sh` | 2 / 158 | Verification Plan CLI、本地验证入口 |
| `component.evals-checks.test-suite`（expandable） | `tests/**`、`bunfig.toml` | 575 / 181610 | 全部测试文件和测试配置 |
| `component.evals-checks.evals-and-benchmarks` | `evals/**`、skill eval 与 profile benchmark 脚本、`harness-trace-grade.sh` | 105 / 12684 | 生产 effectiveness 证据 |
| `component.evals-checks.ci-selection` | `.github/**`、`check-ci.sh`、覆盖选择、测试调度、CI report | 10 / 1497 | 选择覆盖并运行 CI lane |
| `component.evals-checks.workflow-gates` | `check-agent-tooling.sh` | 1 / 2,189 | 诊断类 gate |

primary 行在 2026-11-03 按当前 `source.include` 用 `wc -l` 重测。2026-10-11 的另外三个脚本已删除（#914、#1182）。

test-suite 是 expandable 组件。需要独立 owner 时，按运行边界（cli、effects、unit、state、operator-web、fixtures）拆分。现在不拆。

### 3.4 prose 与源码的冲突和开放问题

- 本节以前的 §3 原文已移到 §4 末尾。以下历史说法与当前源码不符：
  - 旧 contract verifier 的 evidence-producer guard 和固定 600 秒预算。该脚本已随 helper 删除（#1182）。当前 Verification Plan 执行器的默认预算是 3600 秒，`--timeout-ms` 可以覆盖（`src/effects/evidence/verification-execution.ts#executePrepared`、`scripts/verification-plan.ts:96`）。
  - `verify-sprint --prepare-acceptance`、frozen-subject criterion retry 和 `--force-expensive-rerun`。当前 `verify-sprint.sh` 拒绝 workflow-stage acceptance 参数（`verify-sprint.sh:17`）。
  - 旧的 task-sync digest 绑定已随 helper 删除（#1182）。
  - 根 `## Required Checks` 是唯一清单来源。当前根 `AGENTS.md` 和 `CLAUDE.md` 没有这一节。
  - "183 个测试文件 / 66,345 LOC"。当前 test-suite 组件有 575 个文件、181,610 行。
- P2 的 selector `executeVerificationContract → executeCheck` 在 `src/effects/evidence/verification-execution.ts` 里。`scripts/verification-plan.ts` 通过动态 import 调用它（`scripts/verification-plan.ts:16`），CodeGraph 没有这条边。所以 P2 没有证明从 CLI 到执行器的路径。
- `scripts/lib/ci-run-tests.sh` 属于 inspection-migration（`scripts/lib/**`）。CI 测试 runner 归属那个 capability 是否是有意的，没有记录。
- `run-skill-evals.ts` 中没有 `effectiveness_authority` 这个字符串。§4 原文中的 "权威 skill eval 证据边界" 是否仍有对应实现，需要复核。
