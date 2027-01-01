import { context, type Signal } from "nsh";
import { Menu } from "nsh/desktop";
import type { ConversationHost } from "@rh/core/operator/conversation";
import type { PaneAction } from "repo-harness-native";
import { t } from "../../i18n";
import type { DockAreaLayout, DockAreaRef, DockNode } from "../../ui";

export const ARRANGEMENTS = ["tabs", "columns", "rows"] as const;
type Arrangement = (typeof ARRANGEMENTS)[number];

export function groups(node: DockNode): string[][] {
  return node.type === "tabs" ? [node.panels] : node.children.flatMap(groups);
}

// The native tree keeps a root split around a single tab group or nested split.
function arrangement(node: DockNode): Arrangement {
  if (node.type === "tabs") return "tabs";
  if (node.children.length === 1) return arrangement(node.children[0]!);
  return node.axis === "horizontal" ? "columns" : "rows";
}

/** `front` stays the chosen tab of its group. */
export function arrange(ids: string[], mode: Arrangement, front: string | null = null): DockAreaLayout {
  const tabs = (items: string[]): DockNode =>
    ({ type: "tabs", panels: items, activeIndex: Math.max(0, items.indexOf(front ?? "")) });
  if (ids.length < 2 || mode === "tabs") return { center: tabs(ids) };
  return { center: { type: "split", axis: mode === "rows" ? "vertical" : "horizontal",
    children: [tabs([ids[0]!]), tabs(ids.slice(1))] } };
}

/**
 * The same arrangement for a changed set of terminals. `known` is the set that `layout` was made for, so a terminal that
 * the user closed stays closed. A new one opens as a tab beside `beside`. Null: nothing of the arrangement is left.
 */
export function adopt(layout: DockAreaLayout, known: string[], ids: string[], beside: string | null, front: string | null): DockAreaLayout | null {
  const prune = (node: DockNode): DockNode | null => {
    if (node.type === "tabs") {
      const panels = node.panels.filter(id => ids.includes(id));
      const active = node.panels[node.activeIndex ?? 0] ?? "";
      return panels.length === 0 ? null : { ...node, panels, activeIndex: Math.max(0, panels.indexOf(active)) };
    }
    const kept = node.children.flatMap((child, at) => {
      const next = prune(child);
      return next === null ? [] : [{ next, size: node.sizes?.[at] ?? null }];
    });
    if (kept.length === 0) return null;
    // The sizes of a split with one pane less no longer fill it.
    const sizes = kept.length === node.children.length ? node.sizes : undefined;
    return { type: "split", axis: node.axis, children: kept.map(child => child.next), ...(sizes ? { sizes } : {}) };
  };
  const center = prune(layout.center);
  if (center === null) return null;
  const fresh = ids.filter(id => !known.includes(id));
  const all = groups(center);
  const home = all.find(group => beside !== null && group.includes(beside)) ?? all[0]!;
  const place = (node: DockNode): DockNode => {
    if (node.type === "split") return { ...node, children: node.children.map(place) };
    const panels = node.panels === home ? [...node.panels, ...fresh] : node.panels;
    return { ...node, panels, activeIndex: front !== null && panels.includes(front) ? panels.indexOf(front) : node.activeIndex ?? 0 };
  };
  return { ...layout, center: place(center) };
}

/** The tab that one step from `before` to `after` chose, when nothing else moved. */
export function chosenTab(before: DockNode, after: DockNode): string | null {
  if (before.type === "tabs" && after.type === "tabs") {
    const same = before.panels.join("\n") === after.panels.join("\n");
    const index = after.activeIndex ?? 0;
    return same && index !== (before.activeIndex ?? 0) ? after.panels[index] ?? null : null;
  }
  if (before.type === "tabs" || after.type === "tabs" || before.children.length !== after.children.length) return null;
  return before.children.map((child, at) => chosenTab(child, after.children[at]!)).find(id => id !== null) ?? null;
}

/** The tab that shows in the group of `id`; null when `id` is not open. */
export function frontOf(node: DockNode, id: string): string | null {
  if (node.type !== "tabs") return node.children.map(child => frontOf(child, id)).find(found => found !== null) ?? null;
  return node.panels.includes(id) ? node.panels[node.activeIndex ?? 0] ?? null : null;
}

export interface CodeTab {
  readonly id: string;
  readonly name: string;
  /** The name with the agent, for a screen reader. */
  readonly label: string;
  /** Null: a shell, which has no agent. */
  readonly host: ConversationHost | null;
}

export function createDockCommands(options: {
  project: string;
  ids: string[];
  writable: () => boolean;
  visible: (id: string) => boolean;
  /** The pane that has the keyboard, or had it last. */
  focused: () => string | null;
  /** Gives the keyboard to a pane. */
  focus: (id: string) => void;
  panelForSeat: (seat: string) => string | undefined;
  tab: (id: string) => CodeTab;
  /** Ends the shell of a pane; null for an agent, which ends by itself. */
  end: (id: string) => (() => void) | null;
  layout: () => DockAreaLayout;
  apply: (layout: DockAreaLayout) => void;
  zoomed: () => string | null;
  dock: () => DockAreaRef;
}) {
  const { project, ids, layout, dock, zoomed } = options;
  let live = true;
  const open = () => groups(layout().center).flat();
  const restore = () => { if (zoomed() !== null) dock().toggleZoom(); };
  const preset = (mode: Arrangement) => {
    if (!live) return;
    const front = options.focused();
    restore();
    options.apply(arrange(ids, mode, front));
    if (front) options.focus(front);
  };
  const show = (id: string) => {
    if (!live || !ids.includes(id)) return;
    options.focus(id);
    restore();
    if (open().includes(id)) dock().selectPanel(id);
    else dock().addPanel(id, "center");
  };
  const actions = (id: string): PaneAction[] => {
    const current = open();
    const singleGroup = arrangement(layout().center) === "tabs";
    if (!current.includes(id)) return [{ id: "show", label: t("code.show"), disabled: false }];
    return [
      { id: "right", label: t("code.splitRight"), disabled: ids.length < 2 },
      { id: "bottom", label: t("code.splitDown"), disabled: ids.length < 2 },
      { id: "zoom", label: t(zoomed() === null ? "code.zoom" : "code.restore"), disabled: singleGroup },
      { id: "tabs", label: t("code.mergeTabs"), disabled: singleGroup },
      options.end(id)
        ? { id: "end", label: t("code.endShell"), disabled: false }
        : { id: "close", label: t("code.closePane"), disabled: current.length < 2 },
    ];
  };
  const invoke = async (id: string, command: string) => {
    if (!live || !ids.includes(id) || !actions(id).some(a => a.id === command && !a.disabled)) return;
    if (command === "show") return show(id);
    if (command === "end") return options.end(id)?.();
    if (command === "tabs") {
      restore();
      const panels = open();
      options.apply({ center: { type: "tabs", panels, activeIndex: panels.indexOf(id) } });
      options.focus(id);
      return;
    }
    if (command === "close") {
      restore();
      dock().closePanel(id);
      return;
    }
    const group = await dock().groupOf(id);
    if (!live || group === null) return;
    if (command === "zoom") {
      dock().selectPanel(id);
      dock().toggleZoom(group);
      options.focus(id);
      return;
    }
    // Split with an existing sibling. A second viewer would compete for the PTY size.
    const current = open();
    const siblings = groups(layout().center).find(group => group.includes(id));
    const other = (panel: string) => panel !== id;
    const peer = siblings?.find(other) ?? current.find(other) ?? ids.find(other);
    if (!peer || (command !== "right" && command !== "bottom")) return;
    restore();
    dock().selectPanel(id);
    dock().movePanel(peer, { group, side: command });
    options.focus(id);
  };
  return {
    project, preset, show, actions, invoke,
    multiple: ids.length > 1,
    writable: options.writable,
    focused: options.focused,
    panelForSeat: options.panelForSeat,
    /** The open terminals, in the order of the panes. */
    tabs: (): CodeTab[] => open().map(options.tab),
    visible: options.visible,
    mode: () => arrangement(layout().center),
    menu(id: string, at: { x: number; y: number }) {
      void Menu.popup(actions(id).map(action => ({
        label: action.label, disabled: action.disabled, onSelect: () => void invoke(id, action.id),
      })), at);
    },
    dispose() { live = false; },
  };
}

export type DockCommands = ReturnType<typeof createDockCommands>;
/** The shell that the user opened last. The dock that first has it shows it and gives it the keyboard. */
export interface OpenedShell {
  readonly repositoryId: string;
  readonly threadId: string;
}
export const CodeShell = context<Signal<OpenedShell | null> | null>(null);
export const CodeDock = context<Signal<DockCommands | null> | null>(null);
