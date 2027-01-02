import type { HomeView, HomeRepository } from "../home/home-view";
import type { BoardRepositoryOption } from "./board-api";

export type FactoryProjectFact = NonNullable<HomeView["factory"]>["repositories"][number];
export type FactoryLiveRow = {readonly repo:BoardRepositoryOption;readonly observation:HomeRepository|null;readonly facts:FactoryProjectFact|null};

/** The Home feed's BBS state is a snapshot of assignment/wait facts, not a
 * terminal count or a PR stage. Missing/failed reads never become idle. */
export function factoryLiveRows(repositories: readonly BoardRepositoryOption[], home: HomeView | undefined): FactoryLiveRow[] {
  const observed = new Map(home?.gap === null ? home.repositories.map(row => [row.id, row]) : []);
  const factory = new Map(home?.gap === null ? (home.factory?.repositories ?? []).map(row => [row.operator_repository_id, row]) : []);
  return repositories.map(repo => ({ repo, observation: observed.get(repo.id) ?? null, facts: factory.get(repo.id) ?? null }));
}
