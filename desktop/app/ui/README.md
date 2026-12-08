# `app/ui` — the app's shadcn/ui kit for NSH, in Paper & Ink

`app/ui` is the one UI standard of the desktop app: the components of [shadcn/ui](https://ui.shadcn.com) (new-york v4)
rebuilt on NSH's unstyled `nsh/base` primitives, with shadcn/ui's names, props, variants and class recipes, and
**Lucide** icons. It is the kit of `byok-sdk`'s desktop app, lifted whole; repo-harness gives it the **Paper & Ink**
token values instead of zinc. A person who knows shadcn/ui reads a screen here without a glossary; a screen that needs a
control asks the kit for it and styles nothing of its own.

## Layers

| Layer | Where | What it may import | Rule |
| --- | --- | --- | --- |
| Behavior | `nsh/base` (NSH) | — | Focus, keyboard, accessibility, overlays, anchoring. Unstyled. |
| Kit | `app/ui/` | `nsh`, `nsh/base`, its own files, `assets/icons` | Every color, radius, size and motion class. No app import, no i18n, no store. |
| App components | `app/components/` | the kit, `nsh`, the app | App-only pieces composed from the kit: `BrandMark`, `Mascot`. |
| Screens | `app/shell/`, `app/features/`, `app/desktop/` | the kit, app components, `nsh` layout (`View`, `Text`, `Scroll`, `List`) | Layout classes only (`flex-*`, `gap-*`, `p-*`, `w-*`) and the semantic text colors. No `nsh/base` control (window chrome `TitleBar` excepted), no hex, no arbitrary `-[…]` class. |

`bun run check:ui` (`scripts/check-ui.mjs`, the desktop CI's first step) holds the screen rules for every screen. It
strict-scans every string and template literal (including string literal types) in every `.ts`/`.tsx` source file under
`app/` except the kit (`app/ui/`) and `*.d.ts` (screens, `app/App.tsx`, `app/theme/`, shared modules, fixtures,
`app/test-entries/` and `*.test.*` included) for arbitrary `-[…]` / `[prop:value]` class tokens, and scans screen files
for hex literals and `rgb()` colors; a non-class display literal that matches an arbitrary class token must carry a
standalone `// check-ui-allow-arbitrary: <reason>` comment on the immediately preceding line (one literal only, never a
block or file). It also fails a screen that imports `app/legacy-ui` (the earlier `Rh*` components, now deleted) or
reaches it through the app modules the screen imports. The walk stops at the kit, and a helper module that no screen
imports is not checked for legacy taint.

## Tokens

`docs/design/operator-console/design-system/tokens.json` owns the colors. `nsh.json` `theme.cssVars` carries its
Paper & Ink values, light and dark, under shadcn/ui's v4 token names: `background`, `foreground`, `card`, `popover`,
`primary`, `secondary`, `muted`, `accent`, `destructive`, `border`, `input`, `ring`, `sidebar*`, each with its
`-foreground` where shadcn/ui has one. The radii are Paper & Ink's: `rounded-sm` `5`, `rounded-md` `8`, `rounded-lg` `12`,
`rounded-xl` `18` pt.

The kit reads these Paper & Ink extensions as well:

| Token | Used by |
| --- | --- |
| `success`, `warning`, `info` | the status fills: the `/15` tint of `Badge` `success` / `warning` / `info`, and the runs of `ProgressSegments` |
| `success-text`, `warning-text`, `danger-text`, `info-text` | status words: `Badge`, `Alert`, toasts, `FieldError`, destructive menu rows; `StatusIcon` marks |
| `brand-text` | `StatusIcon` `accent` (a status that asks for the user) |

Screens may also read the remaining Paper & Ink roles (`strong`, `recessed`, `fill`, `rh-accent*`, `brand-text`,
`agent-*`, `terminal*`, `info*`); `DESIGN.md` § 1 lists them.

`app/ui/theme.test.tsx` holds the resolved values (`resolved-tokens.fixture.ts`) and the WCAG gates: body text `4.5:1` on
every surface, status words `4.5:1` on `background`, `card` and their badge tint, white on the destructive fill, and
`3:1` for the status fills and the focus ring as marks. One trade-off is held at a floor instead: the design system's
`warning` amber is `2.65:1` on the light page, under `3:1` for a mark. The kit uses `warning` as a `/15` tint and as a
`ProgressSegments` run, which always has its words beside it.

## Components

Names follow shadcn/ui. Files are kebab-case as in a shadcn/ui project (`button.tsx`), and `index.ts` exports them all.

| shadcn/ui | Kit | Built on | Notes |
| --- | --- | --- | --- |
| Button | `Button`, `buttonVariants()` | `nsh/base` `Button` | variants `default` `destructive` `outline` `secondary` `ghost` `link`, + `overlay` (kit extension); sizes `default` `xs` `sm` `lg` `icon` `icon-xs` `icon-sm` `icon-lg`; `loading` shows a `Spinner`; `role="link"` for one that opens a page |
| Badge | `Badge`, `StatusIcon` | `View` | + `success`, `warning`, `danger`, `info` (kit extension: `/15` status tints); `overPicture` puts an opaque `card` pill under it; `StatusIcon` (kit extension) marks a status beside its words |
| Card | `Card`, `CardHeader`, `CardTitle`, `CardDescription`, `CardContent`, `CardFooter` | `View` | + `size` `sm` / `xs` and `variant` `muted` / `warning` for dense panels; `CardHeader` `action` replaces `CardAction` and sits beside the heading, not over it |
| Alert | `Alert`, `AlertTitle`, `AlertDescription` | `View` | + `success`, `warning`; `live` announces it |
| Input, Textarea, Label | `Input`, `Textarea`, `Label` | `nsh/base` `Input` | `invalid` draws the destructive ring; + `mono` on `Input` and `Textarea` sets the mono family (kit extension) |
| Field | `Field`, `FieldLabel`, `FieldDescription`, `FieldError`, `FieldSet`, `FieldLegend`, `FieldGroup`, `FieldContent` | `View` | `FieldError` renders only with text, as `role="alert"` |
| Input Group | `InputGroup`, `InputGroupTextarea`, `InputGroupAddon`, `InputGroupButton` | `View` + `nsh/base` `Input` | the chat composer (`rounded-2xl`, round Send / Stop) |
| Select | `Select` | `nsh/base` `Select` | takes `items` (see Deviations) |
| Checkbox, Switch, Radio Group | `Checkbox`, `Switch`, `RadioGroup`, `RadioGroupItem` | `nsh/base` | `RadioGroup` `axis` (`horizontal`: a wrapping row whose arrow keys run Left and Right); `RadioGroupItem` takes `label` / `description` and trailing children |
| Tabs | `Tabs`, `TabsList`, `TabsTrigger`, `TabsContent` | `nsh/base` `Tabs` | `TabsList` variants `default` (segmented), `line`, `chips` (a panel's tab strip, kit extension) |
| Toggle, Toggle Group | `Toggle`, `ToggleGroup` | `nsh/base` `Toggle` | |
| Dropdown Menu, Context Menu | `DropdownMenu`, `DropdownMenuItem`, `…CheckboxItem`, `…Label`, `…Separator`, `…Shortcut`, `…Sub`; `ContextMenu*` | `nsh/base` `Menu`, `ContextMenu` | `ContextMenu` opens on right click, Ctrl-click, Shift+F10 and a held finger |
| Popover, Hover Card, Tooltip | `Popover`, `HoverCard`, `Tooltip` | `nsh/base` | `Tooltip` is inverted (`bg-foreground text-background`) |
| Dialog, Alert Dialog | `Dialog`, `DialogHeader`, `DialogTitle`, `DialogDescription`, `DialogFooter`, `DialogBody`; `showAlertDialog()` | `ModalLayer` (`nsh/base` `Dialog`), `AlertDialog` | the title and description name the dialog for screen readers |
| Sheet | `Sheet`, `SheetHeader`, `SheetTitle`, `SheetDescription`, `SheetContent`, `SheetFooter` | `ModalLayer` (`nsh/base` `Dialog`) | its ✕ takes the focus as it opens |
| Sonner | `Toaster`, `Toast` | `nsh/base` `ToastStack`, `Toast` | types `info` `success` `warning` `error` |
| Sidebar | `Sidebar`, `SidebarHeader`, `SidebarContent`, `SidebarFooter`, `SidebarGroup`, `SidebarGroupLabel`, `SidebarMenu`, `SidebarMenuButton`, `SidebarMenuBadge`, `SidebarSeparator` | `View` + `Button` | no provider or collapse state: the app's columns are `ResizablePanelGroup` |
| Item | `Item`, `ItemMedia`, `ItemContent`, `ItemTitle`, `ItemDescription`, `ItemActions`, `ItemGroup`, `ItemSeparator`, `ItemHeader` | `View` | pressable when it has `onPress`, `expanded` for a row that shows and hides something (light washes `accent/30` hover, `accent/50` press, so a status badge or link on the row keeps `4.5:1`); + `warning` (kit extension); `ItemTitle` / `ItemDescription` `wrap` shows the whole text |
| Empty | `Empty`, `EmptyHeader`, `EmptyMedia`, `EmptyTitle`, `EmptyDescription`, `EmptyContent` | `View` | |
| Collapsible | `Collapsible`, `CollapsibleTrigger` | `nsh/base` `Collapsible` | |
| Progress, Spinner, Skeleton | `Progress`, `ProgressSegments`, `Spinner`, `Skeleton` | `nsh/base` `Progress` | + `label` on `Progress` and `Spinner`; `ProgressSegments`, a rail split into status runs (kit extensions) |
| Avatar, Kbd, Separator | `Avatar`, `Kbd`, `Separator` | `nsh/base` `Avatar` | `Avatar` takes `name` for its initials |
| Resizable, Scroll Area | `ResizablePanelGroup`, `ResizablePanel`, `ScrollArea`, `scrollbarTheme` | `nsh/base` | |
| (none) | `Markdown` | `nsh/base` `TextView` | kit extension: selectable CommonMark, links reported to `onLinkPress`, a Copy action on code blocks, custom fenced blocks through `renderCustom` |
| (lucide-react) | `Icon` | `Image` template | `name` is the Lucide name; color follows the control's text (`Foreground` context) unless a `text-*` class is given |

## Deviations from shadcn/ui, and why

NSH has no DOM, no `asChild` and no CSS cascade, so a few shapes differ. Each keeps shadcn/ui's names.

- **Triggers are a prop** (`DropdownMenu`, `ContextMenu`, `Popover`, `HoverCard`, `Select`): `nsh/base` anchors the
  popup to the element it renders, so there is no `…Trigger` child and no `…Content` wrapper.
- **`Dialog` is root and content in one**: the root is the panel. Open it from state; there is no `DialogTrigger`.
- **One modal layer under `Dialog` and `Sheet`** (`modal.tsx` `ModalLayer`): `nsh/base`'s `Dialog` for the focus trap,
  Escape and the dialog's name, with the kit's own `bg-black/50` backdrop, hidden from screen readers and no Tab stop.
  `nsh/base`'s own backdrop (`backdropClass`, and `Sheet`'s) is an unnamed pressable view, which Windows UI Automation
  exposes as a focusable Button over the window (byok-sdk#2516, Windows 150 % run). The layer fades in and out as one.
- **`Select` takes `items`** (`{ value, title }[]`) instead of `SelectItem` children: NSH's select draws the list
  itself.
- **`Tooltip` takes `content`** (a string), the trigger as its child.
- **`Button` takes `role="link"`** where shadcn/ui writes `<Button asChild><a>`: a `link` button that opens a page
  outside the app is read as a link.
- **No inherited text color**: NSH text does not inherit from a parent view, so a control passes its foreground to
  its children through the `Foreground` context, and `renderContent()` wraps a bare string child in a styled `Text`.
- **`leading-snug` where shadcn/ui writes `leading-none`** (`Badge`, `Label`, `Switch`, `Checkbox`, `RadioGroup`,
  `DialogTitle`, `CardTitle`): an NSH `Text` clips its glyphs to its line box, so a 1.0 line height cuts the
  descenders (`g`, `y`) at 100 % scale on Windows. Kit text never uses `leading-none`.
- **Kit extensions** (marked above): `Badge` / `Alert` `success` and `warning`, `Badge` `danger` and `info`,
  `ProgressSegments`, `Card` `size` / `variant`, `Item` `warning` (as `Card`'s, a row that waits on the user, outlined
  in `warning-text`), `TabsList` `chips`, `Progress` / `Spinner` `label`, `Input` `mono` (an identifier in the mono
  family), a layout-only `class` on `SidebarMenuButton` (`justify-center` for an icon-only row in the collapsed rail),
  `RadioGroup` `axis`, `CardHeader` `action`, `Button` `overlay` (a transparent hit area over a picture: a ring on hover and while selected, never a fill; the hover
  ring is two-tone, a `foreground` border in a `card` halo, so it holds `3:1` on any picture), `Button` `role`
  (`link` for a button that opens a page), `Badge` `overPicture` (an opaque `card` pill under a badge drawn over a
  picture), `ItemTitle` / `ItemDescription` `wrap` (the whole text, for a row no other view shows in full), and
  `StatusIcon` (a status mark in the status's text step, so it holds `4.5:1` where the `warning` fill as a dot does not).

### Paper & Ink deviations

- **Status words take the text step.** shadcn/ui writes `text-success`, `text-warning` and `text-destructive`. Paper & Ink
  keeps a fill step and a darker text step per status, and the fill step fails `4.5:1` as text, so the kit writes
  `text-success-text`, `text-warning-text` and `text-danger-text`.
- **A selected `Button` in dark takes `input`.** shadcn/ui writes `selected:bg-accent` for both appearances. Paper &
  Ink's dark `accent` equals its `secondary` fill and is within a few steps of the outline's `input/30`, so a selected
  button there would look unselected. A selected `link` keeps `accent`: its `link` text on `input` is below `4.5:1`.
  `theme.test.tsx` holds the fills and their text contrast.
- **`Card` is `rounded-lg`** (`12` pt), Paper & Ink's card radius; shadcn/ui's `rounded-xl` would be `18` pt here.
- **Text children follow their signals.** byok-sdk's kit reads a component's children once, so `<Badge>{ready() ? "Ready" : "Loading"}</Badge>`
  kept its first words. Every component here renders its children in a binding (`() => renderContent(...)`), as
  `TabsTrigger` already did; `theme.test.tsx` holds it for `Badge` and `Button`.

## The kit's own words

The kit says a few words itself (a close button's label, a spinner's "Loading", a select placeholder, a toast's
"Dismiss"). They are English until the app calls `setUiStrings(() => ({ … }))` once with its translations ,
so the kit stays free of the app's i18n.

## Adding to the kit

1. Start from the shadcn/ui component's source (new-york v4): keep its name, props, variants and classes; replace
   Radix / Base UI with the matching `nsh/base` primitive.
2. Use only theme tokens (`bg-primary`, `text-muted-foreground`, `border-input`, `ring-ring/50`), Tailwind steps and
   `focusRing` / `motion` from `utils.tsx`; no hex, palette class or arbitrary size.
3. Export it from `index.ts`, show each variant in `theme.fixture.tsx`, and cover new tokens in `theme.test.tsx`.
4. Icons: copy the SVG from `lucide-static/icons` (the pinned devDependency) into `assets/icons` and list it in
   `icon.tsx`. `bun run check:ui` keeps the copies byte-equal; `bun run icons:sync` refreshes them.
