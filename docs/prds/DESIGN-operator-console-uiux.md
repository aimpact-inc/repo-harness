# Design brief: operator console UI/UX (V3)

> **Slug**: operator-console-uiux
> **Owner**: Ancienttwo
> **Date**: 2026-10-27 (first version), 2026-12-21 (V3 rewrite)
> **Issues**: parent [#4348](https://github.com/aimpact-inc/repo-harness/issues/4348); conversation [#4358](https://github.com/aimpact-inc/repo-harness/issues/4358); cards and pages [#4360](https://github.com/aimpact-inc/repo-harness/issues/4360); home board [#4355](https://github.com/aimpact-inc/repo-harness/issues/4355)
>
> This brief replaces the 2026-12-10 version. That version described the OAR environment chat, the resident advisor dialog and a five-item sidebar. The seat mailbox PRD and the V3 design canvas replace those parts. The old text stays in git history at `6bc1aa6:docs/prds/DESIGN-operator-console-uiux.md`.

## 1. Inputs and authority

The PRD and the owner's decisions are above this brief. This brief makes them concrete for the Desktop screens. Where this brief and the code disagree, the code facts and the approved decisions win, and §12 lists the difference.

| Input | Version | Use |
| --- | --- | --- |
| Seat mailbox PRD | [`20261219-2200-seat-mailbox-supervisor.prd.md`](20261219-2200-seat-mailbox-supervisor.prd.md), merged in #4349 | Product intent: home board, two-pane conversation, cards, pages, environment chat on a restricted `claude` subprocess |
| Design canvas | https://claude.ai/artifact/JVJiUztNTXwx1wvmFwdcyw, version `1797751256-47dd` | Layout, copy and sample data. Pages `V3 控制台` and `进度 · 像素办公室` are final. Page `旧稿` is history only |
| Desktop subtraction plan | https://claude.ai/artifact/7XrqepB1P4TpgouDZDCfxE, 2026-12-10 | Page cuts (D13–D18 in §3) |
| rh-app PRD | https://claude.ai/artifact/6nK8dssBnBGMEB74CnvZHa | Focus: local agent environment configuration and architecture tracking |
| Operator console PRD | [`20261026-2310-operator-console-uiux.prd.md`](20261026-2310-operator-console-uiux.prd.md) | Write API, privacy rules, architecture and docs pages |
| Design system | [`docs/design/operator-console/design-system/`](../design/operator-console/design-system/README.md); Desktop roles in [`desktop/DESIGN.md`](../../desktop/DESIGN.md) | Tokens, type, radii, Paper and Ink themes |
| Pixel art sources | Canvas files `project/ds/rhconsole/px/*.svg`; Desktop pictures in `desktop/assets/office/*.png`, packed into `desktop/app/theme/office-art.ts` by `desktop/scripts/build-office-art.py` | Office building, room and cast |
| Code baseline | `main@6bc1aa6` | B1 #4354 and B2 #4355 are merged. Home reads `BbsHomeV1`. Cards render through `desktop/app/features/cards/CardView.tsx` |

## 2. Purpose and audience

- **Surface.** The native Desktop app in `desktop/app`. It connects to the local `rh operator serve` service.
- **Audience.** One person who runs several repositories and several coding agents on one machine. This person is a product owner first. The person does not want to read process logs.
- **Jobs.**
  1. See across all repositories what waits on me, what runs and what is stuck. Answer ordinary questions in place.
  2. Talk to the orchestrator of one repository and follow each worker thread.
  3. See the local agent environment, find drift and give the fix to an agent.
  4. Follow architecture and documents.

## 3. Rules that hold on every screen

These rules come from the owner. They hold before any other rule in this brief.

| # | Rule | Source |
| --- | --- | --- |
| R1 | The product is for people, not for developers. The UI speaks for itself. Do not add explanatory labels, legends or captions that explain how the screen works. | Owner, 2026-12-20: 「我们设计的产品人给人用，不是应付开发者。记住UI会自己说话」 |
| R2 | No implementation words in the UI. Do not show Supervisor, BBS, assignment, lease, projection, cursor, ACK, OAR, MCP Channel, sandbox, seat binding or model-free. Say what happens to the person's work. | Owner, 2026-12-20 |
| R3 | Show 100% of what the owner cares about, not the whole process. Each worker thread shows "最近在做" and its plan at the top. | PRD «Desktop App» |
| R4 | Cut attention demand and mental load. One action per row. The oldest wait comes first. | Owner, 2026-12-19 |
| R5 | Refresh per message (about 1 s). No per-token streaming. | PRD «Desktop App» |
| R6 | Pixel art is real pixel art: one-pixel outlines, a small fixed palette, no anti-aliasing, integer scale only. | Owner, 2026-12-20: 「画得有点差」 |
| R7 | The owner's own words for merge, I1, I2, wider scope, release and deployment are typed in the orchestrator Herdr pane. A card or the Desktop input never counts as those words. The UI shows the way to the pane, never an approve button. | PRD «Question cards», `CLAUDE.md` Workflow |
| R8 | Status never rests on color alone. A dot or icon sits beside its words. | `desktop/DESIGN.md` §4 |

### Earlier decisions still in force

| # | Decision | Status in V3 |
| --- | --- | --- |
| D2 | A session view shows message text, tool category, relative paths and state. It never shows raw tool arguments, full terminal output or environment values. | In force for the conversation and the environment chat |
| D9 | Work dispatch goes through the CLI and Herdr only. | In force. The Desktop never dispatches a seat |
| D11 | The console talks only to the advisor seat. | Replaced. The resident advisor is removed (#4357). The Desktop input sends ordinary messages to the orchestrator mailbox |
| D13 | "Environment" means the local agent work environment. | In force |
| D14 | A short sidebar. | Seven items; Tools replaces Conversation only after Bot navigation is accepted, see §4 |
| D15 | The pixel office stays on Progress. | In force. Building and room are redrawn (§7). Boss commands go to the orchestrator through the mailbox |
| D16, D17 | Worktree, CLI, tools, rules and tests pages are deleted. | Tools is restored by #4778; the other pages stay deleted. |
| D18 | "Ask agent to fix" opens an environment chat drawer. | In force. The chat runs on a restricted `claude` subprocess, not OAR |

## 4. Shell

- **Sidebar.** Seven items in this order, no groups: 首页, 白板, 对话, 进度, 架构, 文档, 环境. Tools is a separate address reached through Environment until Bot navigation replaces 对话 with 工具, keeping seven items. 对话 shows a badge with the number of waits on the owner, from the same read as Home. While one repository has not reported its count, the badge shows the known waits with a plus (「2+」).
- **Repository list.** Under the items, one row for each registered repository: its name and one short state (「1 等你」, 「2 在跑」, 「3 在线」, 「空闲」, 「卡住 1」, 「过期」). A repository without a report has no words on its row. The repositories that wait on the owner come first, the others keep the registry order. The list scrolls, and from nine repositories a search field takes the place of its heading. A press opens that repository: on 对话, 架构, 文档 and Pages the page stays open, on the other pages its Progress room opens. The list replaces the title bar repository switch. In the collapsed sidebar one button opens the sidebar again.
- **Footer.** One status line in words (「一切正常」 or the first problem) and the version, then the language and theme controls. A press on a problem opens the page that has the way out of it.
- **Title bar.** The page name and, for a repository page, the repository name. Page actions sit at the right end.
- **Pages.** The current Pages workspace moves into the conversation's right pane as the 「作品」 list when #4358 lands. Until then it stays.

## 5. Home: all repositories

Data: `BbsHomeV1` from `rh board context` through the Operator home read (B2). Fields that the BBS does not give yet are listed in §10.

From top to bottom:

1. **Header.** 「首页」, 「全部仓库」 and the time of the last read (「12 秒前更新」). One status sentence: 「3 件事等你，6 个 worker 在跑」. 「打开对话」 at the right.
2. **Numbers.** At most four: 等你, 在忙 (running workers), 今天合并, 卡住. A source that counts active seats, the orchestrator included, shows 在线席位 instead of 在忙. Each has one short line under it (the oldest wait 「最早一件 3 小时前」, how many repositories, the stuck item). While a repository has not reported its count, the line under 等你 says how many waits are known (「已知 2 件」) and names no oldest one. A press opens the matching list. Rendered with `StatTile` (`desktop/app/components/StatTile.tsx`): dev-ui `StatCards` always draws a trend line, and Home has no trend data.
3. **等你.** The owner's queue, oldest first, one action per row (dev-ui `ApprovalQueue` style). The BBS orders the waits of all repositories by the creation time in their source record (the GitHub comment, the head commit of a parked pull request, or the question). Each row ends with its age (「3 小时前」). A row from a stale or unobserved repository has no age:
   - 问题卡: the question and its choices in place. A choice sends the answer. The row says 「已答「<choice>」」 only after the service accepts it; a refused answer leaves the question open.
   - 授权: the item, its state and the words to type, for example 「在总控窗口里说「合并 #4349」」. The one action is 「打开总控窗口」. There is no approve button (R7).
   - 审阅: the plan and how it differs from the last version. The action opens the plan card.
4. **下次巡查.** The time, the interval and what the next check will do (「会派 #4351，收 #4350 的结果」). When the registry hides a repository from the page, the aggregate time is hidden too, because it can belong to the hidden repository.
5. **最近合并.** PR number, title, time. Four rows.
6. **仓库.** One card per repository: name (with the registry id when two roots share a name), state badge, what it does now in one line, one small tile per active worker (letter and family color, a green ring while it runs) and the parent progress (「parent #4348 · 3/8」). Idle repositories say what happened last (「上一批 11:02 合并完」).

Empty and failure states keep the B2 behavior: a stale read says 「过期」 and its time, an unobserved one 「还没观察到」; a refused read names the service that does not answer and the command that starts it, one time for the page. Registered repositories without an observation are one list of names under 「还没报上来」, not one mark on each row. When no repository has reported, the page says so with the count and shows the command that starts a report; it does not speak of access. A failed read never shows zero. A wait from a stale or unobserved repository carries the same mark.

## 6. Conversation: two panes (#4358)

**Logical PM transition.** The name of a project opens its PM main Thread directly, even if no worker or whiteboard is present. The adjacent arrow only expands or collapses the worker list. The whiteboard and the selected project's PM page share the same active logical controller, so unsent context and pending admission stay intact. This route uses scoped read-only PM data until the owner sends a message; it does not open a native worker Session or the old conversation grant. The existing live worker view is temporarily accessible while durable worker Thread identity, history and confirmed process reclamation (#4776/#4777) remain pending; this is not completed side-pane/archive acceptance. Remove the old Conversation sidebar item only after those seams are accepted.

Data: host session logs through per-host adapters (PRD «Rendering»). The input sends to the orchestrator mailbox. This section is the design target for D1. The static views in this change do not build the data path.

- **Left pane: the orchestrator.** Header: repository, 「总控」, its state, 「打开总控窗口」. Messages:
  - The owner's message, right side, with 「总控已读」 under it after the orchestrator reads it.
  - Orchestrator text.
  - Tool calls folded into one line (「3 次工具调用」) with the commands in the summary form of D2. A press opens them.
  - A page card (ArtifactCard), a question card (DecisionPrompt), an authorization card (PermissionGate, points to the pane).
  - A worker report is an entry of its own and quotes its thread (「#4352 收发信和叫醒」). A press on the quote opens that thread in the right pane.
    - The entry comes from the mailbox record, at the time of the letter. A host log does not name the letter, and the text of a message is never the source of a quote.
    - The title shows when the board of a live seat names it. Without it, the quote has the number alone.
    - When the thread is not in the read (its seat is closed, or its session is not known), the quote is text without a press.
    - The words of the report stay in the mailbox.
- **Hover toolbar on a message.** Quote reply and copy. Copy shows 「已复制」 for about 1.8 s. It also shows while the keyboard focus is in it. Time and pin wait for data (§10).
- **Quote reply.** A bar over the input: 「回复 <who>：<first 40 characters>…」 and a close button. The orchestrator gets the first 200 characters as a quoted first line.
- **Input.** Placeholder 「发给总控」. Under it, one line: 「要它合并或动权限，到总控窗口里说」.
- **Right pane, list mode.** 「线程」 and the count, a search field (from six threads), 「作品」 (the three newest pages and 「全部作品」), then threads grouped 等你, 在跑, 空闲, 还没报状态. A thread row: worker tile, issue and title, age of the state, the plan step in progress or the last tool, and the PR state if there is a PR. When the questions cannot be read, the list says so.
- **Right pane, thread mode.** Back arrow, worker tile, title, family, state, age and the PR state. The open question of the thread with its choices; an answered one stays until the thread closes. 「最近在做：」, the plan as a checklist (✓ done, ● now, ○ later), then the worker's messages, folded tool calls and inline diffs. An input 「发给这个 worker」 waits for a route (§10).

## 7. Progress: the pixel office

The office shows the same facts as Home as a place. It never shows a fact that is not also in words somewhere (R8).

### 7.1 Building (all repositories)

- One building is this machine. One floor is one repository. One room is one parent. A floor with ad hoc issues has a 「零散 issue」 room. A repository with nothing running has a dark floor with a sleeping carrot. A floor without a repository is dark and empty.
- A floor has one full room, or two rooms with a wall between them. The page names the rooms and repositories without a place under the picture. No running work is hidden.
- A repository that is not read yet, or that cannot be read, has a dark floor without the carrot and says so (「还在看…」, 「读不到」). The counts in the header are then 「在忙 6+」, never a total.
- A lit room has a worker at work. A red lamp means something waits on the owner. When no read says which room it is, the lamp is outside on the brick of the floor. A 「?」 sign stands at a desk that asks, and the bug at a desk that is stuck. The lobby has the mailbox, the postman and the time of the next check.
- The right column lists 「等你」 with one row per item, in the same words as Home.
- The header shows 「等你 3」, 「在忙 6」, 「卡住 1」 and the time of the oldest read.
- Each room shows its name; the first room of a floor also shows the repository. A long name is cut to its room. A press on any floor or room opens it.

### 7.2 Room (one parent)

- Room scene 576×360 px, drawn at integer scale. Characters are about 26×30 px.
- **Desks.** One desk per seat, each with a visible name tag («Codex #4350»). The picture has eight desks. With more seats, those that wait or are stuck come first, and the page names the rest under the picture. The desk shows the state:
  - a turn runs: the desk lamp is lit;
  - waits on the owner: a 「?」 sign, an orange tag and a lit lamp;
  - stuck: the bug sprite, a red tag and no light;
  - woken by a letter: the lamp is lit and the inspector says so;
  - no turn runs: the lamp is off.
- **Orchestrator.** Its own desk, the look of its own agent family and the tag 「Claude · 总控」. A Claude orchestrator wears a headset. The count at the mailbox is the number of letters that nobody has opened.
- **Gatekeeper.** Stands at the whiteboard with the tag 「agy · 守门人」 only while its review runs.
- **Red phone.** It rings only for the owner's own words: a merge when the orchestrator may not merge by itself, or a wait that no card can answer. Its inspector says what to say and opens the orchestrator window. When the window does not open, it says why.
- **Acceptance bench and batch.** The donkey carries the accepted batch («这一批已验收 2 个»).
- **Door.** While something waits, the lamp over the door is red and the boss (the owner) stands there. The inspector lists the waits.
- **Boss commands.** 「大棒」, 「萝卜」, 「排雷」, 「收放」 send an ordinary message to the orchestrator through the mailbox.
- **Inspector.** A press on any desk or object opens a side panel: title, what it does now, the plan checklist (for a worker, read when the owner presses the desk), facts as label and value rows, and one action (「打开对话」 or 「打开总控窗口」). A question shows its choices in place.

### 7.3 Cast

Characters are original drawings. They do not copy any vendor logo or mascot.

| Family | Look |
| --- | --- |
| Claude | A brown potato with spud spots, big eyes with a highlight, pink blush, stubby hands. The orchestrator wears a headset |
| Codex | A robot with a screen head that shows `>_` |
| Pi | Stacked colour blocks: salmon head, blue and yellow body |
| Antigravity (agy) | A cream tabby cat with big eyes and pink blush, seated at a desk; standing with the stamp as gatekeeper |
| Owner | The carrot-head boss in a suit |
| Postman | `buddy-reading` |

Each worker also has a letter tile in its family colour for lists (C, Cx, Pi, ag).

### 7.4 Motion

Only the signs that call the owner move: the red lamps, the 「?」 sign and the ringing phone blink on one 600 ms clock. Reduced motion keeps them on and still.

## 8. Cards

Cards come from rh data; the agent gives data only (PRD «Cards»). The card data format is `src/core/board/cards`.

| Component | Where | What the owner sees |
| --- | --- | --- |
| `DecisionPrompt` | Home 等你, conversation, room inspector | The question and its choices. An answer pauses nothing else. For I1, I2, wider scope, release or deployment the service refuses a card answer and the card points to the orchestrator pane |
| `PermissionGate` | Home 等你, conversation | The item and its state. One action opens the orchestrator pane. No approve button |
| `PlanReview` | Home 等你, conversation | Only the difference from the last version: 加, 挪, 放. The gatekeeper receipt state |
| `InlineTextDiff` | Conversation, worker thread | The changed lines only. The full diff opens on the PR |
| `ArtifactCard` | Conversation, 作品 list | Title, version, 「打开」, 「经 PR 发布」 |
| `StatTile` (own) | Home numbers | Four numbers at most |
| `ApprovalQueue` pattern | Home 等你 | Oldest first, one action per row |
| `ParallelAgents` pattern | Home repository card, thread list | One row per worker: state and 「最近在做」 |
| `Thinking`, `ToolCall`, `StatusPill` | Conversation | Thinking and tool calls folded by default |

## 9. Environment

Data: the setup snapshot (`SetupSnapshotV2`), runtime detection, seats and the Bot access snapshot. The page is one column of sections with the environment chat drawer at the right.

1. **Header.** 「本机 agent 工作环境」, the time of the last check, and the drawer toggle (「环境对话」 / 「收起对话」). One sentence: 「3 项要修，1 项已经交给 agent」. A warning is a reminder: it does not count as 「要修」, and it has its own card, 「提醒」. The page has no 「重新检查」: the title bar's 「刷新」 reads again, and a first check that still runs fills the page when it ends.
2. **要修的.** One row per problem: what is wrong, in plain words. The technical title and the detail of the check are in 「详情」. The one action is 「让 agent 修」. It opens the drawer with the message filled in. A check that no agent can take shows its command to copy. A row whose recheck passed shows 「复查通过」 and leaves the count.
3. **运行时.** One card per host CLI (Claude CLI, Codex CLI, Pi, Antigravity): state badge, version and hooks on separate lines, the review choice and the 「启用」 switch. An installed CLI that nobody set up shows 「没有接入」, not 「没装」. Sign-in, wake and mail per runtime have no source yet (§10); the Tools page observes configured MCP metadata, not live connectivity.
4. **席位与模型.** Orchestrator, workers, gatekeeper, each in one line. 「修改」 opens the seat settings.
5. **Hooks and notifications.** One row each with a status dot; the separate Tools page has a neutral navigation link and no duplicate repair list. A row opens its own settings area with a way back. The repository settings open the same way from the row after this card.
6. **可回收.** One line: the size, what it is, and a command to copy. A clean needs the selected ids and their digest (`rh worktrees clean --ids … --expected-digest …`), so the page offers `rh worktrees list` until the model carries that complete command.

### Environment chat drawer

- A right-side drawer, sticky, with its own scrolling message list and the input fixed at the bottom.
- Title 「环境对话」 and 「只整理本机配置，不写代码」.
- The chat runs a restricted `claude` subprocess with zero built-in tools and only the rh configuration tools (PRD «OAR replacement»).
- A prefilled message shows 「帮你填好了，看一眼再发」. Nothing is sent until the owner presses 「发送」. A draft that the owner edited stays when they ask about another problem.
- A reply shows folded tool calls (tool name and the `~` path it changed), the reply, and the recheck badge (「复查通过」 or 「还没修好」).

## 10. Data interfaces for the static views

The static views in this change render from small view models. Each live source maps into one model later. The views never read the network.

| View model | File | Live source | Fields the live source does not give yet |
| --- | --- | --- | --- |
| `HomeView` | `desktop/app/features/home/home-view.ts` | `BbsHomeV1` (B2) for the waits, the seats, the repository states and the next check. Dev Activity for 今天合并, 最近合并, the pull request titles and the 「doing」 line. The question cards of the Operator for the choices. `home-live.ts` joins them | Worker tiles, running-worker count (the BBS counts active seats), stuck count, child progress of a parent, plan reviews |
| `OfficeView` | `desktop/app/features/board/office-view.ts`, live mapping in `office-live.ts` | Parents, seats, the parent board, question cards and `BbsHomeV1`. The conversation read gives the plan of one desk after a press on it | The time of a wake, the lines of the mailbox, plan reviews that wait on the owner, batch capacity |
| `EnvironmentView` | `desktop/app/features/environment/environment-view.ts` | `SetupSnapshotV2`, runtime detection, seats, Bot access | Per host: sign-in state, wake method and latency (from the A0 host matrix), how it reads mail. The size of the reclaimable worktrees |
| Tools | `desktop/app/features/tools/ToolsPage.tsx` | Existing `SetupSnapshotV2`: managed skill matrix, standard global other skills, Claude plugin IDs/versions and Codex/Pi/Antigravity configured MCP IDs/optional DNS hostnames; selected project’s [Claude shared plugin declarations](https://code.claude.com/docs/en/plugins/install#choose-an-install-scope) (`enabledPlugins` in `.claude/settings.json`: configured boolean, not installed or active); stable standard Claude, shared Agent Skills (Codex/Pi/AGY), and Pi-specific direct skill folder IDs; Claude/Codex/Pi/Antigravity CLI project MCP configured IDs/optional DNS hostnames (Pi 1.9.0 packaged `docs/configuration.md`, `docs/skills.md`, `docs/mcp.md` and `dist/extensions/mcp/config.js` define its project roots and override-only rows, with no inferred user-level base or host; [Antigravity CLI workspace configuration](https://antigravity.google/docs/cli/gcli-migration/) and [workspace skills](https://antigravity.google/docs/skills/) are declarations, not ACP behavior evidence) (detected source identity drift remains unknown; Codex [project file](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/config/src/loader/README.md) and [skill root](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/core/tests/suite/skills.rs) are declarations, not trust/enablement evidence) | Effective project scope, connected/account status, native validation, source/version for other providers, plugin child relationships; no claims until observed |
| Thread list | `desktop/app/features/conversation/thread-list.ts` | The conversation read (host session logs), the board seat in the terminal of the thread for the state and the PR, the parent boards for the titles, the question cards, the pages, Dev Activity for the CI state. `thread-facts.ts` reads them. The mailbox record gives the thread that a worker report quotes; the conversation read carries it | Message times, a pin, 「总控已读」, the words of a worker report, a route for a message to a worker |

`homeViewFromBbs` maps what the BBS gives today and leaves the rest empty. An empty field is not drawn. It is never filled with a guess. A total is known only when every repository on the page is fresh and measured its own count; otherwise the total is unknown and the status sentence says so. A repository is idle only when its waits and its work are both measured as zero; unmeasured counts show 「还没报上来」.

The Progress office page draws the building from data. Each of the six floors is one repository: those with work first, then those that are not read, then the sleeping ones. A room comes from the live seats, so a failed parent list or a parent that the list does not name hides no worker. `build-office-art.py` cuts the lit floor, the dark floor, the sleeping carrot, the wall and the four desk workers from `building.png`. `pixel-paint.ts` gives the rectangles of a scene, with each edge on a device pixel. The room shows only what the reads give: a desk per seat of the parent, the orchestrator only when its seat is live, and the phone, mailbox, bench, batch and door only when the board or the BBS names something for them. `#board/office/<repository>/loose` is the room for the work that names no parent.

A seat works only when hc says `working` or the mailbox holds its execution slot. An unknown slot or a missing word proves no work. The desk plan needs the conversation grant, so only a press on the desk reads it. It shows only the plan of the worker thread in the terminal of that desk. A boss button puts its command, with the parent number, into the repository's conversation draft and opens the conversation; the owner confirms the orchestrator and presses Send, so the command reaches the orchestrator as an ordinary mailbox message. A wait count shows as a total only when the BBS read succeeded and every repository on the page is fresh and measured. Otherwise the known waits show as 「2+」, and a known zero does not show.

## 11. Visual system

- **Color, type, radii, spacing.** `desktop/DESIGN.md` §1–§3 (Paper and Ink). Carrot (`rh-accent`) marks only what waits on the owner. Family colors mark identity, never state.
- **Worker tiles.** Until the design system adds family tokens, the tiles take the status tints: Claude `warning-tint`, Codex `info-tint`, Pi `danger-tint`, agy `secondary`. They mark identity only.
- **Motion.** `desktop/DESIGN.md` §5. Numbers do not animate.

### Anti-patterns

- A label or legend that explains the screen (R1).
- Implementation words in the UI (R2).
- An approve, merge or deploy button anywhere (R7).
- A process log where a result is enough (R3).
- Zero or an empty list when a read failed.
- A blurred or scaled pixel sprite (R6).
- A vendor logo or mascot as a worker.

## 12. Differences between the canvas and the code

| # | Canvas | Code today | Plan |
| --- | --- | --- | --- |
| V3 | Home repository card shows worker tiles and a doing line | `BbsHomeV1` has counts only | Extend the BBS projection; until then the card shows counts |
| V4 | Mailbox inspector lists the last letters | The BBS gives only the count of unopened letters | Extend the BBS projection; until then the mailbox shows the count |
| V7 | The donkey says how many more PRs the batch can carry | No source has a batch capacity | Not drawn |
| V8 | A new plan that waits for the owner's review is in the queue | No wait category names a plan review | Not drawn |
| V9 | Letters fly between the orchestrator, the postman and the desks | No read gives the moment of a letter or a wake | Not drawn |
| V5 | Environment runtime card shows wake method and latency | Setup snapshot has no wake data | Take from the A0 host matrix (#4350) |
| V6 | Advisor dialog and boss confirm on the old office boards | Advisor is removed in #4357 | Boss commands become ordinary mailbox messages |

## 13. Acceptance scenarios

Scenario id format: `UX-console-v3-<page>-<P|N|F><n>`. P is positive, N is a non-goal, F is an authority failure.

- **UX-console-v3-HOME-P1.** Given a BBS read with two waits, when Home opens, then the waits show oldest first and each row has exactly one action.
- **UX-console-v3-HOME-P2.** Given an open ordinary question, when the owner presses a choice, then the row says 「已答「<choice>」」 and no other row changes.
- **UX-console-v3-HOME-N1.** Given an authorization wait, then the row has 「打开总控窗口」 and no approve or merge button.
- **UX-console-v3-HOME-F1.** Given a failed or stale BBS read, then Home says 「过期」 or why the read failed and shows no zero counts.
- **UX-console-v3-OFFICE-P1.** Given three repositories with one active parent each, when Progress opens, then the building has three lit rooms on three floors and one red lamp per waiting room.
- **UX-console-v3-OFFICE-P2.** Given a worker that waits on a question, when the owner presses its desk, then the inspector shows the question with its choices, and the plan checklist when the worker thread has one.
- **UX-console-v3-OFFICE-P3.** Given a repository with three active parents, when Progress opens, then two rooms show on its floor and the third one is named under the picture.
- **UX-console-v3-OFFICE-F1.** Given a repository that cannot be read, then its floor says 「读不到」, no carrot sleeps there and the counts show as 「N+」.
- **UX-console-v3-OFFICE-N2.** Given a repository where the orchestrator may merge, then an accepted PR does not ring the phone.
- **UX-console-v3-OFFICE-N1.** The office shows no fact that the inspector or Home does not also say in words.
- **UX-console-v3-ENV-P1.** Given a setup problem, when the owner presses 「让 agent 修」, then the drawer opens with the message filled in and nothing is sent.
- **UX-console-v3-ENV-N1.** The environment chat has no tool that writes a code repository.
- **UX-console-v3-CHAT-P1.** Given a worker report that quotes thread #N, when the owner presses the quote, then the right pane opens thread #N with 「最近在做」 and the plan at the top.
- **UX-console-v3-CHAT-N1.** The conversation input never counts as the owner's own words for merge, I1, I2, wider scope, release or deployment.
- **UX-console-v3-ALL-N1.** No screen shows the words in R2.

## 14. Open items

1. The family colour tokens for Pi and agy (§11).
2. Whether the BBS projection or the Operator read adds the per-repository "doing" line and worker tiles (V3).
