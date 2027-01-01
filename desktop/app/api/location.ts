export const CAPABILITY_ID = /^capability\.[a-z0-9-]+(\.[a-z0-9-]+)+$/u;

/** The sidebar's pages, in sidebar order, without groups. */
export const WORKSPACES = [
  { id: "home" },
  { id: "whiteboard" },
  { id: "chat" },
  { id: "board" },
  { id: "architecture" },
  { id: "docs" },
  { id: "environment" },
] as const;

export type SidebarWorkspace = (typeof WORKSPACES)[number]["id"];

/** Pages opens from a conversation; Tools temporarily opens from Environment until Bot navigation replaces Chat. */
export type Workspace = SidebarWorkspace | "pages" | "tools" | "pm";

export function sidebarWorkspace(workspace: Workspace): SidebarWorkspace | null {
  return workspace === "pm" ? null : workspace === "pages" ? "chat" : workspace === "tools" ? "environment" : workspace;
}

export interface WorkspaceLocation {
  readonly workspace: Workspace;
  /** `#architecture/<cap>` selects a module. */
  readonly module: string | null;
  /** Page subject (`#board/office/...`, `#docs/<path>`, `#whiteboard/<entry>`). */
  readonly item: string | null;
}

const REPOSITORY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const ISSUE_NUMBER = /^[1-9][0-9]{0,9}$/u;
const REGISTERED_REPOSITORY_ID = /^repo_[0-9a-f]{16}$/u;

export type BoardLayout = "list" | "office";
const OFFICE_SEGMENT = "office";

export const DEFAULT_LOCATION: WorkspaceLocation = {
  workspace: "board",
  module: null,
  item: OFFICE_SEGMENT,
};

export interface BoardPlace {
  readonly repository_id: string;
  readonly parent: number;
  readonly issue: number | null;
  readonly layout: BoardLayout;
}

export function boardLayout(item: string | null): BoardLayout {
  return item !== null && item.split("/")[0] === OFFICE_SEGMENT ? "office" : "list";
}

export function boardPlace(item: string | null): BoardPlace | null {
  if (item === null) return null;
  const layout = boardLayout(item);
  const [repository, parent, issue, ...rest] = item
    .split("/")
    .slice(layout === "office" ? 1 : 0);
  if (
    rest.length > 0 ||
    repository === undefined ||
    !REPOSITORY_ID.test(repository) ||
    parent === undefined ||
    !ISSUE_NUMBER.test(parent)
  ) {
    return null;
  }
  if (issue !== undefined && !ISSUE_NUMBER.test(issue)) return null;
  return {
    repository_id: repository,
    parent: Number(parent),
    issue: issue === undefined ? null : Number(issue),
    layout,
  };
}

/** `office/<repo>/loose`: the room for the work of a repository that names no parent. */
const LOOSE_SEGMENT = "loose";

export function boardRoom(item: string | null): string | null {
  if (item === null) return null;
  const [office, repository, loose, ...rest] = item.split("/");
  return office === OFFICE_SEGMENT &&
    repository !== undefined &&
    (loose === undefined || loose === LOOSE_SEGMENT) &&
    rest.length === 0 &&
    REGISTERED_REPOSITORY_ID.test(repository)
    ? repository
    : null;
}

/** Whether the address names the room for work without a parent, also while a parent of the repository has work. */
export const boardRoomIsLoose = (item: string | null): boolean =>
  boardRoom(item) !== null && item!.split("/")[2] === LOOSE_SEGMENT;

export function boardRoomLocation(repository_id: string, room?: "loose"): WorkspaceLocation {
  const item = [OFFICE_SEGMENT, repository_id, ...(room === "loose" ? [LOOSE_SEGMENT] : [])].join("/");
  return { workspace: "board", module: null, item };
}

export function boardLocation(place: BoardPlace): WorkspaceLocation {
  const subject = [
    place.repository_id,
    place.parent,
    ...(place.issue === null ? [] : [place.issue]),
  ];
  return {
    workspace: "board",
    module: null,
    item: (place.layout === "office" ? [OFFICE_SEGMENT, ...subject] : subject).join("/"),
  };
}

export function boardHomeLocation(layout: BoardLayout): WorkspaceLocation {
  return {
    workspace: "board",
    module: null,
    item: layout === "office" ? OFFICE_SEGMENT : null,
  };
}

const ENTRY_ID = /^[A-Za-z][A-Za-z0-9-]{0,63}$/u;

const ITEM_ID_LIMIT = 512;

function decodeItem(value: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return null;
  }
  return decoded.length > 0 &&
    decoded.length <= ITEM_ID_LIMIT &&
    !/[\u0000-\u001f\u007f]/u.test(decoded)
    ? decoded
    : null;
}

/** Parses `#workspace/...` or bare `workspace/...` fragment. Unknown/malformed falls to DEFAULT_LOCATION. */
export function parseWorkspaceLocation(fragment: string): WorkspaceLocation {
  const [name, parameter, ...rest] = fragment.replace(/^#/u, "").split("/");
  if (name === "docs") {
    if (parameter === undefined) return { workspace: "docs", module: null, item: null };
    const segments = [parameter, ...rest].map(decodeItem);
    return segments.some((segment) => segment === null)
      ? DEFAULT_LOCATION
      : { workspace: "docs", module: null, item: segments.join("/") };
  }
  if (name === "pm") return parameter === undefined && rest.length === 0
    ? { workspace: "pm", module: null, item: null } : DEFAULT_LOCATION;
  if (name === "tools") return parameter === undefined && rest.length === 0
    ? { workspace: "tools", module: null, item: null } : DEFAULT_LOCATION;
  if (name === "pages") {
    if (parameter === undefined) return { workspace: "pages", module: null, item: null };
    if (rest.length > 0) return DEFAULT_LOCATION;
    const item = decodeItem(parameter);
    return item === null ? DEFAULT_LOCATION : { workspace: "pages", module: null, item };
  }
  if (name === "board") {
    if (parameter === undefined) return boardHomeLocation("list");
    if (parameter === OFFICE_SEGMENT && rest.length === 0) return boardHomeLocation("office");
    const item = [parameter, ...rest].join("/");
    const room = boardRoom(item);
    if (room !== null) return boardRoomLocation(room, boardRoomIsLoose(item) ? "loose" : undefined);
    const place = boardPlace(item);
    return place === null ? DEFAULT_LOCATION : boardLocation(place);
  }
  if (rest.length > 0) return DEFAULT_LOCATION;
  if (name === "whiteboard") {
    if (parameter === undefined) return { workspace: "whiteboard", module: null, item: null };
    return ENTRY_ID.test(parameter) ? { workspace: "whiteboard", module: null, item: parameter } : DEFAULT_LOCATION;
  }
  if (name === "architecture") {
    if (parameter === undefined) return { workspace: "architecture", module: null, item: null };
    return CAPABILITY_ID.test(parameter)
      ? { workspace: "architecture", module: parameter, item: null }
      : DEFAULT_LOCATION;
  }
  const entry = WORKSPACES.find((workspace) => workspace.id === name);
  return entry && parameter === undefined
    ? { workspace: entry.id, module: null, item: null }
    : DEFAULT_LOCATION;
}

export function workspaceFragment({ workspace, module, item }: WorkspaceLocation): string {
  if (workspace === "board") return item === null ? "board" : `board/${item}`;
  if (workspace === "architecture" && module !== null) return `architecture/${module}`;
  if (workspace === "docs" && item !== null) {
    return `docs/${item.split("/").map(encodeURIComponent).join("/")}`;
  }
  if (workspace === "whiteboard" && item !== null) return `whiteboard/${item}`;
  if (workspace === "pages" && item !== null) return `pages/${encodeURIComponent(item)}`;
  return workspace;
}

/** The conversation of the selected repository. The address names none, so a link cannot choose one. */
export const CONVERSATION_LOCATION: WorkspaceLocation = { workspace: "chat", module: null, item: null };

export function workspaceHash(location: WorkspaceLocation): string {
  return `#${workspaceFragment(location)}`;
}
