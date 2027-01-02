import { describe, expect, test } from "nsh/test";
import { factoryLiveRows } from "./factory-live";
import type { HomeView } from "../home/home-view";

const projects = Array.from({ length: 25 }, (_, index) => ({ id: `repo_${index}`, label: `Project ${index}` }));
const home: HomeView = {
  gap: null, updated: "12:00", waiting: null, running: null, reading: false, waits: [], unreported: [],
  repositories: [
    { id: projects[0]!.id, name: projects[0]!.label, state: "active", count: 2, observed: null },
    { id: projects[1]!.id, name: projects[1]!.label, state: "stale", count: null, observed: "11:00" },
  ],
};

describe("Factory live projection", () => {
  test("all registered projects remain visible and assignments, stale and unreported never become running or idle", () => {
    const rows = factoryLiveRows(projects, home);
    expect(rows.length).toBe(25);
    expect(rows[0]!.observation?.state).toBe("active");
    expect(rows[0]!.observation?.count).toBe(2);
    expect(rows[1]!.observation?.state).toBe("stale");
    expect(rows[1]!.observation?.count).toBe(null);
    expect(rows.slice(2).every(row => row.observation === null)).toBe(true);
  });
  test("an unavailable current Home observation does not revive previous counts", () => {
    const failed: HomeView = { ...home, gap: { kind: "problem", title: "No data", body: "Source unavailable", command: null } };
    expect(factoryLiveRows(projects, failed).every(row => row.observation === null)).toBe(true);
    expect(factoryLiveRows(projects, undefined).every(row => row.observation === null)).toBe(true);
  });
  test("preserves observed local Factory facts even when BBS reports are empty or have a gap", () => {
    const at = "2027-01-01T12:00:00.000Z";
    const fact = {
      repository_id: "501", operator_repository_id: projects[0]!.id,
      pm: { state: "running" as const, observed_at: at }, workers: [], workers_observed_at: at,
    };
    const withFactory: HomeView = {
      ...home, repositories: [], gap: { kind: "problem", title: "0/25 reported", body: "No BBS watch", command: null },
      factory: { protocol: 2, observed_at: at, repositories: [fact] },
    };
    const rows = factoryLiveRows(projects, withFactory);
    expect(rows[0]!.observation).toBe(null);
    expect(rows[0]!.facts).toEqual(fact);
    expect(rows[1]!.facts).toBe(null);
  });
});
