import type { FactoryDayEventV1, FactoryDayRepositoryV1, FactoryDayV1, FactoryDayWorkerV1 } from "@rh/core/dev-activity/factory-day";
import { t, type OperatorMessageKey } from "../../i18n";
import { localDay } from "../board/day-api";
import { agentOf, platformName, AGENTS } from "../board/factory-agents";

export type HomeDayRead =
  | { readonly state: "pending" }
  /** `stopped` is true when the service does not answer now: the day is its last answer, and not the present. */
  | { readonly state: "ok"; readonly day: FactoryDayV1; readonly stopped: boolean }
  | { readonly state: "unavailable" };

/** What a project did on the shown day. */
export interface HomeDayProject {
  readonly id: string;
  readonly merged: number;
  /** Pull requests and workers with a record on this day, the merged ones left out. */
  readonly moved: number;
  /** Every merge is known. */
  readonly complete: boolean;
}

export type MomentKind = "merged" | "failed";
export interface HomeMoment {
  readonly id: string;
  readonly time: number;
  readonly kind: MomentKind;
  readonly repository: string;
  readonly pull: number;
  readonly title: string;
}

const MOMENT: Partial<Record<FactoryDayEventV1["kind"], MomentKind>> = { merged: "merged", check_failed: "failed" };

/** The records with a time of their own on this day. */
export const dayEvents = (day: FactoryDayV1, repo: FactoryDayRepositoryV1): readonly FactoryDayEventV1[] =>
  repo.events.filter(event => event.timed && Date.parse(event.at) >= Date.parse(day.from));

export const hasRecords = (day: FactoryDayV1): boolean => day.repositories.some(repo => repo.workers.length > 0 || repo.events.some(event => Date.parse(event.at) >= Date.parse(day.from)));

export function dayProjects(day: FactoryDayV1): readonly HomeDayProject[] {
  return day.repositories.map((repo) => {
    const events = repo.events.filter(event => Date.parse(event.at) >= Date.parse(day.from));
    const merged = new Set(events.filter(event => event.kind === "merged").map(event => event.pull_request));
    const moved = new Set(events.filter(event => event.kind !== "closed" && !merged.has(event.pull_request)).map(event => event.pull_request));
    return { id: repo.repository_id, merged: merged.size, moved: moved.size + repo.workers.length, complete: repo.merges_complete };
  });
}

export function dayMoments(day: FactoryDayV1): readonly HomeMoment[] {
  return day.repositories.flatMap((repo) => {
    const titles = new Map(repo.pull_requests.map(pull => [pull.number, pull.title]));
    return dayEvents(day, repo).flatMap((event): HomeMoment[] => {
      const kind = MOMENT[event.kind];
      return kind === undefined ? [] : [{
        id: `${repo.repository_id}:${event.id}`, time: Date.parse(event.at), kind, repository: repo.repository_id,
        pull: event.pull_request, title: titles.get(event.pull_request) ?? "",
      }];
    });
  }).sort((a, b) => a.time - b.time);
}

const agentName = (detail: string | null): string | null => {
  const art = agentOf(detail);
  const known = AGENTS.find(agent => agent.art === art?.art);
  return known ? platformName(known) : art?.name ?? null;
};

/** One line on a record, as the picture shows it. */
export interface HomeCaption {
  readonly time: number;
  readonly tone: "merged" | "trouble" | "plain";
  /** A merge outranks a failure, and both outrank the ordinary steps that happen near them. */
  readonly rank: number;
  readonly words: string;
  readonly title: string;
}

const PLAIN: ReadonlySet<FactoryDayEventV1["kind"]> = new Set(["opened", "check_passed", "review_started"]);

export function dayCaptions(day: FactoryDayV1, name: (id: string) => string): readonly HomeCaption[] {
  return day.repositories.flatMap((repo) => {
    const project = name(repo.repository_id);
    const titles = new Map(repo.pull_requests.map(pull => [pull.number, pull.title]));
    const started = (agent: string | null, work: string) => (agent === null
      ? t("home.day.event.work_started", { project, work }) : t("home.day.event.agent_started", { project, agent, work }));
    return [
      ...dayEvents(day, repo).flatMap((event): HomeCaption[] => {
        const kind = MOMENT[event.kind];
        const base = { time: Date.parse(event.at), title: titles.get(event.pull_request) ?? "" };
        if (event.kind === "work_started") return [{ ...base, tone: "plain", rank: 1, words: started(agentName(event.detail), `#${event.pull_request}`) }];
        if (kind === undefined && !PLAIN.has(event.kind)) return [];
        return [{
          ...base, tone: kind === "merged" ? "merged" : kind === undefined ? "plain" : "trouble", rank: kind === "merged" ? 3 : kind === undefined ? 0 : 2,
          words: t(`home.day.event.${event.kind}` as OperatorMessageKey, { project, number: event.pull_request }),
        }];
      }),
      ...repo.workers.map((worker: FactoryDayWorkerV1): HomeCaption => ({
        time: Date.parse(worker.at), tone: "plain", rank: 1, title: "", words: started(agentName(worker.agent), `#${worker.issue}`),
      })),
    ];
  }).sort((a, b) => a.time - b.time);
}

/** Which day it is, in the words of somebody who looks at it on the day `now`. */
export function dayName(date: string, now: number): { readonly key: "today" | "yesterday" | "date"; readonly words: string } {
  if (date === localDay(now)) return { key: "today", words: t("home.day.today") };
  if (date === localDay(now, 1)) return { key: "yesterday", words: t("home.day.yesterday") };
  const [, month, day] = date.split("-").map(Number);
  return { key: "date", words: t("home.day.date", { month: month!, day: day! }) };
}

/** The oldest answer of GitHub that the count of a running day rests on. */
export const dayReadAt = (day: FactoryDayV1): number | null => {
  const times = day.repositories.flatMap(repo => (repo.merges_read_at === null ? [] : [Date.parse(repo.merges_read_at)]));
  return times.length ? Math.min(...times) : null;
};

/** What the day came to, in one sentence: what this app saw of the owner's own work. Without each merge, the count is a lower bound. */
export function daySentence(day: FactoryDayV1, now: number): string {
  const projects = dayProjects(day);
  const merged = projects.reduce((sum, project) => sum + project.merged, 0);
  const moved = projects.reduce((sum, project) => sum + project.moved, 0);
  const complete = projects.every(project => project.complete);
  const name = dayName(day.date, now).words;
  if (merged > 0) return t(complete ? (dayReadAt(day) === null ? "home.day.merged" : "home.day.mergedObserved") : "home.day.mergedAtLeast", { day: name, count: merged });
  if (moved > 0) return t("home.day.moved", { day: name, count: moved });
  return t("home.day.quiet", { day: name });
}
