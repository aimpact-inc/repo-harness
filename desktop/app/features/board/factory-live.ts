import type { HomeView } from "../home/home-view";
import type { BoardRepositoryOption } from "./board-api";

/** The Home feed's BBS state is a snapshot of assignment/wait facts, not a
 * terminal count or a PR stage. Missing/failed reads never become idle. */
export function factoryLiveRows(repositories: readonly BoardRepositoryOption[], home: HomeView | undefined) {
  const observed = new Map(home?.gap === null ? home.repositories.map(row => [row.id, row]) : []);
  return repositories.map(repo => ({ repo, observation: observed.get(repo.id) ?? null }));
}
