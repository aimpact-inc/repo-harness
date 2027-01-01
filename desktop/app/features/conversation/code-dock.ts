import { context, type Signal } from "nsh";
import { Menu } from "nsh/desktop";
import type { PaneAction } from "repo-harness-native";
import { t } from "../../i18n";
import type { DockAreaLayout, DockAreaRef, DockNode } from "../../ui";

export const ARRANGEMENTS = ["tabs", "columns", "rows"] as const;
type Arrangement = (typeof ARRANGEMENTS)[number];

function groups(node: DockNode): string[][] {
  return node.type === "tabs" ? [node.panels] : node.children.flatMap(groups);
}

// The native tree keeps a root split around a single tab group or nested split.
function arrangement(node: DockNode): Arrangement {
  if (node.type === "tabs") return "tabs";
  if (node.children.length === 1) return arrangement(node.children[0]!);
  return node.axis === "horizontal" ? "columns" : "rows";
}

export function arrange(ids: string[], mode: Arrangement): DockAreaLayout {
  const tabs = (items: string[]): DockNode => ({ type: "tabs", panels: items, activeIndex: 0 });
  if (ids.length < 2 || mode === "tabs") return { center: tabs(ids) };
  return { center: { type: "split", axis: mode === "rows" ? "vertical" : "horizontal",
    children: [tabs([ids[0]!]), tabs(ids.slice(1))] } };
}

export function createDockCommands(options: {
  project: string;
  ids: string[];
  writable: () => boolean;
  visible: (id: string) => boolean;
  panelForSeat: (seat: string) => string | undefined;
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
    restore();
    options.apply(arrange(ids, mode));
  };
  const show = (id: string) => {
    if (!live || !ids.includes(id)) return;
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
      { id: "close", label: t("code.closePane"), disabled: current.length < 2 },
    ];
  };
  const invoke = async (id: string, command: string) => {
    if (!live || !ids.includes(id) || !actions(id).some(a => a.id === command && !a.disabled)) return;
    if (command === "show") return show(id);
    if (command === "tabs") {
      restore();
      const panels = open();
      options.apply({ center: { type: "tabs", panels, activeIndex: panels.indexOf(id) } });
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
  };
  return {
    project, preset, show, actions, invoke,
    multiple: ids.length > 1,
    writable: options.writable,
    panelForSeat: options.panelForSeat,
    visible: (id: string) => open().includes(id) && options.visible(id),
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
export const CodeDock = context<Signal<DockCommands | null> | null>(null);
