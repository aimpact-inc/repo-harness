import { GITHUB_REPOSITORY } from '../../core/board/github-repository';
import type { DevActivitySnapshotV2 } from '../../core/dev-activity/types';
import { isRecord } from '../../core/evidence/is-record';
import { pmWorkText, type PmIssue, type PmIssues } from '../../core/dev-activity/pm-work';
import { runDevActivityProcess, type DevActivityProcessRunner } from '../dev-activity/collector';
import { repoHarnessHome } from '../repo-harness-home';
import { ghChildEnv } from './direction-collector';

/** The owner waits for the answer to their message, so a slow GitHub is named as not readable. */
const TIMEOUT_MS = 8_000;
const OPEN_PAGE = 100;

export interface PmWorkOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly read_activity: () => DevActivitySnapshotV2;
  readonly read_github: (repositoryId: string) => string | null | undefined;
  readonly run_process?: DevActivityProcessRunner;
}

const isIssue = (value: unknown): value is PmIssue =>
  isRecord(value) && typeof value.updated_at === 'string' && (value.closed_at === null || typeof value.closed_at === 'string') && typeof value.number === 'number' && typeof value.title === 'string' && Array.isArray(value.labels) && value.labels.every(label => typeof label === 'string');

/** Reads the issues from GitHub now, and the rest from the Dev Activity collector. */
export function createPmWorkRead(options: PmWorkOptions): (repositoryId: string, signal: AbortSignal) => Promise<string> {
  const env = ghChildEnv(options.env ?? process.env);
  const run = options.run_process ?? runDevActivityProcess;
  const list = async (github: string, query: string, signal: AbortSignal): Promise<{ readonly rows: number; readonly issues: readonly PmIssue[] } | null> => {
    const result = await run('gh', ['api', `repos/${github}/issues?${query}`, '--jq',
      '{rows: length, issues: [.[] | select(.pull_request == null) | {number, title, labels: [.labels[].name], updated_at, closed_at}]}'], { cwd: repoHarnessHome(env), env, timeout_ms: TIMEOUT_MS, signal });
    if (!result.ok) return null;
    try {
      const page: unknown = JSON.parse(result.stdout);
      return isRecord(page) && typeof page.rows === 'number' && Array.isArray(page.issues) && page.issues.every(isIssue) ? { rows: page.rows, issues: page.issues } : null;
    } catch {
      return null;
    }
  };
  const issues = async (id: string, signal: AbortSignal): Promise<PmIssues | null> => {
    const github = options.read_github(id);
    if (typeof github !== 'string' || !GITHUB_REPOSITORY.test(github)) return null;
    const [open, closed] = await Promise.all([
      list(github, `state=open&sort=updated&per_page=${OPEN_PAGE}`, signal), list(github, 'state=closed&sort=updated&per_page=50', signal),
    ]);
    return open === null || closed === null ? null : { open: open.issues, more: open.rows >= OPEN_PAGE, closed: closed.issues };
  };
  return async (id, signal) => pmWorkText(options.read_activity(), id, await issues(id, signal));
}
