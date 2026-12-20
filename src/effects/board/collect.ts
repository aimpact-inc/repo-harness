import { Worker } from 'node:worker_threads';
import { architecturePort, isArchitectureUnavailable, type ArchctxProviderOptions } from '../../core/architecture/contracts';
import { linkedPullRequests, planFromComments, projectBoard } from '../../core/board/board-snapshot/board';
import { bodyLinks, isParentLink, type BoardDailyRunInputV1, type BoardHostPortsV1, type BoardIssueBodyStateV1, type BoardPathOwnerV1, type BoardPathOwnersV1, type BoardRequiredContextsV1, type BoardSeatTerminalInputV1, type BoardSeatTerminalReadV1, type BoardV1 } from '../../core/board/board-contract';
import { linksTouchCredentials } from '../../core/board/board-snapshot/board-projection';
import { isAutopilotEnabled, type AutopilotMergeGateV1 } from '../../core/board/autopilot';
import type { BbsParentFactsV1 } from '../../core/board/bbs';
import { acceptance, carriedPassContext, dualReview, effectiveTier, parseReviewComments, requiredCheck, reviewForRule, reviewedFixHop, reviewRule, round3DualFixCheckContext, type FixDeltaInputV1 } from '../../core/board/acceptance-gate/review-rules';
import { type BoardPullRequestTierEvidenceV1, type BoardReadinessV1, type BoardReviewEvidenceV1 } from '../../core/board/board-contract';
import { tierOf } from '../../core/board/tier';
import {
  decodeRestIssue,
  type BoardParentReadV1,
  type BoardPullRequestReadV1,
} from '../../core/board/source';
import { normalizeCapabilityPath } from '../../core/capabilities/registry';
import { sha256Hex } from '../../core/evidence/sha256';
import type { PullRequestReadinessV2, PullRequestSelectionV2 } from '../../core/publication/merge-readiness';
import { readRecordedInstallProfile } from '../host-config/install-state';
import { collectPullRequestMergeReadiness } from '../publication/merge-readiness';
import { readAutopilotStateIfGitRepo } from './seats-dispatch/autopilot-store';
import {
  BOARD_GH_CONCURRENCY,
  BoardCollectError,
  GhOutputLimitError,
  allSettledOrThrow,
  bufferLimitError,
  createConcurrencyLimiter,
  isBufferLimitError,
  mapConcurrent,
  readGhJson,
  readGhJsonWith,
  runGh,
  runGhAsync,
  type GhAsyncRunner,
  type GhCallResult,
  type GhInput,
  type LeafGhAsync,
} from './collect-gh';
import { dailyRun, dailyRunAsync, readBaseProtection, readBaseProtectionAsync, readExternalBlockers, readExternalBlockersAsync, readIssueBody, readIssueBodyAsync, type BaseProtectionReadV1 } from './board-snapshot/collect-github';
import { readBlockedBy, readBlockedByAsync, readKnownIssueComments, readKnownIssueCommentsAsync } from './github-reads';
import { readParent, readParentWithRunner } from './collect-parent';
import { readPullRequests, readPullRequestsWithRunner } from './board-snapshot/collect-pull-requests';
import {
  acceptanceMerge,
  boardReadinessTransport,
  defaultBranchPolicy,
  defaultBranchPolicyAsync,
  fixDeltaFiles,
  fixDeltaFilesAsync,
  generatedArtifactPaths,
  i3Paths,
  reviewScopeLineLimit,
  tierEvidence,
  tierEvidenceAsync,
} from './acceptance-gate/collect-review-evidence';
import { execution, seatBranch, tooling } from './board-snapshot/collect-seat-observations';
import { createKeyedSources, readinessKey, type KeyedSources } from './board-snapshot/keyed-sources';
import type { ReadinessJob, ReadinessReply, ReadinessWorkerData } from './board-snapshot/readiness-worker';
import { conditionalBoardReads } from './board-read-cache';
import { projectParentFacts } from './parent-facts';

export interface BoardCollectInput extends GhInput {
  /** Explicit owner/name for reads whose repository is already known. */
  readonly repository?: string;
  readonly parent: number;
  /** The repository of the parent issue, from a repository-qualified `--parent`; pull requests, checks and policy stay in the board repository. */
  readonly parent_repository?: string;
  /** Effect seam for tests: the single-PR readiness projection. */
  readonly readiness?: (selection: PullRequestSelectionV2) => PullRequestReadinessV2;
  /** Effect seam for tests: the archctx process of the path owner read. */
  readonly archctx?: ArchctxProviderOptions;
  readonly host: BoardHostPortsV1;
  readonly now?: () => Date;
}

export type BoardCollectAsyncInput = Omit<BoardCollectInput, 'gh_runner'> & { readonly gh_runner?: GhAsyncRunner };

/** Each terminal with the current branch of its directory, read with git in that directory. The directory stays here. */
export function seatTerminalsWithBranches(terminals: readonly BoardSeatTerminalReadV1[]): readonly BoardSeatTerminalInputV1[] {
  return terminals.map(({ cwd, foreground_cwd: _fgCwd, foreground_is_shell: _fgShell, agent_pid: _agentPid, ...terminal }) => ({ ...terminal, branch: seatBranch(cwd) }));
}

const SPINNER_FRAMES = /[\u2800-\u28FF]/gu;
/** Elapsed-time counters such as `12s`, `1m 05s`, `2h`, `340ms` and `03:12`; they move while a stream hangs. Token counters such as `↓ 2.1k` stay. */
const ELAPSED_COUNTERS = /\b\d+(?:\.\d+)?\s?(?:ms|s|m|h)\b|\b\d{1,2}:\d{2}(?::\d{2})?\b/gu;

/** The hash of a seat screen without its Braille spinner frames and elapsed-time counters, which change while the agent makes no progress. */
export function seatScreenHash(text: string): string {
  return sha256Hex(text.replace(SPINNER_FRAMES, '').replace(ELAPSED_COUNTERS, ''));
}

/**
 * The owners of the changed paths of the open pull requests, from one
 * `archctx resolve` batch on the local model. An ambiguous path keeps its
 * entry. A failed run, a rejected model or an owner that is no capability
 * node makes every owner unavailable, because it does not name its path.
 */
export function pathOwners(
  input: Pick<BoardCollectInput, 'repo_root' | 'archctx'>,
  reads: readonly BoardPullRequestReadV1[],
  renameSources?: ReadonlyMap<number, readonly string[] | null>,
): BoardPathOwnersV1 {
  const paths = [...new Set(reads.filter(read => read.state === 'open').flatMap(read => [
    ...(read.files ?? []),
    ...(renameSources?.get(read.number) ?? []),
  ]))].sort();
  if (paths.length === 0) return { status: 'observed', owners: [] };
  const display = architecturePort('display');
  if (isArchitectureUnavailable(display)) return { status: 'unavailable', reason: display.code };
  const read = display.pathOwners(input.repo_root, paths, input.archctx);
  if (read.status === 'failed') return { status: 'unavailable', reason: read.code };
  const { resolution } = read;
  const fault = resolution.diagnostics.find(diagnostic => diagnostic.code !== 'AMBIGUOUS_MATCH');
  if (fault !== undefined) return { status: 'unavailable', reason: fault.code };
  const owners = new Map<string, BoardPathOwnerV1>();
  for (const match of resolution.matches) owners.set(match.filePath, { path: match.filePath, status: 'owned', capability: match.prefix });
  for (const path of resolution.unmappedPaths) owners.set(path, { path, status: 'unowned' });
  for (const diagnostic of resolution.diagnostics) owners.set(diagnostic.path, { path: diagnostic.path, status: 'ambiguous' });
  // The resolver answers each path in its normalized form; the board keys the owner by the GitHub path.
  return { status: 'observed', owners: Object.freeze(paths.map(path => ({ ...owners.get(normalizeCapabilityPath(path, input.repo_root))!, path }))) };
}

/** One board read through a fresh keyed source store: the path of every act. */
export function collectBoard(input: BoardCollectInput): BoardV1 {
  return collectBoardThrough(input, createKeyedSources());
}

/** Async board read through a fresh keyed source store with bounded concurrent `gh` calls. */
export async function collectBoardAsync(input: BoardCollectAsyncInput): Promise<BoardV1> {
  return collectBoardThroughAsync(input);
}

/** The carry hops, the round-3 hops and the hop since the newest reviewed head (`reviewedFixHop`, read whatever the carry), once each. */
function fixDeltaHopsFor(read: BoardPullRequestReadV1) {
  const parsed = parseReviewComments(read.comments);
  const hops = [...carriedPassContext(read, parsed).hops];
  for (const extra of [round3DualFixCheckContext(read, parsed)?.hop, reviewedFixHop(read, parsed) ?? undefined]) {
    if (extra !== undefined && !hops.some(hop => hop.from === extra.from && hop.to === extra.to)) hops.push(extra);
  }
  return hops;
}

function neededIssueNumbersFor(
  repository: string,
  parent: BoardParentReadV1,
  open: readonly BoardPullRequestReadV1[],
  pullRequests: readonly BoardPullRequestReadV1[],
  requiredContextsMap: ReadonlyMap<string, BoardRequiredContextsV1>,
  evidence: ReadonlyMap<number, BoardPullRequestTierEvidenceV1>,
  reviewEvidence: BoardReviewEvidenceV1,
  autopilotGate: AutopilotMergeGateV1 | undefined,
): number[] {
  const tiers = new Map(parent.sub_issues.map(issue => [issue.number, tierOf(issue.labels)] as const));
  const neededIssueNumbers = new Set<number>();
  for (const raw of open) {
    const read = pullRequests.find(entry => entry.number === raw.number) ?? raw;
    const { closes, refs } = bodyLinks(repository, read.body);
    const scopeRefs = refs.filter(number => !isParentLink({ number: parent.parent.number, repository: parent.parent_repository }, number));
    if (closes.length === 0 && scopeRefs.length === 0) continue;
    const required = requiredContextsMap.get(read.base_ref);
    if (required === undefined) continue;
    const check = requiredCheck(read, required);
    const parsed = parseReviewComments(read.comments);
    const tier = effectiveTier(read, closes, refs, parent, tiers, reviewEvidence, parsed);
    const touchesCredentials = linksTouchCredentials({ closes, refs }, parent.sub_issues);
    const rule = reviewRule(read, tier, dualReview(read, reviewEvidence, touchesCredentials, parsed), autopilotGate);
    if (rule === 'none') continue;
    const prEvidence = evidence.get(read.number);
    const fixDelta: FixDeltaInputV1 = prEvidence?.fix_delta_hops ?? prEvidence?.fix_delta_files;
    const carryOptions = { touches_credentials: touchesCredentials, i3_paths: reviewEvidence.i3_paths };
    const acc = acceptance(reviewForRule(read, rule, fixDelta, carryOptions, parsed), check, [tier]);
    if (acc.status !== 'not_accepted') continue;
    for (const number of closes) neededIssueNumbers.add(number);
    for (const number of scopeRefs) neededIssueNumbers.add(number);
  }
  return [...neededIssueNumbers].sort((left, right) => left - right);
}

function freezeIssueBodies(entries: readonly (readonly [number, BoardIssueBodyStateV1])[]): Readonly<Record<string, BoardIssueBodyStateV1>> {
  const issueBodies: Record<string, BoardIssueBodyStateV1> = {};
  for (const [issueNumber, state] of entries) {
    Object.defineProperty(issueBodies, String(issueNumber), {
      value: state,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return Object.freeze(issueBodies);
}

function openReadinessJobs(
  parent: BoardParentReadV1,
  open: readonly BoardPullRequestReadV1[],
  reads: readonly BoardPullRequestReadV1[],
  baseProtections: ReadonlyMap<string, BaseProtectionReadV1>,
) {
  const repository = parent.repository.name_with_owner;
  return open.map((read) => {
    const selection: PullRequestSelectionV2 = {
      provider_repository_id: String(parent.repository.database_id), repository, pr_number: read.number,
      expected_head_sha: read.head_sha, expected_base_sha: read.base_sha,
    };
    const key = readinessKey({ repository_id: parent.repository.database_id, default_branch: parent.repository.default_branch, read, reads });
    return { key, selection, required_status_checks_at_base: baseProtections.get(read.base_ref)?.required_status_checks };
  });
}

export function readinessProvider(
  input: Pick<GhInput, 'repo_root' | 'gh_bin' | 'env'>,
  syncGh: (args: readonly string[]) => GhCallResult,
  sources: KeyedSources,
  repository: string,
  repositoryRestSeed?: string,
) {
  const transport = boardReadinessTransport(syncGh, repository, repositoryRestSeed);
  return ({ selection, required_status_checks_at_base, now }: ReadinessJob) => {
    const pins = { head_sha: selection.expected_head_sha, base_sha: selection.expected_base_sha };
    return collectPullRequestMergeReadiness({
      ...selection, repo_root: input.repo_root, gh_bin: input.gh_bin, env: input.env, gh_runner: sources.transport(pins, now, transport),
      required_status_checks_at_base,
      fatal_read_error: error => error instanceof GhOutputLimitError,
    });
  };
}

function collectOpenReadiness(
  input: Pick<BoardCollectInput, 'repo_root' | 'gh_bin' | 'env' | 'readiness' | 'now'>,
  syncGh: (args: readonly string[]) => GhCallResult,
  sources: KeyedSources,
  jobs: ReturnType<typeof openReadinessJobs>,
  repositoryRestSeed?: string,
) {
  if (jobs.length === 0) return [];
  const read = readinessProvider(input, syncGh, sources, jobs[0]!.selection.repository, repositoryRestSeed);
  return jobs.map(({ key, ...job }) => {
    const now = input.now?.() ?? new Date();
    return sources.readiness(key, now, () => input.readiness?.(job.selection) ?? read({ ...job, now }));
  });
}

const limitReadinessWorkers = createConcurrencyLimiter(BOARD_GH_CONCURRENCY);

function readInWorker(thread: Worker, job: ReadinessJob): Promise<ReadinessReply> {
  return new Promise((resolve, reject) => {
    const failed = () => reject(new BoardCollectError('Board readiness worker stopped before reporting'));
    thread.once('error', failed);
    thread.once('exit', failed);
    thread.once('message', result => {
      thread.off('error', failed);
      thread.off('exit', failed);
      resolve(result);
    });
    thread.postMessage(job);
  });
}

/** One worker per cold board, with the same per-board transport and serial PR order as the CLI. */
async function collectResidentReadiness(
  input: BoardCollectAsyncInput, sources: KeyedSources, jobs: ReturnType<typeof openReadinessJobs>, repositoryRestSeed?: string,
): Promise<BoardReadinessV1[]> {
  const results: BoardReadinessV1[] = [];
  let worker: Worker | undefined;
  try {
    for (const { key, ...job } of jobs) {
      const now = input.now?.() ?? new Date();
      results.push(await sources.readinessAsync(key, now, async contents => {
        worker ??= new Worker(new URL('./board-snapshot/readiness-worker.ts', import.meta.url), {
          env: input.env,
          workerData: {
            repo_root: input.repo_root, gh_bin: input.gh_bin, timeout_ms: input.timeout_ms,
            repository: job.selection.repository, repositoryRestSeed, contents,
          } satisfies ReadinessWorkerData,
        });
        const reply = await readInWorker(worker, { ...job, now });
        if ('limit' in reply) throw new GhOutputLimitError(reply.limit);
        return reply;
      }));
    }
    return results;
  } finally {
    await worker?.terminate();
  }
}

function finalizeBoard(args: {
  readonly input: Pick<BoardCollectInput, 'repo_root' | 'parent' | 'archctx' | 'host'>;
  readonly observedAt: string;
  readonly parent: BoardParentReadV1;
  readonly policy: ReturnType<typeof defaultBranchPolicy>;
  readonly autopilot: ReturnType<typeof readAutopilotStateIfGitRepo> extends { state: infer S } | null ? S | null : never;
  readonly externalBlockers: ReturnType<typeof readExternalBlockers>;
  readonly reviewEvidence: BoardReviewEvidenceV1;
  readonly scopeLineLimit: number | null;
  readonly i3: readonly string[] | null;
  readonly generatedPaths: readonly string[];
  readonly issueBodies: Readonly<Record<string, BoardIssueBodyStateV1>>;
  readonly pullRequests: readonly BoardPullRequestReadV1[];
  readonly linked: readonly BoardPullRequestReadV1[];
  readonly readiness: ReturnType<typeof collectOpenReadiness>;
  readonly requiredContextsMap: ReadonlyMap<string, BoardRequiredContextsV1>;
  readonly evidence: ReadonlyMap<number, BoardPullRequestTierEvidenceV1>;
  readonly daily: BoardDailyRunInputV1;
}): BoardV1 {
  const seats = execution(
    args.input.host,
    String(args.input.parent),
    args.parent.repository.database_id,
    new Set(args.parent.sub_issues.map(issue => String(issue.number))),
    new Set(args.linked.map(read => String(read.number))),
    args.observedAt,
    seatTerminalsWithBranches,
    seatScreenHash,
  );
  return projectBoard({
    observed_at: args.observedAt,
    parent: args.parent,
    acceptance_merge: acceptanceMerge(args.policy),
    autopilot: args.autopilot,
    ...(args.externalBlockers.length === 0 ? {} : { autopilot_external_blockers: args.externalBlockers }),
    review_evidence: args.reviewEvidence,
    review_scope_line_limit: args.scopeLineLimit,
    review_i3_paths: args.i3,
    generated_artifact_paths: args.generatedPaths,
    issue_bodies: args.issueBodies,
    pull_requests: args.pullRequests,
    readiness: args.readiness,
    required_contexts: args.requiredContextsMap,
    path_owners: pathOwners(args.input, args.linked, new Map([...args.evidence].map(([number, entry]) => [number, entry.rename_sources]))),
    ...seats,
    daily_run: args.daily,
    tooling: tooling(args.input.host),
  });
}

/** One board read through `sources`. Only the attention watcher keeps a store across reads. */
export function collectBoardThrough(input: BoardCollectInput, sources: KeyedSources): BoardV1 {
  const profile = readRecordedInstallProfile(input.env);
  const autopilot = readAutopilotStateIfGitRepo(input.repo_root)?.state ?? null;
  const autopilotEnabled = autopilot !== null && isAutopilotEnabled(autopilot);
  const { parent, observed_at: observedAt, candidate_meta: candidateMeta, repository_rest_seed: repositoryRestSeed } = readParent({ ...input, profile });
  const repository = parent.repository.name_with_owner;
  const [owner, name] = repository.split('/') as [string, string];
  const candidates = [...new Set(parent.sub_issues.flatMap(issue => issue.pull_request_candidates))].sort((left, right) => left - right);
  const reads = readPullRequests(input, owner, name, candidates, { sources, candidate_meta: candidateMeta, now: input.now, profile });
  const linked = linkedPullRequests(parent, reads);
  const open = linked.filter(read => read.state === 'open');
  const externalBlockers = autopilotEnabled && planFromComments(parent.parent.comments).status === 'observed'
    ? readExternalBlockers(parent, open, (repo, number) => {
      const read = decodeRestIssue(readGhJson(input, ['api', '--hostname', 'github.com', `repos/${repo}/issues/${number}`]), repo, number);
      return { state: read.issue.state, blocked_by: readBlockedBy(input, repo, number, read.blocker_count),
        comments: readKnownIssueComments(input, repo, number, read.issue.state === 'open' ? read.comment_count : 0) };
    }) : [];
  const gh = (args: readonly string[]) => runGh(input, args);
  const baseProtections = new Map([...new Set(linked.map(read => read.base_ref))].map(base => [base, readBaseProtection(input, repository, base)] as const));
  const requiredContextsMap = new Map([...baseProtections].map(([base, entry]) => [base, entry.contexts] as const));
  const readiness = collectOpenReadiness(input, gh, sources, openReadinessJobs(parent, open, reads, baseProtections), repositoryRestSeed);
  const policy = defaultBranchPolicy(gh, repository, parent.repository.default_branch);
  const i3 = i3Paths(policy);
  const scopeLineLimit = reviewScopeLineLimit(policy);
  const generatedPaths = generatedArtifactPaths(policy);
  const evidence = new Map(open.map(read => [read.number, tierEvidence(gh, repository, read, i3, autopilotEnabled)] as const));
  const pullRequests = reads;
  for (const read of pullRequests) {
    if (read.state !== 'open') continue;
    const hops = fixDeltaHopsFor(read);
    if (hops.length === 0) continue;
    const current = evidence.get(read.number);
    if (current === undefined) continue;
    const collectedHops = hops.map(hop => ({ from: hop.from, to: hop.to, files: fixDeltaFiles(gh, repository, hop.from, hop.to) }));
    evidence.set(read.number, {
      ...current,
      fix_delta_files: collectedHops.length === 1 ? collectedHops[0]!.files : undefined,
      fix_delta_hops: collectedHops,
    });
  }
  const reviewEvidence: BoardReviewEvidenceV1 = { i3_paths: i3, pull_requests: evidence };
  const autopilotGate: AutopilotMergeGateV1 | undefined = autopilotEnabled && autopilot !== null ? { low_tier_skip: autopilot.low_tier_skip } : undefined;
  const neededIssueNumbers = neededIssueNumbersFor(repository, parent, open, pullRequests, requiredContextsMap, evidence, reviewEvidence, autopilotGate);
  const issueBodies = freezeIssueBodies(neededIssueNumbers.map(issueNumber => [issueNumber, readIssueBody(gh, repository, issueNumber)] as const));
  return finalizeBoard({
    input, observedAt, parent, policy, autopilot, externalBlockers, reviewEvidence, scopeLineLimit, i3, generatedPaths,
    issueBodies, pullRequests, linked, readiness, requiredContextsMap, evidence,
    daily: dailyRun(input, repository, parent.repository.default_branch),
  });
}

/** Async counterpart of `collectBoardThrough`: runs independent `gh` reads with bounded concurrency and reuses stored closed/merged PRs. */
export async function collectBoardThroughAsync(input: BoardCollectAsyncInput, resident?: KeyedSources): Promise<BoardV1> {
  return (await readBoardAsync(input, resident)).board;
}

export interface BoardObservationV1 {
  readonly repository_id: number;
  readonly board: BoardV1;
  /** Null when the parent is outside the board repository. */
  readonly facts: BbsParentFactsV1 | null;
}

/** One `collectBoardThroughAsync` read with the facts of its parent. It runs no other `gh` call. */
export async function collectBoardObservationAsync(
  input: BoardCollectAsyncInput,
  resident?: KeyedSources,
): Promise<BoardObservationV1> {
  const read = await readBoardAsync(input, resident);
  return { repository_id: read.parent.repository.database_id, board: read.board, facts: projectParentFacts(read) };
}

async function readBoardAsync(input: BoardCollectAsyncInput, resident: KeyedSources | undefined) {
  const sources = resident ?? createKeyedSources();
  const profile = readRecordedInstallProfile(input.env);
  const autopilot = readAutopilotStateIfGitRepo(input.repo_root)?.state ?? null;
  const autopilotEnabled = autopilot !== null && isAutopilotEnabled(autopilot);
  const limiter = createConcurrencyLimiter(BOARD_GH_CONCURRENCY);
  const run: LeafGhAsync = args => limiter(() => runGhAsync(input, args));
  // Injected runners supply decoded command output. Only the resident gh transport speaks HTTP.
  const gh = resident && !input.gh_runner ? conditionalBoardReads(input, resident, run) : run;
  const { parent, bodies, observed_at: observedAt, candidate_meta: candidateMeta, repository_rest_seed: repositoryRestSeed } = await readParentWithRunner({ ...input, profile }, gh);
  const repository = parent.repository.name_with_owner;
  const [owner, name] = repository.split('/') as [string, string];
  const candidates = [...new Set(parent.sub_issues.flatMap(issue => issue.pull_request_candidates))].sort((left, right) => left - right);
  const reads = await readPullRequestsWithRunner(gh, owner, name, candidates, { sources, candidate_meta: candidateMeta, now: input.now, profile });
  const linked = linkedPullRequests(parent, reads);
  const open = linked.filter(read => read.state === 'open');
  const uniqueBaseRefs = [...new Set(linked.map(read => read.base_ref))];
  const [externalBlockers, policy, baseProtectionEntries, daily] = await allSettledOrThrow([
    autopilotEnabled && planFromComments(parent.parent.comments).status === 'observed'
      ? readExternalBlockersAsync(parent, open, async (repo, number) => {
        const read = decodeRestIssue(await readGhJsonWith(gh, ['api', '--hostname', 'github.com', `repos/${repo}/issues/${number}`]), repo, number);
        const [blocked_by, comments] = await allSettledOrThrow([
          readBlockedByAsync(gh, repo, number, read.blocker_count),
          readKnownIssueCommentsAsync(gh, repo, number, read.issue.state === 'open' ? read.comment_count : 0),
        ]);
        return { state: read.issue.state, blocked_by, comments };
      })
      : Promise.resolve([]),
    defaultBranchPolicyAsync(gh, repository, parent.repository.default_branch),
    mapConcurrent(uniqueBaseRefs, BOARD_GH_CONCURRENCY, async base => [base, await readBaseProtectionAsync(gh, repository, base)] as const),
    dailyRunAsync(gh, repository, parent.repository.default_branch),
  ]);
  const i3 = i3Paths(policy);
  const scopeLineLimit = reviewScopeLineLimit(policy);
  const generatedPaths = generatedArtifactPaths(policy);
  const evidenceEntries = await mapConcurrent(open, BOARD_GH_CONCURRENCY, async read => {
    const hops = fixDeltaHopsFor(read);
    const [baseEvidence, collectedHops] = await allSettledOrThrow([
      tierEvidenceAsync(gh, repository, read, i3, autopilotEnabled),
      hops.length === 0
        ? Promise.resolve(null)
        : allSettledOrThrow(hops.map(async hop => ({ from: hop.from, to: hop.to, files: await fixDeltaFilesAsync(gh, repository, hop.from, hop.to) }))),
    ]);
    if (collectedHops === null) return [read.number, baseEvidence] as const;
    return [read.number, {
      ...baseEvidence,
      fix_delta_files: collectedHops.length === 1 ? collectedHops[0]!.files : undefined,
      fix_delta_hops: collectedHops,
    }] as const;
  });
  const evidence = new Map<number, BoardPullRequestTierEvidenceV1>(evidenceEntries);
  const baseProtections = new Map(baseProtectionEntries);
  const requiredContextsMap = new Map([...baseProtections].map(([base, entry]) => [base, entry.contexts] as const));
  const reviewEvidence: BoardReviewEvidenceV1 = { i3_paths: i3, pull_requests: evidence };
  const autopilotGate: AutopilotMergeGateV1 | undefined = autopilotEnabled && autopilot !== null ? { low_tier_skip: autopilot.low_tier_skip } : undefined;
  const neededIssueNumbers = neededIssueNumbersFor(repository, parent, open, reads, requiredContextsMap, evidence, reviewEvidence, autopilotGate);
  const issueBodyEntries = await mapConcurrent(neededIssueNumbers, BOARD_GH_CONCURRENCY, async issueNumber =>
    [issueNumber, await readIssueBodyAsync(gh, repository, issueNumber)] as const);
  const issueBodies = freezeIssueBodies(issueBodyEntries);
  const syncGh = (args: readonly string[]): GhCallResult => {
    if (input.gh_runner === undefined) return runGh({ repo_root: input.repo_root, gh_bin: input.gh_bin, timeout_ms: input.timeout_ms, env: input.env }, args);
    const result = input.gh_runner(args);
    if (result !== null && typeof (result as PromiseLike<GhCallResult>).then === 'function') {
      throw new BoardCollectError('async gh_runner requires an explicit readiness seam');
    }
    const syncResult = result as GhCallResult;
    if (isBufferLimitError(syncResult.error)) throw bufferLimitError(args);
    return syncResult;
  };
  const jobs = openReadinessJobs(parent, open, reads, baseProtections);
  const readiness = resident && jobs.length > 0 && !input.gh_runner && !input.readiness
    ? await limitReadinessWorkers(() => collectResidentReadiness(input, sources, jobs, repositoryRestSeed))
    : collectOpenReadiness(input, syncGh, sources, jobs, repositoryRestSeed);
  const board = finalizeBoard({
    input, observedAt, parent, policy, autopilot, externalBlockers, reviewEvidence, scopeLineLimit, i3, generatedPaths,
    issueBodies, pullRequests: reads, linked, readiness, requiredContextsMap, evidence, daily,
  });
  return { board, parent, bodies, pull_requests: reads };
}
