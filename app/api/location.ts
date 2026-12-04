import { TOOL_CATALOG } from "../contracts/src/core/tools/catalog";

export const CAPABILITY_ID = /^capability\.[a-z0-9-]+(\.[a-z0-9-]+)+$/u;

export const WORKSPACES = [
  { id: "home", group: null },
  { id: "board", group: "work" },
  { id: "repositories", group: "work" },
  { id: "worktrees", group: "work" },
  { id: "docs", group: "work" },
  { id: "agents", group: "setup" },
  { id: "antigravity-acp", group: "setup" },
  { id: "skills", group: "setup" },
  { id: "hooks", group: "setup" },
  { id: "cli", group: "setup" },
  { id: "bots", group: "setup" },
  { id: "architecture", group: "observe" },
  { id: "tests", group: "observe" },
  { id: "rules", group: "observe" },
  { id: "system", group: "observe" },
  { id: "tools", group: "observe" },
] as const;

export type NavWorkspace = (typeof WORKSPACES)[number]["id"];
export type NavGroup = NonNullable<(typeof WORKSPACES)[number]["group"]>;
export const SETUP_WORKSPACES = ["agents", "skills", "hooks"] as const;
export type Workspace = NavWorkspace;

export interface WorkspaceLocation {
  readonly workspace: Workspace;
  /** `#architecture/<cap>` selects a module. */
  readonly module: string | null;
  /** Page subject (`#board/office/...`, `#tools/<id>`, `#docs/<path>`, `#rules/ledger`). */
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

export function workspaceGroup(workspace: Workspace): NavGroup | null {
  const entry = WORKSPACES.find((w) => w.id === workspace);
  return entry ? entry.group : null;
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

export function boardRoom(item: string | null): string | null {
  if (item === null) return null;
  const [office, repository, ...rest] = item.split("/");
  return office === OFFICE_SEGMENT &&
    repository !== undefined &&
    rest.length === 0 &&
    REGISTERED_REPOSITORY_ID.test(repository)
    ? repository
    : null;
}

export function boardRoomLocation(repository_id: string): WorkspaceLocation {
  return { workspace: "board", module: null, item: `${OFFICE_SEGMENT}/${repository_id}` };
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

export const RULES_LEDGER_ITEM = "ledger";
const RULES_CANDIDATE_ITEM = /^candidate\/([0-9a-f]{64})$/u;

export const rulesCandidateLocation = (candidateId: string): WorkspaceLocation => ({
  workspace: "rules",
  module: null,
  item: `candidate/${candidateId}`,
});

export const rulesCandidateId = (item: string | null): string | null =>
  item === null ? null : (RULES_CANDIDATE_ITEM.exec(item)?.[1] ?? null);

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
  if (name === "board") {
    if (parameter === undefined) return boardHomeLocation("list");
    if (parameter === "seats" && rest.length === 0) {
      return { workspace: "board", module: null, item: "seats" };
    }
    if (parameter === OFFICE_SEGMENT && rest.length === 0) return boardHomeLocation("office");
    const item = [parameter, ...rest].join("/");
    const room = boardRoom(item);
    if (room !== null) return boardRoomLocation(room);
    const place = boardPlace(item);
    return place === null ? DEFAULT_LOCATION : boardLocation(place);
  }
  if (name === "rules") {
    if (parameter === undefined) return { workspace: "rules", module: null, item: null };
    if (parameter === RULES_LEDGER_ITEM && rest.length === 0) {
      return { workspace: "rules", module: null, item: RULES_LEDGER_ITEM };
    }
    const candidate = rulesCandidateId([parameter, ...rest].join("/"));
    return candidate === null ? DEFAULT_LOCATION : rulesCandidateLocation(candidate);
  }
  if (rest.length > 0) return DEFAULT_LOCATION;
  if (name === "architecture") {
    if (parameter === undefined) return { workspace: "architecture", module: null, item: null };
    return CAPABILITY_ID.test(parameter)
      ? { workspace: "architecture", module: parameter, item: null }
      : DEFAULT_LOCATION;
  }
  if (name === "tools") {
    if (parameter === undefined) return { workspace: "tools", module: null, item: null };
    return TOOL_CATALOG.tools.some((tool) => tool.id === parameter)
      ? { workspace: "tools", module: null, item: parameter }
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
  if (workspace === "tools" && item !== null) return `tools/${item}`;
  if (workspace === "rules" && item !== null) return `rules/${item}`;
  if (workspace === "docs" && item !== null) {
    return `docs/${item.split("/").map(encodeURIComponent).join("/")}`;
  }
  return workspace;
}

export function workspaceHash(location: WorkspaceLocation): string {
  return `#${workspaceFragment(location)}`;
}
