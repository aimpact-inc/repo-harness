// The GitHub part of the resident Dev Activity collector. A cycle runs each minute for the local Git facts; GitHub is asked
// only at the pace of the project. One short question comes first: which pull request changed last. When that is the same,
// the lists are not read again. The names and the lists stay on this machine, so a start, a lost network and an empty
// budget show the last ones with their time.


import { GITHUB_REPOSITORY } from '../../core/board/github-repository';
import { projectDevActivity, type DevActivityRawPullRequest } from '../../core/dev-activity/projection';
import { DEV_ACTIVITY_SHIPPED_WINDOW_MS } from '../../core/dev-activity/types';
import { isRecord } from '../../core/evidence/is-record';
import { sha256Hex } from '../../core/evidence/sha256';
import { readConditional } from './github-conditional';
import type { GithubPace } from './github-pace';
import { createSavedSnapshots } from './saved-snapshots';
import {
  collectGitHub, gitHubUnavailable, viewRepository, withoutGitHub,
  type CollectionContext, type DevActivityGithubSource, type GitHubRepositoryFacts, type NamedRepository,
} from '../dev-activity/collector';

const DAY_MS = 24 * 60 * 60_000;
/** A name and a default branch change seldom. A change of the remotes is seen at once. */
export const GITHUB_NAME_AGE_MS = DAY_MS;
/** Checks start, and GitHub computes whether a pull request can merge, in the minutes after a change. */
const SETTLING_MS = 15 * 60_000;
/** A new base or a repeated check does not change the pull request itself. */
const OPEN_AGE_MS = 60 * 60_000;
const FAILURE_RETRY_MS = 5 * 60_000;

interface SavedName { readonly key: string; readonly github: string | null; readonly default_branch: string | null; readonly at: number }
interface SavedNames { readonly protocol: 1; readonly names: Readonly<Record<string, SavedName>> }
interface SavedPullRequests {
  readonly protocol: 1;
  /** The list that was longer than one read can carry, as the reason that the board shows. */
  readonly cut: string | null;
  /** The pull request that changed last, and GitHub's tag of that answer. */
  readonly newest: string | null;
  readonly etag: string | null;
  /** The last complete read, the last read of the lists and the last time that GitHub said they are the same. */
  readonly complete_at: number;
  readonly read_at: number;
  readonly checked_at: number;
  readonly pull_requests: readonly DevActivityRawPullRequest[];
}

const time = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error('saved_invalid');
  return value;
};
const text = (value: unknown): string | null => {
  if (value !== null && typeof value !== 'string') throw new Error('saved_invalid');
  return value;
};

function decodePullRequests(value: unknown): SavedPullRequests {
  if (!isRecord(value) || value.protocol !== 1 || !Array.isArray(value.pull_requests)) throw new Error('saved_invalid');
  const pull_requests = value.pull_requests as DevActivityRawPullRequest[];
  const checked_at = time(value.checked_at);
  // The projection refuses a row that the board could not show.
  projectDevActivity({ collected_at: new Date(checked_at).toISOString(), now_ms: checked_at, unreadable_registrations: 0, repositories: [{
    repository_id: 'repo_0000000000000000', display_name: 'saved', github: 'saved/saved', default_branch: null, sources: [], worktrees: [], pull_requests,
  }] });
  return { protocol: 1, cut: text(value.cut), newest: text(value.newest), etag: text(value.etag), complete_at: time(value.complete_at), read_at: time(value.read_at), checked_at, pull_requests };
}

function decodeNames(value: unknown): SavedNames {
  if (!isRecord(value) || value.protocol !== 1 || !isRecord(value.names)) throw new Error('saved_invalid');
  return { protocol: 1, names: Object.fromEntries(Object.entries(value.names).map(([id, row]): [string, SavedName] => {
    if (!isRecord(row) || typeof row.key !== 'string') throw new Error('saved_invalid');
    const github = text(row.github);
    if (github !== null && !GITHUB_REPOSITORY.test(github)) throw new Error('saved_invalid');
    return [id, { key: row.key, github, default_branch: text(row.default_branch), at: time(row.at) }];
  })) };
}

/** `gh repo set-default` marks one remote and changes none, so the name of that remote counts. Git fails when there is no mark. */
async function chosenRemote(repo: { readonly path: string }, ctx: CollectionContext): Promise<string> {
  const marks = await ctx.run('git', ['--no-optional-locks', 'config', '--get-regexp', '^remote\\..*\\.gh-resolved$'], { cwd: repo.path, env: ctx.env, timeout_ms: ctx.timeout_ms, signal: ctx.signal });
  return marks.ok ? marks.stdout : '';
}

/** Nothing to show yet, and no question to GitHub now. */
const withoutAnswer = (ctx: CollectionContext): GitHubRepositoryFacts => gitHubUnavailable(ctx, 'gh_budget_low');

/** Whether an open pull request can still change without a new change time. */
const settling = (pr: DevActivityRawPullRequest, now: number): boolean =>
  pr.state === 'open' && (pr.ci === 'pending' || pr.merge_state === 'UNKNOWN' || now - Date.parse(pr.updated_at) < SETTLING_MS);

export function createGithubSource(options: { readonly env: NodeJS.ProcessEnv; readonly pace: GithubPace }): DevActivityGithubSource {
  const { pace } = options;
  const savedNames = createSavedSnapshots(options.env, 'github', decodeNames);
  const savedLists = createSavedSnapshots(options.env, 'pull-requests', decodePullRequests);
  const names = new Map(Object.entries(savedNames.read('names')?.names ?? {}));
  const lists = new Map<string, SavedPullRequests>();
  // The last failure of a name or a list, so that a lost network is not asked each minute.
  const failures = new Map<string, { readonly at: number; readonly facts: GitHubRepositoryFacts }>();

  const recentFailure = (key: string, ids: readonly string[], now: number): GitHubRepositoryFacts | null => {
    const failure = failures.get(key);
    return failure !== undefined && now - failure.at < Math.min(FAILURE_RETRY_MS, pace.gap(ids)) ? failure.facts : null;
  };
  const named = ({ github, default_branch }: SavedName, ctx: CollectionContext): NamedRepository =>
    (github === null ? withoutGitHub(ctx) : { github, default_branch });
  const list = (github: string): SavedPullRequests | null => {
    const held = lists.get(github) ?? savedLists.read(github);
    if (held !== null) lists.set(github, held);
    return held;
  };
  const keep = (github: string, next: SavedPullRequests) => {
    lists.set(github, next);
    savedLists.write(github, next);
  };

  return Object.freeze<DevActivityGithubSource>({
    registered: (repos) => {
      pace.projects(repos);
      const ids = new Set(repos.map(repo => repo.id));
      for (const id of names.keys()) if (!ids.has(id)) names.delete(id);
    },
    known: (id) => names.get(id)?.github,
    name: async (repo, remotes, ctx) => {
      const key = sha256Hex(JSON.stringify([remotes, await chosenRemote(repo, ctx)]));
      const last = names.get(repo.id);
      const held = last?.key === key ? last : null;
      // Nothing reads or writes the earlier repository while the new name is not known.
      if (held === null) names.delete(repo.id);
      if (held !== null && ctx.now() - held.at < GITHUB_NAME_AGE_MS) return named(held, ctx);
      const failed = recentFailure(key, [repo.id], ctx.now());
      if (failed !== null) return held === null ? { github: null, facts: failed } : named(held, ctx);
      const view = await viewRepository(repo, ctx);
      if (view.github === null && view.facts.health.status === 'unavailable') {
        failures.set(key, { at: ctx.now(), facts: view.facts });
        return held === null ? view : named(held, ctx);
      }
      failures.delete(key);
      names.set(repo.id, { key, github: view.github, default_branch: view.github === null ? null : view.default_branch, at: ctx.now() });
      savedNames.write('names', { protocol: 1, names: Object.fromEntries(names) });
      return view;
    },
    facts: async (repo, name, ctx) => {
      const { github } = name;
      const ids = [repo.id, ...[...names].flatMap(([id, row]) => (row.github === github && id !== repo.id ? [id] : []))];
      const held = list(github);
      const serve = (saved: SavedPullRequests): GitHubRepositoryFacts => ({
        health: { kind: 'github', status: saved.cut === null ? 'ok' : 'unavailable', reason: saved.cut, observed_at: new Date(saved.checked_at).toISOString() },
        github, default_branch: name.default_branch, pull_requests: [...saved.pull_requests],
      });
      const failed = recentFailure(github, ids, ctx.now());
      if (failed !== null) return held === null ? failed : serve(held);
      if (!(await pace.due(ids, held?.checked_at ?? null, ctx.signal))) {
        return held === null ? { ...withoutAnswer(ctx), github, default_branch: name.default_branch } : serve(held);
      }

      const newest = await readConditional({
        path: `repos/${github}/pulls?state=all&sort=updated&direction=desc&per_page=1`, jq: '[.[] | [.number, .updated_at]]',
        etag: held?.etag ?? null, env: ctx.env, run: ctx.run, signal: ctx.signal, timeout_ms: ctx.timeout_ms,
      });
      const now = ctx.now();
      const same = held !== null && (newest.state === 'same' || (newest.state === 'read' && JSON.stringify(newest.value) === held.newest));
      const etag = newest.state === 'read' ? newest.etag : held?.etag ?? null;
      if (held !== null && same && now - held.complete_at < DAY_MS
        && !held.pull_requests.some(pr => settling(pr, now)) && (now - held.read_at < OPEN_AGE_MS || !held.pull_requests.some(pr => pr.state === 'open'))) {
        const next = { ...held, etag, checked_at: now };
        keep(github, next);
        return serve(next);
      }
      // Without an answer to the short question a long one would fail too, unless there is nothing to show.
      const since = held !== null && held.cut === null && now - held.complete_at < DAY_MS ? held.read_at : undefined;
      const read = held !== null && newest.state === 'failed' ? gitHubUnavailable(ctx, 'gh_failed') : await collectGitHub(repo, name, ctx, since);
      if (read.github === null) {
        failures.set(github, { at: now, facts: read });
        return held === null ? read : serve(held);
      }
      failures.delete(github);
      const fresh = new Set(read.pull_requests.map(pr => pr.number));
      const older = since === undefined ? [] : held!.pull_requests.filter(pr => pr.state !== 'open' && !fresh.has(pr.number)
        && now - Date.parse(pr.merged_at ?? pr.closed_at ?? pr.updated_at) <= DEV_ACTIVITY_SHIPPED_WINDOW_MS);
      const next: SavedPullRequests = {
        protocol: 1, cut: read.health.reason, newest: newest.state === 'read' ? JSON.stringify(newest.value) : held?.newest ?? null, etag,
        complete_at: since === undefined ? now : held!.complete_at, read_at: now, checked_at: now, pull_requests: [...read.pull_requests, ...older],
      };
      keep(github, next);
      return serve(next);
    },
  });
}
