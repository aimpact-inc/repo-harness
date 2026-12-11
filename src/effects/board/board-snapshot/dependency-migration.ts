import { spawnSync } from 'child_process';
import { decodeRestIssue, decodeRestRepository } from '../../../core/board/source';
import { isRecord } from '../../../core/evidence/is-record';
import type { ProviderJsonValue } from '../../publication/merge-readiness-transport';
import { dependencyMigrationStop, dependencyPlanDigest, parseDependencyLines, TIER_LABELS, type AmbiguousLineV1, type DependencyLineV1, type DependencyMigrationPlanV1, type SkippedLineV1, type UnparsedLineV1 } from '../../../core/board/board-snapshot/dependency-migration';

const GH_TIMEOUT_MS = 30_000;
const PAGE = 100;

export type DependencyMigrationErrorCode =
  | 'dependency_line_unparsed'
  | 'dependency_line_ambiguous'
  | 'parent_not_found'
  | 'foreign_sub_issue'
  | 'plan_digest_required'
  | 'plan_without_write'
  | 'dependency_plan_changed'
  | 'sub_issues_truncated'
  | 'blocked_by_truncated'
  | 'github_failed';

export interface DependencyMigrationLabelV1 {
  readonly name: string;
  readonly result: 'created' | 'exists';
}

export interface DependencyMigrationEdgeV1 {
  readonly issue: number;
  readonly blocker: number;
  readonly line_number: number;
  readonly line: string;
  readonly result: 'created' | 'exists';
}

export interface DependencyMigrationResultV1 {
  readonly protocol: 1;
  readonly kind: 'repo-harness.dependency-migration';
  readonly parent: number;
  readonly labels: readonly DependencyMigrationLabelV1[];
  readonly edges: readonly DependencyMigrationEdgeV1[];
  /** `风险：` / `Risk:` lines of dependency sections; they create no edge. */
  readonly skipped: readonly SkippedLineV1[];
}

/** A stop. `labels` and `edges` hold the writes that finished before it; a rerun skips them. */
export class DependencyMigrationError extends Error {
  constructor(
    readonly code: DependencyMigrationErrorCode,
    message: string,
    readonly labels: readonly DependencyMigrationLabelV1[] = [],
    readonly edges: readonly DependencyMigrationEdgeV1[] = [],
  ) {
    super(message);
    this.name = 'DependencyMigrationError';
  }
}

export interface DependencyMigrationInput {
  readonly repo_root: string;
  readonly parent: number;
  readonly gh_bin?: string;
  /** Effect seam for tests: answers each gh argument list. */
  readonly gh_runner?: (args: readonly string[]) => { readonly status: number; readonly stdout: string; readonly stderr?: string };
}

interface SubIssueRead {
  readonly id: string;
  readonly number: number;
}

function gh(input: DependencyMigrationInput, args: readonly string[]): ProviderJsonValue {
  const result = input.gh_runner?.(args) ?? spawnSync(input.gh_bin ?? process.env.REPO_HARNESS_GH_BIN ?? 'gh', [...args], {
    cwd: input.repo_root, env: { ...process.env, GH_HOST: 'github.com' }, encoding: 'utf-8', timeout: GH_TIMEOUT_MS, killSignal: 'SIGKILL',
  });
  if (result.status !== 0) throw new DependencyMigrationError('github_failed', `gh ${args.slice(0, 2).join(' ')} failed: ${(result.stderr ?? '').trim() || `exit ${result.status}`}`);
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new DependencyMigrationError('github_failed', `gh ${args.slice(0, 2).join(' ')} returned invalid JSON`);
  }
}

function get(input: DependencyMigrationInput, path: string): ProviderJsonValue {
  return gh(input, ['api', '--hostname', 'github.com', path]);
}

function rows(value: unknown, label: string): Record<string, unknown>[] {
  if (!Array.isArray(value) || !value.every(isRecord)) {
    throw new DependencyMigrationError('github_failed', `GitHub returned an invalid ${label} list`);
  }
  return value;
}

function issueId(issue: Record<string, unknown>): string {
  if (typeof issue.id !== 'number' || !Number.isSafeInteger(issue.id) || issue.id < 1) {
    throw new DependencyMigrationError('github_failed', 'GitHub issue has an invalid database ID');
  }
  return String(issue.id);
}

/**
 * Reads the open sub-issues of one parent and plans the move of their
 * dependency lines to blocked-by links and the tier labels. It makes no
 * write. One scan reads every open body and collects every refusal and parse
 * error into the plan's `stop`. A link is identified by the database IDs of both
 * issues, because issue numbers are local to a repository. A bare `#n` is
 * resolved in the parent's repository, so an open sub-issue from another
 * repository stops the plan. Closed sub-issues are not read.
 */
export function planDependencyMigration(input: DependencyMigrationInput): DependencyMigrationPlanV1 {
  const repository = decodeRestRepository(get(input, 'repos/{owner}/{repo}')).name_with_owner;
  const root = `repos/${repository}`;
  const path = `${root}/issues/${input.parent}`;
  const parent = decodeRestIssue(get(input, path), repository, input.parent);
  if (parent.sub_issue_count > PAGE) throw new DependencyMigrationError('sub_issues_truncated', `#${input.parent} has more than ${PAGE} sub-issues`);
  const children = parent.sub_issue_count === 0 ? [] : rows(get(input, `${path}/sub_issues?per_page=${PAGE}`), 'sub-issue');
  if (children.length !== parent.sub_issue_count) throw new DependencyMigrationError('sub_issues_truncated', `#${input.parent} sub-issue list does not match its count`);
  const open = children.filter(node => node.state !== 'closed');
  const parsedLines: { readonly target: SubIssueRead; readonly line: DependencyLineV1 }[] = [];
  const linked = new Set<string>();
  const skipped: SkippedLineV1[] = [];
  const ambiguous: AmbiguousLineV1[] = [];
  const unparsed: UnparsedLineV1[] = [];
  for (const node of open) {
    const expectedUrl = `https://api.github.com/${root}`;
    if (typeof node.repository_url !== 'string' || node.repository_url.toLowerCase() !== expectedUrl.toLowerCase()) {
      const source = typeof node.repository_url === 'string' ? /^https:\/\/api\.github\.com\/repos\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/u.exec(node.repository_url)?.[1] : undefined;
      throw new DependencyMigrationError('foreign_sub_issue', `#${node.number} of ${source ?? 'an unknown repository'} is not in ${repository}; this migration reads one repository only`);
    }
    const { issue, body, blocker_count } = decodeRestIssue(node, repository);
    const target = { id: issueId(node), number: issue.number };
    if (blocker_count > PAGE) throw new DependencyMigrationError('blocked_by_truncated', `#${target.number} has more than ${PAGE} blocked-by links`);
    if (blocker_count > 0) {
      const blockedBy = rows(get(input, `${root}/issues/${target.number}/dependencies/blocked_by?per_page=${PAGE}`), 'blocked-by');
      if (blockedBy.length !== blocker_count) throw new DependencyMigrationError('blocked_by_truncated', `#${target.number} blocked-by list does not match its count`);
      for (const blocker of blockedBy) linked.add(`${target.id}:${issueId(blocker)}`);
    }
    const parsed = parseDependencyLines(target.number, body);
    for (const line of parsed.edges) parsedLines.push({ target, line });
    skipped.push(...parsed.skipped);
    ambiguous.push(...parsed.ambiguous);
    unparsed.push(...parsed.unparsed);
  }

  // A refusal or parse error stops the plan before any blocker read, so a missing blocker cannot hide it.
  const stop = dependencyMigrationStop(ambiguous, unparsed);
  const blockers = stop === null ? [...new Set(parsedLines.map(entry => entry.line.blocker))] : [];
  const blockerIds = new Map<number, string>();
  for (const number of blockers) {
    const node = get(input, `${root}/issues/${number}`);
    if (!isRecord(node)) throw new DependencyMigrationError('github_failed', `#${number} did not resolve to an issue of ${repository}`);
    decodeRestIssue(node, repository, number);
    blockerIds.set(number, issueId(node));
  }
  const labelPages = gh(input, ['api', '--hostname', 'github.com', `${root}/labels?per_page=${PAGE}`, '--paginate', '--slurp']);
  if (!Array.isArray(labelPages) || labelPages.length === 0) throw new DependencyMigrationError('github_failed', 'GitHub returned no label pages');
  const observedLabels = new Set(labelPages.flatMap(page => rows(page, 'label').map(label => label.name)));
  const labels = TIER_LABELS.map(label => Object.freeze({ ...label, action: observedLabels.has(label.name) ? 'exists' as const : 'create' as const }));
  const edges = stop !== null ? [] : parsedLines.map(({ target, line }) => {
    const blockerId = blockerIds.get(line.blocker)!;
    const key = `${target.id}:${blockerId}`;
    const action = linked.has(key) ? 'exists' as const : 'create' as const;
    linked.add(key);
    return Object.freeze({ ...line, action, issue_id: target.id, blocker_id: blockerId });
  });
  const plan = {
    protocol: 1 as const, kind: 'repo-harness.dependency-migration-plan' as const, parent: input.parent, repository,
    labels: Object.freeze(labels), edges: Object.freeze(edges), skipped: Object.freeze(skipped),
    ambiguous: Object.freeze(ambiguous), unparsed: Object.freeze(unparsed), stop,
  };
  return Object.freeze({ ...plan, digest: dependencyPlanDigest(plan) });
}

/**
 * The command: the flags are checked before any GitHub read, then a run
 * without `write` returns the plan and a run with `write` (`--apply`) applies a fresh one.
 */
export function runDependencyMigration(input: DependencyMigrationInput, flags: { readonly write: boolean; readonly plan: string | undefined }): DependencyMigrationPlanV1 | DependencyMigrationResultV1 {
  if (flags.write && flags.plan === undefined) throw new DependencyMigrationError('plan_digest_required', '--apply requires --plan <digest> from a run without --apply');
  if (!flags.write && flags.plan !== undefined) throw new DependencyMigrationError('plan_without_write', '--plan <digest> is used only with --apply');
  const plan = planDependencyMigration(input);
  return flags.write ? applyDependencyMigration(input, plan, flags.plan) : plan;
}

/**
 * Writes exactly the `create` items of a fresh plan: the labels, then the
 * links. `reviewedDigest` is the digest that the checked dry run printed; a
 * fresh plan with another digest makes no write, because its list is not the
 * one a person checked. A plan with a stop makes no write. A failed write
 * stops the run and reports the writes that finished; a new plan skips them.
 */
export function applyDependencyMigration(input: DependencyMigrationInput, plan: DependencyMigrationPlanV1, reviewedDigest: string | undefined): DependencyMigrationResultV1 {
  if (reviewedDigest === undefined) throw new DependencyMigrationError('plan_digest_required', '--apply requires --plan <digest> from a run without --apply');
  if (plan.digest !== reviewedDigest) {
    throw new DependencyMigrationError('dependency_plan_changed', `the plan changed since the checked run (${reviewedDigest} -> ${plan.digest}); run without --apply and check the list again`);
  }
  if (plan.stop !== null) throw new DependencyMigrationError(plan.stop.code, plan.stop.message);
  const labels: DependencyMigrationLabelV1[] = [];
  const edges: DependencyMigrationEdgeV1[] = [];
  const stop = (error: unknown): never => {
    if (error instanceof DependencyMigrationError) throw new DependencyMigrationError(error.code, error.message, labels, edges);
    throw error;
  };
  for (const label of plan.labels) {
    if (label.action === 'create') {
      try {
        gh(input, ['api', '--hostname', 'github.com', '--method', 'POST', `repos/${plan.repository}/labels`,
          '-f', `name=${label.name}`, '-f', `color=${label.color}`, '-f', `description=${label.description}`]);
      } catch (error) {
        stop(error);
      }
    }
    labels.push({ name: label.name, result: label.action === 'create' ? 'created' : 'exists' });
  }
  for (const planned of plan.edges) {
    if (planned.action === 'create') {
      try {
        const added = gh(input, ['api', '--hostname', 'github.com', '--method', 'POST',
          `repos/${plan.repository}/issues/${planned.issue}/dependencies/blocked_by`, '-F', `issue_id=${planned.blocker_id}`]);
        if (!isRecord(added) || String(added.id) !== planned.blocker_id) {
          throw new DependencyMigrationError('github_failed', `GitHub did not confirm blocker #${planned.blocker} for #${planned.issue}`);
        }
      } catch (error) {
        stop(error);
      }
    }
    edges.push({ issue: planned.issue, blocker: planned.blocker, line_number: planned.line_number, line: planned.line, result: planned.action === 'create' ? 'created' : 'exists' });
  }
  return Object.freeze({ protocol: 1, kind: 'repo-harness.dependency-migration', parent: plan.parent, labels, edges, skipped: plan.skipped });
}
