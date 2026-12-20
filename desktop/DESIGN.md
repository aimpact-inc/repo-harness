# Repo Harness Desktop — Paper & Ink Design Specification

This specification governs the native NSH (`longbridge/nsh` v0.10.1) Operator Desktop shell in `desktop/` of this repository. Two authorities split the work. The repo-harness design system (`docs/design/operator-console/design-system/` at the repository root: `tokens.json` and the component notes) owns the palette, type roles and radii; the desktop takes its colors from that palette, except the neutral dark surfaces, and chooses the step for each role (§ 1). The app's shadcn/ui kit in `app/ui/` owns the components: its spec is `app/ui/README.md`. Every semantic color token is anchored in `nsh.json` (`"theme.cssVars"`) under shadcn/ui's token names; presentation code (`app/shell/`, `app/features/`, `app/desktop/`, `app/components/`) never uses raw hex/rgb literals or Unicode characters as icons, and `bun run check:ui` holds the screen rules.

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
| page title | display | `20` | `600` | Page heading under the breadcrumb |
| `heading` | display | `15` | `600` | Card names, group titles, buttons |
| `body` | sans | `14` | `400` / `500` | Row titles, controls, table cells, nav items |
| `small` | sans | `13` | `400` | Segmented tabs, row detail, collapsible rows |
| `caption` | sans | `12` | `400` | Metadata, times, group names (sentence case) |
| `code` | mono | `12.5` | `400` | Commands, branches, SHAs, paths |
| `eyebrow` | mono | `11` | `500`, `+0.12em`, uppercase | English or protocol words only, brand text color |
| `badge` | mono | `11.5` | `500`, `+0.02em` | Status and event tags |

## 3. Spacing, Layout & Density

- Base spacing step: `4pt` (Tailwind scale `p-1` = 4pt, `p-2` = 8pt, `p-3` = 12pt, `p-4` = 16pt, `p-6` = 24pt).
- Window minimum size: `920 x 620` pt; default size: `1440 x 900` pt with macOS hidden title bar (`TitleBar` 44pt height clearing traffic lights).
- Left Navigation Rail: the kit's `Sidebar` under the title bar, `256pt` expanded / `64pt` collapsed (Architecture starts collapsed; each scope's choice is kept on the device): carrot mark + `repo-harness` wordmark (Space Grotesk 700), 32pt `SidebarMenuButton` rows with 16pt Lucide icons and a `Tooltip` while collapsed, the waiting count on Progress as a `SidebarMenuBadge`, and a footer with the operator status (icon and words), language and theme; switches between six pages without groups: `Home`, `Progress`, `Architecture`, `Docs`, `Conversation` and `Environment`.
- `Conversation` page. The sidebar label is `Conversation` in English and `对话` in Chinese. The `#chat` route is only for this view, and it replaces the `Pages` entry in the rail. A deliberate click on `Conversation` opens the conversation of the selected registered repository. A board room can open the conversation for its registered repository. A restored or typed `#chat` location by itself does not obtain a grant. The view offers a connect action where needed. When deregistration changes the selection implicitly, the old view closes and no different repository opens automatically.
- `Open Pages` button. The `Open Pages` button in `Conversation` opens the existing `#pages` route. Existing `#pages/<name>` links remain valid.
- Title bar: one full-width row (`TitleBar`, `52pt`) above the rail and the page. The window is opened with `titleBar: { style: "hidden", height: 52 }`, so the system centers the traffic lights in it; the sidebar toggle (ghost icon button, `panel-left`) sits right after them on the same center line, then the breadcrumb (aligned with the page's left edge while the rail is expanded): the repository switch, a chevron and the page name. The runtime status and the page actions sit at the right. The runtime status is one ghost button (status mark and `Runtime`); its `Popover` holds the observation details and, for an hc core below the floor, the repair commands.
- Repository switch: the console's one repository switch (`app/shell/RepositorySwitcher.tsx`). A ghost button (folder icon, the current repository's name, a chevron) opens a `Popover` with one `Item` row per registered repository: its name, its GitHub remote, a `read only` badge where it applies, each Dev Activity source with its status mark, and the age of the oldest source read. A press on a row selects the repository and closes the popover. With no registered repository, the popover shows `rh init --dry-run`.
- Radii: `3px` (`xs`, micro tags), `5px` (`sm`, buttons/inputs), `8px` (`md`, nav rows/banners), `12px` (`lg`, cards/dialogs), `18px` (`xl`, hero containers), `full` (status dots/pills).

## 4. Components (`app/ui/`)

Every control is a component of the app's shadcn/ui kit (`app/ui/README.md`): shadcn/ui's names, props, variants and class recipes (new-york v4) on `nsh/base`, with shared components and Lucide icons from [NSH Design](https://github.com/aimpact-inc/nsh-design). The `app/ui` entry configures Paper & Ink status colors, selection fills and the Windows field font. The shared card uses `rounded-lg`.

- `Icon` draws a Lucide SVG as a template image tinted like the text beside it. The carrot mark is a brand image (`app/components/BrandMark`), not an icon.
- Status never rests on color alone: an icon or dot sits beside its words.
- Lists inside a card are rows separated by `hairline` rules, not nested bordered sub-cards.
- Every screen reaches NSH Design through `app/ui`. A look the kit lacks becomes a kit variant first. `scripts/check-ui.mjs` strict-scans every string and template literal (including string literal types) in every `.ts`/`.tsx` source file under `app/` except the kit (`app/ui/`) and `*.d.ts` (screens, `app/App.tsx`, `app/theme/`, shared modules, fixtures, `app/test-entries/` and `*.test.*` included) for arbitrary `-[…]` / `[prop:value]` class tokens (a non-class literal that matches one requires a standalone `// check-ui-allow-arbitrary: <reason>` comment on the line immediately above it, covering that one literal only), scans screens for hex literals and `rgb()` colors, and fails a screen that imports `app/legacy-ui` or reaches it through the app modules it imports (the walk stops at the kit).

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
| Runtime status and repository switch open and close (title bar) | `Popover` `motion.popup` fade and scale from `scale-95`, anchored under its button | `motion-reduce:transition-none` |
| Repository switch row hover, press and selection | `Item` with `onPress` and `selected`: `motion.color` wash | `motion-reduce:transition-none` |
| Runtime status mark, badge and version-mismatch alert | Instant re-render on the next observation | Identical |
| Refresh | `Button` `loading`: a `Spinner` replaces the icon while the reads run | The spinner stops turning |
| Language and theme switch | Instant re-render of the copy and tokens | Identical |

### Progress motion inventory (`app/features/board/`: `BoardPage`, `BoardOffice`, `TaskDrawer`, `OfficeSetupChecklist`)

| State change | Tool and tokens | Reduced motion |
|---|---|---|
| Office / List switch, board stage tabs | `TabsList` (`default`): the `nsh/base` indicator slides to the chosen tab; labels `motion.color` | The indicator snaps; `motion-reduce:transition-none` |
| Parent, finding and in-flight row hover and press | `Item` `onPress`: `motion.color` wash (`hover:bg-accent/30`, `active:bg-accent/50`; dark `accent/50`, `accent`) | `motion-reduce:transition-none` |
| Show more in flight, shipped today disclosure | Instant re-render of the rows; the chevron swaps `chevron-right` / `chevron-down` | Identical |
| Reads in flight (parents, board) | `Spinner` (`animate-spin` on `loader-circle`) | The spinner stops turning |
| Task drawer open and close | `Sheet` on `ModalLayer`: the layer fades (`dialogAnimation()`) | No fade (`animation="none"`) |
| Prev / Next in the drawer | Instant swap of the drawer content | Identical |
| Copy (branch, SHA, command) | `Button` `motion.press`; the label swaps to `Copied` / `Copy failed` for 1.8 s | Scale clamps to `1`, no transition; the label swap stays |
| Office overview mini rooms and boss portrait | `PixelSceneCanvas` frames on a 400 ms clock | Frame pinned to `0`: the scenes stand still |
| Office room scene, sprites and boss effects | `PixelSceneCanvas` frames on a 250 ms clock; `sceneEffect` plays the boss command | Frame pinned to `0`; `sceneEffect` gets `still` and draws its end state |
| Loading repository card | `Skeleton` pulses (`animate-pulse` on `bg-accent`) until the overview reads | Still block, no pulse |
| Repository card hover and press | `Item` (`outline`, `warning` while it waits on the user) `motion.color` | `motion-reduce:transition-none` |
| Scene hit area hover, focus and pick | `Button` `overlay`: `motion.color` on the ring (hover: a `foreground` border in a `card` halo; `primary` selected); no fill, no press scale | `motion-reduce:transition-none` |
| Boss command buttons, legend, `Open the conversation`, crumb | `Button` `motion.press` and `motion.color` | Scale clamps to `1`, no transition |
| Legend and boss confirmation dialogs | `Dialog` on `ModalLayer`: the layer fades | No fade |
| Boss notices | `Alert` appears in place, no motion | Identical |
| Seat meter | `Progress`: instant value change | Identical |

### Conversation motion inventory (`app/features/conversation/`: `ConversationPage`, `ConversationView`, `ConversationThread`)

The conversation is the `Conversation` page (`#chat`), with the orchestrator at the left and the workers at the right. Each pane keeps at least `280pt`. The worker list is at most `152pt` high, or `256pt` from a window height of `760pt`.

| State change | Tool and tokens | Reduced motion |
|---|---|---|
| Conversation open, explicit repository change, access end, implicit close on deregistration, `Open Pages` button | Instant swap of the page content | Identical |
| First read | `Spinner` (`animate-spin` on `loader-circle`) | The spinner stops turning |
| Next answer (messages, recent activity, plan) | Instant re-render of whole messages. No token stream and no typing effect | Identical |
| New message at the end | `List` follows the end while the view is within `48pt` of it. Otherwise the scroll position stays | Identical |
| Pane width | `ResizablePanelGroup` handle. The app adds no transition | Identical |
| Worker row hover, press and selection | `motion.color` wash on `Item` with `onPress` and `selected`. The `primary` bar at the left of the selected row appears at once | `motion-reduce:transition-none` |
| Recent, plan, tool step and diff lines, open and close | `Collapsible` height reveal. The chevron swaps `chevron-right` / `chevron-down` | No reveal. The chevron swaps |
| First state of these lines | Recent and plan start closed. Tool steps start closed unless the row has withheld content or an image placeholder. A diff starts open up to 12 lines | Identical |
| Hover and press on these lines | `motion.color` wash on `Item` with `onPress` and `expanded` | `motion-reduce:transition-none` |
| Send, Open Herdr pane, connect action, draft choices | `Button` `motion.press` and `motion.color`. Send and Open Herdr pane use `loading` while they run | Scale clamps to `1`, no transition. The spinner stops turning |
| Sent, refused, unknown and moved-draft notes | `Alert` appears in place, no motion | Identical |
| Slow-read and pane-focus notes | Text appears in place, no motion | Identical |

### Environment and startup motion inventory (`app/features/environment/EnvironmentPage.tsx`, `app/features/environment/EnvironmentChat.tsx`, `app/features/setup/SetupSections.tsx`, `app/desktop/StartupErrorView.tsx`, #4110 batch b4, G40)

The Environment page has a fixed header (title, a `TabsList`, the stale and failed refresh notes) over one `Scroll` per tab. The page opens on the first tab. The tabs are in this order: runtime (setup checks, hosts, agent settings, Antigravity ACP), seats (seats, subagents, quota), skills and hooks, MCP and notifications, repository settings (the project profile of the repository that the title bar's switch selects, report language, the documentation language of the same repository, stale registrations with the two `rh fleet prune` commands, reclaimable space with one `rh worktrees list` command line; worktree cleanup runs in the terminal). An unsaved agent or seat edit stays when the tab changes. Only the runtime and the skills and hooks tabs show the setup read's wait and failure.

The environment chat (G40) is a right-side panel (`w-96`) of the page, not a modal. From a window width of 1280 pt it has its own column beside the page content; in a narrower window it covers the right side of the content. The `Agent chat` button at the right end of the title bar, which shows only on this page, opens and closes it. Each `needs_agent` check row has an `Ask agent to fix` button that opens the panel and fills the input with the issue, the expected state and the suggested command; the check title shows as a `secondary` badge above the input. Nothing is sent until Send. Send, and Abort while a turn runs, sit inside the input box at its bottom right. The runtime menu (`DropdownMenu`) lists the runtimes that the chat can restrict to rh tools (Claude Code only), then the other runtimes that OAR finds on this machine, disabled with the reason. Names come from OAR's `runtimeBrands`. The menu locks while a session is open, and `New chat` starts a new session. The transcript lists each turn: the prompt in a `muted` card, the reply, one line per tool (category, tool name, written `~` file, refusal code), the turn badge and the recheck badge. A recheck that did not pass shows `Still not fixed` in `danger` on the check row too; `Recheck passed` is the only `success` recheck badge.

| State change | Tool and tokens | Reduced motion |
|---|---|---|
| Environment tab change | `TabsList` `default`: the `nsh/base` indicator slides to the chosen tab; the content swaps at once and starts at its top | The indicator snaps; `motion-reduce:transition-none` |
| Setup read in the runtime and skills and hooks tabs | `Spinner` with its label | The spinner stops turning |
| Stale snapshot and failed refresh notes, refused language write | `Alert` `warning` / `destructive`, instant appearance | Identical |
| Check details open and close | `Collapsible` height reveal; `CollapsibleTrigger` chevron turns (`duration-200`) | No reveal, no turn |
| More and fewer checks | `Button` `ghost` `motion.press` and `motion.color`; instant swap of the list | Scale clamps to `1`, no transition |
| Reporting language choice, one row per host | `Select` `sm`: the trigger `motion.color`, the popup `motion.popupHidden`; the row's status text swaps at once | `motion-reduce:transition-none`; instant swap |
| Quota refresh | `Button` `loading`: a `Spinner` replaces the icon while the read runs | The spinner stops turning |
| Command copy, diagnostics copy | Instant swap of the copy button's icon and words (`copy` to `check`, back after 1.8 s on a command, 2 s on diagnostics) | Identical |
| Startup retry | `Button` `loading`: a `Spinner` before the label. The host enters `starting` at once, so the app swaps the error screen for the loading screen in the same pass | The spinner stops turning; the swap is identical |
| Status marks, count and route badges | Instant re-render | Identical |
| Environment chat open and close | The panel appears in place, no motion; the title bar button swaps to `selected` with `motion.color` | `motion-reduce:transition-none` |
| Chat runtime choice | `Button` `outline` trigger; `DropdownMenu` `motion.popupHidden` on open | `motion-reduce:transition-none` |
| Chat send in flight | `Spinner` with the `Sending` label under the transcript; Send and the input lock | The spinner stops turning |
| Chat turn running, abort and recheck | The view polls every second while a turn or its recheck runs; turns, tool lines and badges re-render at once; Abort shows only while a turn runs | Identical |
| Chat refusal | `Alert` `destructive` above the input, instant appearance; the message stays in the input | Identical |

### Architecture map motion inventory (`app/features/architecture/`: `ArchitectureMap`, `ArchitectureMapParts`, `ArchitectureDiagram`, `ModuleGraph`; #4110 b1a)

| State change | Tool and tokens | Reduced motion |
|---|---|---|
| Base map switch (modules, layers) | `TabsList` `default`: the `nsh/base` indicator slides to the chosen base map; `TabsTrigger` `motion.color` | The indicator snaps; `motion-reduce:transition-none` |
| Layer bar, export buttons, legend button, module graph links and groups | `Button` `motion.press` and `motion.color`; the chosen one swaps `ghost` for `secondary` | Scale clamps to `1`, no transition |
| Pull request picker | `Select` `motion.popup` fade and scale | `motion-reduce:transition-none` |
| Pull request links | `Button` `link`: no hover change; the underline and the `link` color mark it | Identical |
| Fix command copy | `Button` label swaps `Copy` → `Copied` (or `Copy failed`) for 1.8 s, the icon `copy` → `check` | Identical |
| Map loading | `Spinner` turning beside its label | The spinner stops turning |
| Map pan, zoom buttons and fit | `Diagram` of Dev UI moves the viewport at once; no tween. A resize keeps a view that the user moved | Identical |
| Node selection on a canvas | `Diagram` lights the routes of the selection and dims the others at once; the inspector swaps its content | Identical |
| Legend open and closed | The legend appears above its button at once; it starts closed | Identical |
| Map refresh, layer and lens change | Instant re-render of the canvas marks and the inspector; the side summary keeps the layer it opened with (`LayerSummary`, as on main) | Identical |

### Docs motion inventory (`app/features/docs/`: `DocsPage`, `DocsMarkdown`)

| State change | Tool and tokens | Reduced motion |
|---|---|---|
| Copy (Mermaid, diagram source) | `Button` `motion.press`; the label swaps to `Copied` / `Copy failed` for 1.8 s | Scale clamps to `1`, no transition; the label swap stays |
| Refusal and stale-baseline notices | `Alert` (`warning` / `destructive`) appears in place, no motion | Identical |
| Intent row pick (`docs/spec.md`, `docs/adr/ADR-*.md`, `archimap.html`) | `Button` (`ghost`) `selected`: `motion.color` to `bg-accent`; instant swap of the preview and retired-options strip | `motion-reduce:transition-none` |
| Cross-surface jump (`#board`, `#architecture`, `#architecture/<cap>`) | `Button` (`outline` / `ghost`) `motion.press` and `motion.color`; workspace swaps in the same pass | Scale clamps to `1`, no transition |
| All `docs/` archive disclosure and tree folder toggle | `Button` (`ghost`) `motion.color`; the chevron swaps and the children appear in place | `motion-reduce:transition-none` |
| Docs file pick | `Button` (`ghost`) `selected`: `motion.color` to `bg-accent`; instant swap of the preview | `motion-reduce:transition-none` |
| Reads in flight (docs tree, docs file) | `Spinner` (`animate-spin` on `loader-circle`) | The spinner stops turning |
| Mermaid and diagram images | Instant swap from the status text to the image; while an image is pending or stale, the diagram check re-polls every 5 s with no motion | Identical |
| Theme switch in the docs preview | Mermaid redraws in the new appearance; instant swap | Identical |

### Seats motion inventory (`app/features/board/SeatsPage.tsx` in the seats tab of the Environment page, #4110 batch b2b)

| State change | Tool and tokens | Reduced motion |
|---|---|---|
| Seat picker; runtime, model, advisor, effort, explorer and credit-mode choices | `Button` `outline` `sm` with `selected` (`selected:bg-accent`, dark `selected:bg-input`); `motion.press` and `motion.color` | Scale clamps to `1`, no transition |
| Picking another seat | Instant swap of the seat card's content | Identical |
| Tool, fleet role and configured-seat switches | `Switch` `motion.thumb` slide and `motion.color` track fill | No slide, no transition |
| Model, instruction, threshold and Pi model fields | `Input` field frame `motion.color` and the focus ring | No transition |
| Route order (`↑` `↓` `✕`), add candidate, change and revoke override | `Button` `motion.press` and `motion.color` | Scale clamps to `1`, no transition |
| Save and override confirm | `Button` `loading`: a `Spinner` before the label while the write runs | The spinner stops turning |
| Seats loading | `Spinner` with its label | The spinner stops turning |
| Override dialog open and close | `Dialog` (`ModalLayer`) fade of backdrop and panel | No fade (`dialogAnimation()` is `none`) |
| Launch command copy | Instant swap of the copy button's icon and words (`copy` to `check`, back after 1.8 s) | Identical |
| Override, limit, fleet and quota badges; unavailable, refused and reload alerts | Instant appearance | Identical |

### Home, project profile, documentation language, Bot access and Antigravity ACP motion inventory (#4110 b7)

Screens: `app/features/home/HomePage.tsx`, and on the Environment page `app/features/environment/ProjectProfileControl.tsx`, `app/features/environment/DocumentationLanguageControl.tsx` and `app/features/bots/BotAccessSection.tsx`.

Home uses one `Scroll`. The BBS summary and next scheduled check lead into owner waits, registered repository cards and recent merges. Repository cards and ordinary questions open the repository's Progress page. A stale observation keeps its label and can still open Progress while the repository remains registered in the current grant. A removed repository loses its rows and actions. Owner-only waits show a plain instruction to use the Herdr orchestrator pane. Home cannot answer or approve a request. The cards wrap within the page width. Each collection shows a bounded page so the next section stays within reach.

The setup and architecture rows stay available when Dev Activity fails. Dev Activity supplies the progress row, Needs you (oldest first), Continue, stage counts and Today. Today shows merged PRs since local midnight and open PRs with failed checks. Both rows read `Unavailable` when every GitHub source failed.

| State change | Tool and tokens | Reduced motion |
|---|---|---|
| Home board refresh or registry change | Replace the previous board with a labelled `Spinner` immediately. Swap in the next snapshot, empty state or live refusal `Alert` with no exit delay. | The spinner stops turning |
| Ordinary question, repository and page buttons | Kit `Button` uses `motion.press`, `motion.color` and its keyboard focus ring. Page numbers and rows change together. Herdr instructions stay still. | Scale stays at `1`, no transition. Focus stays visible. |
| Row and card buttons (Progress, summary page buttons, Show more / Show less, Details, Recheck, Install, Log in, Save, Copy) | `Button` `motion.press` and `motion.color` | Scale clamps to `1`, no transition |
| Recheck, Install / Repair, Log in and the two Save buttons while their request runs | `Button` `loading`: a `Spinner` before the label, the button disabled | The spinner stops turning |
| First read of a page or a section (Home, Bot access, ACP) | `Spinner` with its label | The spinner stops turning |
| Stale registrations row hover and press (Environment) | `Item` with `onPress`: `motion.color` wash (`hover:bg-accent/30`, `active:bg-accent/50`; dark `accent/50`, `accent`) | `motion-reduce:transition-none` |
| Stale registrations disclosure | `Collapsible` height reveal; the row's chevron swaps (`chevron-right` / `chevron-down`) | No reveal; the chevron swaps |
| Show more / Show less (waiting, continue) | The list grows or shrinks in the same layout pass | Identical |
| Project profile | `SegmentedButtons` (`Button` `outline` `sm` with `selected`): no choice without an answer, a press on the chosen one confirms it again; `motion.press` and `motion.color`. The date in the rule line is the save feedback | Scale clamps to `1`, no transition |
| Documentation language | `TabsList` (`default`): the `nsh/base` indicator slides to the chosen tab; labels `motion.color` | The indicator snaps; `motion-reduce:transition-none` |
| Permission mode and tool activity choice (ACP) | `Select` `motion.popup` fade and scale from `scale-95` | `motion-reduce:transition-none` |
| External links (PR, issue, package) | `Button` `link`: no hover change; the underline and the `link` color mark it | Identical |
| Status marks, counts, badges, alerts, the Home mascot | Instant re-render on the next snapshot or answer; a write refusal `Alert` is `live` (announced) | Identical |
| Saving / Saved words (documentation language), saved words (ACP) | Instant text swap | Identical |
| Copy feedback (`Copy` → `Copied` / `Copy failed`, back after 1.8 s) | Instant label and icon swap; the copy `Button` keeps `motion.press` and `motion.color` | Scale clamps to `1`, no transition; the swap stays |

### Architecture workspace motion inventory (`app/features/architecture/`, #4110 b1b)

Covers `ArchitectureWorkspace`, `ArchitectureHistory`, `ArchitectureLayers`, `ArchitectureModules` and `ArchitectureSequence`, and the app components `CommandLine`, `CopyButton` and `ExternalLink`. The scene canvases, the map and its parts belong to batch b1a.

The page has two views: the map and the history. The map switches between the module and the layer base maps; the layer bar on the module base map holds the five layers (today's changes, violations and drift, PR impact, test coverage, decisions). One header row holds the view tabs and the source of the data; one toolbar row holds the base map and the layers. The inspector keeps one width and holds, from the top, the contract check (`ArchitectureStewardPanel`), the selection and the summary of the layer. A card shows its name, its lines and the value of the active layer only; without a selection, the cards that the layer does not mark are dimmed. The decision layer adds the refactor decisions under its summary in the inspector. The module drawer (`#architecture/<capability>`) holds the module list, the module facts and one-hop graph, and the sequence base map of the module's flows.

| State change | Tool and tokens | Reduced motion |
|---|---|---|
| View tab switch (map, history) | `TabsList` `line`: the `nsh/base` `Tabs` indicator travels to the chosen tab; `TabsTrigger` `motion.color` on the label | `motion-reduce:transition-none` on the label; NSH moves the indicator at once |
| Tab panel change | Instant swap of the panel below the tabs | Identical |
| Buttons (back, export, open module, retry, load more, module and node links) | `Button` `motion.press` and `motion.color` | Scale clamps to `1`, no transition |
| History focus on and off | `Toggle` `outline`: `motion.color` to `bg-accent` while on | `motion-reduce:transition-none` |
| History milestone and sequence flow selection | Pressable `Item`: `motion.color` hover wash, `bg-accent` on the chosen row; the selection is `accessibilityState.selected`; the milestone chips are `outline` badges, readable on `accent` | `motion-reduce:transition-none` |
| Reads loading (module index, module page, refactor decisions, history) | `Spinner` `animate-spin` with its label | The spinner stops turning |
| Read failure, refresh failure | `Alert` `destructive`, mounted at once | Identical |
| History load-more failure | Inline `text-danger-text` line under the load-more button, mounted at once | Identical |
| Copy command | `CopyButton`: instant swap to `check` and "Copied" (or "Copy failed"), back after 1.8 s | Identical |
| Layer size bars | `Progress` at a fixed value, no animation | Identical |

### Agent settings and tool catalog motion inventory (`app/features/settings/`, `app/components/ToolGroup.tsx`, #4110 b6)

| State change | Tool and tokens | Reduced motion |
|---|---|---|
| Discard, Reload | `Button` `motion.press` and `motion.color` | Scale clamps to `1`, no transition |
| Docs and review use toggles on a runtime row | `Button` `outline` `sm` with `selected` (`selected:bg-accent`, dark `selected:bg-input`); `motion.press` and `motion.color` | Scale clamps to `1`, no transition |
| Runtime enable switch | `Switch` `motion.thumb` slide and `motion.color` track fill | No slide, no transition |
| Default docs runtime choice | `RadioGroupItem` `motion.color` hover wash; the dot appears in place | `motion-reduce:transition-none` |
| Save agent settings, idle | `Button` `motion.press` and `motion.color` | Scale clamps to `1`, no transition |
| Save agent settings | `Button` `loading`: a `Spinner` before the label while the write runs; the label says `Saving…` | The spinner stops turning |
| Agent settings loading | `Spinner` with its label | The spinner stops turning |
| Default badge, install marks; saved words; refusal and stale alerts | Instant re-render on the next snapshot or answer | Identical |
| Tool row hover and press (opens the upstream page in the browser) | `Item` with `onPress`: `motion.color` wash (`hover:bg-accent/30`, `active:bg-accent/50`; dark `accent/50`, `accent`) | `motion-reduce:transition-none` |
| External links | `Button` `link`: no hover change; the underline and the `link` color mark it | Identical |
| Copy feedback on a command line (`Copy` → `Copied` / `Copy failed`, back after 1.8 s) | Instant label and icon swap; the copy `Button` keeps `motion.press` and `motion.color` | Scale clamps to `1`, no transition |
