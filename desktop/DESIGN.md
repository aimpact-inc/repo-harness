# Repo Harness Desktop — Paper & Ink Design Specification

This specification governs the native NSH (`longbridge/nsh` v0.8.1) Operator Desktop shell in `desktop/` of this repository. The authority is the repo-harness design system (`docs/design/operator-console/design-system/` at the repository root: `tokens.json` and the component notes); where this file and it disagree, the design system wins. Every semantic color token is anchored in `nsh.json` (`"theme.cssVars"`) and `app/theme/tokens.ts`; presentation code (`app/shell/`, `app/features/`, `app/desktop/`) never uses raw hex/rgb literals or Unicode characters as icons.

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
- Left Navigation Rail: `256pt` expanded / `64pt` collapsed on macOS desktop: transparent carrot mark + `repo-harness` wordmark (Space Grotesk 700, 18pt), repository switcher block, 34pt items with 16pt icons, sentence-case caption group names, waiting count on Board as a solid `rh-accent` pill; switches cleanly between Overview, Development (`Board`, `Overview`, `Workflow`, `Antigravity ACP`), Architecture (`Architecture`, `Boundaries`), Workspace (`Worktrees`, `Docs`, `Agents`, `Sessions`), Automation & Health (`Automation`, `Health`, `Logs`, `Settings`, `Operator`).
- Radii: `3px` (`xs`, micro tags), `5px` (`sm`, buttons/inputs), `8px` (`md`, nav rows/banners), `12px` (`lg`, cards/dialogs), `18px` (`xl`, hero containers), `full` (status dots/pills).

## 4. Core `app/ui/` Component Inventory

All interactive controls wrap `nsh/base` primitives with Paper & Ink token styling and accessible roles:
- `Icon`: Dedicated vector `<Canvas>` / SVG `<Image>` renderer for navigation, status, action, theme, locale, and brand marks (no text glyph substitutes).
- `RhButton`: Variants `primary | secondary | outline | ghost | danger` (`outline` renders as the design system's secondary); sizes `sm (32pt) | md (40pt) | lg (48pt)`, default `sm`; label in Space Grotesk 600.
- `RhInput` / `RhTextarea`: Single-line & multiline fields with focus ring (`ring`), placeholder ink, and validation error state.
- `RhSelect`: Token-styled option selector wrapping `nsh/base` `Select`.
- `RhTabs`: Segment / underline tab strip wrapping `nsh/base` `Tabs`.
- `RhSwitch`: Boolean toggle wrapping `nsh/base` `Switch`.
- `RhBadge` / `RhStatusDot`: semantic tone (`neutral | unknown | accent | info | ok | warning | danger | codex | claude`). `unknown` (unknown, not configured, not read) draws a hollow ring, never a solid grey dot.
- `CommandLine`: the design system's CommandCopy: recessed field, 1px interact border, `radius-lg`, 40pt, `$` prompt, ghost Copy that turns into Copied in place.
- Lists inside a card are rows separated by `hairline` rules, not nested bordered sub-cards.
- `RhCard`: Elevated `card` container (`1px border-border`, `rounded-lg`, `p-4`).
- `RhDialog` & `RhAlertDialog`: Accessible modal confirmation & detail sheets wrapping `nsh/base`.
- `RhPopover` & `RhTooltip`: Anchored overlays wrapping `nsh/base`.
- `RhSectionHeader`, `RhKeyValue`, `RhEmptyState`, `RhErrorBanner`, `RhSpinner`: Consistent data framing across all 16 workspaces.

## 5. Motion & Reduced Motion Policy

- Transitions (rail collapse, hover tint, badge updates) use subtle opacity/transform curves (`<= 180ms`).
- All runtime animations read NSH's `reduceMotion()` signal: when enabled, motion durations collapse to `0ms` and transitions snap cleanly with no sliding/spring overshoot.
