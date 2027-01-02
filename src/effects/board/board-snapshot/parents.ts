import { spawnSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BoardHostPortsV1 } from '../../../core/board/board-contract';
import { projectBoardParents, type BoardParentsV1 } from '../../../core/board/board-snapshot/parents';
import { decodeOpenIssuesRead, decodeRestRepository, type BoardOpenIssuesReadV1, type BoardOpenIssueSummaryV1 } from '../../../core/board/source';
import type { ProviderJsonValue } from '../../publication/merge-readiness-transport';
import { parseIncluded } from '../gh-included';
import { GH_MAX_BUFFER_BYTES, runGh, type GhInput } from '../collect-gh';

const GH_TIMEOUT_MS = 60_000;

/** A failed GitHub read refuses the parent facts document. */
export class BoardParentsError extends Error {
  constructor(readonly code: 'parents_github_failed', message: string) {
    super(message);
    this.name = 'BoardParentsError';
  }
}

export interface BoardParentsCollectInput {
  readonly repo_root: string;
  /** Kept in the CLI composition input; parent facts do not read hc. */
  readonly host: BoardHostPortsV1;
  /** Effect seam for tests: answers the gh argument list. */
  readonly gh_runner?: (args: readonly string[]) => { readonly status: number; readonly stdout: string; readonly stderr?: string };
  readonly now?: () => Date;
}

export interface BoardParentsReadWithRepositoryV1 {
  readonly repository_id: number;
  readonly parents: BoardParentsV1;
  readonly open_issues?: readonly BoardOpenIssueSummaryV1[];
}

function readJson(input: Pick<GhInput, 'repo_root' | 'gh_runner' | 'gh_bin'>, endpoint: string, paginated = false): ProviderJsonValue {
  const args = ['api', '--hostname', 'github.com', endpoint, ...(paginated ? ['--paginate', '--slurp'] : [])];
  let status: number | null;
  let stdoutText: string;
  let stderrText: string;
  let errorMessage: string | undefined;
  if (input.gh_runner !== undefined) {
    const result = input.gh_runner(args);
    status = result.status;
    stdoutText = result.stdout;
    stderrText = result.stderr ?? '';
  } else {
    // The paginated issue list includes full bodies and can exceed the subprocess buffer.
    const tempDir = mkdtempSync(join(tmpdir(), 'rh-parents-'));
    const outPath = join(tempDir, 'stdout.json');
    let stdoutFd: number | null = null;
    try {
      stdoutFd = openSync(outPath, 'wx', 0o600);
      const result = spawnSync(input.gh_bin ?? process.env.REPO_HARNESS_GH_BIN ?? 'gh', args, {
        cwd: input.repo_root,
        env: { ...process.env, GH_HOST: 'github.com' },
        encoding: 'utf-8',
        stdio: ['ignore', stdoutFd, 'pipe'],
        maxBuffer: GH_MAX_BUFFER_BYTES,
        timeout: GH_TIMEOUT_MS,
        killSignal: 'SIGKILL',
      });
      closeSync(stdoutFd);
      stdoutFd = null;
      status = result.status;
      stderrText = typeof result.stderr === 'string' ? result.stderr : '';
      errorMessage = result.error?.message;
      stdoutText = status === 0 ? readFileSync(outPath, 'utf-8') : '';
    } finally {
      if (stdoutFd !== null) {
        try { closeSync(stdoutFd); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EBADF') throw error;
        }
      }
      rmSync(tempDir, { recursive: true, force: true });
    }
  }
  if (status !== 0) {
    const details = [stderrText.trim(), errorMessage?.trim()].filter((part): part is string => Boolean(part));
    throw new BoardParentsError('parents_github_failed', `gh api ${endpoint} failed: ${details.join('; ') || `exit ${status}`}`);
  }
  try {
    return JSON.parse(stdoutText);
  } catch {
    throw new BoardParentsError('parents_github_failed', `gh api ${endpoint} returned invalid JSON`);
  }
}

/** Resolve the checkout repository once, then read its full open issue list. */
export function readBoardOpenIssues(input: Pick<GhInput, 'repo_root' | 'gh_runner' | 'gh_bin'> & Pick<BoardParentsCollectInput, 'now'>): {
  readonly observed_at: string;
  readonly issues: BoardOpenIssuesReadV1;
} {
  const observedAt = (input.now?.() ?? new Date()).toISOString();
  const repository = decodeRestRepository(readJson(input, 'repos/{owner}/{repo}'));
  const pages = readJson(input, `repos/${repository.name_with_owner}/issues?state=open&sort=updated&direction=desc&per_page=100`, true);
  return { observed_at: observedAt, issues: decodeOpenIssuesRead(repository, pages) };
}

/** The open issue list of one checkout, and GitHub's tag of the issue that changed last when it was read. */
export interface BoardParentsStore { etag: string; at: number; read: ReturnType<typeof readBoardOpenIssues> }
/** A list this old is read again, because a new link between two issues is not always a change of an issue. */
const PARENTS_MAX_AGE_MS = 15 * 60_000;
const NEWEST_ISSUE = 'repos/{owner}/{repo}/issues?state=all&sort=updated&direction=desc&per_page=1';

/**
 * The parent list for a resident reader. It first asks which issue changed last; GitHub does not count the answer "the
 * same", and the list, which has a page for each 100 issues, is then not read again.
 */
export function collectBoardParentsThrough(input: BoardParentsCollectInput, stores: Map<string, BoardParentsStore>): BoardParentsV1 {
  const now = (input.now?.() ?? new Date()).getTime();
  const held = stores.get(input.repo_root);
  const fresh = held !== undefined && now - held.at < PARENTS_MAX_AGE_MS;
  const answer = runGh(input, ['api', '--hostname', 'github.com', NEWEST_ISSUE, '--include', ...(fresh ? ['--header', `If-None-Match: ${held.etag}`] : [])]);
  const probe = parseIncluded(answer.stdout);
  if (fresh && probe.status === 304) return projectBoardParents({ ...held.read, observed_at: new Date(now).toISOString() });
  // Without this answer the longer reads would fail too.
  if (answer.status !== 0) throw new BoardParentsError('parents_github_failed', `gh api ${NEWEST_ISSUE} failed: ${answer.stderr?.trim() || `exit ${answer.status}`}`);
  const read = readBoardOpenIssues(input);
  const etag = probe.headers.get('etag');
  if (etag === undefined) stores.delete(input.repo_root); else stores.set(input.repo_root, { etag, at: now, read });
  return projectBoardParents(read);
}

export function collectBoardParents(input: BoardParentsCollectInput): BoardParentsV1 {
  return projectBoardParents(readBoardOpenIssues(input));
}

/** The parent list and its source issue rows, including the repository ID. */
export function collectBoardParentsWithRepository(input: BoardParentsCollectInput): BoardParentsReadWithRepositoryV1 {
  const read = readBoardOpenIssues(input);
  return { repository_id: read.issues.repository.database_id, parents: projectBoardParents(read), open_issues: read.issues.issues };
}
