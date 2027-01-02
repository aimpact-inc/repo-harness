export const CAPABILITY_ID = /^capability\.[a-z0-9-]+(\.[a-z0-9-]+)+$/u;

/** The sidebar's pages, in sidebar order, without groups. */
export const WORKSPACES = [
  { id: "home" },
  { id: "whiteboard" },
  { id: "board" },
  { id: "architecture" },
  { id: "docs" },
  { id: "environment" },
  { id: "tools" },
] as const;

export type SidebarWorkspace = (typeof WORKSPACES)[number]["id"];

/** A project in the sidebar opens its `pm`. `chat` and `pages` belong to a project too, and have an address only. */
export type Workspace = SidebarWorkspace | "pm" | "chat" | "pages";

/** The pages that the sidebar marks on the row of the project. */
export const isProjectWorkspace = (workspace: Workspace): boolean => workspace === "pm" || workspace === "chat" || workspace === "pages";

export interface WorkspaceLocation {
  readonly workspace: Workspace;
  /** `#architecture/<cap>` selects a module. */
  readonly module: string | null;
  /** Page subject (`#board/<repository>/...`, `#docs/<path>`, `#whiteboard/<entry>`). */
  readonly item: string | null;
}

export const TOOL_TABS = ["skills", "subagents", "mcp", "connectors", "cli"] as const;
export type ToolTab = (typeof TOOL_TABS)[number];
export const isToolTab = (value: string | null | undefined): value is ToolTab =>
  TOOL_TABS.some(tab => tab === value);
export const toolsLocation = (tab: ToolTab): WorkspaceLocation =>
  ({ workspace: "tools", module: null, item: tab === "skills" ? null : tab });
export const toolTab = (item: string | null): ToolTab => isToolTab(item) ? item : "skills";

const ISSUE_NUMBER = /^[1-9][0-9]{0,9}$/u;
const REGISTERED_REPOSITORY_ID = /^repo_[0-9a-f]{16}$/u;

export const DEFAULT_LOCATION: WorkspaceLocation = {
  workspace: "board",
  module: null,
  item: null,
};

/** The page that the app opens on: what the day came to and what waits for the owner. */
export const START_LOCATION: WorkspaceLocation = { workspace: "home", module: null, item: null };

/** Milliseconds since 1970. */
const MOMENT = /^[1-9][0-9]{12}$/u;

/** Home with the replay stopped at a moment, or at rest. */
export const homeLocation = (at: number | null): WorkspaceLocation =>
  at === null ? START_LOCATION : { ...START_LOCATION, item: String(Math.round(at)) };
export const homeMoment = (item: string | null): number | null => (item !== null && MOMENT.test(item) ? Number(item) : null);

export interface BoardPlace {
  readonly repository_id: string;
  readonly parent: number;
  readonly issue: number | null;
}

export function boardPlace(item: string | null): BoardPlace | null {
  if (item === null) return null;
  const [repository, parent, issue, ...rest] = item.split("/");
  if (
    rest.length > 0 ||
    repository === undefined ||
    !REGISTERED_REPOSITORY_ID.test(repository) ||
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
  };
}

/** A board page may select a repository alone or a parent/issue within it. */
export function boardRepository(item: string | null): string | null {
  if (item === null) return null;
  return REGISTERED_REPOSITORY_ID.test(item) ? item : boardPlace(item)?.repository_id ?? null;
}

/** Home opens recorded playback; the ordinary board/factory stays live. */
export const BOARD_REPLAY_LOCATION: WorkspaceLocation = { workspace: "board", module: null, item: "replay" };

/** One project's line of a recorded day, stopped at a moment. */
export interface ReplayPlace {
  readonly repository_id: string;
  /** Milliseconds since 1970. */
  readonly at: number;
}

export function replayLocation(place: ReplayPlace): WorkspaceLocation {
  return { workspace: "board", module: null, item: `replay/${place.repository_id}/${Math.round(place.at)}` };
}

export function replayPlace(item: string | null): ReplayPlace | null {
  const [name, repository_id = "", at = "", ...rest] = item?.split("/") ?? [];
  return name === "replay" && rest.length === 0 && REGISTERED_REPOSITORY_ID.test(repository_id) && MOMENT.test(at)
    ? { repository_id, at: Number(at) }
    : null;
}

export function boardRepositoryLocation(repository_id: string): WorkspaceLocation {
  return { workspace: "board", module: null, item: repository_id };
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
    item: subject.join("/"),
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
  if (name === "tools") return rest.length === 0 && (parameter === undefined || isToolTab(parameter))
    ? toolsLocation(parameter ?? "skills") : DEFAULT_LOCATION;
  if (name === "pm") return parameter === undefined ? PM_LOCATION : DEFAULT_LOCATION;
  if (name === "chat") return parameter === undefined ? CONVERSATION_LOCATION : DEFAULT_LOCATION;
  if (name === "pages") {
    if (parameter === undefined) return { workspace: "pages", module: null, item: null };
    if (rest.length > 0) return DEFAULT_LOCATION;
    const item = decodeItem(parameter);
    return item === null ? DEFAULT_LOCATION : { workspace: "pages", module: null, item };
  }
  if (name === "board") {
    if (parameter === undefined) return DEFAULT_LOCATION;
    if (parameter === "replay" && rest.length === 0) return BOARD_REPLAY_LOCATION;
    if (rest.length === 0 && REGISTERED_REPOSITORY_ID.test(parameter)) return boardRepositoryLocation(parameter);
    const item = [parameter, ...rest].join("/");
    const replay = replayPlace(item);
    if (replay !== null) return replayLocation(replay);
    const place = boardPlace(item);
    return place === null ? DEFAULT_LOCATION : boardLocation(place);
  }
  if (rest.length > 0) return DEFAULT_LOCATION;
  if (name === "home" && parameter !== undefined) {
    const at = homeMoment(parameter);
    return at === null ? DEFAULT_LOCATION : homeLocation(at);
  }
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
  if (workspace === "tools") return isToolTab(item) && item !== "skills" ? `tools/${item}` : "tools";
  if (workspace === "board") return item === null ? "board" : `board/${item}`;
  if (workspace === "architecture" && module !== null) return `architecture/${module}`;
  if (workspace === "docs" && item !== null) {
    return `docs/${item.split("/").map(encodeURIComponent).join("/")}`;
  }
  if (workspace === "home" && item !== null) return `home/${item}`;
  if (workspace === "whiteboard" && item !== null) return `whiteboard/${item}`;
  if (workspace === "pages" && item !== null) return `pages/${encodeURIComponent(item)}`;
  return workspace;
}

/** The conversation of the selected repository. The address names none, so a link cannot choose one. */
export const PM_LOCATION: WorkspaceLocation = { workspace: "pm", module: null, item: null };
export const CONVERSATION_LOCATION: WorkspaceLocation = { workspace: "chat", module: null, item: null };

export function workspaceHash(location: WorkspaceLocation): string {
  return `#${workspaceFragment(location)}`;
}
