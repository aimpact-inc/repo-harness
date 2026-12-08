# Repo Harness Desktop — Paper & Ink Design Specification

This specification governs the native NSH (`longbridge/nsh` v0.8.1) Operator Desktop shell in `desktop/` of this repository. Two authorities split the work. The repo-harness design system (`docs/design/operator-console/design-system/` at the repository root: `tokens.json` and the component notes) owns the colors, type roles and radii; where this file and it disagree, the design system wins. The app's shadcn/ui kit in `app/ui/` owns the components: its spec is `app/ui/README.md`. Every semantic color token is anchored in `nsh.json` (`"theme.cssVars"`) under shadcn/ui's token names; presentation code (`app/shell/`, `app/features/`, `app/desktop/`, `app/components/`) never uses raw hex/rgb literals or Unicode characters as icons, and `bun run check:ui` holds the screen rules.

## 1. Color Roles (`Paper & Ink`)

| Role | Light (`paper`) | Dark (`ink`) | Usage |
|---|---|---|---|
| `background` | `#FBF7EF` | `#121822` | App window canvas, main workspace field |
| `sidebar` | `#F4EEE1` | `#0E131B` | Left navigation rail and recessed panels |
| `card` / `control` | `#FFFFFF` | `#18212E` | Raised workspace cards, inputs, selectors |
| `recessed` | `#F4EEE1` | `#161E2B` | Code blocks, table headers, subtle pills |
| `fill` / `fill-hover` | `#EAE1CF` / `#F7F1E6` | `#222E40` / `#1D2736` | Interactive quiet fills and hover surfaces |
| `foreground` / `strong` | `#294056` / `#14202E` | `#D7DFEA` / `#F3F6FA` | Primary body copy and headings |
| `muted-foreground` | `#51647B` | `#91A1B5` | Secondary metadata, timestamps, captions |
| `placeholder` / `inactive` | `#74879B` / `#9DACBC` | `#637489` / `#4E5E73` | Input placeholders, disabled states |
| `primary` / `primary-hover` | `#A54B15` / `#86390F` | `#A54B15` / `#86390F` | Primary button only (`color-kumo-brand`, carrot-700 in both themes: white text 6.1:1) |
| `rh-accent` / `rh-accent-tint` | `#E8742C` / `#FDF0E4` | `#E8742C` / `#332014` | Brand carrot highlight and warm badges |
| `border` / `hairline` / `input` | `#EAE1CF` / `#F4EEE1` / `#DBCFB6` | `#243042` / `#1C2533` / `#2E3C52` | Structural 1px rules and control outlines |
| `success` / `success-tint` | `#1F8A5B` / `#E4F2EA` | `#34B37A` / `#152E24` | Healthy checks, passing runs, ready states |
| `info` / `info-tint` | `#2D5BB8` / `#E8EFFB` | `#6694EE` / `#17243D` | Agent activity (`Codex`), informational notices |
| `warning` / `warning-tint` | `#D9870A` / `#FBF0DC` | `#E5A93B` / `#332613` | Attention alerts, yellow worktrees, user-gated holds |
| `destructive` / `danger-tint` | `#DC2626` / `#FBE7E7` | `#F87171` / `#38191B` | Errors, failed gates, red confirmations |
| `agent-codex` / `agent-claude` | `#2D5BB8` / `#C2592C` | `#6694EE` / `#E88254` | Multi-seat family badges (`Codex` vs `Claude`) |
| `terminal` / `terminal-foreground` | `#111B27` / `#D8E0EA` | `#0B1018` / `#D8E0EA` | Command snippets and log viewports |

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
- Left Navigation Rail: the kit's `Sidebar` under the title bar, `256pt` expanded / `64pt` collapsed (Architecture starts collapsed; each scope's choice is kept on the device): carrot mark + `repo-harness` wordmark (Space Grotesk 700), repository `Select`, 32pt `SidebarMenuButton` rows with 16pt Lucide icons and a `Tooltip` while collapsed, `SidebarGroupLabel` group names, the waiting count on Board as a `SidebarMenuBadge`, and a footer with the operator status (icon and words), language and theme; switches cleanly between Overview, Development (`Board`, `Overview`, `Workflow`, `Antigravity ACP`), Architecture (`Architecture`, `Boundaries`), Workspace (`Worktrees`, `Docs`, `Agents`, `Sessions`), Automation & Health (`Automation`, `Health`, `Logs`, `Settings`, `Operator`).
- Title bar: one full-width row (`TitleBar`, `52pt`) above the rail and the page. The window is opened with `titleBar: { style: "hidden", height: 52 }`, so the system centers the traffic lights in it; the sidebar toggle (ghost icon button, `panel-left`) sits right after them on the same center line, then the breadcrumb (aligned with the page's left edge while the rail is expanded), then the page actions at the right.
- Radii: `3px` (`xs`, micro tags), `5px` (`sm`, buttons/inputs), `8px` (`md`, nav rows/banners), `12px` (`lg`, cards/dialogs), `18px` (`xl`, hero containers), `full` (status dots/pills).

## 4. Components (`app/ui/`)

Every control is a component of the app's shadcn/ui kit (`app/ui/README.md`): shadcn/ui's names, props, variants and class recipes (new-york v4) on `nsh/base`, with Lucide icons vendored in `assets/icons` from the pinned `lucide-static`. The kit draws Paper & Ink through the tokens above; its two Paper & Ink deviations are status words in the `-text` step and `Card` at `rounded-lg`.

- `Icon` draws a Lucide SVG as a template image tinted like the text beside it. The carrot mark is a brand image (`app/components/BrandMark`), not an icon.
- Status never rests on color alone: an icon or dot sits beside its words.
- Lists inside a card are rows separated by `hairline` rules, not nested bordered sub-cards.
- Every screen composes the kit only. A look the kit lacks becomes a kit variant first. `scripts/check-ui.mjs` strict-scans every string and template literal (including string literal types) in every `.ts`/`.tsx` source file under `app/` except the kit (`app/ui/`) and `*.d.ts` (screens, `app/App.tsx`, `app/theme/`, shared modules, fixtures, `app/test-entries/` and `*.test.*` included) for arbitrary `-[…]` / `[prop:value]` class tokens (a non-class literal that matches one requires a standalone `// check-ui-allow-arbitrary: <reason>` comment on the line immediately above it, covering that one literal only), scans screens for hex literals and `rgb()` colors, and fails a screen that imports `app/legacy-ui` or reaches it through the app modules it imports (the walk stops at the kit).

## 5. Motion & Reduced Motion Policy

- Transitions (rail collapse, hover tint, badge updates) use subtle opacity/transform curves (`<= 180ms`).
- All runtime animations read NSH's `reduceMotion()` signal: when enabled, motion durations collapse to `0ms` and transitions snap cleanly with no sliding/spring overshoot.
- The kit's `motion` tokens (`app/ui/utils.tsx`) carry every control's motion: `color` (`duration-100 ease-out` washes), `press` (`duration-150`, `active:scale-[0.98]`), `thumb` (`duration-200`), `popup` (`duration-150` fade and scale from `scale-95`). Each has its `motion-reduce:` form.

### Shell motion inventory (`app/shell/`)

| State change | Tool and tokens | Reduced motion |
|---|---|---|
| Rail row hover, press, selection | `SidebarMenuButton` `motion.color` on `bg-sidebar-accent`; selection is `accessibilityState.selected` | `motion-reduce:transition-none` |
| Rail collapse and expand (title bar toggle) | Instant width swap (`64` / `256` pt); the workspace takes the width back in the same layout pass | Identical |
| Collapsed rail row and repository tile tooltip | `Tooltip` `motion.popup` fade and scale, placed to the right | `motion-reduce:transition-none` |
| Header and footer buttons | `Button` `motion.press` and `motion.color` | Scale clamps to `1`, no transition |
| Refresh | `Button` `loading`: a `Spinner` replaces the icon while the reads run | The spinner stops turning |
| Language and theme switch | Instant re-render of the copy and tokens | Identical |

### Board motion inventory (`app/features/board/`: `BoardPage`, `BoardOffice`, `TaskDrawer`, `OfficeAdvisorDialog`, `OfficeSetupChecklist`)

| State change | Tool and tokens | Reduced motion |
|---|---|---|
| Office / List / Seats switch, board stage tabs | `TabsList` (`default`): the `nsh/base` indicator slides to the chosen tab; labels `motion.color` | The indicator snaps; `motion-reduce:transition-none` |
| Parent, finding and in-flight row hover and press | `Item` `onPress`: `motion.color` wash (`hover:bg-accent/30`, `active:bg-accent/50`; dark `accent/50`, `accent`) | `motion-reduce:transition-none` |
| Repository select | `Select` `motion.popup` fade and scale from `scale-95` | `motion-reduce:transition-none` |
| Show more in flight, shipped today disclosure | Instant re-render of the rows; the chevron swaps `chevron-right` / `chevron-down` | Identical |
| Reads in flight (parents, board, advisor transcript, sending) | `Spinner` (`animate-spin` on `loader-circle`) | The spinner stops turning |
| Task drawer open and close | `Sheet` on `ModalLayer`: the layer fades (`dialogAnimation()`) | No fade (`animation="none"`) |
| Prev / Next in the drawer | Instant swap of the drawer content | Identical |
| Copy (branch, SHA, command) | `Button` `motion.press`; the label swaps to `Copied` / `Copy failed` for 1.8 s | Scale clamps to `1`, no transition; the label swap stays |
| Office overview mini rooms and boss portrait | `PixelSceneCanvas` frames on a 400 ms clock | Frame pinned to `0`: the scenes stand still |
| Office room scene, sprites and boss effects | `PixelSceneCanvas` frames on a 250 ms clock; `sceneEffect` plays the boss command | Frame pinned to `0`; `sceneEffect` gets `still` and draws its end state |
| Loading repository card | `Skeleton` pulses (`animate-pulse` on `bg-accent`) until the overview reads | Still block, no pulse |
| Repository card hover and press | `Item` (`outline`, `warning` while it waits on the user) `motion.color` | `motion-reduce:transition-none` |
| Scene hit area hover, focus and pick | `Button` `overlay`: `motion.color` on the ring (hover: a `foreground` border in a `card` halo; `primary` selected); no fill, no press scale | `motion-reduce:transition-none` |
| Boss command buttons, legend, chat, crumb | `Button` `motion.press` and `motion.color` | Scale clamps to `1`, no transition |
| Legend, boss confirmation and advisor chat dialogs | `Dialog` on `ModalLayer`: the layer fades | No fade |
| Boss and advisor notices, sent receipt | `Alert` appears in place, no motion | Identical |
| Seat meter | `Progress`: instant value change | Identical |

### Setup and startup motion inventory (`app/features/setup/SetupPages.tsx`, `app/desktop/StartupErrorView.tsx`, #4110 batch b4)

| State change | Tool and tokens | Reduced motion |
|---|---|---|
| Setup page loading | `Spinner` with its label | The spinner stops turning |
| Stale snapshot and failed refresh notes, refused language write | `Alert` `warning` / `destructive`, instant appearance | Identical |
| Check details open and close | `Collapsible` height reveal; `CollapsibleTrigger` chevron turns (`duration-200`) | No reveal, no turn |
| More and fewer checks | `Button` `ghost` `motion.press` and `motion.color`; instant swap of the list | Scale clamps to `1`, no transition |
| Reporting language choice | `TabsList` `default`: the `nsh/base` `Tabs` indicator slides to the chosen tab; `TabsTrigger` `motion.color` | The indicator snaps; `motion-reduce:transition-none` |
| Quota refresh | `Button` `loading`: a `Spinner` replaces the icon while the read runs | The spinner stops turning |
| Command copy, diagnostics copy | Instant swap of the copy button's icon and words (`copy` to `check`, back after 1.8 s on a command, 2 s on diagnostics) | Identical |
| Startup retry | `Button` `loading`: a `Spinner` before the label. The host enters `starting` at once, so the app swaps the error screen for the loading screen in the same pass | The spinner stops turning; the swap is identical |
| Other buttons (Antigravity ACP link) | `Button` `motion.press` and `motion.color` | Scale clamps to `1`, no transition |
| Status marks, count and route badges | Instant re-render | Identical |

### Architecture map motion inventory (`app/features/architecture/`: `ArchitectureMap`, `ArchitectureMapParts`, `ArchitectureSceneCanvas`, `ArchitectureTopology`, `ModuleGraph`; #4110 b1a)

| State change | Tool and tokens | Reduced motion |
|---|---|---|
| Layer bar, topology base, legacy and export buttons, zoom buttons, module graph links and groups | `Button` `motion.press` and `motion.color`; the chosen one swaps `ghost` for `secondary` | Scale clamps to `1`, no transition |
| Pull request picker | `Select` `motion.popup` fade and scale | `motion-reduce:transition-none` |
| Pull request links | `Button` `link`: no hover change; the underline and the `link` color mark it | Identical |
| Fix command copy | `Button` label swaps `Copy` → `Copied` (or `Copy failed`) for 1.8 s, the icon `copy` → `check` | Identical |
| Map loading | `Spinner` turning beside its label | The spinner stops turning |
| Map pan, wheel zoom, zoom buttons and fit | The canvas viewport redraws at once; no tween | Identical |
| Node selection on a canvas | The canvas redraws the selection at once; the inspector swaps its content | Identical |
| Map refresh, layer and lens change | Instant re-render of the canvas marks and the inspector; the side summary keeps the layer it opened with (`LayerSummary`, as on main) | Identical |

### Rules and docs motion inventory (`app/features/rules/`: `RulesPage`, `RulesCandidateDrawer`; `app/features/docs/`: `DocsPage`, `DocsMarkdown`)

| State change | Tool and tokens | Reduced motion |
|---|---|---|
| Candidates / Ledger switch | `TabsList` (`default`): the `nsh/base` indicator slides to the chosen tab; labels `motion.color` | The indicator snaps; `motion-reduce:transition-none` |
| Candidate row hover and press | `Item` (`outline`) `onPress`: `motion.color` wash (`hover:bg-accent/30`, `active:bg-accent/50`; dark `accent/50`, `accent`); a `warning` badge and a link on the row keep 4.5:1 under both | `motion-reduce:transition-none` |
| Evidence list disclosure | Instant re-render of the rows; the chevron swaps `chevron-right` / `chevron-down` | Identical |
| Candidate drawer open and close | `Sheet` on `ModalLayer`: the layer fades (`dialogAnimation()`) | No fade (`animation="none"`) |
| Action switch in the drawer | `Button` `selected`: `motion.color` to `bg-accent`; instant swap of the action body | `motion-reduce:transition-none` |
| Route pick | `RadioGroupItem` `motion.color` hover wash; the dot appears in place | `motion-reduce:transition-none` |
| Submit and reconcile | `Button` `loading`: a `Spinner` before the label while the write runs | The spinner stops turning |
| Copy (prompt, Mermaid, diagram source) | `Button` `motion.press`; the label swaps to `Copied` / `Copy failed` for 1.8 s | Scale clamps to `1`, no transition; the label swap stays |
| Write result, ledger and refusal notices | `Alert` appears in place, no motion | Identical |
| Docs tree folder toggle | `Button` (`ghost`) `motion.color`; the chevron swaps and the children appear in place | `motion-reduce:transition-none` |
| Docs file pick | `Button` (`ghost`) `selected`: `motion.color` to `bg-accent`; instant swap of the preview | `motion-reduce:transition-none` |
| Reads in flight (rules, docs tree, docs file) | `Spinner` (`animate-spin` on `loader-circle`) | The spinner stops turning |
| Mermaid and diagram images | Instant swap from the status text to the image; while an image is pending or stale, the diagram check re-polls every 5 s with no motion | Identical |
| Theme switch in the docs preview | Mermaid redraws in the new appearance; instant swap | Identical |

### Seats motion inventory (`app/features/board/SeatsPage.tsx`, #4110 batch b2b)

| State change | Tool and tokens | Reduced motion |
|---|---|---|
| Tab layout pane buttons | `Button` `outline` with `selected` (`selected:bg-accent`, dark `selected:bg-input`); `motion.press` and `motion.color` | Scale clamps to `1`, no transition |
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

### Worktrees motion inventory (`app/features/worktrees/`, #4110 b3)

| State change | Tool and tokens | Reduced motion |
|---|---|---|
| Row and toolbar buttons (Open in terminal / editor, Clean, Review plan, Retry, Back, Copy) | `Button` `motion.press` and `motion.color` | Scale clamps to `1`, no transition |
| Open in terminal / editor and Clean while the action runs | `Button` `loading`: a `Spinner` before the label, the button disabled | The spinner stops turning |
| Page load and plan build | `Spinner` with its label | The spinner stops turning |
| Investigate, Make plan and Run authorized while the write runs | The label changes to its running words (`Starting the agent…`, `Making plan…`, `Running {count} authorized…`); the buttons disable (`disabled:opacity-50`) | Identical |
| Record and command disclosure on a row | `Button` `ghost` with `expanded`; the chevron swaps (`chevron-right` / `chevron-down`); the panel appears in the same layout pass | Identical |
| Loss list disclosure in the plan review (files, ignored, commits) | `Collapsible` height reveal; `CollapsibleTrigger` chevron turns (`duration-200`) | No reveal, no turn |
| Worktree and authorization checkboxes | `Checkbox` `motion.color` | `motion-reduce:transition-none` |
| Plan choice (keep / delete / archive) | `RadioGroupItem` `motion.color` hover wash | `motion-reduce:transition-none` |
| Archive destination | `Select` `motion.popup` fade and scale from `scale-95` | `motion-reduce:transition-none` |
| Clean confirmation | `showAlertDialog`: the platform's own sheet | The platform's |
| Disk bar, judgment and outcome badges, cleanup results, refusal alerts | Instant re-render on the next snapshot or answer; a refusal `Alert` is `live` (announced) | Identical |
| List and plan review swap (Review plan, Back) | Instant swap inside the page's `Scroll` | Identical |
| Copy feedback on a command line (`Copy` → `Copied` / `Copy failed`, back after 1.8 s) | Instant label swap; on success, the icon swaps `copy` → `check` | Identical |

### Home, Repositories, Tests, Bots and Antigravity ACP motion inventory (#4110 b7)

Screens: `app/features/home/HomePage.tsx`, `app/features/repositories/RepositoriesPage.tsx` and `LanguageControls.tsx`, `app/features/tests/TestsPage.tsx`, `app/features/bots/BotsPage.tsx`, `app/features/antigravity-acp/AntigravityAcpPage.tsx`.

| State change | Tool and tokens | Reduced motion |
|---|---|---|
| Row and card buttons (Board, workspace shortcuts, Show more / Show less, System, Details, Recheck, Install, Log in, Save, Copy) | `Button` `motion.press` and `motion.color` | Scale clamps to `1`, no transition |
| Recheck, Install / Repair, Log in and the two Save buttons while their request runs | `Button` `loading`: a `Spinner` before the label, the button disabled | The spinner stops turning |
| First read of a page or a card (Home, Tests, Bots, Slack reviews, ACP) | `Spinner` with its label | The spinner stops turning |
| Repository row hover and press | `Item` with `onPress`: `motion.color` wash (`hover:bg-accent/30`, `active:bg-accent/50`; dark `accent/50`, `accent`) | `motion-reduce:transition-none` |
| Stale repositories disclosure | `Collapsible` height reveal; the row's chevron swaps (`chevron-right` / `chevron-down`) | No reveal; the chevron swaps |
| Show more / Show less (waiting, continue, repository lists) | The list grows or shrinks in the same layout pass | Identical |
| Failed-case details (Tests) and review text (Bots) | `Button` with `expanded`; the chevron swaps; the panel appears in the same layout pass | Identical |
| Documentation language and test status filter | `TabsList` (`default`): the `nsh/base` indicator slides to the chosen tab; labels `motion.color` | The indicator snaps; `motion-reduce:transition-none` |
| Permission mode and tool activity choice (ACP) | `Select` `motion.popup` fade and scale from `scale-95` | `motion-reduce:transition-none` |
| External links (PR, issue, package) | `Button` `link`: no hover change; the underline and the `link` color mark it | Identical |
| Status marks, counts, badges, alerts, the Home mascot | Instant re-render on the next snapshot or answer; a write refusal `Alert` is `live` (announced) | Identical |
| Saving / Saved words (documentation language), saved words (ACP) | Instant text swap | Identical |
| Copy feedback (`Copy` → `Copied` / `Copy failed`, back after 1.8 s) | Instant label and icon swap; the copy `Button` keeps `motion.press` and `motion.color` | Scale clamps to `1`, no transition; the swap stays |

### Architecture workspace motion inventory (`app/features/architecture/`, #4110 b1b)

Covers `ArchitectureWorkspace`, `ArchitectureHistory`, `ArchitectureLayers`, `ArchitectureModules` and `ArchitectureSequence`, and the app components `CommandLine`, `CopyButton` and `ExternalLink`. The scene canvases, the map and its parts belong to batch b1a.

| State change | Tool and tokens | Reduced motion |
|---|---|---|
| View tab switch (map, layers, sequence, topology, modules, history, refactor) | `TabsList` `line`: the `nsh/base` `Tabs` indicator travels to the chosen tab; `TabsTrigger` `motion.color` on the label | `motion-reduce:transition-none` on the label; NSH moves the indicator at once |
| Tab panel change | Instant swap of the panel below the tabs | Identical |
| Buttons (back, export, open module, retry, load more, prompt text, module and node links) | `Button` `motion.press` and `motion.color` | Scale clamps to `1`, no transition |
| History focus on and off | `Toggle` `outline`: `motion.color` to `bg-accent` while on | `motion-reduce:transition-none` |
| History milestone and sequence flow selection | Pressable `Item`: `motion.color` hover wash, `bg-accent` on the chosen row; the selection is `accessibilityState.selected`; the milestone chips are `outline` badges, readable on `accent` | `motion-reduce:transition-none` |
| Reads loading (module index, module page, refactor decisions, review prompt, history) | `Spinner` `animate-spin` with its label | The spinner stops turning |
| Read failure, refresh failure | `Alert` `destructive`, mounted at once | Identical |
| History load-more failure | Inline `text-danger-text` line under the load-more button, mounted at once | Identical |
| Review prompt shard select | `Select` `motion.popup` fade and scale | `motion-reduce:transition-none` |
| Review prompt text show and hide | Instant mount and unmount | Identical |
| Copy command or prompt text | `CopyButton`: instant swap to `check` and "Copied" (or "Copy failed"), back after 1.8 s | Identical |
| Layer size bars | `Progress` at a fixed value, no animation | Identical |

### System, agent settings, CLI and tools motion inventory (`app/features/system/`, `settings/`, `cli/`, `tools/`, #4110 b6)

| State change | Tool and tokens | Reduced motion |
|---|---|---|
| Reporting language choice (System) and kind filter (Tools) | `TabsList` (`default`): the `nsh/base` indicator slides to the chosen tab; `TabsTrigger` labels `motion.color` | The indicator snaps; `motion-reduce:transition-none` |
| Theme and UI language buttons (System), Discard, Reload | `Button` `motion.press` and `motion.color` | Scale clamps to `1`, no transition |
| Theme and UI language switch | Instant re-render of the copy and tokens | Identical |
| Docs and review use toggles on a runtime row | `Button` `outline` `sm` with `selected` (`selected:bg-accent`, dark `selected:bg-input`); `motion.press` and `motion.color` | Scale clamps to `1`, no transition |
| Runtime enable switch | `Switch` `motion.thumb` slide and `motion.color` track fill | No slide, no transition |
| Default docs runtime choice | `RadioGroupItem` `motion.color` hover wash; the dot appears in place | `motion-reduce:transition-none` |
| Save agent settings, idle | `Button` `motion.press` and `motion.color` | Scale clamps to `1`, no transition |
| Save agent settings | `Button` `loading`: a `Spinner` before the label while the write runs; the label says `Saving…` | The spinner stops turning |
| Agent settings, notify relay and CLI inventory loading | `Spinner` with its label | The spinner stops turning |
| Collector, language, runtime, notify and CLI badges; saved words; refusal, stale and version-mismatch alerts | Instant re-render on the next snapshot or answer | Identical |
| CLI uninstall disclosure | `Button` `ghost` with `expanded`: `motion.press` and `motion.color`; the chevron swaps (`chevron-right` / `chevron-down`); the steps appear in the same layout pass | Scale clamps to `1`, no transition; the swap stays |
| Tool row hover and press | `Item` with `onPress`: `motion.color` wash (`hover:bg-accent/30`, `active:bg-accent/50`; dark `accent/50`, `accent`) | `motion-reduce:transition-none` |
| Tool search field | `Input` field frame `motion.color` and the focus ring | No transition |
| Search and filter results | Instant re-render of the groups | Identical |
| Tool detail open and close | `Sheet` on `ModalLayer`: the layer fades (`dialogAnimation()`) | No fade (`animation="none"`) |
| External links (upstream, docs, GitHub repository) | `Button` `link`: no hover change; the underline and the `link` color mark it | Identical |
| Copy feedback on a command line (`Copy` → `Copied` / `Copy failed`, back after 1.8 s) | Instant label and icon swap; the copy `Button` keeps `motion.press` and `motion.color` | Scale clamps to `1`, no transition |
