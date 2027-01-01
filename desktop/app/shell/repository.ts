import type { OperatorStore } from "../api/client";
import { boardRoom, boardRoomLocation, type Workspace } from "../api/location";

/** The pages that show the selected repository. They stay open when the owner opens another one. */
const REPOSITORY_PAGES: ReadonlySet<Workspace> = new Set(["chat", "pm", "pages", "docs", "whiteboard", "architecture"]);

/** The repository that the open page shows, or null on a page for all repositories. */
export function shownRepository(store: OperatorStore): string | null {
  const { workspace, item } = store.location();
  const id = REPOSITORY_PAGES.has(workspace) ? store.selectedRepoId() : workspace === "board" ? boardRoom(item) : null;
  return store.repositories().some((repo) => repo.repository_id === id) ? id : null;
}

/** The repository in the title bar: the one that the page shows, else the selected one. */
export function currentRepository(store: OperatorStore): string | null {
  const id = shownRepository(store) ?? store.selectedRepoId();
  return store.repositories().some((repo) => repo.repository_id === id) ? id : null;
}

/** Opens a repository on the page that is open, or in its Progress room from a page for all repositories. */
export function openRepository(store: OperatorStore, id: string): void {
  const { workspace } = store.location();
  if (workspace === "pm") {
    store.openPmProject(id);
    return;
  }
  if (workspace === "chat") {
    store.openConversation(id);
    return;
  }
  if (shownRepository(store) === id) return;
  store.selectRepo(id);
  // A document or a module of the last repository has no meaning in this one.
  store.navigate(REPOSITORY_PAGES.has(workspace) ? { workspace, module: null, item: null } : boardRoomLocation(id));
}
