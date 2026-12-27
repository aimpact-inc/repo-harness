# PRD: repo-harness 控制台 UIUX 方案

> **Slug**: operator-console-uiux
> **Created**: 2026-10-26 23:10
> **Updated**: 2026-12-10（按[桌面端减法方案](https://claude.ai/artifact/7XrqepB1P4TpgouDZDCfxE)收窄成两个核心、5 个页面；同日 owner 定「让 agent 修」做成基于 OAR 的环境 chat）
> **Source of truth**: [Claude 文档](https://claude.ai/artifact/6nK8dssBnBGMEB74CnvZHa)，rev 386（2026-12-10 已同步减法和环境 chat 改动，含白名单内修复的验收正例）。本文件是这一版的快照；两者不一致时以文档为准，文档改动后重新导出本文件。
> **Design**: [设计画布](https://claude.ai/artifact/JVJiUztNTXwx1wvmFwdcyw)，Version 38；画布和文档都是私有链接，要 owner 分享后才能打开。
> **Baseline**: `origin/main@e551f3e672085e6d50e91afdd06614be0530b7da`（package `0.24.3`）；Worktree 根目录的说法已对齐 `9b5a15f`（#983、#985）
> **Scope cut**: 2026-12-10 owner 定稿的减法以 `main@800eadb`（0.42.0 发布准备）为基线；本文件和上面的 Claude 文档都已按它改完，两边内容一致。
> **Tier**: standard

## AI Quick-Read Card

- Problem: 控制台在 0.24.3 是 8 页、17 个 GET 路由的只读看板；开发环境、文档、进度、worktree、本机 CLI 和 Bot 接入分散在 CLI 输出和本机文件里，人看不清，也清理不了。
- Users: 用 repo-harness 的个人开发者和小团队；他们的 Bot（Hermes、Grok、Dot）；在 herdr pane 里干活的 Claude Code 与 Codex。
- Platform: Bun CLI；`operator serve`（127.0.0.1:4318，node:http）；React 19 + Kumo；herdr 0.9.3；OAR。
- P0 surface: G1 写入通道、G3 会话可见范围、G4 事件推送、G5 docs host 的 OS 边界。
- Core metric: 一个窗口答清两件事：本机 agent 环境哪里漂移、能不能一键交给 agent 修好；项目架构和开发今天变了什么、卡在哪、等我处理什么。写入只有本机配置（含 Antigravity ACP）、文档会话、顾问席对话（G38）和环境 chat（G40，「让 agent 修」是它的入口）四类有界入口，每次写入都有审计。
- Hard constraint: `operator.md` §3.1 的请求身份校验、GET 不启动工作、UI 不派活（Bot → CLI → herdr）、不泄露 secret 和本机路径；删除、凭据权限、main 发布、发布运维仍是硬边界。
- Key risk: 写入通道撤销 #482 起的只读约束；docs host 的隔离先只在 macOS 验证；herdr pin 0.9.3 加 fork，与上游 v0.9.5 不兼容。
- Unknowns: 「待决问题与里程碑」里 10 项待用户确认。
- Acceptance scenarios: 「里程碑拆分」每个切片的验收列。
- Suggested next step: 按「减法实施顺序」PR1–PR8 实施；`DESIGN-operator-console-uiux.md` 已同步到 5 页。

## 背景与目标

本方案把 operator 控制台做成本地管理台，2026-12-10 起只服务两个核心：一是 agent 自动化配置本机 agent 环境，看出漂移、一键交给 agent 修、修完复查；二是项目架构与开发的可视化跟踪，包括架构图、架构演进、任务进度和文档阅读。写代码仍在用户自己的 harness 里完成；控制台交给 agent 的工作只有写文档，改动以 Draft PR 交回。agent 由 OAR 接入。设计稿在 [设计画布](https://claude.ai/artifact/JVJiUztNTXwx1wvmFwdcyw) 上。

- **现状**：`src/operator-web` 约 4.1k 行 React + Kumo，8 个页面。`operator serve` 只监听回环地址；GET/HEAD 以外的方法一律返回 405，控制台目前没有任何写入。给 owner 发消息只有 CLI 入口 `fleet message send`，由 Bot 调用。
- **参考**：开源项目 magpie 的桌面应用外框。借用三点：按功能分组的侧栏、细线分隔的行列表配「显示其余 N 个」折叠、marketplace 式卡片网格。
- **目标 1 · 本机 agent 环境**：各宿主（Claude Code、Codex 等）的 hook、skill、MCP、运行时、席位与模型路由、通知和健康检查都在环境页一处看清；有漂移时给修复命令，也能在环境 chat 里交给 agent 修，修完自动复查（G40）。每个 Bot 经 MCP、Slack 和 herdr 的接入状态也在这一页。
- **目标 2 · 文档**：docs/ 下的开发文档和架构文档能在 APP 里阅读、引用段落、交给 agent 修改，改动以 Draft PR 交回。各类文档与状态按 global 和 repo 两级重新归位。
- **目标 3 · 架构**：架构页只留地图和历史两个视图：地图可在模块、分层、时序、拓扑四种底图之间切换，叠加五个图层；选中元素能看到代码量、依赖边、时序和 Remarks。
- **目标 4 · 测试**：不单独成页。tests/ 的测试按模块归类后，作为架构地图的测试覆盖图层、首页摘要和任务抽屉里的 TDD 证据显示。
- **目标 5 · 进度**：一个人在一个窗口里看清哪些工作等他处理、每个任务在哪个阶段、由哪个 agent 在做；列表看板和像素办公室两种视图，像素办公室里可以和顾问席对话；跟进时回到用户自己的 harness，或交给 Bot。
- **非目标**：不在控制台里写代码，也不向编码会话、编排席或执行席发消息或停止它（顾问席对话是唯一例外，见 G38）；不做手机版；不做拖拽派工；不在 UI 里重算 column、attention、merge readiness；不显示 OAR 以外的内部实现名；不再做本机 CLI 清单与卸载、worktree 清理、规则晋升与对账、Dot reviews 与 Slack 评审收集、工具目录（2026-12-10 减法；命令行分别用 `rh --help`、`rh worktrees clean`、`rh rules`）。

## 设计原则：AI 写，人看图

控制台为一个人或小团队设计：agent 写代码和文档，人只在三个关口介入，而且主要靠看图来判断。传统 SOP 里的评审会、长设计文档和手画架构图都不做；能自动检查的规则交给 CI，人只看例外。

| 原则 | 控制台里的做法 | 依据 |
| --- | --- | --- |
| 人看意图，不逐行读 | 看板和抽屉先给目标、非目标、验收标准和改动影响；diff 默认折叠 | Anthropic 每天合并 3 万多个改动，人看改动意图，不逐行读（[Redesigning source control](https://anthropic.com/engineering/redesigning-source-control)，2026-10-13） |
| agent 自己验证，交出证据 | 每个任务都要有能跑的检查：测试、构建、截图对比；页面展示证据，不展示「已完成」的说法 | [Claude Code 最佳实践](https://code.claude.com/docs/en/best-practices)：给 Claude 一个能跑的检查，让它出示证据而不是声称成功 |
| 自动检查替人分配注意力 | 违规、失败、高风险改动标红并置顶；低风险改动只计数 | [2026 Agentic Coding Trends Report](https://claude.com/resources/guides/2026-agentic-coding-trends-report/priorities-for-the-year-ahead)：用自动评审把人的注意力引到最重要的地方；仓库的 Review by risk 分级 |
| 图优先，文字为辅 | 架构、测试、进度都先给图：一张底图加可切换的图层；文字放在悬停和抽屉里 | 产品负责人的前提：人看图比读字更直观、更准；仓库 UI 规则：让布局来解释 |
| 第二意见用新上下文 | 写的 agent 不评自己的活；评审用新上下文的子 agent，只报影响正确性的缺口 | Claude Code 最佳实践：对抗式评审；[Harness design](https://www.anthropic.com/engineering/harness-design-long-running-apps)（2026-03-24）的 planner、generator、evaluator 三角色 |
| 流程按风险缩放 | 一句话能说清的改动不写计划；中风险一次新上下文评审；高风险加跨模型评审 | Claude Code 最佳实践：一句话能描述的 diff 跳过计划；仓库 `agentic-development-flow.md` 的 Review by risk |
| 文档是副产品 | 架构模型更新和决策记录由 agent 在同一个 PR 里起草；人确认意图，不手写 | 仓库规则：改变职责的分支按 `repo-harness-architecture` 更新模型 |

人工关口只有三个：

1. **定意图**：目标、非目标、验收标准。
2. **看例外**：自动检查标出的违规、失败和高风险改动。
3. **守硬边界**：发布到 main、删除、凭据与权限、发布与生产（`CLAUDE.md` 四条硬边界）。

不做的传统环节：架构评审会、每个功能一份长设计文档、手画架构图、逐行代码评审、给本地工具做生产就绪评审。

## 项目现状

控制台在 v0.24.3（e551f3e，2026-10-26）是一个纯只读的看板：8 个页面、17 个 GET 路由、零写入。方案依赖的会话绑定、文档读取和可写 agent 宿主都已在最近一个月删除，要重建；架构模型、setup check、Dev Activity 和 OAR 依赖可以直接复用。下表是读源码、计划文档和提交历史得到的事实；只有 MCP 一行在临时仓库里复现过。

| 领域 | 现状 | 对方案的影响 |
| --- | --- | --- |
| 写入边界 | 2026-10-04 的 #482 删除了唯一写入（给 owner 发消息）；其他方法回 405；`tests/effects/operator-write-boundary.test.ts` 断言零写入路由 | 三种写入要先改 I1、I2、I9 和这组测试，见「写入 API」 |
| 服务端 | `node:http`，绑 127.0.0.1:4318；Host 精确匹配，Origin 有才查，`/api/` 查 `Sec-Fetch-Site`；没有 token、CSRF、限流 | POST 通道要补 token、Content-Type 和 body 上限 |
| 采集 | Dev Activity 每 60 s 跑 git 与 `gh pr list --author @me`；setup check 每 10 分钟；Fleet 快照每次请求起子进程；Notify 每次请求调 herdr | 新数据一律走后台 collector（N1），GET 只读缓存 |
| 刷新 | 浏览器 30 s 轮询，失败后退避到 60 s、120 s，标签页隐藏时暂停；全仓没有 SSE；revamp 计划 §11 #12（10-06）定了「SSE 现在不做」 | 文档会话先用游标轮询 |
| 前端 | 23 个 `.tsx`（4,092 行）、8 个导航页；Kumo 只用了 Badge、Banner、Button、Empty、Loader；中英双语，zh 按 en 的键做类型检查 | 新页面沿用 Kumo 与 i18n 约束 |
| 任务与 agent | `owner_bot` 和 ledger 在 #785（10-16）删除；看板卡片没有 agent 字段；运行时观测不绑定任务，所有 pane 都是 unclaimed | 「谁在做」要重建已验证绑定（G2） |
| 消息 | `fleet message send` 写文件 inbox：`<git-common-dir>/repo-harness/task-inbox/v2/…`；仓库详情页只读显示 task activity | 发消息交给 Bot，控制台只读 |
| OAR | 已升到 0.75.0（#1090；原锁定 0.62.1），会话与事件接口不变；`src/` 评审宿主和运行时观测用 OAR；coding host 在 #932（10-24）删除 | 文档会话宿主要新建，参照被删的 coding host |
| 隔离 | 评审宿主用 macOS `sandbox-exec`，只放开输出目录的写入，读和网络都不限；OAR 所有 runtime 默认免确认、没有沙箱 | 文档会话第一版只支持 macOS |
| 架构 | model 有 84 个节点（28 个 capability、56 个 component）、277 条关系、38 条 flow；archctx 生成 Mermaid、LikeC4、Structurizr 和 38 张时序图；控制台已有模块列表和一跳依赖图 | 底图直接从 model 生成；代码量和依赖数要另算 |
| 文档 | `docs/` 有 228 个文件，其中 2.4 MB markdown；#609（10-11）删掉了文档页，#925（10-24）删掉了它留下的 docs graph 模块 | 文档页重建，并推翻 revamp 计划「只显示路径」的约定 |
| 测试 | 302 个测试文件，约 3,700 个用例；CI 不出逐用例结果 | 见「测试与 TDD 管理」 |
| MCP | 有带 sha256 前置条件的 guarded write、受管 worktree 和只读 reader 可复用；但通用 `write_file` 能写 `.git/`（已复现），`paths.ts` 只按逻辑路径判范围 | 复用时必须按 realpath 重判范围；安全问题尚未开 issue |

## 信息架构

2026-12-10 按 owner 定稿的[桌面端减法方案](https://claude.ai/artifact/7XrqepB1P4TpgouDZDCfxE)收窄：侧栏从 16 页收成 5 页，判断去留只用一条标准，页面是否直接服务两个核心之一（见「背景与目标」）。原来的侧栏图（`docs/images/operator-console/ia-sidebar.png`）画的是 16 页，已过时，重画前以本节为准。

| 新页面 | 合进来的旧页面 | 写入 |
| --- | --- | --- |
| 首页 | 首页（改写成两个核心的摘要） | 发起文档会话 |
| 进度 | 看板（列表与任务抽屉）、像素办公室、顾问对话 | 顾问席消息、老板指令（G38） |
| 架构 | 架构的地图、分层、模块列表、时序、重构、历史 | 无 |
| 文档 | 文档、文档会话 | 发起文档会话；会话内写入 |
| 环境 | Agents、Settings、Antigravity ACP、Skills、Hooks、看板的座位 tab、Bots 的 MCP 与通知与 hc 健康、System 的报告语言、仓库的文档语言 | 本机配置、Antigravity ACP、环境 chat 的发消息与中止（G40） |

- **顶栏**：仓库切换下拉（取代仓库页的列表）、运行时徽章（取代系统页的运行时卡）。
- **删除的页面**：CLI、工具、规则、测试、工作树，以及系统页的通知状态卡、Bots 页的 Dot reviews 与 Slack 评审收集、架构页的拓扑视图和评审提示词面板。命令行替代分别是 `rh --help`、`rh rules`、`rh worktrees list|clean|path`；测试数据留作架构地图的测试覆盖图层。
- **规模**：HTTP 路由从 54 条减到约 40 条，写入从 19 条减到约 14 条（含环境 chat 新增的发消息和中止两条）；`desktop/app/features/` 下直接删掉约 7,000 行。
- 任务抽屉只读，跟进时给回到 harness 或交给 Bot 的命令。

## 页面需求

每个页面只投影已有权威；写入列为「无」的页面不写任何东西。下表是 2026-12-10 减法后的 5 页加任务抽屉和文档会话。

| 页面 | 设计稿 | 现状 | 核心内容 | 数据来源 | 写入 |
| --- | --- | --- | --- | --- | --- |
| 首页 | Home | 已有，改写 | 两个核心的摘要：环境有几项待修、架构今天变了什么、进度卡在哪；等你处理；继续中的文档会话。不再显示可回收空间和 CI 修复两块 | Dev Activity、setup check、架构 collector、文档会话记录 | 发起文档会话 |
| 进度 | Main（原看板） | 已有，改名 | 列表看板与像素办公室两种视图，同一份数据；等你处理 / 进行中 / 今天已发布；阶段筛选；在办公室视图里和顾问席对话（G38） | Dev Activity 快照、board | 顾问席消息、老板指令 |
| 任务抽屉 | Task | 已有，`ItemDrawer.tsx` | 阶段、可复制 id、检查与评审、合并命令、执行状态（只读）、跟进命令、这个任务的测试证据 | Dev Activity、任务会话记录、运行时观测 | 无 |
| 架构 | ArchModules、ArchLayers、ArchHistory | 已有，瘦身 | 两个视图：地图（模块与分层切换，五个图层：今日变更、违规与漂移、PR 影响面、测试覆盖、决策）和历史；模块列表与时序进模块抽屉，重构进决策图层 | `archctx export native`、`resolve`、`deps`、`debt`、`flows check`、`docs anchors`；测试投影；后台 collector | 无 |
| 文档 | Docs | 已有 | docs/ 目录树、渲染正文、引用段落、选 agent、发起会话 | 仓库文件，只读（G7） | 发起文档会话 |
| 文档会话 | DocsSession | 未实现 | diff 与阅读切换、会话记录、改动卡片、提交并开 Draft PR、丢弃 | 文档会话记录与 worktree | 会话内写入，见「写入 API」 |
| 环境 | Agents、Settings、Seats、Skills、Hooks、Bots | 新页，由旧页合并 | 六个区块：运行时（安装、登录、权限做成卡片上的通用动作，含 Antigravity ACP）、席位与座位覆盖、技能与 hooks、MCP 与通知与 hc 健康、仓库设置（报告语言、文档语言）、一行可回收空间和 `rh worktrees clean`。每条 `needs_agent` 问题旁有「让 agent 修」，打开右侧的环境 chat 抽屉并预填消息（G40） | setup check、OAR registry、`~/.repo-harness/config.json`、Bot 接入 collector、hook 事件日志、环境 chat 会话记录 | 本机配置、Antigravity ACP 四个写入、环境 chat 发消息与中止 |

## 写入与权限边界

0.24.3 的控制台没有任何写入：server 对 GET/HEAD 以外的方法一律返回 405。方案只加下表的有界写入（2026-12-10 减法后约 14 条路由，删掉 worktree 清理和规则晋升的 6 条，新增环境 chat 的发消息和中止 2 条），要修订的约束见本节末尾的约束表。每种写入都有固定目标、固定作用域和可见的失败状态。

| 写入 | 目标 | 作用域 | 不允许 |
| --- | --- | --- | --- |
| 本机配置：启用 / 关闭 agent、用途和默认文档 agent；席位与座位覆盖（含撤销）；报告语言；当前仓库的文档语言 | `~/.repo-harness/config.json`；文档语言写仓库配置 | 本机配置 | 保存凭据；改宿主的 `~/.claude`、`~/.codex` |
| Antigravity ACP：安装、权限、工具活动、登录终端 | ACP 配置与安装目录 | 本机运行时 | 代填凭据；登录只打开终端，由用户自己完成 |
| 文档会话：改文件、提交、推送并开 Draft PR、丢弃 | 新建的 linked worktree 和 `docs/<slug>` 分支 | 只有 `docs/` 里人写的文档可写；生成目标、生成区、指令文件和源码只读；可给本会话的 agent 发后续说明、停止本轮 | 写 main、合并；改可写范围以外的文件；agent 自己推送或调 GitHub |
| 顾问席对话：发文字、读回输出、四条老板指令（G38，#1757） | 看板当前 parent 的顾问席 hc 终端，按 board 的 seat 标签找到 | hcSend 只发纯文字；回复用 hcRead 读顾问席终端最近的输出，脱敏后显示；状态取 hc turn 事件 | 发给编排席或执行席；停止、中断或重启顾问席；读其他终端；放宽顾问席规则（不改代码、不提交、不写 GitHub） |
| 环境 chat（G40）：发消息、中止本轮；「让 agent 修」预填消息 | 环境页抽屉里的一个 OAR 会话，runtime 由用户在运行时区块选定 | 本机 agent 环境：只开放 rh 的配置检查与白名单内修复（修复动作、白名单配置文件写入）和文档写入；修完自动重跑对应检查，复查通过才算修好 | 写代码仓库；改白名单以外的文件；凭据、登录、权限和删除；预填消息不经用户确认就发出；复查没过还显示成功 |

- 给任务 owner 发消息交给 Bot：现有入口是 CLI `rh fleet message send`，要求 admission 与 claim 上下文；控制台只读显示 task inbox 的消息与投递回执。
- 编码会话不接入控制台：不向用户 harness 里的会话、编排席或执行席发消息、停止或注入内容。顾问席是唯一例外：只发文字、读回输出，不能停止它（G38）。
- 宿主投影（install、update、profile 切换）和 registry 清理仍然给命令，由用户在终端执行；用户可以在环境 chat 里把这些命令交给 agent 执行（G40）。凭据、权限和删除仍只给命令。
- 每个写入请求都要过 Origin / Sec-Fetch-Site 校验和写 token；token 由页面响应用 HttpOnly、SameSite=Strict 的 cookie 下发。会话沙箱禁止连回环地址，agent 拿不到 token，也调不到写入 API。本机其他进程与用户同权，服务端分不出人点和程序调用，所以有风险的写入都绑定你看到的前置条件（diff 哈希、丢弃清单、检查摘要）。失败在 UI 里显示具体原因，不假装成功。
- 浏览器 payload 继续不含绝对路径、stderr 和环境变量。文档会话的对话文本是新增的可见内容，与现有 N4（不显示终端文本、prompt、工具参数）冲突，见缺口 G3。

要修订的约束在第〇期一次改完，切片 0.2 按这张表验收：

| 约束 | 位置 | 改成 |
| --- | --- | --- |
| I1、I2、I9：控制台只读、零写入路由、UI 不触发动作 | revamp 计划 §2；`operator.md` §3.1 第 1、6 条 | 允许上表的有界写入，其余仍只读；环境 chat 是 UI 发起 agent 的第二个例外（第一个是文档会话） |
| 「不做写入」「不做审批按钮」 | Kumo 计划非目标 | 只为上表的写入加按钮 |
| N4：不显示终端文本、prompt、工具参数 | Kumo 计划 | 文档会话显示消息正文、工具类别、相对路径和执行状态（G3）；顾问席对话显示脱敏后的顾问席终端输出（G38）；其余仍不显示 |
| 「文档只显示路径，服务端只回纯文本」 | revamp 计划 :251、:530 | 浏览器渲染 markdown，不开原始 HTML，不执行脚本 |
| 「不引入 `@xyflow/react` 和 `@dagrejs/dagre`」 | revamp 计划 §11 #1 | 架构画布可以引入（待决问题 8） |
| 非目标：mutation、Agent 进程启动、SSE/WebSocket 等 | `docs/design/DESIGN-local-human-control-board-v1.md` | 由新的 `docs/design/DESIGN-<slug>.md` 取代 |
| 只读说明 | `README.md` | 改成上表的有界写入 |
| 写路由为空、非 GET 回 405、UI 没有表单 | `tests/effects/operator-write-boundary.test.ts`、`tests/cli/operator-serve.test.ts`、UI 测试 | 逐条改写，在 PR 里逐条说明理由 |

保持不变：`operator.md` §3.1 第 2 条（先查身份，再进路由）和第 7 条（不回 secret 和本机绝对路径；会话只显示仓库内的相对路径）。

## 写入 API

所有写入共用一条 POST 通道。每个请求先过同源与 token 校验，再过 schema、幂等、锁和前置条件，最后由 CLI 共用的 effect 执行。意图审计写不进去就不执行。

| 端点 | 请求体 | 成功 | 失败码 |
| --- | --- | --- | --- |
| `POST /api/v1/settings/agents` | `request_id`、`expected_revision`、`changes[{runtime, enabled, uses}]`、`default_docs_runtime` | 200，新的 `config_revision` 和实际改动的键 | 409 `revision_conflict`；422 `use_not_supported`（评审只接 claude、codex）；503 `busy` |
| `POST /api/v1/sessions` | `request_id`、`kind: docs`、`runtime`、`repository_id`、`citations[]`、`instruction`；没有 `worktree_cleanup` 类型（D12，#1721 M69） | 201，`session_id`、分支名和 worktree 目录名 | 409 `citation_stale`；422 `runtime_not_enabled`；501 `platform_unsupported`；503 `busy` |
| `POST /api/v1/sessions/{sid}/messages` | `request_id`、`text`、`when: after_turn \| now` | 202，`landed: prompted \| queued \| steered` | 409 `steer_unsupported`，不自动改成排队；409 `session_closed` |
| `POST /api/v1/sessions/{sid}/stop` | `request_id` | 202，本轮以 `aborted` 结束，会话保留 | 409 `no_active_turn` |
| `POST /api/v1/sessions/{sid}/commit`（docs） | `request_id`、`expected_head`、`expected_diff_sha256`、`message` | 200，commit、推送结果和 Draft PR 链接；中途失败回已完成的步骤 | 409 `diff_changed`；422 `path_outside_scope`；422 `generated_region` |
| `POST /api/v1/sessions/{sid}/discard`（docs） | `request_id`、`expected_head`、`expected_loss_sha256` | 200，worktree 与本地分支已删除 | 409 `turn_active`；409 `loss_changed`；409 `branch_pushed`，已推送的分支只给命令 |
| POST /api/v1/seats/advisor/messages | request\_id、repository\_id、parent、text（纯文字，不超过 8 KiB） | 202，顾问席终端地址和 hc 返回的 turn；读回走 GET /api/v1/seats/advisor/transcript?parent=，返回脱敏后的最近输出和 turn 状态 | 409 advisor\_not\_live；409 advisor\_ambiguous（同一 parent 有多个顾问席终端）；422 text\_too\_long；503 hc\_unavailable |
| `POST /api/v1/environment/chat/messages`（G40，新增） | `request_id`、`session_id`（续接时带，新会话不带）、`runtime`（新会话必填）、`text`、`source: typed \| repair_prefill`、`action_id`（`repair_prefill` 时带，setup check 里一条 `needs_agent` 动作） | 202，`session_id` 和本轮的 `turn_id`；对话视图用 `GET /api/v1/environment/chat/{sid}` 读，事件由 `@botiverse/oar/observe` 折叠，含工具名和改到的文件；本轮结束后服务端自动重跑相关检查 | 409 `turn_active`；422 `runtime_not_enabled`；422 `action_not_repairable`；422 `text_too_long`；503 `busy` |
| `POST /api/v1/environment/chat/{sid}/abort`（G40，新增） | `request_id` | 202，本轮以 `aborted` 结束，会话保留，可以 `resume` 续接 | 409 `no_active_turn` |

校验顺序，任何一步失败都不再往下走：

1. Host 精确匹配（现有，421）。
2. Origin 必须存在且等于本服务（POST 专用；GET 维持「有才查」）。
3. `Sec-Fetch-Site` 必须是 `same-origin`。
4. 路由必须在 `OPERATOR_ROUTES` 里且标 `write:true`；dispatcher 只对这些路由放行 POST，其余方法仍回 405。身份检查在路由之前（`operator.md` §3.1 第 2 条）。
5. `Content-Type` 必须是 `application/json`，body 不超过 64 KiB，按截止时间读取。
6. 写 token 在页面响应设置的 HttpOnly、SameSite=Strict cookie 里，服务端做常量时间比较；token 每次 serve 启动重新生成。
7. 用封闭 decoder 解析 body，未知字段直接拒绝（`operator.md` §3.1 一个 schema 一个 decoder）。
8. `request_id` 是 UUID，和操作、目标、请求体摘要绑在一起：同一个 id 配不同内容回 409 `request_mismatch`，重复请求返回已存结果。动作已执行、结果审计没写进去时，状态是「待核对」：UI 显示待核对，不报未执行，也不自动重放（`references/bot-control.md`）。
9. 按目标加锁：配置文件一把锁、每个文档会话一把锁、每个仓库的会话创建一把锁、每条修复动作一把锁；复用 `exclusive-directory-lock.ts`。
10. 检查前置条件：配置修订号、worktree HEAD、用户看过的 diff 哈希、用户确认过的丢弃清单、修复动作对应的检查摘要、没有进行中的轮次；不一致回 409。
11. 先写意图审计，再执行，再写结果审计。所有控制台写入都记在 `~/.repo-harness/operator/audit.jsonl`，不记进 worktree 的 evidence ledger：新 worktree 没有 genesis 记录，丢弃还会把它一起删掉。意图审计写不进去就不执行。
12. 错误统一用 `{error:{code,message,next_action}}`，不再用裸 `{code}`。

- **CLI 对等**：每个写入都先有 CLI 命令，HTTP 只是薄封装，共用同一个 effect 和 builder（I7）。Bot 走 CLI，控制台走 HTTP，结果一致。
- **要改的约束**：见「写入与权限边界」的约束表。
- **要改的路由与测试**：`tests/effects/operator-write-boundary.test.ts` 的写路由清单与 `OPERATOR_ROUTES` 里 `write:true` 的路由一致（减法后约 14 条），方法扫描加入 POST；新增的 GET 路由（docs 树与正文、会话事件、环境 chat 对话视图）进 `OPERATOR_ROUTES` 和路由清单测试；`tests/cli/operator-serve.test.ts` 的 405 用例和 UI 测试里「没有表单」的断言逐条改写，并在 PR 里逐条说明理由。
- **会话读路由（#1146）**：`GET /api/v1/sessions`（首页「继续」和侧栏「最近」）、`GET /api/v1/sessions/{sid}`（状态、分支、HEAD、本轮状态）、`GET /api/v1/sessions/{sid}/diff`（返回 `diff_sha256`）和丢弃清单（返回 `loss_sha256`）。`commit` 的 `expected_diff_sha256` 和 `discard` 的 `expected_loss_sha256` 从这里读。
- **设计稿门槛**：`ux-feature-guard` 要求先有一份确认过的 `docs/design/DESIGN-<slug>.md`，前端才能开工。

## 技术选型

结论：继续用 React。这次的压力点在数据来源和写入边界，不在渲染性能；换框架会把现有 4.1k 行和 Kumo 组件库一起重写。

| 维度 | React（现状） | Solid 2.0 |
| --- | --- | --- |
| 发布状态 | 稳定 | 仍是 RC：最新 2.0.0-rc.9，2026-09-18，没有稳定版（[releases](https://github.com/solidjs/solid/releases)） |
| 现有代码 | `src/operator-web` 23 个 .tsx，已接 Vite、Tailwind v4、测试 | 全部重写 |
| 组件库 | `@cloudflare/kumo` 是 React 组件库，Kumo 计划已批准 | 没有 Kumo，要自建或换库 |
| OAR 接入 | `@botiverse/oar/browser`、`/observe` 只有纯 reducer 和类型，没有网络客户端；记录由服务端送到浏览器后在前端折叠，两边都能用 | 同左 |
| 流式对话更新 | 靠分桶渲染、虚拟列表、`useSyncExternalStore` | 细粒度响应式天然适合，这是它唯一的明显优势 |
| 画布（架构图） | `@xyflow/react` 12.12 + `@dagrejs/dagre` 3.1（均 MIT）可用，按依赖规则要单独批准；elkjs 是 EPL-2.0 或 GPL-3.0，排除 | 可选库少 |

- 重新评估的触发条件：文档会话页在真实数据下出现可测的渲染卡顿，而且分桶和虚拟列表都没解决。
- 这符合仓库规则：优先用已安装的依赖，没有观察到的压力不加层。

## 缺口清单

设计稿依赖 40 项后端或数据能力，其中 4 项 P0 不补就不能上线对应页面。2026-12-10 减法撤销了 G14、G18、G23–G26（页面已删），新增 G40；影响页面一列已改成 5 页的名字。「现状」列是读源码和文档得到的事实，不是运行结果。

| # | 优先级 | 缺口 | 现状 | 需要补的 | 影响页面 |
| --- | --- | --- | --- | --- | --- |
| G1 | P0 | 写入 API | #482（10-04）起零写入路由，其他方法回 405 | 按「写入 API」一节：POST 白名单、Origin 与 token、幂等、按目标加锁、先审计后执行 | 首页、文档、文档会话、环境 |
| G2 | P1 | 任务的执行状态 | `owner_bot` 和 ledger 已在 #785 删除；运行时观测不绑定任务，所有 pane 都是 unclaimed | 后台 collector 核对 binding 哈希、`native-session.json`、进程身份和 `closed.json`，全部通过才显示 agent；不显示对话 | 首页、进度、任务抽屉 |
| G3 | P0 | 文档会话的对话可见范围 | Kumo 计划 N4 与运行时观测计划都禁止显示 prompt、工具参数和终端文本；OAR 只脱敏凭据 | 为文档会话修订 N4：显示消息正文、工具类别、相对路径和执行状态；原始工具参数、完整命令、终端输出和环境变量不显示，用结构化操作摘要代替；落盘前脱敏 | 文档会话 |
| G4 | P0 | 文档会话事件推到浏览器 | revamp 计划 §11 #12：SSE 现在不做；浏览器 30 s 轮询 | 宿主写 `events.jsonl`；浏览器按 `epoch.seq` 游标轮询，进行中 1 s、空闲 30 s | 文档会话 |
| G5 | P0 | 文档会话的 agent host | coding host 已在 #932 删除；评审宿主用 macOS `sandbox-exec` 只放开输出目录的写入，读和网络（含回环）都不限；OAR 所有 runtime 默认免确认、没有沙箱 | 新的 docs host：`sandbox-exec` 只放开 `docs/` 里人写的文档，并收窄读取、环境变量、网络（含回环）和子进程；会话用私有 HOME，只带模型凭据；提交、推送和 Draft PR 由服务端执行；第一版只支持 macOS | 文档会话 |
| G6 | P1 | 各 runtime 的能力差异 | kimi、antigravity、opencode v2 没有 steer；codex 不能撤回排队消息；所有 runtime 都能停止本轮 | 把每个 runtime 的能力传到 UI，不支持的按钮置灰并说明原因 | 文档会话、环境 |
| G7 | P1 | docs/ 读取 API | #925 删掉了旧的文档阅读器；revamp 计划规定只显示路径 | 见「文档读取」：realpath 后再判允许与拒绝列表；返回 commit 和 sha256 | 文档、首页 |
| G8 | P1 | 引用协议 | 没有；MCP 的 diff 按行偏移匹配原文并记录片段哈希，可借鉴 | 引用 = 文件 + 行范围 + 内容 sha256；发起会话前校验，内容变了就要求重新引用 | 文档 |
| G9 | P1 | Agent 安装检测与配置 | OAR 安装探测会起子进程；`config.json` 只有 architecture、brainRoot、protectedHelperRuntime、security 四个键 | 探测并入 setup collector 的 10 分钟周期；配置加 `agents.enabled / uses / default_docs`；Pi Durable、Cursor、Mister Morph 要额外构造 registry | 环境、文档 |
| G10 | P2 | 评审用的 runtime | `reviewRuntime` 只允许 claude、codex | 每加一个 runtime，先拿到它的只读隔离证据 | 环境 |
| G11 | P1 | 架构图的结构化数据 | model 有 84 个节点、277 条关系、38 条 flow；archctx 已生成 Mermaid、LikeC4、Structurizr；手写的分层与拓扑视图已归档，其中的代码量和依赖数是手写数字 | 底图从 model 生成，代码量和依赖数由 collector 算；全图自动布局要单独批准 `@xyflow/react` + `@dagrejs/dagre`（均 MIT），elkjs 因许可证排除 | 架构 |
| G12 | P2 | Skill 目录 | Waza、herdr skill、hai-stack 在 `tool-catalog.v1.json` 里是 `local_tool` | catalog 加 skill 类别，或单独的推荐 skill 目录；每个宿主的 skill 投影清单从 `setup check` 来 | 环境 |
| G13 | P2 | 暗色主题 token | 已解决：repo-harness design system 定了 Paper（亮）和 Ink（暗）两套 Kumo 语义 token，画布每张稿都能切换 | 实现时直接引用 design system 的 tokens.json；像素吉祥物（萝卜仔、小驴、钩子）作为品牌资产一起发布 | 全部 |
| G14 | 撤销 | 工具卡片的展示字段 | catalog 没有作者、标签、是否随 profile 安装 | catalog 加这三个字段，由 catalog 测试校验 | 无：工具页 2026-12-10 删除 |
| G15 | P1 | 从任务跳到对应的 agent | 任务绑定有 Herdr endpoint 和 pane，hook payload 有 session\_id；宿主没有公开的会话深链，docs 也写明 host resume 能力未验证 | 放在任务抽屉的「跟进」里，只给可复制的位置和命令：Herdr pane 位置、claude --resume / codex resume 命令、交给 Bot 时只给任务 id。控制台不向编码会话写入；桌面端深链等宿主确认后再加 | 任务抽屉 |
| G16 | P2 | Hook 调用统计与拒绝记录 | Hooks 页的 24 小时次数和最近拒绝是示例数据，collector 没有读取 hook 事件 | collector 汇总 runs/hook-events.jsonl 和 failures/latest.jsonl，按路由计数，路径脱敏后再出服务端 | 环境 |
| G17 | P2 | profile 路由数文档与代码不一致 | install-profiles.md 写两个宿主都是 minimal 4 / full 5；route-registry.ts 实际是 Claude 5 / 6、Codex 4 / 5 | 以 registry 为准改文档，或从 registry 生成这张表；控制台只读 registry | 环境 |
| G18 | 撤销 | 这台机器上的 CLI 清单 | 只有 gh 是 repo-harness 的依赖（collector、合并门槛、external-source refresh）；没有任何 CLI 清单、使用记录或卸载入口 | 见「CLI 清单」：包管理器列表加 PATH 归类；hook 事件记命令名；GitHub 链接取自包元数据和种子目录，星数用 gh 查并缓存；标出上游已归档或弃用的；卸载只给命令 | 无：CLI 页 2026-12-10 删除，用 `rh --help` |
| G19 | P1 | 等你处理的种类 | attention 只有 ready\_to\_merge 一种；planned 列已声明但没有代码设置 | 在 dev-activity 投影里增加 changes\_requested、merge\_conflict、checks\_failed 三类，按等待时长排序 | 首页、进度 |
| G20 | P1 | 逐用例测试结果 | CI 只有日志和 artifact；本机跑测试不留记录 | ci-run-tests.sh 打开 bun 的 JUnit reporter，CI 上传 artifact；collector 读最近一次 | 架构（测试覆盖图层）、首页、任务抽屉 |
| G21 | P1 | 测试到能力的映射 | 只有 26 个 model 节点写了 verification 命令，其中 1 条引用的文件已不存在 | 从 model 与 import 反向图生成投影，带 drift 检查，不另立权威 | 架构 |
| G22 | P1 | 架构图层数据 | 控制台只有模块列表和一跳依赖图；没有变更、违规、PR 影响面、测试、决策图层 | 见「架构」一节；上游 arch-context#407、#408、#409 已完成，repo-harness 已锁定 archctx 0.11.1（#1430） | 架构 |
| G23 | 撤销 | Worktree 清单与磁盘占用 | Dev Activity 已列出登记仓库的 linked worktree，PR 合并后标 cleanup\_pending；但没有大小、来源和占用进程，残留目录不在列表里 | 后台 collector 加合并判定、来源归类、进程检查和低频 du；每个 worktree 一个稳定 id；浏览器不拿绝对路径；看板的「worktree 还没清理」改用它，退役 cleanup\_pending | 无：Worktree 页 2026-12-10 删除，用 `rh worktrees list` |
| G24 | 撤销 | 清理写入与统一 CLI | contract-worktree sweep 只管 repo-harness 自己开的；MCP 另有 cleanup；没有覆盖所有来源的入口 | 新增 rh worktrees list 与 clean，clean 对绿色项直接删，非绿色项要带授权并在终端确认；HTTP 只做薄封装；执行前重核、拓扑锁、审计 | 无：Worktree 页 2026-12-10 删除，`rh worktrees clean` 保留 |
| G25 | 撤销 | Worktree 清理会话 | 没有 | 清理调查跑在评审宿主里，runtime 只用 codex，不开会话，不用文档会话的宿主（D12，#1721 M69）；评审的 OS 边界多一条规则，禁止读目标 worktree 和它们的 Git 目录；服务端把观察写成清单，agent 只按清单给建议和归档计划；你逐项授权后，服务端先归档进 docs/archive/ 再删 | 无：清理调查随 Worktree 页删除 |
| G26 | 撤销 | 统一的 worktree 记录 | 三套记录格式和位置各不相同；portal skill 与手开的 worktree 不留记录；只有任务 agent 记结束状态 | 每条创建路径写同一份记录：创建方、用途、关联任务或 PR、时间；closeout 写结束状态 | 无：只服务清理会话，随 Worktree 页撤销 |
| G27 | P1 | 架构模型补全 | 节点都没填 layer；没有外部系统和拓扑节点；0 条 ADR，manifest 的决策目录不存在 | agent 按 repo-harness-architecture 补模型；manifest 的决策目录改到 docs/adr | 架构 |
| G28 | P1 | 高合并量下的看板容量 | 已合并 PR 查询取 7 天窗口、上限 200 行；超出就把整个 GitHub 来源标为不可用，看板、今天已发布和今日摘要一起变空 | 缩短窗口或按日期分页，计数改用 search API 的总数；只有超限的那一类标不可用 | 首页、进度 |
| G29 | P1 | Bot 接入状态 | 控制台没有 MCP、Bot、admission 和 herdr 会话的路由或页面；System 页只显示 notify 插件和运行时摘要 | 新 collector：mcp doctor --json（不带 --live）、OAuth 元数据、registry、审计最新一条、herdr status 与快照、notify 各渠道；Bots 页只读，改接入只给命令 | 环境（MCP 与通知区块） |
| G30 | P1 | Bot 身份与归属 | 没有 Bot 登记，bot\_id 是自由文本；MCP 审计的 actor 只有 mcp:\<profile>；任务消息的发送者固定为 user；运行时记录没有派发者；没有收回单个 OAuth 客户端的命令 | 全局 bots/\<bot-id>.json 与 rh bots register；MCP 审计、任务消息、herdr 派活都带 bot id；新增 rh mcp clients list 与 revoke；登记只用于归属，不授权 | 环境、任务抽屉 |
| G31 | P2 | Slack 渠道与通知负载 | notify 插件只发不收；一个插件配一个 Slack webhook；只记所有渠道合并后的最新一次投递；负载里没有仓库、任务和请求 id | 每个渠道分别记最近一次投递和结果；负载带仓库、任务和请求 id；Bot 之间的对话留在 Slack，repo-harness 不读 Slack | 环境 |
| G32 | P1 | herdr 版本对齐 | 已解决：#1090 把观测 pin 升到上游 0.9.5、protocol 22，#1124 去掉 program status，不再依赖 fork add5f99a（#1086） | 页面写明期望版本与实际版本；对齐 pin 或去掉 fork 依赖，单独排期 | 环境、进度 |
| G33 | P1 | 席位配置 | 三种席位只在 herdr-notify.md 的 Herdr Dispatch 里写成约定；config.json 没有 seats 段，fleet 名单没有落点 | config.json#seats 与 GET/POST /api/v1/settings/seats，修订号和 409 与 agents 段一样；可选范围从 task-role-profiles.ts 推出 | 环境（席位区块） |
| G34 | P1 | 席位启动命令 | 编排席手写 herdr-app 的 --argv，没有生成 argv 的命令 | rh seats argv \<seat> --json；Herdr Dispatch 的 Runtime commands 改用它 | 环境（席位区块） |
| G35 | P1 | fleet 名单落到宿主 | Claude 能在启动参数里拒掉 sub-agent；Codex 没有按会话限制 sub-agent 的开关；Pi 不装 fleet | Claude 强制；Codex 只写进启动说明，页面标「不强制」；Pi 锁住。Claude 档位传法、sub-agent 是否跟着席位的工具限制，实现时核实 | 环境（席位区块） |
| G36 | P2 | 编排席推荐档位不一致 | herdr-notify.md 推荐 Opus high，agents/fleet/orchestrator.md 写 Opus xhigh | 已定（2026-11-03）：默认 high，用户在席位设置里自己调；orchestrator.md 随 3.5 改成 high | 环境（席位区块） |
| G37 | P1 | classic herdr CLI 退役 | owner 2026-11-03：新版本弃用 herdr CLI，全面改用 herdr-app + herdr-core。仓库里传输 herdr.ts、task-session、review --launch herdr、operator collector、notify 插件、强 readiness 和 CI 的 install-pinned-herdr 仍只认 classic（#1413 列表） | 迁移 issue #1474（子 issue #1475–#1483）：逐个表面改到 hc / herdr-app，一次性迁移后删掉 classic 路径，不留回退 | 环境、进度 |
| G38 | P1 | 顾问席对话 | 控制台不向任何会话发消息；看板的 attention watcher（#1509）已用 hc send 把提醒送到编排席和顾问席；hcSend、hcRead、hcWait、hcEvents 已封装在 src/effects/terminal/herdr-core.ts | 按「写入 API」加顾问席消息与读回路由：服务端只接受 board 上 seat 标签为 advisor、属于当前 parent 的活终端；读回只读这个终端，过 SECRET\_TOKEN\_PATTERNS 再出服务端；不读编排席和执行席 | 进度 |
| G39 | P2 | agent 写的图 | 文档页只把 `mermaid` 代码块转成 SVG 并以图片显示（`src/operator-web/DocsMarkdown.tsx`）；架构页用 `@xyflow/react`，数据来自架构 API；agent 写进文档的图控制台画不出来，agent 也看不到自己画的图 | 见「文档读取」的「agent 写的图（G39）」：文档里的图块用 Eraser Diagrams JSON，先校验，渲染成静态 HTML 产物，控制台只读产物；agent 能读到同一张图的图片；用户按需导出。以 spike（#2822）的结论为准，spike 不过则 G39 留在 P2 backlog | 文档、文档会话 |
| G40 | P1 | 环境 chat（让 agent 修） | setup check 给问题打 `needs_agent` 状态，`setup-check.ts` 明确不安装 hooks；控制台只展示漂移和可复制的命令，没有修复出口 | 按「环境 chat（G40）」：环境页右侧抽屉里的 OAR 会话；每条 `needs_agent` 动作的「让 agent 修」预填一条消息，用户确认后才发；只开放 rh 的配置检查与白名单内修复和文档写入；修完重跑对应检查，复查通过才算修好；新增发消息、中止两条写入路由；OAR 升到 0.147.0 | 环境 |

## 存放层级：repo 与 global

按一条规则归位：要和代码同一个 commit 演进、要在 PR 里被看的，放 repo 并提交；只属于一个 checkout 的运行记录，放 repo 内的忽略区；只属于这台机器或这个用户、跨仓库共用的，放 global。能从别处重算的，一律当缓存，不当权威。按这条规则，大部分目录不用动；真正要做的是退役死掉的部分、把 global 统一到一个根。

| 目录 | 现在 | 建议 | 理由与代价 |
| --- | --- | --- | --- |
| `.archcontext/` 的 model、policies、projections | repo，提交（84 个节点、277 条关系、38 条 flow） | 不动 | 10-13 以来改 model 的 40 个 commit 里 34 个同时改了 `src/`；按 PR 画架构变更要靠它 |
| `docs/` | repo，提交（228 个文件；生成区由 rolling writer 写） | 不动，作为唯一的文档根 | archctx 的投影目标都在这里 |
| `plans/` | repo，提交（25 个计划、24 个 PRD、3 个 sprint、78 个归档） | 留在 repo；不为文档会话的权限去迁目录 | 迁目录要改 MCP 写入 glob、effective state、模块 linked docs、init 目录和 contract，adopted 仓库还要一次性迁移；收益只是文档会话少一条允许路径 |
| `tasks/` | repo，提交（368 个文件，归档占 354 个、4.9 MB）；`current.md` 忽略 | `lessons.md`、`todos.md` 留；`archive/`、`evidence/` 等没有读取方的部分退役 | effective state 要求 todo 文件在 `tasks/` 下；任务平面已在 #773 退役 |
| `.ai/harness/` 提交部分、`.ai/context/` | repo，提交（policy、marker、context map） | 不动 | 每个宿主 hook 都先查 marker |
| `.ai/harness/` 忽略部分 | checkout 内（evidence、runs、checks、handoff、日志） | 不动 | 约 57 个 src 文件、27 个脚本、223 个测试文件引用这些路径；删 worktree 时一起清掉，挪去 global 反而要另做 GC |
| `_ops/` | repo 内，忽略；adoption 会建 \_ops/env、\_ops/secrets，保护规则点名它 | 不动 | 按 CLAUDE.md，agent 不改也不提交它 |
| `_ref/` | repo 内，忽略，上游源码缓存 | 挪到 `~/.repo-harness/ref/` | 机器级缓存，多个仓库可以共用；要改 `PROTECTED_REPO_DIRS` 等点名它的地方 |
| `<repo>/.repo-harness/` | repo 内，忽略（ChatGPT 绑定、项目级锁） | ChatGPT 绑定挪到 global；项目级运行时锁留在 repo | 绑定已有先例 `mcp migrate-scope`；锁按仓库划范围，是 #937（10-24）修 #922 时特意留在 repo 的 |
| `~/.repo-harness/` | 三个锚点：`REPO_HARNESS_HOME`、`HOME`、OS 账户 | 统一到 `REPO_HARNESS_HOME`；gates 继续按 OS 账户 | `config.json`、`install-state.json` 等仍按 `HOME`；要改锁根和 CI、测试的 HOME 覆盖 |
| global 新增 | 没有 | `operator/audit.jsonl`、`operator/sessions/<sid>/`、跨仓库索引缓存、Bot 名单 `bots/<bot-id>.json`；worktree 不进 global，根目录按 [#987](https://github.com/Ancienttwo/repo-harness/issues/987) 留在系统临时目录 | 审计和会话记录不能随 worktree 删掉；sweep 和 Bash 拦截共用一个受管根目录（`managedWorktreeRoot`），第二个根目录会让 worktree 逃出 sweep；索引是派生数据 |

**迁移方式**：每次挪动都是一次性的、失败即停的迁移命令，不留兼容读取（`CLAUDE.md` 的规则），先用 marker 的 `minimum_harness_version` 让旧 hook 停止读取。目录级挪动要给 adoption 新增「移动目录」操作，现在的 `moveOperation` 只能移单个文件。路径变了，archctx 的 source glob 要走 model ChangeSet 和 rolling writer。init 不改 repo-harness 自己的仓库，这里只能手工开 PR。这些迁移单独排期，不绑进控制台首版。

**现在就该退役或修正的**：

- 没有任何读取方：`tasks/evidence/`、`tasks/pipeline-observer-plan.md`、`plans/*.puml`、`plans/sprints/*.schema-migration.v1.json`、`.ai/harness/security/`、`.ai/harness/triage/inbox.md`、`.ai/harness/events.jsonl`。
- 有读取方、没有写入方：`.ai/harness/planning/pending.json`。
- 没被忽略的运行文件：MCP 写的 `.ai/harness/handoff/task-goal.md`、`chatgpt-plan.md`，以及 `.ai/harness/evals/workspace`。
- 规则冲突：`agentic-development-flow.md:51` 说会话开始不读 lessons，`CLAUDE.md:7` 说要读。

## 开发环境管理

环境页只回答三件事：本机 agent 环境装了什么、和期望差在哪、怎么修。这里的「环境」指本机的 agent 工作环境（owner 2026-12-10 确认），不是部署或线上环境。数据来自已有的 setup check 和后台探测；修复有两条路：复制命令在终端执行，或按「让 agent 修」交给 agent 执行并自动复查（G40）。

| 区块 | 显示 | 数据来源 | 缺口 |
| --- | --- | --- | --- |
| 运行时（原 Agents、Agent 接入、Settings、Antigravity ACP） | Claude Code、Codex 等宿主的 adapter 投影与漂移；OAR runtime、安装探测、启用、用途、默认 agent；安装、登录、权限做成运行时卡片上的通用动作 | `SetupSnapshotV1.hosts[]`、`fleet[]`、OAR registry、`runtime.installation()` | G9；install profile 没有结构化字段 |
| 席位（原看板座位 tab） | 编排、顾问、执行三种席位的 runtime、模型、档位、fleet 名单和启动命令；座位覆盖 | `config.json#seats`、`seat_overrides` | G33–G36 |
| 技能与 hooks（原 Skills、Hooks） | skill 包每个宿主一列：已装、缺失、漂移；5 个 hook 事件的路由、调用次数与最近拒绝 | `SetupSnapshotV1.skills[]`、`hooks[]`、hook 事件日志 | G12、G16、G17 |
| MCP 与通知（原 Bots 的健康项） | 见「Bot 接入管理」 | Bot 接入 collector | G29–G31 |
| 仓库设置 | 报告语言、当前仓库的文档语言 | `config.json`、仓库配置 | 无 |
| 可回收空间 | 一行：可回收空间大小和 `rh worktrees clean` 命令 | worktree 拓扑 | 无，清理在终端 |

- **runtime 清单**：OAR 0.75.0（#1090）的默认注册表有 9 个：antigravity、claude、codex、grok、kimi、opencode、pi、qwen、qoder；安装探测按 runtime 入口加载（#1107）。Pi Durable、Cursor、Mister Morph 不在默认表里，要宿主自建 registry 并安装可选依赖，页面把它们放在「需要额外安装」。
- **安装探测**：`installation()` 先在 PATH 上查找，再起子进程跑 `--version` 和就绪检查（如 `codex app-server --help`），所以并入 setup collector 的 10 分钟周期，GET 只读缓存。`OAR_<X>_BIN` 环境变量可以固定可执行文件。
- **能力差异**：OAR 按会话对象上有没有 `steer` 成员判断能否插入当前轮，会话打开后才知道。kimi、antigravity、opencode v2 没有 steer；codex 没有撤回排队消息；所有 runtime 都能停止本轮。环境页显示静态能力表，会话页按实际会话置灰按钮。
- **配置**：`~/.repo-harness/config.json` 的 `agents` 段：`{enabled: [id], uses: {docs: [id], review: [id]}, default_docs: id}`，`review` 只接受 claude、codex；`seats` 段见「进程 agent 席位」。
- **修复命令**：`rh setup check`、`rh install --target codex|claude|both --profile minimal|full`、`rh update`；页面按漂移类型给出对应的一条，旁边是「让 agent 修」（打开环境 chat 并预填消息）。

### 环境 chat（G40）

setup check 已经给每个问题打了 `needs_agent` 状态，之前控制台只能看、不能修。owner 2026-12-10 同意新增「让 agent 修」，同日定下把它做成环境页的 agent chat，基于 OAR：这个 chat 用来调用本机的 agent 运行时做自动化配置和整理工作，不用于写代码。「让 agent 修」是它的一个入口。这是减法里唯一的新增。

- **形态**：环境页右侧的抽屉，不加导航页。每条 `needs_agent` 动作的「让 agent 修」按钮打开抽屉，并预填一条消息（问题、期望状态、建议命令）；用户确认后才发出，可以先改。用户也可以直接在抽屉里输入。
- **运行时**：后端用 OAR 会话（`session`、`promptAndWait`、`deliver`、`abort`），用哪个 runtime 由用户在运行时区块选定，只列已启用的 runtime。会话可以用 `resume` 续接。根目录和 `desktop/` 的 `@botiverse/oar` 从 0.140.0 一起升到 0.147.0。
- **工具**：用 `serveMcpTools` 只开放 rh 自己的工具：配置检查与白名单内修复（setup 修复动作、白名单配置文件写入），以及文档写入。agent 能改的本机配置文件是一份白名单，从 `~/.repo-harness/` 和各 runtime 的 hooks、skills、MCP 配置开始。不开放代码仓库的写入；凭据、登录、权限和删除仍是硬边界，只给命令，由用户在终端执行。
- **显示**：用 `@botiverse/oar/observe` 把事件折叠成对话视图，看得到 agent 调了哪个工具、改了哪个文件；原始工具参数、完整命令和终端输出按 G3 不显示。
- **复查**：本轮结束后自动重跑相关的检查，结果回写到环境页；复查没过就显示仍未修好，不显示成功。
- **写入**：新增发消息、中止两条，走「写入 API」的同一条 POST 通道、写入令牌和 Rust 宿主通道：先写意图审计，再执行，再写结果审计；同一个会话同时只有一轮。
- **不迁的部分**：进度页的顾问对话继续走座位终端（G38），不改到 OAR。
- **升级要注意**：OAR 0.146 提高了 Antigravity 和 Grok 的最低版本，旧版本在探测时被拒绝；0.142 删掉的 `allowPrintMode` rh 没有用到。升级时把现有的评审 runner 和运行时探测测试跑一遍。
- **交付**：单独一个 PR（减法实施顺序的 PR8），出问题可以单独回滚。

### CLI 清单（已撤销）

2026-12-10 减法删除 CLI 页：它只列出 `rh` 子命令和本机 CLI，不服务两个核心，`rh --help` 已经能做到。`cli_inventory` 路由、约 1,100 行收集代码和 `cli-seed.v1.json` 随页面一起删；G18 撤销。原来的清单设计和种子目录留在 git 历史里（本文件 `main@800eadb` 版本）。

## Bot 接入管理

环境页的「MCP 与通知」区块（原 Bots 页，2026-12-10 并入）回答三个问题：每个 Bot 从哪条路接进来、能做什么、最近做了什么。三条路用途固定：Bot 经本机 repo-harness MCP 读状态、写计划和评审；Bot 之间在 Slack 里沟通；Bot 派活给 agent 只走 CLI → herdr（`operator.md` §3.1 第 6 条）。页面只读；凭据不经过页面；改接入只给命令。

![Bot 的三条路 · MCP 接入、Slack 对话、CLI → herdr 派活](../../docs/images/operator-console/bot-paths.png)

这个区块读这三条路的状态；三条路里只有 CLI → herdr 能派活。

| 路 | 现状（0.24.3） | 页面显示 | 缺口 |
| --- | --- | --- | --- |
| MCP：Bot ↔ repo-harness | `mcp serve` 走 stdio 或 HTTP。Bot 用 planner（读工作流文件，写 PRD、Sprint 和计划）或 executor（读 `tasks/` 和 `.ai/harness`，写评审、检查和交接）；coding 带 shell，不给 Bot。HTTP 走 OAuth：动态客户端最多 64 个，token 30 天。没有派活和发消息的工具：PM/Bot MCP 在 0.23.1 删除，没有重建 | 每个 OAuth 客户端的名字、profile、授权仓库和读写模式、token 剩余天数、最近一次调用的时间和工具；token、passphrase 和本机路径不显示 | 审计的 actor 只有 `mcp:<profile>`，分不出是哪个 Bot（G30） |
| Slack：Bot ↔ Bot | repo-harness 不读 Slack，也不转发 Bot 之间的消息；Bot 在频道里直接对话。repo-harness 只有 herdr notify 插件往一个 incoming webhook 发 blocked（可选 done），5 秒超时，不重试；同一插件也发 Discord、Telegram 和 Bot webhook | 每个渠道是否配置、最近一次投递的时间和结果；Slack 频道名和跳转链接；webhook URL 和 token 只显示「已配置」 | 只记所有渠道合并后的最新一次投递；负载里没有仓库、任务和请求 id，频道里分不出是哪个任务（G31） |
| herdr：Bot → agent | Bot 在 herdr pane 里运行，用 `herdr agent start`、`prompt`、`wait`、`read` 派活；pane 状态变化由 notify 插件推回 Bot。repo-harness 只用 socket 的 `ping`、`session.snapshot` 和 `events.subscribe`。pin 已对齐上游 v0.9.5（#1090），不再依赖 fork `add5f99a`（#1086、#1124） | herdr 服务状态、期望版本与实际版本、会话和 pane 数、每个 agent pane 的状态和最近一次派活；终端文字、标题和 cwd 不显示 | G32 已解决（#1090、#1124）；运行时记录没有派发者，分不出是哪个 Bot 派的活（G30） |

- **Bot 名单（G30）**：现在没有 Bot 登记。`review admit` 里的 `bot_id` 是自由文本；`fleet message send` 的发送者固定为 user。新增全局 `~/.repo-harness/bots/<bot-id>.json`，由 `rh bots register` 写入：名字、宿主（Hermes、Grok、Dot 等）、MCP OAuth client id、Slack 机器人 id、herdr agent 名。MCP 审计、任务消息和 herdr 派活都带 bot id；对不上的显示「未登记」。登记只用于归属，不授权：权限仍由 MCP profile、仓库读写模式和 admission 决定。
- **改接入只给命令**：仓库读写用 `rh mcp access set --repo <仓库> --mode read_only|read_write`；删除连接器和凭据用 `rh mcp uninstall --target chatgpt|codex|both --services-stopped`；装 notify 插件用 `rh herdr notify install`。现在没有收回单个 OAuth 客户端的命令，新增 `rh mcp clients list` 和 `revoke <client-id>`（G30）。这些都是凭据和权限操作，属于硬边界，由用户在终端执行。
- **Dot reviews 与 Slack 评审收集**：2026-12-10 删除，`bot_reviews` 路由和两个收集器一起删；`bot_access` 保留，环境页要用。
- **读法（G29）**：后台 collector 跑 `rh mcp doctor --json`，不带 `--live`（带了会注册并保存一个客户端）。OAuth 文件只取 client id、签发时间、profile 和过期时间；token 字符串是 map 的键，不进投影。另读 registry 的读写模式与修订号、各仓库审计日志的最新一条、`herdr status --json` 与 socket 快照、notify 插件状态。GET 只读缓存（不变量 #3）。
- **herdr 版本（G32）**：已解决。#1090 把观测 pin 升到上游 0.9.5、protocol 22，#1124 去掉 program status，不再依赖 fork `add5f99a`。版本不符时页面仍写期望版本和实际版本，不显示成「没连上」（#1093）。
- **notify 读错会话**：读插件状态时没带 `--session`（`notify-status.ts:130-132`），安装时带了（`herdr.ts:140`）；用非默认会话时，环境页会显示别的会话的插件。随 PR4 环境页合并修。

## 进程 agent 席位

issue-flow 在 Herdr 里开三种进程 agent，统称席位：编排席（orchestrator）、顾问席（advisor）和执行席（worker）。拓扑在 `herdr-notify.md` 的 Herdr Dispatch 一节（#1418、#1437）：Tab 1 左边是编排席，右边是顾问席；一个 PR 一个 pane、一个执行席；一个 tab 最多 3 个 pane。席位只在 herdr-app + herdr-core 上启动：`herdr-app do tab.new` 和 `pane.split --argv` 开 pane，`hc send`、`read`、`wait` 通信。classic herdr CLI 已弃用（G37）。每个席位在自己的 pane 里调 `agents/fleet/` 的 sub-agent。现在这些只是文档约定：`--argv` 由编排席手写，`config.json` 没有席位段，fleet 名单和工具都没有落点（G33、G34）。环境页的席位区块让人定每个席位的 runtime、模型、档位、工具和 fleet 名单。

| 席位 | 规则（现状） | 能调的 fleet 角色 | 推荐 |
| --- | --- | --- | --- |
| 编排席 | 只派活、验收和合并；不改代码；同时最多 8 个执行席 | 不调 sub-agent（`agents/fleet/orchestrator.md`），固定为空 | 默认 Opus high，用户可调（G36） |
| 顾问席 | 只为编排席做研究和 replan 提案；不改代码、不提交、不写 GitHub；不建 `agents/fleet/advisor.md`（#1437） | 只能选非可写角色：explorer、deep-reasoner、gatekeeper | Opus max |
| 执行席 | 一个 PR 一个 pane，在自己的 worktree 里实现、自测和提交 | 7 个 fleet 角色都能选 | 按任务难度选，没有推荐 |

- **配置（G33）**：`~/.repo-harness/config.json` 加 `seats` 段，每个席位存 `runtime`、`model`、`effort` 和 `fleet`。runtime 只能选 Agent 接入里已启用、能在 pane 里跑的 claude、codex、pi。`model` 或 `effort` 为 null 时用宿主默认。可选范围不另写一份：角色清单来自 `task-role-profiles.ts` 的 `MANAGED_AGENTS`，可写角色来自 `WRITABLE_AGENTS`。`GET`/`POST /api/v1/settings/seats` 沿用 agents 段的 `expected_revision`、`request_id` 和 409。服务端拒绝顾问席的可写角色和编排席的任何角色，前端只是同一规则的投影。
- **工具（G33）**：每个席位按能力组开关工具：读代码（常开）、改文件、Shell、联网、任务列表、MCP · repo-harness、GitHub 写入。Claude 把关掉的组写进 `--disallowedTools`；Codex 只有改文件（`-s read-only|workspace-write`）和联网能强制：可写席位按 `net` 写 `sandbox_workspace_write.network_access`，带 `net` 时为 `true`（#1961）；只读席位保持 `-s read-only`，`net` 只开 web search；不带 `net` 的席位把 `web_search` 设为 `disabled`，启动说明写不要联网；Shell 关不掉，其余只写进启动说明。GitHub 写入是 Bash 前缀规则，只拦常见命令，页面这样标。席位规则锁住的组不能打开：编排席和顾问席不改文件，顾问席不写 GitHub。sub-agent 不单独配工具（owner 2026-11-03）。
- **启动命令（G34）**：新增 `rh seats argv <seat> --json`，按保存的配置打印 argv。Herdr Dispatch 的 Runtime commands 把手写的 `--argv '[...]'` 换成这条命令。没有 `seats` 段时打印宿主默认 argv 并写明来源，不猜。
- **名单落到宿主（G35）**：Claude 在启动参数里拒掉名单外的 `Agent(<role>)`，名单是强制的。Codex 没有按会话限制 sub-agent 的开关，名单只写进启动说明，页面标「不强制」，不拿提示冒充限制。Pi 不装 fleet，名单锁住。Claude 档位的传法和拒绝规则的名字，实现时按当前 Claude Code 核实。
- **生效范围**：只对新开的 pane 生效，正在运行的 pane 不变。operator 还读不到 hc 里运行的 pane（#1413 留给后续 issue），页面不显示运行数。
- **顾问席对话（G38）**：进度页的像素办公室视图里点顾问席，弹出对话框（owner 2026-12-10 决定保留，`rh board advisor` 也不动）。顾问席本来就是开平行讨论方案的席位：没有 claim 角色，不做决定，讨论结果仍由它写成 replan 提案交编排席决定。编排席不开对话，它只认 board 上的 plan、claim 和 decision；执行席只听编排席。owner 2026-11-04 决定；视觉稿见 [Board · Pixel 办公室](https://claude.ai/artifact/TgArwqpdtxG34p7gB2jFB7)。
- **不在这里改**：fleet 角色的 tools 授权（要 owner 批准）；各角色自己的模型和档位（user-managed receipt，接入 · Agents 只读显示）；3 个 pane 和 8 个执行席的上限。

## 文档与架构管理

文档页让人读文档、引用段落、交给 agent 修改，改动以 Draft PR 交回；架构页把模型画成底图，再叠加今日变更、违规与漂移、PR 影响面、测试覆盖和决策图层。agent 只写文档，源码在会话里只读。

### 文档读取（G7）

- `GET /api/v1/repositories/{id}/docs/tree` 返回可读文件的 `path`、`size`、`sha256`；`GET …/docs/file?path=` 返回正文、HEAD commit、文件 sha256 和是否有未提交改动。
- 正文读默认分支最新提交里的 blob，和文档会话的起点一致。服务启动时每个仓库起一个常驻的 `git cat-file --batch` worker（带超时），GET 只向它要对象，不另起子进程。工作区里有未提交改动的文件照样显示，标「引用以提交为准」。单文件上限 512 KiB。
- 范围：允许列表是 `docs/**` 和被引用的源码文件；先解析 realpath，再在物理路径上同时检查允许列表和拒绝列表。MCP 的 `paths.ts` 只查逻辑路径，软链能越界，不能直接复用。
- 现有约定要改：revamp 计划要求「文档只显示路径，服务端只回纯文本」（:251、:530）。新方案在浏览器端渲染 markdown，服务端仍只回原文。渲染不执行任何脚本：不开原始 HTML，链接只放行 http、https 和仓库内相对路径；Mermaid 用 strict 安全级别，生成的 SVG 以图片显示。不用 innerHTML，现有的扫描测试继续有效。

### agent 写的图（G39，P2，待 spike #2822）

- owner 决定（2026-11-16）：产品 UI 层显示 HTML；只在用户导出时才生成 SVG。
- 对「不开原始 HTML」的例外：一个静态 HTML 产物，放在不带 `allow-scripts` 的沙箱 iframe 里，可以显示。产物由固定模板和受支持的图数据生成，不含脚本和外部资源地址。例外是否成立，等 spike（#2822）验证后才生效；在此之前，文档读取一律按上一节的规则，不开原始 HTML。
- 五条边界（父 issue #2810；顾问席评审提出，待 owner 用 `decision` 评论确认）：
  1. Chromium 是可选的渲染能力，不是 repo-harness 核心安装或普通文档阅读的硬依赖。
  2. 控制台只读已生成的产物；打开文档时不启动 Chromium。
  3. 模板和字体固定，图标在本地；资源缺失或渲染失败时显示明确状态。
  4. 架构图仍是现有架构权威的投影；Eraser JSON 不是第二个架构来源。
  5. 只接受受支持的图数据和固定模板，不接受任意 HTML、脚本或外部资源地址。
- 导出格式未定：「导出时生成 SVG」怎么做，由 spike 回答，否则向 owner 提议另一种格式。

### 引用协议（G8）

- 引用 = `{path, start_line, end_line, range_sha256, file_sha256, commit}`。浏览器把渲染后的选区映射回源文件行号，`range_sha256` 是这些行原始字节的哈希。
- 发起会话时服务端在会话起点的提交上重读文件：行号处内容的哈希一致则通过；文件变了但原文在别处唯一出现，就改用新行号并在 UI 标出；都不满足回 409 `citation_stale`，让用户重新引用。MCP 按行偏移匹配 `oldBlock` 并记录片段哈希，是同一思路。
- 源码引用只作为只读上下文，限于仓库内、未被忽略、不在拒绝列表里的文件。

### 文档会话（G5）

1. **worktree**：从默认分支的最新提交新建 linked worktree，分支名 `docs/<slug>`。目录放在 repo-harness 的受管 worktree 根目录下（`REPO_HARNESS_WORKTREE_ROOT`，默认系统临时目录），用 `<repo>-wt-` 前缀，现有 sweep 能管到。
2. **宿主**：新建 docs host，底子是 #932 删掉的 coding host 加评审宿主的隔离。评审宿主的 profile 是 `(allow default)`，只禁写，读和网络都放开；docs host 要收得更紧，并先用零模型测试证明子进程写不了、读不到、连不上禁区，再打开会话：
   - 写：只放开 `<worktree>/docs/**` 里人写的文档和临时目录；projection manifest 列出的生成目标、`.git`、AGENTS.md、CLAUDE.md、设置与凭据文件，以及 hooks、skills、commands、prompts 目录一律禁写。
   - 读：凭据文件和目录（gh 的配置、`~/.codex/auth.json`、`~/.repo-harness/mcp.tokens.json` 等）和 `.env` 类文件禁读。
   - 环境：会话用私有的 HOME、CODEX\_HOME、CLAUDE\_CONFIG\_DIR，里面只放复制进来的模型凭据，做法同评审宿主的 `prepareCodexHome`；去掉 GH\_TOKEN 和 git 凭据助手。
   - 网络：只留该 runtime 的模型 API；回环地址和本机其他服务一律拒绝，agent 调不到控制台的写入 API。
   - 子进程：继承同一边界，能启动的程序按允许列表。
3. **agent 启动**：OAR 固定用免确认模式启动（Claude 带 bypass flag，Codex 为 danger-full-access），只能在上面的 OS 边界里跑。按 `CLAUDE.md`，这类确认绕过要用户逐项批准（待决问题 3）。隔离没验证过的 runtime 不启用；边界建不起来就不启动，不退回无隔离运行。
4. **事件**：会话目录在 `~/.repo-harness/operator/sessions/<sid>/`，在沙箱可写范围之外。宿主先脱敏再落盘，追加到 `events.jsonl`（0600）：消息正文、工具类别、仓库内相对路径、执行状态、轮次边界、失败类别；消息正文也过 `SECRET_TOKEN_PATTERNS`。原始工具参数、完整命令、终端输出、环境变量和推理过程不落盘也不显示，用结构化的操作摘要代替。
5. **推送**：浏览器按游标轮询 `GET /api/v1/sessions/{sid}/events?after=<epoch>.<seq>`，进行中 1 s 一次，空闲 30 s 一次。宿主每次重启 epoch 加一，因为 OAR 恢复会话后 `seq` 从 0 重新计数。
6. **提交**：由服务端的 effect 执行，agent 没有推送权限，也拿不到 GitHub 凭据。服务端列出相对基线的全部改动（含未跟踪文件），确认都在可写范围内；用 `rh architecture-projection hand-edits --json` 确认没碰生成区，碰了回 422 `generated_region`；核对 `expected_diff_sha256`。用户看过完整 diff 后点一次「提交、推送并创建 Draft PR」。三步分别记审计；失败时显示停在哪一步，重试从那一步接着做，不重复提交，也不重复开 PR。
7. **丢弃与清理**：「丢弃」要先停下本轮，再列出会丢的内容：未提交和未跟踪的文件、未推送的提交，并算出这份清单的内容摘要。用户确认后，服务端在锁内重算，清单或摘要变了回 409 `loss_changed`，不删。合并后的 worktree 不由会话自己删，交给现有的 closeout 和 sweep（`cleanupExactWorktree`），同样记审计。已推送的分支只给命令。这与 `CLAUDE.md` 的删除规则一致。
8. **平台**：Linux 和 Windows 在有对应的 OS 边界之前回 501 `platform_unsupported`。只读的控制台各平台都能用。

![文档会话 · 6 个状态，2 处人确认](../../docs/images/operator-console/docs-session-states.png)

宿主在「运行中」和「等你审阅」之间往返；离开这个循环只有提交和丢弃两条路，都要人点头。

### 架构（G11、G22、G27）

2026-12-10 起架构页只留两个视图：地图和历史。地图在模块、分层、时序、拓扑四种底图之间切换；模块抽屉放模块列表和这个模块的时序图；重构进决策图层；评审提示词面板与地图重复，删除。2026-12-27 owner 要求恢复时序和拓扑底图：时序说明一次调用经过谁，拓扑说明什么进程跑在哪里，模块图都答不了。架构页另有一个按钮，让 Agent 用 archctx 写架构模型和文档，结果放在新的本地分支，不改用户的工作目录。大厂架构 SOP 的其余部分，要么变成底图上的图层、由自动检查供数，要么不做。人每天看底图上被点亮的部分：今天的合并碰了哪些模块、哪里违规、PR 波及哪条 flow 的哪一步。控制台现在只有模块列表和一跳依赖图（`ModuleGraph.tsx`），另外三张底图只在设计稿里。

| 大厂做法 | 本方案 | archctx 0.9.3 | repo-harness 模型 |
| --- | --- | --- | --- |
| [C4](https://en.wikipedia.org/wiki/C4_model) 上下文图（L1） | 模块底图外圈画外部系统，不画人 | 有 `external-system` 节点，没有 person | 没有外部系统节点 |
| C4 容器与组件图（L2–L3）、[4+1](https://en.wikipedia.org/wiki/4%2B1_architectural_view_model) 逻辑视图 | 模块底图 | 原生：capability、component、`parent` | 28 个 capability、56 个 component、277 条关系 |
| 4+1 开发视图 | 分层底图，加层方向规则 | `layer` 字段 10-25 才加（[ADR-0049](https://github.com/Ancienttwo/arch-context/blob/main/docs/adr/ADR-0049-architecture-layers-and-runtime-topology.md)，proposed）；层按名字排序，没有层序和方向检查 | 节点都没填 `layer`；层规则写在 984 行的 `scripts/check-state-boundaries.ts` |
| [arc42](https://docs.arc42.org/home/) 运行时视图、4+1 场景 | 模块抽屉里的时序图，直接画 flow | 原生：flow 每一步绑定代码证据 | 38 条 flow |
| 4+1 进程与物理视图、arc42 部署视图 | 不单独成图（拓扑视图 2026-12-10 删除）；拓扑节点补进模型后画在模块地图外圈 | 10-25 新增 process、namespace、mount；不解析 compose 等配置 | 没有拓扑节点；当前拓扑写在 current-architecture.md |
| [ADR](https://redhat.com/en/blog/architecture-decision-records) | 决策图层 | 只读 `docs/adr/ADR-NNNN-*.md`；`export native` 不带决策 | 0 条 ADR；manifest 的 `content.decisions` 指向不存在的 `.archcontext/decisions` |
| [适应度函数](https://thoughtworks.com/radar/techniques/architectural-fitness-function) | 违规图层；规则进 CI | 9 种规则只执行 `forbid-dependency`，其余 8 种静默跳过 | 没有 constraint |
| 质量场景与 SLO、横切关注点、威胁模型 | 不做；需要时写进模块文档的人写段落 | 没有对应元素 | — |

| 图层 | 回答 | 数据来源 | 上游 |
| --- | --- | --- | --- |
| 今日变更 | 今天的合并落在哪些模块；模型本身改了什么 | 今天合并到 main 的 diff → `archctx resolve --paths-from`；前后两个 ref 的 `export native` 对比 | flow 步骤级：[#409](https://github.com/Ancienttwo/arch-context/issues/409) |
| 违规与漂移 | 哪些依赖没声明、哪些路径没人管、哪些 flow 证明失败、哪些文档引用过期、哪些 import 逆着层方向 | `archctx debt`（无主路径、多主路径、过期引用）、`flows check`（flow 证明）、`deps` 矩阵减去已声明的关系（没声明的依赖）、`docs anchors`（人写段落的引用漂移） | 层方向和不起守护进程的规则评估：archctx 0.11.1（[arch-context#408](https://github.com/Ancienttwo/arch-context/issues/408) 已完成） |
| PR 影响面 | 一个 PR 碰到哪些模块、哪条 flow 的哪一步、波及哪些下游 | PR 的改动文件 → resolve → 反向的 calls、depends-on | [#409](https://github.com/Ancienttwo/arch-context/issues/409) |
| 测试覆盖 | 每个模块有没有测试、最近一次结果 | 测试投影：测试 → 源模块 → 能力（G20、G21） | 不需要 |
| 决策 | 哪些模块受哪条决策约束 | ADR frontmatter 的 `appliesTo` | `export native` 的 decisions（archctx 0.11.1，[arch-context#407](https://github.com/Ancienttwo/arch-context/issues/407) 已完成）；控制台不另写解析器 |

- **底图**：节点和连线来自 `export native`；节点大小按节点名下文件的行数（git 文件列表加 `resolve --paths-from` 归属）；能力之间的连线粗细按 `deps --json` 的 import 次数，component 之间不分粗细，archctx 也还不出调用次数；布局由控制台算（G11）。默认打开模块底图和「今日变更」。
- **分层**：archctx 0.11.1 导出有序的层和层方向规则（[arch-context#408](https://github.com/Ancienttwo/arch-context/issues/408) 已完成），分层底图按它排；0.9.3 按名字排序的问题（[#402](https://github.com/Ancienttwo/arch-context/issues/402)）已不存在。
- **页面只读**：点亮的节点点开是抽屉，列出改动、PR、违规项和修复命令。模型改动由 agent 在用户自己的 harness 里走 ChangeSet 流程，控制台只显示缺口（待决问题 4）。
- **刷新**：collector 只调无状态的命令：`export native`、`resolve`、`deps`、`debt`、`flows check`、`docs anchors`，main 前进后跑一次，GET 只读缓存。`refactor scan` 和 `docs drift` 会起 archctxd 守护进程、写本地状态，collector 不调。`deps` 和 `flows check` 读 CodeGraph 索引；索引缺失或过期时图层显示「未知」，collector 不建索引。
- **模型补全（G27）**：给节点填 `layer`；补 GitHub、npm、各 agent CLI 等外部系统节点；按 `current-architecture.md` 的存储与进程拓扑一节和代码补拓扑节点；用 `archctx manifest plan --id <id> --decisions docs/adr` 生成 ChangeSet，再用 `archctx apply` 应用，并把 `docs/architecture/decisions/` 里那篇决策改成 ADR 格式。

**历史视图**（[#1300](https://github.com/Ancienttwo/repo-harness/issues/1300)，已随 #1325 上线）：架构页第二个视图，左边是里程碑时间线，右边是所选里程碑相对上一个里程碑的结构差异。数据来自 archctx history v1，规则如下：

- **分组**：按 domain 分组。0.11.1 的 `HistoryNode` 只有 `domain`，没有 `layer`；用当前模型的 layer 去套旧里程碑会画错，所以历史视图不按层分带。
- **差异**：新增、删除、改名标在节点上；module 或 component 有变化时，把所属 capability 标成「内部有变」；关系只标新增和删除。删除的节点不在本里程碑里，名字取自 `delta.baseRev` 那个里程碑，放回原分组。
- **异常**：首个里程碑没有对照，不标差异；读不出的里程碑只显示错误码和路径，下一个里程碑写明跨过了几个，前端不往前找、不自己算差异；浅克隆只显示 `history-shallow-repository` 和修复命令；刷新失败保留上次的数据并标出。
- **翻页**：后续页用第一页的 `head` 固定 `--ref`，head 变了从第一页重读。
- **设计稿**：画布「架构 · 历史」；原来单独发布的 #1300 视觉稿不再维护。

## 测试与 TDD 管理

测试不单独成页（2026-12-10 删除测试页，保留数据）：下面的数据显示在架构地图的测试覆盖图层、首页摘要和任务抽屉里，只读，列出 tests/ 的测试按目录和架构能力的归属、运行通道和耗时，显示 CI 与本机验证的最近结果，给出可复制的运行命令。写测试和跑测试仍在用户自己的 harness 里；控制台不跑测试，也不设红灯门槛。

| 项 | 现状 | 来源 |
| --- | --- | --- |
| 规模 | 302 个测试文件（293 个 `.test.ts`、9 个 `.test.tsx`），约 3,700 个用例；`tests/` 共 511 个文件、8.0 MB | `bunfig.toml`、`scripts/select-test-suite.ts` |
| 归属 | archctx 只把整个 `tests/**` 归给 `component.evals-checks.test-suite`；84 个 model 节点里 26 个写了 `extensions.verification` 命令，指向 100 个测试文件，其中 1 个文件已不存在 | `.archcontext/model/nodes/` |
| 通道 | core、integration（3 个文件）、full；PR 只跑按 import 反向图选出的受影响测试，每天 19:00 UTC 跑全量 | `scripts/select-ci-coverage.ts`、`.github/workflows/ci.yml` |
| 耗时 | 259 条记录（2026-10-03 基线），其中 249 条对应现有文件，串行合计约 28.6 分钟；53 个现有文件没有记录，10 条指向已删文件 | `scripts/test-file-durations.json` |
| 结果 | CI 只有日志和 artifact，没有逐用例的 JUnit 或 JSON；本机 `bun run test*` 不留记录；唯一落盘的是 verification plan 的运行记录和 evidence 事件 | `scripts/lib/ci-run-tests.sh`、`src/effects/evidence/verification-execution.ts` |
| 失败处理 | 日常全量失败时开 `[CI repair] job:<name> @ <sha12>` issue；没有重试，也没有隔离清单 | `scripts/report-ci.ts` |
| TDD | 修 bug 先写聚焦的失败用例；普通任务不要求 RED 产物，不伪造回执。红灯门槛已在 #483（2026-10-03）删除，代码里没有 RED/GREEN 概念 | `CLAUDE.md` Testing 一节 |
| 控制台 | 只显示 PR 检查的汇总（成功、失败、进行中）和合并阻塞码，不读任何测试运行记录 | `src/core/dev-activity/projection.ts` |

显示内容：

- **清单**：按目录、按架构能力两种分组；每组显示文件数、用例数、通道、平台门槛（`darwinTest`、昂贵通道）和记录耗时。
- **结果**：最近一次日常全量的状态和失败文件、打开的 `[CI repair]` issue、当前 PR 的必需检查、本机 verification plan 运行结果（passed、failed、reused）。
- **TDD**：任务抽屉列出这个任务的 diff 改到的测试文件，以及它的 verification plan 检查结果。同一检查在 base 上失败、在 head 上通过时标「红→绿」。这里只陈述证据，不当门槛；没有结果的检查显示「无结果」，不算通过。
- **命令**：受影响测试的 `bun run test:files <files> --timeout 60000 --max-concurrency 1`、`bash scripts/check-ci.sh affected`；adopted 仓库用 `rh verify --test <file>`。
- **维护提示**：没有耗时记录的文件、指向已删文件的耗时和 verification 引用、仍按 issue 编号命名的约 10 个测试文件。

数据来源都走后台 collector，GET 只读缓存：

1. 扫描 `tests/**` 得到文件和用例数；读 archctx model 的 `extensions.verification`；复用 `select-ci-coverage.ts` 的反向 import 图，算出「测试 → 源模块 → 能力」。结果是投影，带 drift 检查，不另立权威。
2. 用 `gh run list` 和 `gh issue list` 读最近的日常 run 与 `[CI repair]` issue，节奏和超时与 Dev Activity 的 gh 调用一致。
3. 读 `.ai/harness/runs/verification-vx-*.json` 得到本机验证结果。
4. 逐用例结果目前没有来源：要在 `ci-run-tests.sh` 打开 bun 的 JUnit reporter，并把文件作为 artifact 上传。

## 进度管理

进度页回答四个问题：哪些事等我、每个任务到哪一步、谁在做、卡在哪。现在有两条数据线：Dev Activity 喂看板，Fleet 喂仓库详情页，两者阶段词表不同。方案把两条线的阶段并排显示，不合并成一套，也不在 UI 里重算。

| 数据线 | 阶段 | 「等你处理」 | 刷新 | 范围 |
| --- | --- | --- | --- | --- |
| Dev Activity（看板、首页） | building、verifying、ready\_to\_merge、shipped；`planned` 已声明但没有代码设置 | 只有 ready\_to\_merge，按 PR 创建时间排 | 后台每 60 s | 只收你自己用 gh 账号发的 PR |
| Fleet（仓库详情） | available、working、in\_review、ready\_to\_merge、done，另有 3 个特殊列 | 合并就绪看 13 种阻塞码 | 每次请求起子进程 | 已登记任务；带会话、上下文、diff 和 activity |

- **等你处理要补三类**：设计稿里的「评审要求修改」「与 main 冲突」「检查失败」，在 PR 数据里已有 `review`、`merge_state`、`ci` 字段，只需在 `src/core/dev-activity/projection.ts` 增加 attention 种类，不需要新数据源（G19）。
- **谁在做（G2）**：后台 collector 逐项核对任务会话记录：`binding.json` 哈希与选择器一致、`native-session.json` 指向同一绑定、provider 进程的 pid 和启动时间与记录一致、没有 `closed.json`。全部通过才显示 agent 和状态；否则显示「没有已验证的会话」。不读对话，不读终端文本。
- **跟进（G15）**：任务抽屉只给人能直接用的命令：`claude --resume <id>` 或 `codex resume <id>`、Herdr pane 位置。交给 Bot 时只给任务 id；`fleet message send` 要 `--context` 和 `--body-file`，由 Bot 生成和调用。
- **今日摘要**：首页底部的阶段计数之外，按天汇总今天已合并的 PR、等待最久的 3 项和失败的检查；CI 修复块随测试页删除。一个人一天合并几十上百个改动时，看摘要比翻看板快；Dev Activity 现在的 PR 查询撑不住这个量，见 G28。
- **像素办公室**：进度页的另一种视图，和列表看板是同一份数据；顾问席对话和四条老板指令在这里（G38）。
- **不做**：拖拽改列、自动派工、在 UI 里重算 column 或合并就绪。

## Worktree 管理（已撤销）

2026-12-10 owner 同意删除 Worktree 页：清理工作树是磁盘维护，不属于两个核心。

- **一起删的**：页面、`worktrees`、`worktrees_cleanup`、`_plan`、`_execute`、`_investigation`、`_investigation_status` 六条路由（其中 4 个写入），以及只为这一页服务的约 2,580 行清理后端（非绿分支的 agent 调查加归档 PR 流程）。G23–G26 撤销，第五期撤销。
- **留下的**：`rh worktrees list`、`clean`、`path` 继续可用；合同的 closeout 和 `contract-worktree sweep` 不变；worktree 根目录仍按 [#987](https://github.com/Ancienttwo/repo-harness/issues/987) 留在系统临时目录。
- **控制台里只剩一行**：环境页的「可回收空间」显示大小和 `rh worktrees clean` 命令；首页不再显示可回收空间。

## 待决问题与里程碑

下面每项的建议来自 Codex 独立复核，10 项都按建议批准：2026-10-27 首次批准（#997 评论 6420993596），2026-10-29 你再次确认。写入默认关闭，按本机配置、文档会话、worktree 清理的顺序逐项开放，分六期交付。

- [x] 是否批准三种有界写入，撤销 #482 起的只读约束（I1、I2、I9）？（G1）已定：同意，但默认仍只读，按本机配置、文档会话、worktree 清理的顺序逐项开放。
- [x] 文档会话页显示到哪一级？（G3）已定：消息正文、工具类别、相对路径和执行状态；原始工具参数、完整命令、终端输出和环境变量不显示，用结构化操作摘要代替，落盘前脱敏。
- [x] 文档会话是否接受 OAR 的免确认启动（所有 runtime 默认如此，Claude 的 bypass flag 关不掉）？（G5）已定：有条件同意。OS 边界除了写入，还要收窄敏感文件读取、环境变量、网络出口（含回环）和子进程；GitHub 凭据只在服务端；隔离没验证过的 runtime 不启用，边界建不起来不退回无隔离运行。
- [x] 文档会话的可写范围？（G5）已定：第一版只开 `docs/` 里人写的文档，生成区和指令文件除外；`plans/` 和 `.archcontext/model/` 暂不开放，也不为统一权限迁目录；模型修改仍走用户自己的 harness 和 ChangeSet。
- [x] 文档会话的 PR 由控制台直接开，还是只给命令？已定：控制台直接开。用户看过完整 diff 后点一次「提交、推送并创建 Draft PR」，由服务端执行，agent 没有推送权限；失败时显示停在哪一步，不重复提交、不重复开 PR。
- [x] 文档会话第一版只支持 macOS，可以吗？（G5）已定：同意，只限文档会话；只读控制台各平台都能用。
- [x] ~~Worktree 的清理怎么授权？~~（2026-12-10 随 Worktree 页撤销）（G24、G25）原定（你的决定，取代 Codex「首版只删绿色」的建议）：绿色项一键清理；非绿色项由你在清理计划里发起调查，agent 给删留建议和归档计划，你逐项授权后先把值得留的内容归档进 `docs/archive/`，再删。调查跑在评审宿主里，不开会话（D12，#1721 M69）。
- [x] 是否批准新依赖：架构画布用 `@xyflow/react` 与 `@dagrejs/dagre`，文档阅读用 markdown 渲染库（如 `react-markdown`、`remark-gfm`）和 `mermaid`？（G7、G11）已定：同意，只用在这两处；实施时核实确切版本和许可证；继续 React + Kumo，不换框架。
- [x] 测试只做管理，还是也允许 agent 写测试？（G20、G21）已定：只做清单、结果和命令；不开写测试的会话，不在 UI 跑测试；没有结果不显示通过，「红→绿」要有可比的基线失败和修复后通过两条证据。
- [x] Bot 要不要回到 MCP 上派活？（G30）已定：不要。0.23.1 已删 PM/Bot MCP；派活只走 CLI → herdr，MCP 给 Bot 读状态、写计划和评审。Bot 不在 herdr 那台机器上时，在那台机器上放执行端，不开 MCP 派活。
- [x] Bot 之间的 Slack 对话要不要进 repo-harness？（G31）已定：不读 Slack。herdr 插件收不到入站消息；repo-harness 只把带仓库和任务 id 的事件发到频道，Bot 在频道里自己协调；同一个任务仍只由一个 Bot 负责。
- [x] 暗色主题取代暖纸色，还是两套并存？已定：两套并存；默认跟随系统，系统是亮色时就是 Paper（G13、U1）
- [x] 控制台要不要和席位对话？（G38）已定（owner 2026-11-04）：只开顾问席对话。发纯文字、读回脱敏后的顾问席终端输出，不能停止它；编排席和执行席不开。这是「不向编码会话发消息」和 N4 的唯一例外。

2026-12-10 减法决定（owner 在减法方案线程里给出）：

- [x] 「环境」指什么？已定：本机 agent 工作环境，不是部署或线上环境。
- [x] 导航怎么收？已定：16 页收成 5 页（首页、进度、架构、文档、环境），见「信息架构」。
- [x] 像素办公室、顾问对话和老板指令？已定：保留在进度页，`rh board advisor` 不动。
- [x] Worktree 页？已定：删除，清理改用 `rh worktrees clean`，环境页只留一行可回收空间；第五期撤销。
- [x] 要不要加「让 agent 修」？已定：加，做成环境页的 agent chat，基于 OAR，只做配置和整理，不写代码；「让 agent 修」预填消息，用户确认后才发；顾问对话不迁；单独一个 PR（G40）。

1. **第〇期 · 定约束**：写并确认 `docs/design/DESIGN-<slug>.md`（UX Feature Guard 加 Given/When/Then 场景）；按「写入与权限边界」的约束表一次改完。只改文档。
2. **第一期 · 只读首版**（2026-12-10：其中 CLI、工具、测试、系统页和 Worktree 只读清单已按减法删除或并入环境页）：先做首页待办、文档阅读、环境状态（Agents、Skills、Hooks、CLI、Bots、系统）和 Worktree 只读清单；再把看板与任务抽屉（执行状态和跟进命令，只读）、仓库、工具、测试页和现有架构模块页（U2）换到新外框（G2、G7、G12、G13、G14、G15、G16–G21、G23、G26、G28、G29、G32）。无新写入。
3. **第二期 · 架构画布**：从 model 生成底图，叠加五个图层，补全模型（G11、G22、G27）。上游已就绪：archctx 0.11.1 已包含 arch-context#407、#408、#409；历史视图已随 #1300 上线（#1325）。门槛只剩布局依赖，已批准。无新写入。
4. **第三期 · 写入通道与本机配置**：写入 API、设置页、安装探测与能力表（G1、G6、G9）；Bot 登记与归属、Slack 渠道与通知负载（G30、G31）；进程 agent 席位配置与启动命令（G33–G36）。第一个新写入只改本机配置。门槛：G1 已批准。
5. **第四期 · 文档会话**：引用协议、docs host、事件推送、worktree 与 Draft PR（G3、G4、G5、G8）。门槛：G3 已批准；G5 的 OS 边界有零模型的拒写、拒读、拒连测试证明。
6. ~~**第五期 · Worktree 清理**~~（2026-12-10 撤销）：一键清理绿色项；清理调查跑在评审宿主里，不复用文档会话的宿主（D12，#1721 M69），agent 只读调查非绿色项、给建议和归档计划，你逐项授权后先归档再删（G24、G25）。门槛：带授权的删除模式有测试，归档推送成功前不删。

**研发 issue**：第〇期 [#997](https://github.com/Ancienttwo/repo-harness/issues/997)、第一期 [#998](https://github.com/Ancienttwo/repo-harness/issues/998)、第二期 [#999](https://github.com/Ancienttwo/repo-harness/issues/999)、第三期 [#1000](https://github.com/Ancienttwo/repo-harness/issues/1000)、第四期 [#1001](https://github.com/Ancienttwo/repo-harness/issues/1001)、第五期 [#1002](https://github.com/Ancienttwo/repo-harness/issues/1002)。下表每个切片是一个子 issue（#1003–#1025），挂在所属一期下面；PRD 快照在 [#996](https://github.com/Ancienttwo/repo-harness/pull/996)。

**补充切片**（2026-10-29 对照 main@0e7b61c 核对）：[#1144](https://github.com/Ancienttwo/repo-harness/issues/1144)（1.9 文档页）、[#1145](https://github.com/Ancienttwo/repo-harness/issues/1145)（2.4 三张底图）、[#1146](https://github.com/Ancienttwo/repo-harness/issues/1146)（4.5 追加说明、停止与会话读路由）、[#1147](https://github.com/Ancienttwo/repo-harness/issues/1147)（4.6 文档会话前端）。源文档对齐见 [#1148](https://github.com/Ancienttwo/repo-harness/issues/1148)。

**席位切片**（2026-11-03，main@14b3ae9）：[#1472](https://github.com/Ancienttwo/repo-harness/issues/1472)（3.5 席位配置与设置页）、[#1473](https://github.com/Ancienttwo/repo-harness/issues/1473)（3.6 席位启动命令），挂在重新打开的 #1000 下。命名已定（2026-11-03）：三种进程 agent 统称「席位 / seat」，fleet 角色叫 sub-agent，不用 agent-team。G36 已定：编排席默认 high，用户可调。

**单独排期，不进这次 UI 首版**：「存放层级」一节的目录迁移（worktree 根目录不迁，见 [#987](https://github.com/Ancienttwo/repo-harness/issues/987)）；更多评审 runtime 要有隔离证据才放开（G10；OAR 已在 #1090 升到 0.75.0）。herdr pin 已对齐（G32，#1090、#1124）。

### 减法实施顺序（2026-12-10）

owner 2026-12-10 定稿减法方案后的实施顺序。先删没有依赖的，再做合并，最后动架构页这种大块；每个 PR 都同步更新 `tests/effects/operator-write-boundary.test.ts` 和路由清单测试，commit 和 PR 文字不带 AI 署名。基线 `main@800eadb`（0.42.0 发布准备）。

| PR | 主要改动 | 验收 |
| --- | --- | --- |
| PR0 改 PRD | 本文件按减法改成 5 页；之后同步 `DESIGN-operator-console-uiux.md` | 每处改动对得上减法方案的一条决定；代码不动 |
| PR1 删 CLI、工具、规则 | 先把工具页导出的 CommandLine、KeyValue、ToolGroup 挪到 `app/ui`；删三页和 `cli_inventory`、`rules`、`rules_promote`、`rules_reconcile` | 写入边界测试少 2 个写入；`rh rules` 不受影响 |
| PR2 拆系统页和测试页 | 报告语言和运行时徽章先挪到临时位置；`hcRepairCommands` 先挪；删 `notify_status`；`tests` 路由留给架构图层和首页 | 架构测试覆盖图层和首页仍有数据 |
| PR3 进度页 | 看板改名进度，座位 tab 移出；像素办公室、顾问对话和老板指令不动 | 顾问席对话的现有测试仍通过 |
| PR4 环境页合并 | Agents、Settings、Skills、Hooks、座位、Antigravity ACP、Bots 健康项合成一页；删 `bot_reviews` 和 Slack 评审收集；`bot_access` 保留 | 原有写入（agents、席位、座位覆盖、语言、ACP）在新页面都能用 |
| PR5 删 Worktrees | 页面、六条路由和约 2,580 行清理后端一起删；环境页加一行可回收空间和 `rh worktrees clean` | 写入边界测试少 4 个写入；`rh worktrees list|clean|path` 不受影响 |
| PR6 架构页瘦身 | 7 个 tab 收成地图加历史；删 `architecture_review_prompt` 和拓扑视图；architecture-read 和 model-reader 与 CLI 共用，不删 | 五个图层和历史视图的现有测试仍通过 |
| PR7 首页和仓库 | 首页改成两个核心的摘要；仓库切换进顶栏；文档语言进环境页 | 首页不再请求 worktree 和 CI 修复数据 |
| PR8 环境 chat（G40） | 根目录和 `desktop/` 的 OAR 升到 0.147.0；环境页 chat 抽屉；「让 agent 修」预填消息；发消息、中止两条写入；`serveMcpTools` 只开放 rh 的配置检查与白名单内修复和文档写入；配置文件白名单；顾问对话不迁 | 现有评审 runner 和运行时探测测试在 0.147.0 下通过；正例：测试设定档里造一处无害漂移，用户确认后 agent 真的改好这份设定，重跑原检查通过才显示成功；只检查不修时复查不通过；预填消息不确认不发；白名单以外的路径和代码仓库写入被拒；同一会话不并发两轮；复查没过不显示成功；都有测试 |

不会动的部分：`rh operator diagram` 依赖的 diagram-render 和 diagram-readback（文档页也用）、`rh seats`、`~/.repo-harness/config.json` 的写入路径、Rust 宿主和写入令牌机制。

### 里程碑拆分

已上线的切片保留原名作为历史，页面的去向以「减法实施顺序」为准。每个切片是一个能单独合并的 PR，带自己的检查；按 Review by risk 分级，只有第三、四、五期的切片算高风险。

| 切片 | 主要改动 | 验收 |
| --- | --- | --- |
| 0.1 设计稿 | `docs/design/DESIGN-<slug>.md` | UX Feature Guard 每一行都有证据或决定；用户确认 |
| 0.2 修订约束 | 按约束表逐条改：revamp 计划、Kumo 计划、旧设计简报、`operator.md` §3.1、README | 约束表每一行都改到；代码不动 |
| 1.1 外框与首页（G13） | `App.tsx`、`workspace-location.ts`、`theme.ts`，接 design system token | 本期上线页面的路由 UI 测试；设置和文档会话页随第三、四期上线，不放占位页；只读断言不变 |
| 1.2 等你处理与容量（G19、G28） | `src/core/dev-activity/projection.ts` | 投影测试覆盖新增三类和排序；一周超过 200 个合并 PR 时看板仍有数据 |
| 1.3 执行状态与跟进（G2、G15） | 新 collector，读任务会话记录；抽屉给跟进命令 | 伪造的 binding、已死进程、有 `closed.json` 时都显示「没有已验证的会话」 |
| 1.4 环境页（G12、G16、G17；G14、G18 已撤销） | setup snapshot、hook 事件汇总、CLI 清单 collector | 路径脱敏；探测只在后台跑；卸载只给命令 |
| 1.5 文档阅读（G7） | 新 GET 路由与读取器 | 软链越界、`.env`、`.git/` 的读取都被拒，有测试 |
| 1.6 测试数据（G20、G21；测试页 2026-12-10 删除，投影留给架构图层） | JUnit 输出、投影 collector、测试页 | 投影 drift 检查进 CI |
| ~~1.7 Worktree 清单~~（撤销，G23、G26） | worktree collector、统一记录、稳定 id、Worktree 页（只读） | 三色判定与 contract-worktree sweep 的规则一致；浏览器不出现绝对路径 |
| 1.8 Bots 页（G29、G32） | Bot 接入 collector（MCP 元数据与审计、notify 各渠道、herdr status 与快照）、Bots 页（只读）；notify 状态读取补 --session | 响应里没有 token、passphrase、webhook URL 和绝对路径，有测试；collector 不带 --live；herdr 版本不符时显示期望版本和实际版本 |
| 1.9 文档页（G7，#1144） | operator-web：目录树、渲染正文、行号和提交；markdown 与 mermaid 依赖（D7） | 原始 HTML 不渲染、链接只放行 http、https 和仓库内相对路径、Mermaid 用 strict；被拒的路径显示原因；都有测试 |
| 2.1 底图（G11） | 布局依赖（已批准）、底图组件 | 84 个节点的全图可读，和 model 一致 |
| 2.2 图层（G22） | 今日变更、违规与漂移、PR 影响面、测试覆盖、决策五个图层 | 每个图层的数据都有来源，没有手写数字 |
| 2.3 模型补全（G27） | layer、外部系统与拓扑节点；manifest 决策目录改到 docs/adr | archctx validate 返回 valid: true，archctx projection check 通过；分层底图没有未分层的节点 |
| 2.4 分层、时序、拓扑底图（G11、G27，#1145） | 三张底图与视图切换；五个图层沿用 2.2 的数据 | 三张底图选中元素后都显示代码量、依赖边和修复命令；没有手写数字 |
| 3.1 写入通道（G1） | POST 白名单、token、审计、幂等、锁；改 write-boundary 测试 | 跨站、缺 token、错 Content-Type 都被拒；同一 request\_id 配不同内容回 409；结果审计失败显示「待核对」；都有测试 |
| 3.2 Agent 接入（G6、G9） | 配置 `agents` 段、安装探测、设置页 | 修订号冲突回 409；评审宿主测试仍通过 |
| 3.3 Bot 登记与归属（G30） | bots/\<bot-id>.json 与 rh bots register；MCP 审计、任务消息、herdr 派活带 bot id；rh mcp clients list 与 revoke | 每条审计、任务消息和派活记录都对到已登记的 Bot 或显示「未登记」；revoke 后该客户端的 token 失效；都有测试 |
| 3.4 Slack 渠道（G31） | notify 插件按渠道记录投递结果；负载带仓库、任务和请求 id | 一个渠道失败不掩盖其他渠道的结果；负载和状态里没有密钥样例 |
| 3.5 席位配置与设置页（G33、G36） | config.json 的 seats 段、GET/POST /api/v1/settings/seats、设置 · 席位页；统一编排席的推荐档位 | 顾问席选可写角色、编排席选任何角色都被服务端拒绝；修订号冲突回 409；保存后运行中的 pane 不变；都有测试 |
| 3.6 席位启动命令（G34、G35） | rh seats argv；Herdr Dispatch 的 Runtime commands 改用它；Claude 启动参数拒掉名单外的 sub-agent | Claude pane 里调名单外角色被拒，有测试或手工记录；Codex 的 argv 不带假装的限制参数；check:reference-configs 通过 |
| 3.7 顾问席对话（G38） | 顾问席消息与读回路由；看板办公室视图的顾问席对话框 | 编排席、执行席和其他 parent 的终端地址都被拒；没有活的顾问席终端回 409；读回文本里的密钥样例被脱敏；都有测试 |
| 4.1 docs host（G5） | 从 #932 恢复隔离代码，收窄到 `docs/` | macOS 上零模型测试：`.git`、源码、生成目标写不了，凭据读不到，回环地址连不上，git push 失败 |
| 4.2 引用与会话（G8） | 引用校验、会话创建、worktree | 引用失效回 409；worktree 只在约定根目录下 |
| 4.3 事件与可见范围（G3、G4） | `events.jsonl`、游标轮询、脱敏 | 密钥样例不出现在任何响应里 |
| 4.4 提交与丢弃 | commit、push、Draft PR、丢弃 | 范围外和生成区的改动拒绝提交；丢弃清单变了回 409；合并后的 worktree 交给 closeout 和 sweep |
| 4.5 追加说明、停止与会话读路由（#1146） | POST messages 与 stop；GET 会话列表、详情、diff 与丢弃清单 | steer\_unsupported 不自动排队；stop 后会话保留；响应里没有绝对路径和原始工具参数 |
| 4.6 文档会话前端（#1147） | 首页发起、文档引用、文档会话页、侧栏「最近」 | 4-HOME、4-DOCS、4-DSES 场景都有测试；没有向编码会话发消息的控件 |
| ~~5.1 Worktree 一键清理~~（撤销，G24） | rh worktrees list 与 clean、POST /api/v1/worktrees/cleanup | 一键清理只删绿色项；没授权的非绿色项和在用的都删不掉，有测试；摘要变了回 409 |
| ~~5.2 清理会话~~（撤销，G25） | 清理调查（评审宿主加禁读目标的规则，不开会话，D12，#1721 M69）、计划审阅页、带授权的删除、归档到 docs/archive/ | agent 进程写不了任何仓库；没授权的、授权后内容变了的、在用的都删不掉；归档推送成功前不删 |

## 来源

- owner，[repo-harness 桌面端减法方案](https://claude.ai/artifact/7XrqepB1P4TpgouDZDCfxE)，2026-12-10（私有链接，基线 `main@800eadb`）
- Anthropic，[Redesigning source control](https://anthropic.com/engineering/redesigning-source-control)，2026-10-13
- Anthropic，[Harness design](https://www.anthropic.com/engineering/harness-design-long-running-apps)，2026-03-24
- Anthropic，[Claude Code 最佳实践](https://code.claude.com/docs/en/best-practices)
- Anthropic，[2026 Agentic Coding Trends Report](https://claude.com/resources/guides/2026-agentic-coding-trends-report/priorities-for-the-year-ahead)
- [C4 model](https://en.wikipedia.org/wiki/C4_model)、[4+1 architectural view model](https://en.wikipedia.org/wiki/4%2B1_architectural_view_model)、[arc42](https://docs.arc42.org/home/)
- Red Hat，[Architecture decision records](https://redhat.com/en/blog/architecture-decision-records)；Thoughtworks Technology Radar，[Architectural fitness function](https://thoughtworks.com/radar/techniques/architectural-fitness-function)
- [Design Docs at Google](https://www.industrialempathy.com/posts/design-docs-at-google/)；Google SRE Book，[The Evolving SRE Engagement Model](https://sre.google/sre-book/evolving-sre-engagement-model/)（生产就绪评审）
- archctx 上游：[ADR-0049](https://github.com/Ancienttwo/arch-context/blob/main/docs/adr/ADR-0049-architecture-layers-and-runtime-topology.md)、[#402](https://github.com/Ancienttwo/arch-context/issues/402)、[#407](https://github.com/Ancienttwo/arch-context/issues/407)、[#408](https://github.com/Ancienttwo/arch-context/issues/408)、[#409](https://github.com/Ancienttwo/arch-context/issues/409)
- 仓库与依赖：[repo-harness e551f3e](https://github.com/Ancienttwo/repo-harness/tree/e551f3e672085e6d50e91afdd06614be0530b7da) 的源码、计划和提交历史；npm 包 archctx 与 archctx-contracts 0.9.3、@botiverse/oar 0.62.1 与 0.71.0
- herdr：[仓库](https://github.com/herdrdev/herdr)（Apache-2.0，2026-10-26 读到 45.9k 星）、[v0.9.5 发布](https://github.com/herdrdev/herdr/releases/tag/v0.9.5)、[Socket API](https://herdr.dev/docs/socket-api/)、[插件文档](https://github.com/herdrdev/herdr/blob/master/docs/next/website/src/content/docs/plugins.mdx)
