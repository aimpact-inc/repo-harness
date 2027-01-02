// How often the app reads GitHub by itself. The hourly budget belongs to the account, and the owner and the agents spend it
// too. So a project that is on the screen is read often, one with work in it less often and every other one seldom. What a
// project is comes from this machine only. The same pace holds for each reader, so a low budget slows all of them together.

import type { DevActivityProcessRunner } from '../dev-activity/collector';
import { lastLocalGitWork } from '../git/local-work';
import { repoHarnessHome } from '../repo-harness-home';

export type ProjectActivity = 'open' | 'working' | 'quiet';
export const GITHUB_GAP_MS: Readonly<Record<ProjectActivity, number>> = Object.freeze({ open: 2 * 60_000, working: 5 * 60_000, quiet: 60 * 60_000 });
/** The console asks for the project on the screen at least once a minute. */
const OPEN_MS = 3 * 60_000;
export const GITHUB_WORKED_MS = 30 * 60_000;
/** All projects together ask at most this often; more of them make each gap longer. */
export const GITHUB_CHECKS_AN_HOUR = 120;
/** From this share of the budget on each gap grows, up to four times as long at the reserve. */
const LOW_SHARE = 0.5;
/** The last part of the budget is for the owner and the agents. */
export const GITHUB_RESERVE_SHARE = 0.2;
const MAX_STRETCH = 4;
const RATE_AGE_MS = 60_000;
const RATE_ARGV = Object.freeze(['api', 'rate_limit', '--hostname', 'github.com', '--jq', '[.resources.core, .resources.graphql] | map(.remaining / .limit) | min'] as const);

export interface GithubPace {
  /** The registered projects. */
  readonly projects: (rows: readonly { readonly id: string; readonly path: string }[]) => void;
  /** The console shows the project. True when it did not before. */
  readonly viewed: (id: string) => boolean;
  /** The owner or the PM did something in the project. */
  readonly worked: (id: string) => void;
  readonly activity: (id: string) => ProjectActivity;
  /** The time between two reads of the projects that share one GitHub repository. */
  readonly gap: (ids: readonly string[]) => number;
  /** Whether to ask GitHub again. `last` is null without an earlier answer. */
  readonly due: (ids: readonly string[], last: number | null, signal: AbortSignal) => Promise<boolean>;
}

export interface GithubPaceOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly run: DevActivityProcessRunner;
  readonly now?: () => number;
  /** When a HEAD of the checkout last moved. */
  readonly last_work?: (checkout: string) => number;
}

export function createGithubPace(options: GithubPaceOptions): GithubPace {
  const now = options.now ?? Date.now;
  const lastWork = options.last_work ?? lastLocalGitWork;
  const env: NodeJS.ProcessEnv = { ...options.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' };
  let paths = new Map<string, string>();
  const views = new Map<string, number>();
  const works = new Map<string, number>();
  let share = 1;
  let rateAt: number | null = null;
  let rateRead: Promise<void> | null = null;

  const within = (at: number | undefined, ms: number) => at !== undefined && now() - at < ms;
  const activity = (id: string): ProjectActivity => {
    if (within(views.get(id), OPEN_MS)) return 'open';
    const path = paths.get(id);
    return within(works.get(id), GITHUB_WORKED_MS) || (path !== undefined && within(lastWork(path), GITHUB_WORKED_MS)) ? 'working' : 'quiet';
  };
  /** One factor for every project: many active projects, and a budget that runs low. */
  const stretch = (left: number): number => {
    const checks = [...paths.keys()].reduce((sum, id) => sum + 3_600_000 / GITHUB_GAP_MS[activity(id)], 0);
    const low = left >= LOW_SHARE ? 1 : 1 + (MAX_STRETCH - 1) * Math.min(1, (LOW_SHARE - left) / (LOW_SHARE - GITHUB_RESERVE_SHARE));
    return Math.max(1, checks / GITHUB_CHECKS_AN_HOUR) * low;
  };
  const gapAt = (ids: readonly string[], left: number) => Math.min(...ids.map(id => GITHUB_GAP_MS[activity(id)])) * stretch(left);
  const gap = (ids: readonly string[]) => gapAt(ids, share);
  /** GitHub does not count this question. An answer that does not come changes nothing. */
  const readRate = (signal: AbortSignal): Promise<void> => {
    if (rateAt !== null && now() - rateAt < RATE_AGE_MS) return Promise.resolve();
    return rateRead ??= options.run('gh', RATE_ARGV, { cwd: repoHarnessHome(env), env, timeout_ms: 15_000, signal })
      .then((result) => {
        const value = result.ok ? Number(result.stdout.trim() || Number.NaN) : Number.NaN;
        if (value >= 0 && value <= 1) share = value;
      }, () => {})
      .finally(() => { rateAt = now(); rateRead = null; });
  };

  return Object.freeze<GithubPace>({
    projects: (rows) => {
      paths = new Map(rows.map(({ id, path }) => [id, path]));
      for (const seen of [views, works]) for (const id of seen.keys()) if (!paths.has(id)) seen.delete(id);
    },
    viewed: (id) => {
      const before = within(views.get(id), OPEN_MS);
      views.set(id, now());
      return !before;
    },
    worked: (id) => { works.set(id, now()); },
    activity,
    gap,
    due: async (ids, last, signal) => {
      const waits = (left: number) => last !== null && last <= now() && now() - last < gapAt(ids, left);
      // The budget can be full again since it was last read.
      if (waits(1)) return false;
      await readRate(signal);
      // Without the reserve only a project on the screen that has nothing to show is read.
      if (share < GITHUB_RESERVE_SHARE) return last === null && ids.some(id => activity(id) === 'open');
      return !waits(share);
    },
  });
}
