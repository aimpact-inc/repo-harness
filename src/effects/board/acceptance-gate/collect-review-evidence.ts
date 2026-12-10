import { isGitOid } from '../../../core/evidence/git-oid';
import type { BoardAcceptanceMergeV1 } from '../../../core/board/board-contract';
import { isAllowedEditPath, readReviewI3Paths, readReviewScopeLineLimit, workflowEditAllowed } from '../../../core/board/acceptance-gate/hazards';
import type { BoardPullRequestTierEvidenceV1 } from '../../../core/board/acceptance-gate/review-rules';
import type { BoardPullRequestReadV1 } from '../../../core/board/source';
import { parsePublicationPolicy, policyFileFromContents, PUBLICATION_POLICY_PATH, type PolicyFileAtRef } from '../../../core/publication/acceptance-merge-policy';
import { parseGeneratedArtifactsBlock } from '../../../core/publication/generated-artifacts';
import { POLICY_ABSENT, decodeWorkflowPolicy, policyValue } from '../../../core/workflow/policy-schema';
import type { GhCallResult } from '../collect-gh';
import type { GhRunner } from '../github-reads';

type RunGh = (args: readonly string[]) => GhCallResult;
type RunGhAsync = (args: readonly string[]) => Promise<GhCallResult>;

function parseDefaultBranchPolicy(result: GhCallResult): PolicyFileAtRef | null {
  let body: unknown;
  try {
    body = JSON.parse(result.stdout);
  } catch {
    return null;
  }
  const absent = result.status === 1 && (body as { status?: unknown } | null)?.status === '404';
  return absent ? { status: 'missing' } : result.status === 0 ? policyFileFromContents(body) : null;
}

/**
 * The policy file on the default branch. GitHub answers an absent file with
 * exit 1 and a JSON body of status 404; every other failure is null.
 */
export function defaultBranchPolicy(runGh: RunGh, repository: string, branch: string): PolicyFileAtRef | null {
  return parseDefaultBranchPolicy(runGh(['api', '--hostname', 'github.com', `repos/${repository}/contents/${PUBLICATION_POLICY_PATH}?ref=${encodeURIComponent(branch)}`]));
}

export async function defaultBranchPolicyAsync(runGh: RunGhAsync, repository: string, branch: string): Promise<PolicyFileAtRef | null> {
  return parseDefaultBranchPolicy(await runGh(['api', '--hostname', 'github.com', `repos/${repository}/contents/${PUBLICATION_POLICY_PATH}?ref=${encodeURIComponent(branch)}`]));
}

/** `publication.acceptance_merge`, decoded only by the publication policy parser; an unread file leaves it unknown. */
export function acceptanceMerge(file: PolicyFileAtRef | null): BoardAcceptanceMergeV1 {
  if (file === null) return 'unknown';
  const policy = parsePublicationPolicy(file);
  return policy.ok ? policy.acceptance_merge : 'unknown';
}

/** `review.i3_paths`; null for an unread file or an invalid value. */
export function i3Paths(file: PolicyFileAtRef | null): readonly string[] | null {
  if (file === null) return null;
  try {
    const read = readReviewI3Paths(decodeWorkflowPolicy(file.status === 'present' ? file.text : null));
    return read.status === 'present' ? read.paths : null;
  } catch {
    return null;
  }
}

/** `review.scope_line_limit`; defaults to 1500 when absent, null for an unread file or an invalid value. */
export function reviewScopeLineLimit(file: PolicyFileAtRef | null): number | null {
  if (file === null) return null;
  try {
    const read = readReviewScopeLineLimit(decodeWorkflowPolicy(file.status === 'present' ? file.text : null));
    return read.status === 'present' ? read.limit : null;
  } catch {
    return null;
  }
}

/** Declared `publication.generated_artifacts.paths` globs; empty when absent or unreadable. */
export function generatedArtifactPaths(file: PolicyFileAtRef | null): readonly string[] {
  if (file === null || file.status === 'missing') return [];
  try {
    const raw = policyValue(decodeWorkflowPolicy(file.text), 'publication.generated_artifacts');
    if (raw === POLICY_ABSENT) return [];
    const parsed = parseGeneratedArtifactsBlock(raw);
    return parsed.ok && parsed.policy !== null ? parsed.policy.paths : [];
  } catch {
    return [];
  }
}

/** GitHub REST compare endpoints return at most 300 changed files per call. */
const COMPARE_FILE_LIMIT = 300;

function parseYamlContent(result: GhCallResult): { readonly value: unknown } | null {
  try {
    const body = result.status === 0 ? JSON.parse(result.stdout) as { type?: unknown; encoding?: unknown; content?: unknown } : null;
    if (body?.type !== 'file' || body.encoding !== 'base64' || typeof body.content !== 'string') return null;
    return { value: Bun.YAML.parse(Buffer.from(body.content, 'base64').toString('utf-8')) };
  } catch {
    return null;
  }
}

function yamlAtArgs(repository: string, path: string, sha: string): readonly string[] {
  return ['api', '--hostname', 'github.com', `repos/${repository}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${sha}`];
}

/** The parsed YAML of a file at a commit; null when the read fails, GitHub returns no inline content, or the text does not parse. */
function yamlAt(runGh: RunGh, repository: string, path: string, sha: string): { readonly value: unknown } | null {
  return parseYamlContent(runGh(yamlAtArgs(repository, path, sha)));
}

async function yamlAtAsync(runGh: RunGhAsync, repository: string, path: string, sha: string): Promise<{ readonly value: unknown } | null> {
  return parseYamlContent(await runGh(yamlAtArgs(repository, path, sha)));
}

function parseFixDeltaFiles(result: GhCallResult): readonly string[] | null {
  let body: unknown;
  try {
    body = result.status === 0 ? JSON.parse(result.stdout) : null;
  } catch {
    return null;
  }
  if (body === null || typeof body !== 'object') return null;
  const { status, behind_by, files } = body as { status?: unknown; behind_by?: unknown; files?: unknown };
  if ((status !== 'ahead' && status !== 'identical') || behind_by !== 0 || !Array.isArray(files) || files.length >= COMPARE_FILE_LIMIT) {
    return null;
  }
  const paths = new Set<string>();
  for (const entry of files as { filename?: unknown; status?: unknown; previous_filename?: unknown }[]) {
    if (typeof entry?.filename !== 'string' || entry.filename === '') return null;
    if (entry.status === 'renamed' && (typeof entry.previous_filename !== 'string' || entry.previous_filename === '')) return null;
    paths.add(entry.filename);
    if (typeof entry.previous_filename === 'string' && entry.previous_filename !== '') paths.add(entry.previous_filename);
  }
  return Object.freeze([...paths]);
}

/**
 * Changed paths between `baseSha` and `headSha` (`baseSha...headSha`) from GitHub's compare API.
 * Fails closed (returns null) on API errors, non-linear history (`diverged`/`behind`), malformed entries, or 300+ file truncation.
 */
export function fixDeltaFiles(runGh: RunGh, repository: string, baseSha: string, headSha: string): readonly string[] | null {
  return parseFixDeltaFiles(runGh(['api', '--hostname', 'github.com', `repos/${repository}/compare/${baseSha}...${headSha}`]));
}

export async function fixDeltaFilesAsync(runGh: RunGhAsync, repository: string, baseSha: string, headSha: string): Promise<readonly string[] | null> {
  return parseFixDeltaFiles(await runGh(['api', '--hostname', 'github.com', `repos/${repository}/compare/${baseSha}...${headSha}`]));
}

function parseMergeBase(result: GhCallResult): string | null {
  try {
    const sha: unknown = result.status === 0 ? (JSON.parse(result.stdout) as { merge_base_commit?: { sha?: unknown } }).merge_base_commit?.sha : null;
    return isGitOid(sha) ? sha : null;
  } catch {
    return null;
  }
}

/**
 * The merge base of a pull request's base and head commits, the old side of its REST file diff; null when the compare read fails.
 */
function mergeBase(runGh: RunGh, repository: string, read: BoardPullRequestReadV1): string | null {
  return parseMergeBase(runGh(['api', '--hostname', 'github.com', `repos/${repository}/compare/${read.base_sha}...${read.head_sha}?per_page=1`]));
}

async function mergeBaseAsync(runGh: RunGhAsync, repository: string, read: BoardPullRequestReadV1): Promise<string | null> {
  return parseMergeBase(await runGh(['api', '--hostname', 'github.com', `repos/${repository}/compare/${read.base_sha}...${read.head_sha}?per_page=1`]));
}

/**
 * The diff evidence of one open pull request (#3187): the rename sources, read only while I3 globs exist, and the modified workflow
 * files that the edit allowlist clears, from their YAML at the merge base and the head commit. The base tip can hold changes that the
 * pull request does not make, so it is not the old side. A failed read clears no file.
 */
export function tierEvidence(runGh: RunGh, repository: string, read: BoardPullRequestReadV1, i3: readonly string[] | null, autopilotEnabled: boolean): BoardPullRequestTierEvidenceV1 {
  const renames = autopilotEnabled || (i3 !== null && i3.length > 0) || read.has_renamed_files === true;
  if (read.files === null) return { rename_sources: null, cleared_paths: [] };
  if (!renames && !read.files.some(isAllowedEditPath)) return { rename_sources: [], cleared_paths: [] };
  const files = read.file_details ?? null;
  const candidates = (files ?? []).filter(file => file.status === 'modified' && isAllowedEditPath(file.path));
  const old = candidates.length === 0 ? null : mergeBase(runGh, repository, read);
  const cleared = old === null ? [] : candidates.flatMap((file) => {
    const base = yamlAt(runGh, repository, file.path, old);
    const head = base === null ? null : yamlAt(runGh, repository, file.path, read.head_sha);
    return base !== null && head !== null && workflowEditAllowed(file.path, base.value, head.value) ? [file.path] : [];
  });
  const sources = files === null ? null : files.flatMap(file => (file.previous_path === null ? [] : [file.previous_path]));
  return { rename_sources: renames ? sources : [], cleared_paths: cleared };
}

export async function tierEvidenceAsync(runGh: RunGhAsync, repository: string, read: BoardPullRequestReadV1, i3: readonly string[] | null, autopilotEnabled: boolean): Promise<BoardPullRequestTierEvidenceV1> {
  const renames = autopilotEnabled || (i3 !== null && i3.length > 0) || read.has_renamed_files === true;
  if (read.files === null) return { rename_sources: null, cleared_paths: [] };
  if (!renames && !read.files.some(isAllowedEditPath)) return { rename_sources: [], cleared_paths: [] };
  const files = read.file_details ?? null;
  const candidates = (files ?? []).filter(file => file.status === 'modified' && isAllowedEditPath(file.path));
  const old = candidates.length === 0 ? null : await mergeBaseAsync(runGh, repository, read);
  let cleared: string[] = [];
  if (old !== null) {
    const settled = await Promise.allSettled(candidates.map(async (file) => {
      const pair = await Promise.allSettled([
        yamlAtAsync(runGh, repository, file.path, old),
        yamlAtAsync(runGh, repository, file.path, read.head_sha),
      ]);
      const pairErr = pair.find((entry): entry is PromiseRejectedResult => entry.status === 'rejected');
      if (pairErr !== undefined) throw pairErr.reason;
      const base = (pair[0] as PromiseFulfilledResult<{ readonly value: unknown } | null>).value;
      const head = (pair[1] as PromiseFulfilledResult<{ readonly value: unknown } | null>).value;
      return base !== null && head !== null && workflowEditAllowed(file.path, base.value, head.value) ? file.path : null;
    }));
    const failed = settled.find((entry): entry is PromiseRejectedResult => entry.status === 'rejected');
    if (failed !== undefined) throw failed.reason;
    cleared = settled
      .map(entry => (entry as PromiseFulfilledResult<string | null>).value)
      .filter((path): path is string => path !== null);
  }
  const sources = files === null ? null : files.flatMap(file => (file.previous_path === null ? [] : [file.previous_path]));
  return { rename_sources: renames ? sources : [], cleared_paths: cleared };
}

/**
 * The provider transport of the readiness reads of one board read. Every pull
 * request of the repository gets the same repository identity, so those reads
 * run once; the keyed source store answers the content-addressed reads. The
 * pull request identity, checks, reviews and stack lists run each time, so the
 * identity and stack fences of each read stay. A failure is not stored. The
 * answers live only as long as this function's return value.
 */
export function boardReadinessTransport(runGh: RunGh, repository: string, seedRepositoryJson?: string): GhRunner {
  const root = `repos/${repository}`;
  const rulesPrefix = `${root}/rules/branches/`;
  const reusable = (args: readonly string[]): boolean => (args[0] === 'repo' && args[1] === 'view')
    || (args.length === 4 && args[0] === 'api' && args[1] === root && args[2] === '--hostname' && args[3] === 'github.com')
    || (args.length === 6 && args[0] === 'api' && args[1]?.startsWith(rulesPrefix) === true
      && args[2] === '--paginate' && args[3] === '--slurp' && args[4] === '--hostname' && args[5] === 'github.com');
  const answers = new Map<string, ReturnType<GhRunner>>();
  if (seedRepositoryJson !== undefined) {
    answers.set(JSON.stringify(['api', root, '--hostname', 'github.com']), { status: 0, stdout: seedRepositoryJson, stderr: '' });
  }
  return (args) => {
    const key = reusable(args) ? JSON.stringify(args) : null;
    const stored = key === null ? undefined : answers.get(key);
    if (stored !== undefined) return stored;
    const result = runGh(args);
    // No exit status (spawn error, timeout) is -1, which no reader accepts: the read reports provider_unavailable.
    const answer = { status: result.status ?? -1, stdout: result.stdout ?? '', stderr: result.stderr || result.error?.message || '' };
    if (key !== null && answer.status === 0) answers.set(key, answer);
    return answer;
  };
}
