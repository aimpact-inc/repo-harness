import type { OperatorRepositoryV1 } from "@rh/core/operator/repositories";
import type { FactoryDayEventV2, FactoryDayV2 } from "@rh/core/dev-activity/factory-day";
import type { DayEventKind } from "@rh/core/board/day";
import { localDay } from "../board/day-api";

/** Sample projects. The days come from the real document, so the page reads them as it reads the service. */
export const DAY_PROJECTS: readonly OperatorRepositoryV1[] = ["web-shop", "mobile-app", "docs-site", "payments", "design-kit", "data-jobs"]
  .map((display_name, i) => ({ repository_id: `repo_${String(i + 1).repeat(16)}`, display_name }));

/** What the service only sees at its next look: GitHub gives no time for it. */
const UNTIMED: ReadonlySet<DayEventKind> = new Set(["commit_observed", "review_returned", "review_passed"]);

type Step = readonly [clock: string, kind: DayEventKind, detail?: string];
type Work = { readonly project: number; readonly number: number; readonly title: string; readonly steps: readonly Step[] };

const BUSY: readonly Work[] = [
  { project: 0, number: 101, title: "Save the cart between visits", steps: [["08:52", "opened"], ["08:55", "work_started", "claude"], ["09:50", "commit_observed"], ["09:50", "check_started"], ["10:04", "check_failed"], ["10:33", "commit_observed"], ["10:33", "check_started"], ["10:47", "check_passed"], ["10:58", "review_started", "codex"], ["11:20", "review_passed"], ["11:26", "merged"]] },
  { project: 1, number: 102, title: "Sign in with a passkey", steps: [["09:10", "opened"], ["09:12", "work_started", "codex"], ["10:22", "commit_observed"], ["10:22", "check_started"], ["10:36", "check_passed"], ["11:02", "review_started", "claude"], ["11:41", "review_returned"], ["13:07", "commit_observed"], ["13:07", "check_started"], ["13:21", "check_passed"], ["13:44", "review_passed"], ["13:52", "merged"]] },
  { project: 2, number: 103, title: "A page for the first five minutes", steps: [["09:31", "opened"], ["09:33", "work_started", "agy"], ["11:10", "commit_observed"], ["11:10", "check_started"], ["11:16", "check_passed"], ["12:10", "merged"]] },
  { project: 3, number: 104, title: "Retry a failed refund", steps: [["10:05", "opened"], ["10:07", "work_started", "pi"], ["12:33", "commit_observed"], ["12:33", "check_started"], ["12:52", "check_failed"], ["14:14", "commit_observed"], ["14:14", "check_started"], ["14:30", "check_passed"], ["14:41", "review_started", "codex"]] },
  { project: 0, number: 105, title: "Show delivery dates at checkout", steps: [["11:40", "opened"], ["11:42", "work_started", "dsh"], ["13:32", "commit_observed"], ["13:32", "check_started"], ["13:49", "check_passed"], ["14:02", "review_started", "claude"], ["14:25", "review_passed"], ["14:33", "merged"]] },
  { project: 1, number: 106, title: "Load the list while you scroll", steps: [["13:20", "opened"], ["13:22", "work_started", "grok"], ["14:52", "commit_observed"], ["14:52", "check_started"], ["15:10", "check_failed"]] },
  { project: 4, number: 107, title: "Buttons that fit small screens", steps: [["13:58", "opened"], ["14:01", "work_started", "claude"], ["15:07", "commit_observed"], ["15:07", "check_started"], ["15:18", "check_passed"], ["15:40", "merged"]] },
  { project: 2, number: 108, title: "Search that forgives typos", steps: [["15:12", "opened"], ["15:15", "work_started", "agy"]] },
];

const SHARED: FactoryDayV2["repositories"][number] = { repository_id: "", merges_complete: true, merges_read_at: null, pull_requests: [], events: [], workers: [] };

function build(date: string, to: string, previous: string | null, works: readonly Work[], projects: readonly OperatorRepositoryV1[], unread: readonly number[]): FactoryDayV2 {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  const at = (clock: string): string => {
    const [hour, minute] = clock.split(":").map(Number) as [number, number];
    return new Date(year, month - 1, day, hour, minute).toISOString();
  };
  return {
    kind: "repo-harness.factory-day", protocol: 2, date, from: at("00:00"), to, previous,
    repositories: projects.map(({ repository_id }, i) => {
      const own = works.filter(work => work.project === i);
      let head = 0;
      const events = own.flatMap(work => work.steps.map(([clock, kind, detail], n): FactoryDayEventV2 => {
        if (kind === "commit_observed") head += 1;
        const ref = `${work.number}-${n}`;
        return {
          id: `${work.number}:${kind}:${ref}`, at: at(clock), kind, pull_request: work.number, source_ref: ref,
          head_sha: ["opened", "work_started", "merged"].includes(kind) ? null : String(head).padStart(40, "a"), commit_time: null,
          detail: detail ?? null, role: null, model: null, timed: !UNTIMED.has(kind),
        };
      })).filter(event => Date.parse(event.at) <= Date.parse(to)).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
      const seen = new Set(events.map(event => event.pull_request));
      // The projects of today were read a few minutes apart.
      const read = date === localDay(Date.now()) && !unread.includes(i) ? new Date(Date.parse(to) - (i + 1) * 5 * 60_000).toISOString() : null;
      return { ...SHARED, repository_id, merges_complete: !unread.includes(i), merges_read_at: read, events, pull_requests: own.filter(work => seen.has(work.number)).map(({ number, title }) => ({ number, title, issues: [] })) };
    }),
  };
}

export type SampleDay = "usual" | "quiet" | "crowded" | "partial";

/** The day of `date`, seen at `to`. */
export function sampleDay(kind: SampleDay, date: string, to: string, previous: string | null = null, projects = DAY_PROJECTS): FactoryDayV2 {
  const works = kind === "quiet" ? [] : kind !== "crowded" ? BUSY
    : Array.from({ length: 48 }, (_, n): Work => {
      const minute = (of: number) => `${String(8 + Math.floor((n * 11 + of) / 60)).padStart(2, "0")}:${String((n * 11 + of) % 60).padStart(2, "0")}`;
      const steps: Step[] = [[minute(0), "opened"], [minute(1), "work_started", ["claude", "codex", "pi", "agy", "dsh", "grok"][n % 6]!], [minute(21), "commit_observed"], [minute(21), "check_started"]];
      if (n % 7 === 3) steps.push([minute(30), "check_failed"], [minute(41), "commit_observed"], [minute(41), "check_started"]);
      if (n % 9 !== 8) steps.push([minute(52), "check_passed"], [minute(60), "merged"]);
      return { project: n % projects.length, number: 201 + n, title: BUSY[n % BUSY.length]!.title, steps };
    });
  return build(date, to, previous, works, projects, kind === "partial" ? [1, 3] : []);
}

/** The end of a local day, and a clock time on it. */
export const localInstant = (date: string, hour: number, minute = 0): string => {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  return new Date(year, month - 1, day, hour, minute).toISOString();
};

export const sampleToday = (): string => localDay(Date.now());
