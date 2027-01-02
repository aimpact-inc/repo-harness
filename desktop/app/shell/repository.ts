import type { OperatorStore } from "../api/client";
import { boardRepository, boardRepositoryLocation, type Workspace } from "../api/location";

/** The pages that show the selected repository. They stay open when the owner opens another one. */
const REPOSITORY_PAGES: ReadonlySet<Workspace> = new Set(["chat", "pm", "pages", "docs", "whiteboard", "architecture", "tools"]);

/** The repository that the open page shows, or null on a page for all repositories. */
export function shownRepository(store: OperatorStore): string | null {
  const { workspace, item } = store.location();
  const id = REPOSITORY_PAGES.has(workspace) ? store.selectedRepoId() : workspace === "board" ? boardRepository(item) : null;
  return store.repositories().some((repo) => repo.repository_id === id) ? id : null;
}

/** The repository in the title bar: the one that the page shows, else the selected one. */
export function currentRepository(store: OperatorStore): string | null {
  const id = store.code()?.repositoryId ?? shownRepository(store) ?? store.selectedRepoId();
  return store.repositories().some((repo) => repo.repository_id === id) ? id : null;
}

/** Opens a repository on the page that is open, or in its Progress list from a page for all repositories. */
export function openRepository(store: OperatorStore, id: string): void {
  if (!store.repositories().some(repo => repo.repository_id === id)) return;
  if (store.code()) {
    store.setCode({ repositoryId: id, binding: null });
    return;
  }
  const { workspace } = store.location();
  if (workspace === "chat") {
    store.openConversation(id);
    return;
  }
  if (shownRepository(store) === id) {
    store.selectRepo(id);
    return;
  }
  // A document or a module of the last repository has no meaning in this one.
  if (REPOSITORY_PAGES.has(workspace)) {
    store.selectRepo(id);
    store.navigate({ workspace, module: null, item: null });
  } else {
    // The explicit Progress route records the selection itself.
    store.navigate(boardRepositoryLocation(id));
  }
}
