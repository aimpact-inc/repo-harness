# Repo Harness Desktop — Paper & Ink Design Specification

This specification governs the native NSH (`longbridge/nsh` v0.12.0) Operator Desktop shell in `desktop/` of this repository. Two authorities split the work. The repo-harness design system (`docs/design/operator-console/design-system/tokens.json` at the repository root) owns the palette, type roles and radii; the desktop takes its colors from that palette, except the neutral dark surfaces, and chooses the step for each role (§ 1). The app's shadcn/ui kit in `app/ui/` owns the components: its spec is `app/ui/README.md`. Every semantic color token is anchored in `nsh.json` (`"theme.cssVars"`) under shadcn/ui's token names; presentation code (`app/shell/`, `app/features/`, `app/desktop/`, `app/components/`) never uses raw hex/rgb literals or Unicode characters as icons, and `bun run check:ui` holds the screen rules.

## 1. Color Roles (`Paper & Ink`)

| Role | Light (`paper`) | Dark (`charcoal`) | Usage |
|---|---|---|---|
| `background` | `#FBF7EF` | `#191919` | App window canvas, main workspace field |
| `sidebar` | `#F4EEE1` | `#202122` | Left navigation rail |
| `card` / `control` | `#FFFFFF` / `#FFFFFF` | `#2A2B2C` / `#202122` | Raised workspace cards; inputs and selectors |
| `recessed` | `#F4EEE1` | `#202122` | Code blocks, table headers, subtle pills |
| `secondary` / `accent` | `#E3E8EE` / `#D3D9E0` | `#3A3B3C` / `#414243` | Quiet buttons; hover washes and selected rows |
| `fill` / `fill-hover` | `#D3D9E0` / `#E3E8EE` | `#3A3B3C` / `#414243` | Interactive quiet fills and hover surfaces |
| `foreground` / `strong` | `#1B2D40` / `#14202E` | `#EFEFEF` / `#FFFFFF` | Primary body copy and headings |
| `muted-foreground` | `#3B5470` | `#B4B4B4` | Secondary metadata, timestamps, captions |
| `placeholder` / `inactive` | `#51647B` / `#9DACBC` | `#9C9C9C` / `#6A6B6C` | Input placeholders, disabled states |
| `primary` / `primary-hover` | `#A54B15` / `#86390F` | `#F08A3C` / `#E8742C` | Primary button: carrot-700 with white text in light (5.8:1), carrot-400 with charcoal text in dark (7.0:1) |
| `rh-accent` / `rh-accent-tint` | `#E8742C` / `#FDF0E4` | `#F08A3C` / `#F08A3C26` | Brand carrot highlight and warm badges |
| `memo` / `memo-fold` | `#FFF0A0` / `#E5CB58` | `#EBD673` / `#B99F38` | Memo paper of the whiteboard pins and its folded corner; the text on it is `memo-foreground` in both appearances |
| `border` / `hairline` / `input` | `#9DACBC` / `#D3D9E0` / `#74879B` | `#505152` / `#3D3E3F` / `#6A6B6C` | Structural 1px rules and control outlines |
| `success` / `success-tint` | `#1F8A5B` / `#E4F2EA` | `#4CC38A` / `#1F8A5B33` | Healthy checks, passing runs, ready states |
| `info` / `info-tint` | `#2D5BB8` / `#E8EFFB` | `#6FA8E6` / `#2D5BB833` | Agent activity (`Codex`), informational notices |
| `warning` / `warning-tint` | `#D9870A` / `#FBF0DC` | `#E0B25C` / `#D9870A33` | Attention alerts, user-gated holds |
| `destructive` / `danger-tint` | `#DC2626` / `#FBE7E7` | `#F87171` / `#DC262633` | Errors, failed gates, red confirmations |
| `agent-codex` / `agent-claude` | `#2D5BB8` / `#C2592C` | `#6FA8E6` / `#E08A5F` | Multi-seat family badges (`Codex` vs `Claude`) |
| `terminal` / `terminal-foreground` | `#111B27` / `#D8E0EA` | `#111111` / `#EFEFEF` | Command snippets and log viewports |

The desktop pairs the design system's steps for separation: a card, its border, a selected row and the page stay distinct in both appearances. `app/ui/README.md` § Paper & Ink deviations lists where a role takes another step than `tokens.json` gives it.

## 2. Typography Scale (`app/theme/fonts.ts`)

Bundled `.woff2` fonts are imported upfront before `mount()`:
- **Display (`--font-display`)**: `Space Grotesk` (weights `500`, `600`, `700`) — page titles, section headers, KPI counters, brand wordmark.
- **UI Sans (`--font-sans`)**: `IBM Plex Sans` (weights `400`, `500`, `600`) — body prose, form controls, table cells, navigation items.
- **Mono (`--font-mono`)**: `JetBrains Mono` (weights `400`, `500`) — repository/worktree IDs, CLI commands, SHA hashes, code/diff blocks, JSON payloads.

Sizes are the design system's `type.groups` (`app/theme/tokens.ts` `TYPE`):

| Role | Family | Size | Weight | Use |
|---|---|---|---|---|
| `display` | display | `28` | `600`, `-0.02em` | Home greeting, one per page |
| `title` | display | `18` | `600`, `-0.01em` | Drawer, dialog, panel and empty-state titles |
| page title | display | `20` | `600` | Page heading under the breadcrumb, always `PageHeader` |
| `heading` | display | `15` | `600` | Card names, group titles, buttons |
| `body` (`text-body`) | sans | `14` | `400` | The messages of a conversation |
| `small` (`text-sm`) | sans | `13` | `400` / `500` | Row titles, controls, table cells, nav items, segmented tabs, row detail |
| `caption` | sans | `12` | `400` | Metadata, times, group names (sentence case) |
| `code` | mono | `12.5` | `400` | Commands, branches, SHAs, paths |
| `eyebrow` | mono | `11` | `500`, `+0.12em`, uppercase | English or protocol words only, brand text color |
| `badge` | mono | `11.5` | `500`, `+0.02em` | Status and event tags |

`nsh.json` (`tailwind.fontSize`) sets `text-sm` and `text-body`, so the kit and every screen take them from one place.

The user changes the text size with `mod+plus`, `mod+minus` and `mod+0`, or in the `View` menu: `80`, `90`, `100`, `110` or `125` percent (`app/theme/zoom.ts`). It scales the text and the terminals, not the spacing and the icons, and the device keeps the choice. At `100` percent the text follows the text size of the system. The footer wraps when the quota has no room beside the two buttons.

## 3. Spacing, Layout & Density

- Base spacing step: `4pt` (Tailwind scale `p-1` = 4pt, `p-2` = 8pt, `p-3` = 12pt, `p-4` = 16pt, `p-6` = 24pt).
- Window minimum size: `920 x 620` pt; default size: `1440 x 900` pt with macOS hidden title bar (`TitleBar` 44pt height clearing traffic lights).
- Left Navigation Rail: the kit's `Sidebar` under the title bar, `256pt` expanded / `64pt` collapsed (Whiteboard and Architecture start collapsed; each scope's choice is kept on the device). From the top: the carrot mark and the `repo-harness` wordmark (Space Grotesk 700); seven pages without groups (`Home`, `Whiteboard`, `Progress`, `Architecture`, `Docs`, `Environment`, `Tools`) as 32pt `SidebarMenuButton` rows with 16pt Lucide icons and a `Tooltip` while collapsed; the chat list; and a one-row footer: language and theme as icon buttons, then the quota. The number of open owner waits is a `SidebarMenuBadge` on `Home`, and each project row has its own. `+` after the number says that a repository did not report.
- Repository switch (`app/shell/OperatorHeader.tsx`, `RepositoryList.tsx`): the console's one repository switch is the repository name in the title bar. It opens a `Popover` with the list. Each row has the name and its state in words (`2 waiting`, `1 running`, `Idle`); a repository without a report has no words. The ones that wait on the owner come first. The list scrolls on its own, and from nine repositories on a search field takes the place of its heading. `+` opens the new project dialog. In Bot and Code it asks for the name and parent folder, uses the existing local creation service, and opens the new project’s PM only after its registry entry is observed. Stack commands are optional reference, not a required step. A press on an existing repository opens the page that shows, or `Progress` from a page without a repository.
- Project list (`app/shell/ChatList.tsx`): one row for each registered repository, in the registry order. A press opens the PM of that project, so the sidebar has no second entry for a conversation. A row shows its state in words when the project waits, is stuck or runs. `#pm` and `#pages` mark the row of their project. The collapsed rail shows each project as up to three letters (`RH`, `RHP`) with its name in a `Tooltip`; the letters take the ink of a project that waits or is stuck. Without a repository the list has one row, `Select repository`.
- Code sidebar (`CodeRail` in `app/shell/ChatList.tsx`): two equal halves with a `hairline` rule between them, and each scrolls on its own. The top half lists every registered repository with its state in words, in the registry order; the shown one is selected, and a press shows its terminals. The bottom half, `Current tasks`, has the number of live chats of the shown repository and one row for each: the agent tile, the issue and the state in words. Two seats on one issue also show their terminal. Idle chats fold into one group with their number, closed at first.
- Footer quota (`app/shell/QuotaMeter.tsx`): the percentage left of this week for Claude Code, Codex and Antigravity, each after its one-color mark (`app/components/AgentMark.tsx`). Tight is `warning-text` and exhausted is `danger-text`, and the tooltip says the state in words. `–` means no reading. A press opens the quota area of `Environment`. The sidebar has no status line and no version: `Home` and `Environment` name a problem and its repair.
- PM page (`#pm`, `app/features/conversation/ProjectPmPage.tsx`). The conversation with the PM is the page, at most `768pt` wide. The threads stand in a side panel at the right, `340pt` by default, in the groups `Waiting for you`, `Running`, `Idle` and `State not reported`; the panel shows by itself while the project has a thread, and `panel-right` in the title row folds and opens it. A press on a thread opens it in the same panel, and the PM stays in place with its draft. An open thread has one action, `Open in Code`, and a menu for the terminal view and the agent's own window. The line between them has the same handle as on the whiteboard: a drag gives the panel `300` to `720pt`, the conversation keeps at least `400pt`, and this computer keeps the width. Under `760pt` the panel lies over the conversation and starts closed, and the button shows the number of threads.
- A project PM address opens no worker transcript grant. A press on a current worker or Code opens the corresponding native observation lease. Switching that selected worker between Bot and Code keeps one reader, binding and process. Leaving both views, switching repositories or deregistration closes the lease without ending a worker. A replacement process is never silently adopted by the previous selection. Herdr Core/CLI is the single process authority; Bot, Threads, Code and Progress only project or invoke its real observed targets, never create their own process state.
- The pages listed in the PM side panel open the existing `#pages` route without obtaining a transcript grant. Existing `#pages/<name>` links remain valid.
- Title bar: one full-width row (`TitleBar`, `52pt`) above the rail and the page. The window is opened with `titleBar: { style: "hidden", height: 52 }`, so the system centers the traffic lights in it. The sidebar toggle (ghost icon button, `panel-left`) sits right after them on the same center line. Then comes the breadcrumb, aligned with the page's left edge while the rail is expanded: the repository switch and the page name. In Code the open terminals take the place of the breadcrumb, because its sidebar lists the repositories and marks the shown one. `+` (`app/shell/NewTerminal.tsx`) stands after the tabs and stays in view while they scroll. At the right are the pane arrangement (Code only), the `Bot` / `Code` switch and `Refresh`, an icon button with a tooltip.
- Radii: `3px` (`xs`, micro tags), `5px` (`sm`, buttons/inputs), `8px` (`md`, nav rows/banners), `12px` (`lg`, cards/dialogs), `18px` (`xl`, hero containers), `full` (status dots/pills).

## 4. Components (`app/ui/`)

Every control is a component of the app's shadcn/ui kit (`app/ui/README.md`): shadcn/ui's names, props, variants and class recipes (new-york v4) on `nsh/base`, with shared components and [Kubai Icons](https://icons.kubai.design/) (line) from [NSH Design](https://github.com/aimpact-inc/nsh-design). The `app/ui` entry configures Paper & Ink status colors, selection fills and the Windows field font. The shared card uses `rounded-lg`.

- `Icon` takes a Lucide name and draws the Kubai line icon for it, tinted like the text beside it. An icon in a button, tab, toggle, menu row or sidebar row plays its motion while that control is hovered. The carrot mark is a brand image (`app/components/BrandMark`), not an icon.
- Status never rests on color alone: an icon or dot sits beside its words.
- Lists inside a card are rows separated by `hairline` rules, not nested bordered sub-cards.
- Every screen reaches NSH Design through `app/ui`. A look the kit lacks becomes a kit variant first. `scripts/check-ui.mjs` strict-scans every string and template literal (including string literal types) in every `.ts`/`.tsx` source file under `app/` except the kit (`app/ui/`) and `*.d.ts` (screens, `app/App.tsx`, `app/theme/`, shared modules, fixtures, `app/test-entries/` and `*.test.*` included) for arbitrary `-[…]` / `[prop:value]` class tokens (a non-class literal that matches one requires a standalone `// check-ui-allow-arbitrary: <reason>` comment on the line immediately above it, covering that one literal only), scans screens for hex literals and `rgb()` colors, and fails a screen that imports `app/legacy-ui` or reaches it through the app modules it imports (the walk stops at the kit). It also fails a screen that:
  - writes a `Text` without a text color. NSH text does not inherit one, so it draws black in both appearances;
  - builds its own segmented control. Use `Tabs` when the choice swaps a panel, and `SegmentedControl` for any other choice;
  - writes its own page title. Use `PageHeader` (`app/components/PageHeader.tsx`).

## 5. Motion & Reduced Motion Policy

- Transitions (rail collapse, hover tint, badge updates) use subtle opacity/transform curves (`<= 180ms`).
- All runtime animations read NSH's `reduceMotion()` signal: when enabled, motion durations collapse to `0ms` and transitions snap cleanly with no sliding/spring overshoot.
- The kit's `motion` tokens (`nsh-design/motion` via `app/ui`) carry every control's motion: `color` (`duration-100 ease-out` washes), `press` (`duration-150`, `active:scale-[0.98]`), `thumb` (`duration-200`), `popup` (`duration-150` fade and scale from `scale-95`). Each has its `motion-reduce:` form.

### Shell motion inventory (`app/shell/`)

| State change | Tool and tokens | Reduced motion |
|---|---|---|
| Rail row hover, press, selection | `SidebarMenuButton` `motion.color` on `bg-sidebar-accent`; selection is `accessibilityState.selected` | `motion-reduce:transition-none` |
| Rail collapse and expand (title bar toggle) | Instant width swap (`64` / `256` pt); the workspace takes the width back in the same layout pass | Identical |
| Collapsed rail row tooltip | `Tooltip` `motion.popup` fade and scale, placed to the right | `motion-reduce:transition-none` |
| Header and footer buttons | `Button` `motion.press` and `motion.color` | Scale clamps to `1`, no transition |
| Repository switch open and closed | `Popover` `motion.popup` fade and scale from its button | `motion-reduce:transition-none` |
| Repository and chat row hover, press and selection | `SidebarMenuButton` `motion.color` on `bg-sidebar-accent`; the shown repository and the open chat are `accessibilityState.selected` | `motion-reduce:transition-none` |
| Project heading open and close | `Collapsible` height reveal; the chevron turns | No reveal and no turn |
| Repository and chat states, waiting badge and footer quota | Instant re-render on the next read | Identical |
| Repository search | Instant filter of the rows | Identical |
| Refresh | `Button` `loading`: a `Spinner` replaces the icon while the reads run | The spinner stops turning |
| Language and theme switch | Instant re-render of the copy and tokens | Identical |

### Progress motion inventory (`app/features/board/`: `BoardPage`, `TaskDrawer`)

| State change | Tool and tokens | Reduced motion |
|---|---|---|
| Board stage tabs | `TabsList` (`default`): the `nsh/base` indicator slides to the chosen tab; labels `motion.color` | The indicator snaps; `motion-reduce:transition-none` |
| Parent, finding and in-flight row hover and press | `Item` `onPress`: `motion.color` wash (`hover:bg-accent/30`, `active:bg-accent/50`; dark `accent/50`, `accent`) | `motion-reduce:transition-none` |
| Show more in flight, shipped today disclosure | Instant re-render of the rows; the chevron swaps `chevron-right` / `chevron-down` | Identical |
| Reads in flight (parents, board) | `Spinner` (`animate-spin` on `loader-circle`) | The spinner stops turning |
| Task drawer open and close | `Sheet` on `ModalLayer`: the layer fades (`dialogAnimation()`) | No fade (`animation="none"`) |
| Prev / Next in the drawer | Instant swap of the drawer content | Identical |
| Copy (branch, SHA, command) | `Button` `motion.press`; the label swaps to `Copied` / `Copy failed` for 1.8 s | Scale clamps to `1`, no transition; the label swap stays |
| Seat meter | `Progress`: instant value change | Identical |

### Software Factory: live observation and recorded day replay

The Feature Tree owns the two user outcomes `software-factory-live` and
`software-factory-replay`. The owner-approved direction is Whiteboard P49:
[real-time observation #4992](https://github.com/aimpact-inc/repo-harness/pull/4992)
and [whole live campus and Home replay #4994](https://github.com/aimpact-inc/repo-harness/pull/4994).
The live Progress factory is a present-tense read of local BBS, admitted PM
and observed Worker/Herdr facts. Its Campus map fits all registered projects
without pagination; pan, zoom, reset and switch to a readable list or open a
project's live Line. No day reads, extra GitHub polling, guessed worker motion,
remote developers' private state, or write/approval controls belong to it.
A missing observation is visibly unknown, not a zero/idle state; keep other
known sources and their timestamps.

Home shows the recorded day of all projects as one picture, and plays it. Its
rules are under [Home](#home-the-day-of-the-factory). The day comes from one read
of the local service, `GET /api/v1/factory/day`, which uses only records on this
computer. It never reads GitHub, and it has no read for each project.

The replay with every step is a separate destination (`#board/replay`), not a
mode of the live factory. `#board/replay/<repository>/<milliseconds>` opens the
Line of one project at one moment. It has one card per PR, a shared date/cursor for
historical Line and Campus, and explicit local copy of the selected day's
summary in the menu of the page. Source IDs deduplicate events; merge is not release, a failed check
or same-commit rerun is not rework, and issue-only startup does not prove an
exact PR start. Unknown sources and stale results remain visible in text. Do
not replace actual status with motion, or introduce an additional state store.

Use the current app palette and pixel cast. Repository color is a redundant
visual cue, not the only label; needs-you is orange with words, failed checks
or returned review red with words, merged green with words. Do not display
private sessions, paths, raw internal IDs, percentage completion or fictional
busy characters. Keep text and actions usable with reduced motion, and use
pixel-snapped canvas scaling. The motion inventory below applies to recorded
replay, except the explicit map interaction. Live observation must not animate
historical milestones.

Historical verification: the [retired intake's measured results](https://github.com/aimpact-inc/repo-harness/blob/9f4de041d2fd6dbe87b77270a6c6f5d2ce71d28d/docs/prds/20270101-1420-software-factory.prd.md#measured-results)
and [visual design](https://github.com/aimpact-inc/repo-harness/blob/9f4de041d2fd6dbe87b77270a6c6f5d2ce71d28d/docs/prds/DESIGN-software-factory.md)
are retained in Git, not parallel current requirements. Historical Line's
90% GitHub commit/check/merge evidence and historical Campus's 90% complete
actual Worker-start evidence use the independent all-author merged-PR
population over complete days. The reported 85/86 Line sample is historical
and not a verified current integrated result; actual Campus worker-start
coverage and real-device/performance acceptance remain unverified. The live
map fixtures do not prove either historical metric.

### Recorded Line motion inventory (`app/features/board/`: `FactoryLine`)

One repository, one selected day, one card for each pull request. The place of
a card and every journey come only from a recorded event or the playback cursor.

- **One row of controls** (`DayStrip.tsx`) holds the day, play, the clock, the
  time line, back to now and the speed. Its words, marks and reel are those of
  Home: the strip starts just before the first record of the day, and a day
  plays in at most 26 seconds at speed 1.
- **The cast lives on the cards** (`LiveAgent.tsx`, `line-cast.ts`). The agent
  that a record names stands on its card and does what the records say: works,
  tests, reviews, is stuck or has nothing to do. Two hours without a record end
  the action. Without a name the part itself stands there, never an agent.
- **The pictures** are one pixel sheet for each agent
  (`assets/factory/live/*.png`, times in `theme/factory-live-art.ts`), beside
  the still tiles of `theme/factory-art.ts`. They show at 1 or 2 times their
  size, never at a size between.
- **Motion costs no read.** All agents change their picture on one beat of 50
  ms, rest between rounds, and stand still on a card outside the window, in a
  hidden window and with reduced motion.

| State change | Tool and tokens | Reduced motion |
|---|---|---|
| Campus / Line switch | `Tabs` (`default`): the indicator slides; labels `motion.color` | The indicator snaps |
| The agent on a card | Its frames play in place, with a rest between rounds. A new record changes the action at once | One still frame of the action |
| Work changes its station | A part rides the belt from station to station for 0.8 seconds at 1× | No part |
| The slowest station | The heading of the station with the oldest open card turns to `warning` and says for how long, from 30 minutes on | Identical |
| A card changes its stage or its row | One keyed layer: `transition-transform duration-500 ease-in-out` from place to place. No transition during a drag of the time, and no transition on the first place | `motion-reduce:transition-none`: the card cuts to its place |
| A card arrives or leaves | Instant. Its place is its stage | Identical |
| A check fails or a review returns the work | Instant: the border and the reason turn to `destructive`, and the bug stands on the card | Identical |
| Follow one card | The other cards go to `opacity-30`, `transition-opacity duration-200` | `motion-reduce:transition-none` |
| Card hover, press and focus | `hover:bg-accent/30`, `active:bg-accent/50` with `motion.color`; `focus-visible:ring-2` | `motion-reduce:transition-none` |
| Play and pause | `Button` `motion.press`; the icon and the word change together | Scale clamps to `1` |
| Campus | Drag to pan. Zoom and fit snap to device pixels. Full screen keeps the same clock. | Identical |
| A handoff or merge | A crate follows the track or a rocket leaves the pad. Smoke and working characters move with the playback cursor only. | Show the destination, a still worker and a still rocket |
| The time moves | The slider thumb, the clock and the belt follow the time (20 steps a second). No easing: the value changes all the time | The belt rests. The thumb and the clock still move, because they are the time |
| A card enters Merged | A pixel rocket fires and lifts off in the card for 2 seconds at 1×. Pause and seek use the same clock as the belt. | The rocket stays on the pad |
| The user drags the time | The thumb follows the pointer 1:1, and the cards cut to their places | Identical |
| First read of a day, and a new read | `Spinner` until the first read ends. A later read replaces the day without motion | The spinner stops turning |
| The log | Instant re-render of the rows | Identical |

### The thread line (`app/ui/thread-line.tsx`)

Every conversation uses one line to say what belongs to what: the PM chat on its page and beside the whiteboard, the
conversation threads and the environment chat.

- `ThreadItem`: the line leaves the mark of an item, runs down beside it and turns with a round corner into each result.
  A result is a thing to recognise: an icon, a title, a number. It is never a raw address.
- `QuotedAbove`: a short line leaves a quoted row and turns down into the message or the input under it.
- The PM shows as the carrot boss of the factory (`PixelArt` `boss`, `crop`): head, collar and red tie in a `32pt` tile of
  `rh-accent-tint`, each cell `1pt`, never scaled down. The line starts under the tile. An agent shows as its own character (`WorkerTile`, from the same pictures): whole
  in a `36pt` tile, or its face at `24pt` without a frame where a row is one line. A green ring says that it runs. An agent without a
  picture gets none of the others. The
  environment chat is not the PM and keeps the `bot` icon.
- The line is `1pt` in `border`, light and dark. It carries no state and no color. Without something at its end there is no line.
- No colored bar stands at the left of a block, in a conversation or on any other page. A quote, a result or a note shows
  what it is by its place on the line, its icon or its words.

### First PM conversation (`app/features/direction/PmOnboarding.tsx`)

The page that starts the first conversation with a PM owns the screen. The page under it waits, so a person never sees two starts. A project that has its own PM keeps its page and never shows this one. It asks one question at a time, in one centred column under the carrot PM: which project, who is its PM, then who writes and who checks. Each question has its usual answer chosen and one primary button. All other ways are quiet, and `Later` stands in the corner.

- A project that is open, or the only one, is the answer to the first question, so the page does not ask it. `Choose another project` stays under the button, and a press on a project in the sidebar counts as the same answer.
- Projects are `ChoiceCard`s in three columns: a tile with the initial, the name, and the state in words when it says something. The open project is first, then the last active ones. Nine show; `All projects` shows the others with a search. Without a project, the two ways to get one are the page.
- An agent is its pixel picture and its name. The model is one `Select` under the chosen agent, and only when there is a choice.
- The team is rows: the work in plain words, the agent's picture, a `Select`. One writer for all tiers is one row until the person asks for one for each kind of work. A saved team stays; only an empty tier, or a reviewer on a runtime that is off, gets a suggestion, and the rows show it before the one press that saves it. Priorities and effort stay in `Environment`.
- A result that is not confirmed keeps its answer and offers only `Try again`.

| State change | Tool and tokens | Reduced motion |
|---|---|---|
| The next question | Instant swap of the title and the answers | Identical |
| Card hover, press and selection | `ChoiceCard` `transition-colors duration-100 ease-out`; the chosen one has the `primary` outline | `motion-reduce:transition-none` |
| Looking for the agents | `Skeleton` cards in the place of the agents | No pulse |
| Save | `Button` `loading` | The spinner stops turning |

### Conversation motion inventory (`app/features/conversation/`: `ProjectPmPage`, `ProjectThreadsPane`, `ThreadsPane`, `ConversationThread`)

The project PM conversation (`#pm`) stays in the middle with its own input. The selected worker transcript appears in the right-hand panel. Code has its own explicit observation lease.

The right pane shows either the list or one open thread. The list has the newest pages with `All pages`, then the worker threads in the groups `Waiting for you`, `Running` and `Idle`; a search field shows from six threads on. A row has the worker's name, what it does now, its pull request and the age of its last message. The state, the pull request and the age come from the seat in the terminal of that thread, so two workers on one issue stay apart. An open thread has a back button, its state, the open questions of its issue with their choices, and the messages. The pointer or the keyboard on a message shows its toolbar: `Quote` and copy. A quote is appended to the PM draft until it is sent or removed. A worker report is one row that quotes the thread of the report, and its line turns down into the answer (`QuotedAbove`); an arrow at its end shows that a press opens the thread. Without the arrow, the thread is not in the read.

| State change | Tool and tokens | Reduced motion |
|---|---|---|
| Worker open, explicit repository change, access end, implicit close on deregistration, `All pages` button | Instant swap of the page content | Identical |
| First read | `Spinner` (`animate-spin` on `loader-circle`) | The spinner stops turning |
| Next answer (messages, recent activity, plan) | Instant re-render of whole messages. No token stream and no typing effect | Identical |
| New message at the end | `List` follows the end while the view is within `48pt` of it. Otherwise the scroll position stays | Identical |
| Pane width | `ResizablePanelGroup` handle. The app adds no transition | Identical |
| Thread open and back, search, group change | Instant swap of the pane's content or rows | Identical |
| Message toolbar | `motion.popup` fade on hover of the message, or while the focus is inside it | `motion-reduce:transition-none` |
| Quote above the input | Appears and leaves in place, no motion | Identical |
| Thread, page and report row hover and press | `motion.color` wash on `Item` with `onPress` | `motion-reduce:transition-none` |
| Recent, plan, tool step and diff lines, open and close | `Collapsible` height reveal. The chevron swaps `chevron-right` / `chevron-down` | No reveal. The chevron swaps |
| First state of these lines | Recent and plan start closed. Tool steps start closed unless the row has withheld content or an image placeholder. A diff starts open up to 12 lines | Identical |
| Hover and press on these lines | `motion.color` wash on `Item` with `onPress` and `expanded` | `motion-reduce:transition-none` |
| PM send, Open Herdr pane, reconnect action, draft choices | `Button` `motion.press` and `motion.color`. PM send and Open Herdr pane use `loading` while they run | Scale clamps to `1`, no transition. The spinner stops turning |
| Sent, refused, unknown and moved-draft notes | `Alert` appears in place, no motion | Identical |
| Slow-read and pane-focus notes | Text appears in place, no motion | Identical |

### Environment and startup motion inventory (`app/features/environment/EnvironmentPage.tsx`, `app/features/environment/EnvironmentChat.tsx`, `app/features/setup/SetupSections.tsx`, `app/desktop/StartupErrorView.tsx`, #4110 batch b4, G40)

The Environment page has a list of its areas at the left (`w-44`, no second level and no back button), the chosen area with a fixed header (one title, one line about its state, the chat button, the stale and failed refresh notes), and the content in one column of at most `max-w-3xl`. The list has three groups: `Status` (the checks to fix, the reminders, the space that `rh worktrees list` can find, the stale registrations with the two `rh fleet prune` commands) and `Machines`; `Runtimes`, `Seats and models`, `Quota`, `Hooks` and `Notifications`; then the settings of the open repository (the project profile and the documentation language). A row of the list has a mark only when the area needs the owner: the number of checks to fix, a warning, or a pencil for an unsaved edit. An unsaved edit stays when the area changes.

`Machines` has one row for each machine, this one first, then the ones that Herdr has added. A row shows the size of the machine, its running seats, and its CPU, memory and disk as three `sm` `Progress` bars, where the bar is what is used and the words say what is left (`warning` from 90%). A machine that is not connected shows its state instead of the bars, and only one that needs a sign-in shows a command. The area reads when it opens and on `Refresh`, not on a timer. The last load of each other machine shows at once with the time of its reading, and each machine replaces its own row when its new load is there. There is no history chart and no process list, because a dispatch decision does not use them.

One setting is one row (`app/components/SettingRow.tsx`, or `Item` in a list): the name and one line about it at the left, the control at the right. `Runtimes` is one list. A runtime that works has no badge, and the runtimes that are neither installed nor enabled are folded under their number. An area whose edits save together has `SettingsSaveBar` at its foot. The bar stays in view while the area scrolls. It shows only with an unsaved edit, the result of a save or the reason that blocks a save. Only Status, Runtimes and Hooks show the setup read's wait and failure.

The environment chat (G40) is a right-side panel (`w-96`) of the page, not a modal. From a window width of 1280 pt it has its own column beside the page content; in a narrower window it covers the right side of the content. The `Environment chat` button in the page header opens and closes it. Each `needs_agent` check row has an `Ask agent to fix` button that opens the panel and fills the input with the issue, the expected state and the suggested command; the check title shows as a `secondary` badge above the input. Nothing is sent until Send. Send, and Abort while a turn runs, sit inside the input box at its bottom right. The runtime menu (`DropdownMenu`) lists the runtimes that the chat can restrict to rh tools (Claude Code only), then the other installed runtimes, disabled with the reason. The menu locks while a session is open, and `New chat` starts a new session. The transcript lists each turn: the prompt in a `muted` card, the reply, one line per tool (category, tool name, written `~` file, refusal code), the turn badge and the recheck badge. A recheck that did not pass shows `Still not fixed` in `danger` on the check row too; `Recheck passed` is the only `success` recheck badge.

| State change | Tool and tokens | Reduced motion |
|---|---|---|
| Area change in the list | `SidebarMenuButton` `motion.color`; the content and the header swap at once, and the area starts at its top | `motion-reduce:transition-none` |
| Save bar appears and leaves | Instant, with the first edit and after the discard | Identical |
| Runtimes that are not installed, open and close | `Collapsible` height reveal; the chevron swaps | No reveal |
| Setup read in Status, Runtimes and Hooks | `Spinner` with its label | The spinner stops turning |
| Stale snapshot and failed refresh notes, refused language write | `Alert` `warning` / `destructive`, instant appearance | Identical |
| Check details open and close | `Collapsible` height reveal; `CollapsibleTrigger` chevron turns (`duration-200`) | No reveal, no turn |
| More and fewer checks | `Button` `ghost` `motion.press` and `motion.color`; instant swap of the list | Scale clamps to `1`, no transition |
| Reporting language choice, one row per host | `Select` `sm`: the trigger `motion.color`, the popup `motion.popupHidden`; the row's status text swaps at once | `motion-reduce:transition-none`; instant swap |
| Quota refresh | `Button` `loading`: a `Spinner` replaces the icon while the read runs | The spinner stops turning |
| Command copy, diagnostics copy | Instant swap of the copy button's icon and words (`copy` to `check`, back after 1.8 s on a command, 2 s on diagnostics) | Identical |
| Startup retry | `Button` `loading`: a `Spinner` before the label. The host enters `starting` at once, so the app swaps the error screen for the loading screen in the same pass | The spinner stops turning; the swap is identical |
| Status marks, count and route badges | Instant re-render | Identical |
| Environment chat open and close | The panel appears in place, no motion; the header button swaps its words, with `motion.color` | `motion-reduce:transition-none` |
| Chat runtime choice | `Button` `outline` trigger; `DropdownMenu` `motion.popupHidden` on open | `motion-reduce:transition-none` |
| Chat send in flight | `Spinner` with the `Sending` label under the transcript; Send and the input lock | The spinner stops turning |
| Chat turn running, abort and recheck | The view polls every second while a turn or its recheck runs; turns, tool lines and badges re-render at once; Abort shows only while a turn runs | Identical |
| Chat refusal | `Alert` `destructive` above the input, instant appearance; the message stays in the input | Identical |

### Architecture map motion inventory (`app/features/architecture/`: `ArchitectureMap`, `ArchitectureMapParts`, `ArchitectureDiagram`, `ModuleGraph`; #4110 b1a)

| State change | Tool and tokens | Reduced motion |
|---|---|---|
| Base map switch (modules, layers, sequence, topology) | `TabsList` `default`: the `nsh/base` indicator slides to the chosen base map; `TabsTrigger` `motion.color` | The indicator snaps; `motion-reduce:transition-none` |
| Layer bar, export buttons, legend button, module graph links and groups | `Button` `motion.press` and `motion.color`; the chosen one swaps `ghost` for `secondary` | Scale clamps to `1`, no transition |
| Pull request picker | `Select` `motion.popup` fade and scale | `motion-reduce:transition-none` |
| Pull request links | `Button` `link`: no hover change; the underline and the `link` color mark it | Identical |
| Fix command copy | `Button` label swaps `Copy` → `Copied` (or `Copy failed`) for 1.8 s, the icon `copy` → `check` | Identical |
| Map loading | `Spinner` turning beside its label | The spinner stops turning |
| Map pan, zoom buttons and fit | `Diagram` of Dev UI moves the viewport at once; no tween. A resize keeps a view that the user moved | Identical |
| Node selection on a canvas | `Diagram` lights the routes of the selection and dims the others at once; the inspector swaps its content | Identical |
| Module focus and the way back (`All modules`, a press on the empty canvas, another module) | The canvas swaps to the new scene at once and fits it; no tween | Identical |
| Legend open and closed | The legend appears above its button at once; it starts closed | Identical |
| Map refresh, layer and lens change | Instant re-render of the canvas marks and the inspector; the side summary keeps the layer it opened with (`LayerSummary`, as on main) | Identical |

### Docs motion inventory (`app/features/docs/`: `DocsPage`, `DocsMarkdown`)

| State change | Tool and tokens | Reduced motion |
|---|---|---|
| Copy (Mermaid, diagram source) | `Button` `motion.press`; the label swaps to `Copied` / `Copy failed` for 1.8 s | Scale clamps to `1`, no transition; the label swap stays |
| Refusal and stale-baseline notices | `Alert` (`warning` / `destructive`) appears in place, no motion | Identical |
| Intent row pick (`docs/spec.md`, `docs/adr/ADR-*.md`) | `Button` (`ghost`) `selected`: `motion.color` to `bg-accent`; instant swap of the preview and retired-options strip | `motion-reduce:transition-none` |
| Cross-surface jump (`#board`, `#architecture`, `#architecture/<cap>`) | `Button` (`outline` / `ghost`) `motion.press` and `motion.color`; workspace swaps in the same pass | Scale clamps to `1`, no transition |
| All `docs/` archive disclosure and tree folder toggle | `Button` (`ghost`) `motion.color`; the chevron swaps and the children appear in place | `motion-reduce:transition-none` |
| Docs file pick | `Button` (`ghost`) `selected`: `motion.color` to `bg-accent`; instant swap of the preview | `motion-reduce:transition-none` |
| Reads in flight (docs tree, docs file) | `Spinner` (`animate-spin` on `loader-circle`) | The spinner stops turning |
| Mermaid and diagram images | Instant swap from the status text to the image; while an image is pending or stale, the diagram check re-polls every 5 s with no motion | Identical |
| Theme switch in the docs preview | Mermaid redraws in the new appearance; instant swap | Identical |

### Seats motion inventory (`app/features/board/SeatsPage.tsx`, the seats area of the Environment page, #4110 batch b2b)

The area answers three questions, each in one card: who writes (the four tiers, each with its workers in order), who reviews (the four review seats, each with one line about its use), and what happens when the quota ends. A row says what is set in words: the runtime tile, the model name and the effort. Ids, tools, launch commands and the advisor are not on the closed page. A press opens the controls of one row in place, and only one row is open. Every edit saves with `Save`, except a temporary route: it takes effect at once, marks its row and keeps the saved setting. `Add worker` in a tier takes a worker that exists or makes a new one from a runtime, a model of the catalog and an effort.

| State change | Tool and tokens | Reduced motion |
|---|---|---|
| Row of a tier, a review seat, a worker or the worker list: hover, press, open and close | `Item` with `onPress`: `motion.color` wash; the chevron swaps and the controls appear in place | `motion-reduce:transition-none` |
| Runtime, effort, advisor, guidance and credit-mode choices | `SegmentedControl` `transition-colors` | `motion-reduce:transition-none` |
| Model menu and `Add worker` menu | `DropdownMenu` | As the kit's menu |
| Tool and `Use this seat` switches | `Switch` `motion.thumb` slide and `motion.color` track fill | No slide, no transition |
| Typed model id and quota threshold fields | `Input` field frame `motion.color` and the focus ring | No transition |
| Worker order (`↑` `↓` `✕`), remove and keep a worker, temporary route and the way back | `Button` `motion.press` and `motion.color` | Scale clamps to `1`, no transition |
| Save and temporary route confirm | `Button` `loading`: a `Spinner` before the label while the write runs | The spinner stops turning |
| Seats loading | `Spinner` with its label | The spinner stops turning |
| Temporary route and new worker dialogs open and close | `Dialog` (`ModalLayer`) fade of backdrop and panel | No fade (`dialogAnimation()` is `none`) |
| Launch command copy | Instant swap of the copy button's icon and words (`copy` to `check`, back after 1.8 s) | Identical |
| Temporary, removed, limit and quota badges; unavailable, refused and reload alerts; the reason under a switch that cannot move, and the reason for a blocked save above the save bar | Instant appearance | Identical |

### Home: the day of the factory

Screens: `app/features/home/HomePage.tsx`, `HomeOverview.tsx` and `HomeFactory.tsx`. The app always opens on Home. The project that the owner last chose stays selected, so it is one press away.

One sentence on top says what the day came to and how many things wait. The day of all projects is the largest thing on the page. It rests on the present, and nothing plays before a press. What waits for the owner is beside the picture from `1000pt` of page width, and above it in a narrower window. Home has no number tiles, no project list and no button that opens a conversation: the sidebar has every project.

- **The picture** is the recorded campus with at most 12 buildings: projects that wait, then the ones with most work. At rest, a press on a building opens the conversation with the PM of its project. During the replay it opens the line of that project at the same moment, and `Back to Home` there returns to the moment that the line shows (`#home/<milliseconds>`). The PM of a project that waits stands at the owner's door, and not in its own yard.
- **One press plays the day** in at most 26 seconds. The clock runs through the work and hurries through the quiet hours (`home-reel.ts`). The same button pauses and continues. `Back to now` shows while the picture is not at the present.
- **The time line** marks merges with a rocket, and failed checks with a bug. A mark goes to its moment. Marks that are close together share one place and show their number.
- **The line of words** has its own place under the picture, so it never covers a building or an agent. At rest it is the newest record.
- **Waits** are answered in place. An ordinary question shows its choices. An authorization names the decision and opens its registered project’s Progress and Questions view: Home does not approve it or guess a native session. A narrow window shows the oldest wait and the number of the others.

What the page may say:

- Every timed movement has an actual event timestamp. A check has the time that GitHub gives for it, from the same answer that gives its state. GitHub gives this page no time for a commit or a review, so they set the state and have no timed mark or movement.
- The count is what this app saw of the owner's own pull requests (`3 of yours merged`). It is not the work of other authors. Today is the observed sum through each project’s own last GitHub answer. The small label identifies the oldest answer (`Oldest update 19:20`), not a common cutoff. It is a lower bound (`at least 3`) when a source could not be read in time, or when no answer covers the whole of an earlier day. A project that lost its remote does not certify its earlier work. A day without a record says `nothing seen yet`, never that nothing happened. A project that was not read is grey, never idle. An unknown number of waits is said in words, never as zero.
- A state without a time of its own shows from the moment at which the app first saw it, and it does not move there.
- A worker start that names only an issue is a moment. No record says how long the work went on, so the worker does not stay in the picture. The live factory shows who works now.
- Current waits show beside the replay and on the current resting picture, not inside historical playback. A building opens the recorded line of its project during the replay, and its current PM conversation at rest, never a fictional historical thread.
- When the local service stops answering, the picture keeps its last answer with the time of it, and never calls it `Now`.
- Merged is not released.
- A morning without a record shows the last day that has one, and names it (`Yesterday`). `Today` is one press away.
- A failed read takes the place of the waits and names the step that repairs it, with its command. A day that cannot be read has no picture of a quiet factory.
- Without a project, the picture shows one empty plot, and the page has one button: open the first project.

| State change | Tool and tokens | Reduced motion |
|---|---|---|
| First read of the day | `Skeleton` at the place of the picture. A later read replaces the day without motion | Identical |
| The day plays | The reel moves the clock, the time line and the picture 25 times a second. A crate follows its road, and a rocket leaves the pad | The crates are at their places, the workers and the rocket are still. The clock and the time line still move, because they are the time |
| The user drags the time or presses a mark | The picture and the clock cut to that moment, and the play stops | Identical |
| Line of words | Instant swap | Identical |
| Play, back to now, choices, days | `Button` or `SegmentedControl`: `motion.press`, `motion.color` and the keyboard focus ring. A choice uses `loading` while the answer is sent | Scale stays at `1`, no transition. Focus stays visible |
| Read of waits and registry | Later reads replace the rows in place, with no motion | Identical |

### Project profile, documentation language and Bot access motion inventory (#4110 b7)

Screens on the Environment page: `app/features/environment/ProjectProfileControl.tsx`, `app/features/environment/DocumentationLanguageControl.tsx` and `app/features/bots/BotAccessSection.tsx`.

| State change | Tool and tokens | Reduced motion |
|---|---|---|
| Row and card buttons (Details, Recheck, Install, Log in, Save, Copy) | `Button` `motion.press` and `motion.color` | Scale clamps to `1`, no transition |
| Recheck, Install / Repair, Log in and the two Save buttons while their request runs | `Button` `loading`: a `Spinner` before the label, the button disabled | The spinner stops turning |
| First read of a section (Bot access) | `Spinner` with its label | The spinner stops turning |
| Stale registrations row hover and press (Environment) | `Item` with `onPress`: `motion.color` wash (`hover:bg-accent/30`, `active:bg-accent/50`; dark `accent/50`, `accent`) | `motion-reduce:transition-none` |
| Stale registrations disclosure | `Collapsible` height reveal; the row's chevron swaps (`chevron-right` / `chevron-down`) | No reveal; the chevron swaps |
| Project profile | `SegmentedButtons` (`Button` `outline` `sm` with `selected`): no choice without an answer, a press on the chosen one confirms it again; `motion.press` and `motion.color`. The date in the rule line is the save feedback | Scale clamps to `1`, no transition |
| Documentation language | `TabsList` (`default`): the `nsh/base` indicator slides to the chosen tab; labels `motion.color` | The indicator snaps; `motion-reduce:transition-none` |
| External links (PR, issue, package) | `Button` `link`: no hover change; the underline and the `link` color mark it | Identical |
| Status marks, counts, badges, alerts | Instant re-render on the next snapshot or answer; a write refusal `Alert` is `live` (announced) | Identical |
| Saving / Saved words (documentation language) | Instant text swap | Identical |
| Copy feedback (`Copy` → `Copied` / `Copy failed`, back after 1.8 s) | Instant label and icon swap; the copy `Button` keeps `motion.press` and `motion.color` | Scale clamps to `1`, no transition; the swap stays |

### Architecture workspace motion inventory (`app/features/architecture/`, #4110 b1b)

Covers `ArchitectureWorkspace`, `ArchitectureHistory`, `ArchitectureLayers`, `ArchitectureModules` and `ArchitectureSequence`, and the app components `CommandLine`, `CopyButton` and `ExternalLink`. The scene canvases, the map and its parts belong to batch b1a.

The page has two views: the map and the history. The map switches between four base maps: modules, layers, sequence and topology; the layer bar on all but the layer base map holds the five layers (today's changes, violations and drift, PR impact, test coverage, decisions). One header row holds the view tabs, the source of the data and the state of the architecture documents with its one action (`ArchitectureDocsActionBar`); one toolbar row holds the base map and the layers. The inspector keeps one width and holds, from the top, the working tree and the intent state (`ArchitectureStewardPanel`), the selection and the summary of the layer. A card shows its name, its lines, the value of the active layer and the mark of the working tree; without a selection, the cards that neither marks are dimmed. The map describes the commit in the header. The working tree has its own section with its own check time: a layer violation there marks its modules under each layer and draws one directed edge on the layer base map, dashed while it is not confirmed. A press on the mark opens the file pair. The intent badge has a color only when archctx evaluated an intent profile; not configured, not evaluated and not read are neutral, and the page has no combined pass. The zoom and the selection stay until the model graph changes. The decision layer adds the refactor decisions under its summary in the inspector. The module drawer (`#architecture/<capability>`) holds the module list, the module facts and one-hop graph, and the sequence base map of the module's flows.

| State change | Tool and tokens | Reduced motion |
|---|---|---|
| View tab switch (map, history) | `TabsList` `line`: the `nsh/base` `Tabs` indicator travels to the chosen tab; `TabsTrigger` `motion.color` on the label | `motion-reduce:transition-none` on the label; NSH moves the indicator at once |
| Tab panel change | Instant swap of the panel below the tabs | Identical |
| Buttons (back, export, open module, retry, load more, module and node links) | `Button` `motion.press` and `motion.color` | Scale clamps to `1`, no transition |
| Module list row (hover, press, open module) | `Item` `motion.color`; the open module keeps `bg-accent`. The row holds the name and the number of components. It shows a state only when that state needs work | `motion-reduce:transition-none` |
| History focus on and off | `Toggle` `outline`: `motion.color` to `bg-accent` while on | `motion-reduce:transition-none` |
| History milestone and sequence flow selection | Pressable `Item`: `motion.color` hover wash, `bg-accent` on the chosen row; the selection is `accessibilityState.selected`; the milestone chips are `outline` badges, readable on `accent` | `motion-reduce:transition-none` |
| Reads loading (module index, module page, refactor decisions, history) | `Spinner` `animate-spin` with its label | The spinner stops turning |
| Read failure, refresh failure | `Alert` `destructive`, mounted at once | Identical |
| History load-more failure | Inline `text-danger-text` line under the load-more button, mounted at once | Identical |
| Copy command | `CopyButton`: instant swap to `check` and "Copied" (or "Copy failed"), back after 1.8 s | Identical |
| Layer size bars | `Progress` at a fixed value, no animation | Identical |
| Whiteboard entry shown on the module map, pull request chosen for it | Instant marks and dimming on the cards; the entry takes the place of the layer until a layer or another base map is chosen | Identical |

### Whiteboard (`app/features/direction/`)

The whiteboard is a page of its own and stands first among the pages of a project. The goal stands in the middle with its whole text, and only what hangs on it stands to the left and to the right. Such a box shows its title; one that is not decided also names its standing. Everything deeper is a dot in its parent: the dot grows with the number of entries on it, and its outline says that it is assumed or open. The line from the goal grows with the number of entries behind it. A press on a box opens it, one branch at a time, and a second press closes it. With two open boxes the other side leaves and the goal is a small box that leads back, so the text keeps its size. A deeper box shows the id, the standing in words and the title. Both sides hold about the same number of entries, and a box on the goal keeps its side on this computer when entries come and go. A blue mark on a closed box says that something in it changed, a red one that the PM replaced a choice of the owner. The boxes that the board names in `Now` have a green line and the word; while a branch is closed, its box carries them, and while a side is away, the goal does. `To check` lists the replaced choices and then the assumptions, each with its sentence, and a press goes to the entry. A memo of an open entry says what settles it, or that this is missing. Entries without a place in the graph are pinned at the right of the canvas as memo paper with a pin and a folded corner, straight and one below the other. The panel beside the canvas is the conversation with the PM, and it folds. The `panel-right` button at the right end of the control row folds and opens it. In a small window it begins folded and lies over the canvas, with the button in its own title row, so the whole graph shows first. A press on a box points at it: the panel shows its sentence and its source above the message, and the page address holds the selection. An empty message follows the last press; a begun message collects every pressed box, and a box replaces the ones above it, because they cover more. A module goes to the PM with every entry below it and the architecture modules that they name; `Copy for an agent` puts the same text on the clipboard for any other agent. A press never sends. A pointed box keeps the selected border until the message is sent or the reader takes it out. What came of an answer hangs on the thread line under it: the whiteboard, an issue or a pull request, each once, with the title that the app already has and its number; a press opens it. An entry that a message quotes stands above the message. News of the work open an answer of the PM without a message of the owner, under the title `News of the work`. A finished request shows only the message and the answer. The state of a request, its number, its cleanup and the mailbox show when a request runs, waits or is not settled. The goal is edited in place on its card. An entry that names modules links to the architecture map. A third view beside the graph and the text holds the open matters and the dropped options. Notes are pinned below the entries without a place, apart from the graph, because they are not part of the direction yet. What changed since the last look opens from a button with the number of changes and lies over the page. The page shows the board of this computer at once, also without a network, and a change is on it at once. One muted line says when the board changed. In its place it says that a change is saved here and still goes to GitHub, or, after 15 minutes without an answer of GitHub, when the last one came. There is no other sign of the exchange. When this computer and GitHub changed the same words, `Your choice` opens both versions side by side, each with its own button; until then the page shows the version of GitHub. Words that cannot be public stand there too, and can only leave. A change whose report got no answer stands there with one button that sends it again. The first read on a computer shows a spinner and nothing else. In a wide window the reader drags the line between the canvas and the conversation, and this computer keeps the width. The PM pins them and takes them off. A press on a note points at it like a press on a box.

| State change | Tool and tokens | Reduced motion |
|---|---|---|
| Entry selected or pointed at, new board text | Instant border and edge tone, the other edges dim; an equal read draws nothing again | Identical |
| PM at work | `Spinner` with the step that runs, `Stop` beside `Send`; the answer replaces it at once | The spinner stops turning |
| New message or answer | The list stays at its end while the reader is there, and keeps its place while they read above | Identical |
| Panel folded or opened, goal editor, branch opened or closed | Instant swap | Identical |
| Changes since the last look | `Popover` `motion.popup` fade and scale from its button | `motion-reduce:transition-none` |
| Conversation width | `ResizablePanelGroup` handle. The app adds no transition | Identical |
| Choice between two versions | `Popover` `motion.popup` fade and scale from its button; a taken choice leaves the list at once | `motion-reduce:transition-none` |
| Refused message or goal | `Alert` `destructive` `live`; the text stays in the field | Identical |

### Feature tree (`app/features/feature-tree/`)

A switch at the start of the control row of the whiteboard page changes between the whiteboard and the feature tree. The conversation with the PM stays beside both. The goal stands in the middle and the user needs to both sides, in the order of the file. A box with parts shows how many features below it are in each state; only a lowest feature has a state of its own. A cancelled one counts nowhere and hides behind one line. A press on a box points at it, as on the whiteboard, and the card in the panel shows its story, its scenarios and its limits. The round control on the outer edge opens and closes a box and points at nothing. One branch is open at a time. When the canvas is too narrow, the columns far from the open end leave first, and the path above the canvas leads back. An open need shows its user journey, and the boxes on it carry the numbers of the steps.

### Agent settings and tool catalog motion inventory (`app/features/settings/`, `app/components/ToolGroup.tsx`, #4110 b6)

| State change | Tool and tokens | Reduced motion |
|---|---|---|
| Discard, Reload | `Button` `motion.press` and `motion.color` | Scale clamps to `1`, no transition |
| Review use toggle on a runtime row | `Button` `outline` `sm` with `selected` (`selected:bg-accent`, dark `selected:bg-input`); `motion.press` and `motion.color` | Scale clamps to `1`, no transition |
| Runtime enable switch | `Switch` `motion.thumb` slide and `motion.color` track fill | No slide, no transition |
| Save agent settings, idle | `Button` `motion.press` and `motion.color` | Scale clamps to `1`, no transition |
| Save agent settings | `Button` `loading`: a `Spinner` before the label while the write runs; the label says `Saving…` | The spinner stops turning |
| Agent settings loading | `Spinner` with its label | The spinner stops turning |
| Default badge, install marks; saved words; refusal and stale alerts | Instant re-render on the next snapshot or answer | Identical |
| Tool row hover and press (opens the upstream page in the browser) | `Item` with `onPress`: `motion.color` wash (`hover:bg-accent/30`, `active:bg-accent/50`; dark `accent/50`, `accent`) | `motion-reduce:transition-none` |
| External links | `Button` `link`: no hover change; the underline and the `link` color mark it | Identical |
| Copy feedback on a command line (`Copy` → `Copied` / `Copy failed`, back after 1.8 s) | Instant label and icon swap; the copy `Button` keeps `motion.press` and `motion.color` | Scale clamps to `1`, no transition |

## Terminal workspace

In Code, the title bar holds three pane arrangements, drawn as the panes
themselves, beside the mode switch. A `Read only` badge shows only when the
terminals take no input. The rail has the repositories in its
top half and the current tasks of the shown one in its bottom half.

Panes are flat: one background, `hairline` rules and a `border` split handle.
The title bar has one tab, with the agent tile and the issue, for each open
terminal of the shown repository. With more than one pane, each pane has a
`36pt` header with the terminal it shows, a zoom button and a menu with the
actions of the pane; drag the header to move the terminal. A right click on a
tab, header, terminal or chat opens the same actions. The terminal stands `8pt` from the edges.

`+` opens a shell in the checkout of the shown repository, also when no agent
runs there. It shows only for a repository with write access. The shell opens as
a tab beside the terminal that has the keyboard, takes the keyboard, and has a
terminal icon and a number in place of the agent tile and the issue. It is no
task, so the sidebar does not list it. Its menu has `End terminal` in place of
`Close pane`. A change of the terminals keeps the arrangement of the user.

One terminal has the keyboard, and every mark shows the same one: its tab and its
row in the chat list are selected, and its pane header has the accent line. A press on a chat, a tab, an
arrangement or a pane action gives the keyboard to that terminal. While a pane is
still on its way in, no other pane takes the keyboard. Chats without a visible
pane are muted.

Closing a pane detaches its viewer. The process stays in the list. Mode changes
keep the project selected. A detached or expired terminal clears immediately.

| State change | Tool and tokens | Reduced motion |
|---|---|---|
| Mode and pane arrangement | `SegmentedControl`: `motion.color` on the segment; the content swaps at once | `motion-reduce:transition-none` |
| Keyboard moves to another pane | Instant: the tab, the accent line and the selected row change together | Identical |
| Tab hover, press and selection | `SidebarMenuButton` `motion.color` on `bg-sidebar-accent`, as a row of the rail | `motion-reduce:transition-none` |
| Pane actions menu | `DropdownMenu` `motion.popup` | `motion-reduce:transition-none` |
| Zoom, split, merge, close | Instant. No resize animation runs while a PTY is drawing | Identical |
| Tab drag, drop indicator, split handle | `DockArea` follows the pointer 1:1 | Identical |
