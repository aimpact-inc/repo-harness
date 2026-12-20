import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { DispatchError, dispatchPlanComment, missingDispatchCoordinator, nextDispatchUnit, planDispatch, type DispatchDecisionV1, type DispatchPlanV1, type DispatchTerminalV1, type NextDispatchV1 } from '../../../core/board/seats-dispatch/dispatch';
import {
  dispatchExecutionModeLine,
  dispatchInputRelativePath,
  isHarnessOwnedDispatchInput,
  matchModuleAdrPaths,
  renderDispatchInputDocument,
  resolveUnitTier,
  type DispatchAdrSourceV1,
  type DispatchIssueDocumentV1,
} from '../../../core/board/seats-dispatch/dispatch-input';
import { tierOf, type BoardTier } from '../../../core/board/tier';
import { piSeatStartupFailedMessage } from '../../../core/board/seats-dispatch/pi-seat-startup';
import { seatReportCommand } from '../../../core/board/seats-dispatch/seat-launch-brief';
import type { BoardHostPortsV1 } from '../../../core/board/board-contract';
import { disabledAgySeat, effectiveSeatConfig, formatSeatSubstitution, isSeatProviderUnavailable, rankWorkerPoolFallback, seatAccountQuotas, seatSubstitution, selectSeatRoute, shownModel, workerQuotaEligible, type RunningWorkersByAccount, type SeatAccountQuotas, type SeatRouteV1 } from '../../../core/board/seats-dispatch/seat-routing';
import { type SeatSubstitution } from '../../../core/board/board-contract';
import { seatModelBlock, seatPoolRoutes, unavailableDefaultSeatReason, type SeatPoolProbe } from '../../../core/board/seats-dispatch/seat-pool';
import { withSeatLine } from '../../../core/board/seats-dispatch/seat-line';
import { renderBundleLine, type BoardCommentPageV1, type BoardParentReadV1 } from '../../../core/board/source';
import { isRoutingClassSubstitutionEligible, isWorkerSeat, seatConfigField, seatHostId, type SeatConfigV1, type SeatId } from '../../../core/board/seats-settings';
import { isPathInside } from '../../path-containment';
import {
  HERDR_APP_NOT_SENT, HERDR_SPACE_MISSING_CODE, HerdrSpaceMissingError, buildHerdrSeatPlacement, executeHerdrSeatPlacement,
  planHerdrPlacement, recordPendingTabPlacement, resolveRepositorySpace, withPendingTabPlacements,
  type HerdrAppSpace, type HerdrSeatPlacement,
} from '../../terminal/herdr-app';
import { HerdrCoreError } from '../../terminal/herdr-core';
import { runInternalHelper } from '../../runtime/helper-runner';
import { recordBoardDispatch } from './autopilot-store';
import { readQuotaReport } from '../quota';
import { piExitedWithUnknownProvider, waitForPiSeatStartup, type PiSeatStartupOptions } from './pi-seat-startup';
import { type AgyProbe } from '../seats-catalog';
import { readSeatsConfigurationWithProbes } from './seats-configuration';
import type { BoardCollectInput } from '../collect';
import { BoardCollectError, runGhText } from '../collect-gh';
import { readIssueComments, readRepositoryId } from '../github-reads';
import { readParent } from '../collect-parent';
import { ensureWorktreeInputFile } from './worktree-input-file';
import { claudeRepositoryRefusal } from '../claude-repository-trust';

type DispatchedV1 = Extract<DispatchDecisionV1, { action: 'dispatch' }>;
type SkippedV1 = Extract<DispatchDecisionV1, { action: 'skip' }>;

class DispatchSpaceMissingError extends DispatchError {
  readonly code = HERDR_SPACE_MISSING_CODE;
  constructor(message: string) {
    super(message);
    this.name = HERDR_SPACE_MISSING_CODE;
  }
}

function withSpaceGuard<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof HerdrSpaceMissingError) throw new DispatchSpaceMissingError(error.message);
    throw error;
  }
}

/** Pool probes and account quotas that `runDispatch` collected once for the run. */
export interface DispatchLaunchPreflight {
  readonly probes: readonly SeatPoolProbe[];
  readonly agyProbe?: AgyProbe;
  readonly quota: SeatAccountQuotas;
  readonly route?: SeatRouteV1;
}

/** What `seatLaunch` (the `seats argv` command) answers for one seat; the command layer owns it, so the caller passes it in. */
export type DispatchLaunch = (
  seat: SeatId,
  labels: { readonly repositoryId: string; readonly issue: string; readonly parent: string },
  cwd: string,
  preflight: DispatchLaunchPreflight,
) => Promise<{ readonly argv: readonly string[]; readonly tab: string | null; readonly runtime: SeatConfigV1['runtime'] }>;

export interface DispatchInput {
  readonly repo_root: string;
  readonly repository?: string;
  readonly parent: number;
  readonly host: BoardHostPortsV1;
  readonly launch: DispatchLaunch;
  /** Plan only: no worktree, no claim, no seat. */
  readonly dry_run: boolean;
  /** `--issues`: the issues that one seat and one pull request take; null dispatches the plan. */
  readonly bundle: readonly number[] | null;
  readonly earlyStart?: boolean;
  readonly gh_runner?: BoardCollectInput['gh_runner'];
  readonly ports?: Partial<Pick<DispatchPorts, 'startWorktree' | 'comment' | 'resolveSpace' | 'placePane' | 'readIssueDocument' | 'writeDispatchInputFile' | 'now' | 'claudeRepositoryRefusal'>>;
  readonly env?: NodeJS.ProcessEnv;
}

/** The writes of one dispatch. Each is a process boundary, so tests replace them. */
export interface DispatchPorts {
  readonly startWorktree: (issue: number) => { readonly path: string; readonly branch: string };
  /** Posts an issue comment and returns its URL. */
  readonly comment: (issue: number, body: string) => string;
  /** Read one dispatched issue's verified body, labels, and comments for the offline dispatch-input bundle. */
  readonly readIssueDocument?: (issue: number) => DispatchIssueDocumentV1;
  /** Write `.repo-harness/dispatch-input/<leadIssue>.md` safely into the worktree and return its absolute path. */
  readonly writeDispatchInputFile?: (worktreePath: string, leadIssue: number, content: string) => string;
  /** The Herdr.app space of the repository that holds `folder`, with its current tabs (#4067). */
  readonly resolveSpace: (folder: string) => Pick<HerdrAppSpace, 'id' | 'tabs'>;
  /** Place one seat via `herdr-app do tab.new` or `hc run --keep --no-parent --cwd` tab adoption. */
  readonly placePane: (placement: HerdrSeatPlacement) => Record<string, unknown> | void;
  /** Null when Claude Code trusts the primary checkout (written first for a registered repository); else the refusal. */
  readonly claudeRepositoryRefusal: () => string | null;
  readonly launch: (seat: SeatId, labels: { readonly repositoryId: string; readonly issue: string; readonly parent: string }, cwd: string, route?: SeatRouteV1) =>
    Promise<{ readonly argv: readonly string[]; readonly tab: string | null; readonly runtime: SeatConfigV1['runtime'] }>;
  /** Optional wall-clock provider for deterministic `dispatched_at` metadata in dispatch-input files. */
  readonly now?: () => Date;
  /** Optional post-placement Pi startup check overrides. */
  readonly piStartup?: PiSeatStartupOptions;
  /** Optional dispatch telemetry hook invoked as soon as each unit confirms startup. */
  readonly recordDispatch?: () => void;
}

export interface DispatchResultV1 {
  readonly plan: DispatchPlanV1;
  readonly started: readonly { readonly issue: number; readonly seat: SeatId; readonly worktree: string; readonly claim_url: string; readonly substitution?: SeatSubstitution }[];
}

function startWorktree(input: DispatchInput, issue: number): { readonly path: string; readonly branch: string } {
  const run = runInternalHelper({ helper: 'contract-worktree', args: ['start', '--issue', String(issue), '--json'], cwd: input.repo_root, stdio: 'pipe' });
  if (run.exitCode !== 0) throw new BoardCollectError(`rh worktrees start for #${issue} failed: ${(run.stderr ?? '').trim().slice(0, 300)}`);
  const start = JSON.parse(run.stdout ?? '') as { kind?: unknown; worktree_path?: unknown; branch?: unknown; disposition?: unknown };
  if (start.kind !== 'repo-harness-contract-worktree-start' || typeof start.worktree_path !== 'string' || typeof start.branch !== 'string') {
    throw new BoardCollectError(`rh worktrees start for #${issue} answered an unknown document`);
  }
  // Dispatch runs in the primary checkout. A linked worktree would answer with itself.
  if (start.disposition === 'already_linked') throw new BoardCollectError('dispatch must run in the primary checkout, not in a linked worktree');
  return { path: start.worktree_path, branch: start.branch };
}

const issueList = (unit: readonly DispatchedV1[]): string => unit.map(decision => `#${decision.issue}`).join(', ');

/** The claim's `Model:` text (#3250): a shipped id, or else the seat field, which writer attribution reads as no known family. */
const claimModel = (seat: SeatId, model: string | null): string | null => (model === null ? null : shownModel(seatConfigField(seat, 'model'), model));

/** The claim of one issue of a unit. A bundle claim carries the `Issues:` line that the board reads (`issueClaim`). */
function claimBody(decision: DispatchedV1, unit: readonly DispatchedV1[], branch: string, tab: string | null, runtime: SeatConfigV1['runtime'], model: string | null, coordinator: string, substitution?: SeatSubstitution): string {
  const bundle = unit.length > 1;
  return [
    'repo-harness issue claim',
    'Status: active',
    'Role: writer',
    `Agent: ${decision.seat}, session ${tab ?? 'unnamed tab'}`,
    `Runtime: ${runtime}`,
    ...(model === null ? [] : [`Model: ${model}`]),
    `Branch: ${branch}`,
    ...(bundle ? [renderBundleLine(unit.map(entry => entry.issue))] : []),
    bundle ? `Scope: issues ${issueList(unit)} as their bodies state them` : `Scope: issue #${decision.issue} as its body states it`,
    'Not in scope: anything the issue body does not name',
    `Coordinator: ${coordinator}`,
    `Dispatch reading: ${decision.route_line}`,
    ...(substitution === undefined ? [] : [formatSeatSubstitution(substitution)]),
  ].join('\n');
}

/**
 * The worker's authority, verbatim (#2923). A worker whose packet is silent applies its global push rule and waits for a push go.
 * `templates.md` § Dispatch packet quotes this text, and `tests/board-dispatch.test.ts` keeps the two equal.
 */
export const WORKER_AUTHORITY = 'implement, push the PR branch as soon as checks pass, open the PR, run your own fix rounds. No merge, no deletion outside the issue, no credentials.';

/** Write `<worktree>/.repo-harness/dispatch-input/<leadIssue>.md`, verifying ownership, symlink containment, and git ignore cleanliness. */
export function ensureWorktreeDispatchInputFile(worktreePath: string, leadIssue: number, content: string): string {
  if (!Number.isSafeInteger(leadIssue) || leadIssue < 1) {
    throw new BoardCollectError(`invalid issue number for dispatch-input path: #${leadIssue}`);
  }
  return ensureWorktreeInputFile({
    worktreePath,
    subdirectory: 'dispatch-input',
    filename: `${leadIssue}.md`,
    content,
    harnessMarker: existing => isHarnessOwnedDispatchInput(existing, leadIssue),
  });
}

function safeTierOf(labels: readonly string[]): BoardTier | null {
  try {
    return tierOf(labels);
  } catch {
    return null;
  }
}

/** Discover matching `docs/adr/ADR-*.md` paths inside `worktreePath` for the declared `module:` labels without following symlinks. */
export function discoverWorktreeModuleAdrPaths(worktreePath: string, modules: readonly string[]): readonly string[] {
  if (modules.length === 0) return [];
  const rootStat = lstatSync(worktreePath, { throwIfNoEntry: false });
  if (rootStat === undefined || !rootStat.isDirectory()) return [];
  const realRoot = realpathSync.native(worktreePath);
  const docsDir = join(realRoot, 'docs');
  const adrDir = join(docsDir, 'adr');
  for (const candidate of [docsDir, adrDir]) {
    const stat = lstatSync(candidate, { throwIfNoEntry: false });
    if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) return [];
    if (!isPathInside(realRoot, realpathSync.native(candidate))) return [];
  }
  const realAdrDir = realpathSync.native(adrDir);
  const sources: DispatchAdrSourceV1[] = [];
  for (const entry of readdirSync(realAdrDir, { withFileTypes: true })) {
    if (!/^ADR-.*\.md$/u.test(entry.name) || entry.isSymbolicLink() || !entry.isFile()) continue;
    const absPath = join(realAdrDir, entry.name);
    const stat = lstatSync(absPath, { throwIfNoEntry: false });
    if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) continue;
    if (!isPathInside(realAdrDir, realpathSync.native(absPath))) continue;
    sources.push({ path: `docs/adr/${entry.name}`, content: readFileSync(absPath, 'utf8') });
  }
  return matchModuleAdrPaths(sources, modules);
}

function packet(unit: readonly DispatchedV1[], worktree: string, claimUrls: readonly string[], repositoryId: string): string {
  const lead = unit[0]!;
  const inputPath = dispatchInputRelativePath(lead.issue);
  const modeLine = dispatchExecutionModeLine(lead.route_class);
  const report = seatReportCommand('report', repositoryId);
  const authority = `Work as the writer of repo-harness-issue-flow and report to the orchestrator with \`${report}\` when done or blocked. Use \`--role orchestrator\` with no thread argument. Pass the body as one shell-quoted argument as data, never by interpolating untrusted text into the command. If the send fails, keep its error output and the report evidence visible; do not fall back to a pane message. Authority: ${WORKER_AUTHORITY}`;
  if (unit.length === 1) {
    return `Task: issue #${lead.issue} (${lead.title}). Worktree: ${worktree}. Claim: ${claimUrls[0]}. Read ${inputPath} first (online fallback: gh issue view ${lead.issue} --comments). ${authority}\n${modeLine}`;
  }
  // `Closes #a, #b` closes only #a (parseClosingReferences), so the packet asks for one closing line per issue.
  const fallback = unit.map(decision => `gh issue view ${decision.issue} --comments`).join('; ');
  return `Task: one pull request for the bundle ${unit.map(decision => `#${decision.issue} (${decision.title})`).join(', ')}. Worktree: ${worktree}. Claims: ${claimUrls.join(' ')}. `
    + `Read ${inputPath} first (online fallback: ${fallback}). `
    + `The pull request body has one line for each issue: ${unit.map(decision => `Closes #${decision.issue}`).join(' / ')}. ${authority}\n${modeLine}`;
}

function releaseClaims(ports: DispatchPorts, claims: readonly { readonly issue: number; readonly url: string }[]): void {
  for (const claim of claims) ports.comment(claim.issue, `repo-harness issue claim status\nClaim: ${claim.url}\nStatus: released`);
}

/**
 * The seats to start: one for each ready plan unit. The plan skips a unit that is not ready in part; `--issues` names one unit and
 * throws instead, because the caller asked for that unit. A closed member is not work, so its skip does not stop the unit.
 */
function units(plan: DispatchPlanV1): DispatchedV1[][] {
  const dispatched = new Map(plan.decisions.flatMap(decision => (decision.action === 'dispatch' ? [[decision.issue, decision] as const] : [])));
  if (plan.bundle !== null && plan.units.length === 0) {
    const skipped = plan.decisions.filter((decision): decision is SkippedV1 => decision.action === 'skip' && decision.reason !== 'closed');
    const reasons = skipped.length === 0 ? 'every issue is closed' : skipped.map(decision => `#${decision.issue} ${decision.reason}: ${decision.detail}`).join('; ');
    throw new DispatchError(`the bundle ${plan.bundle.map(number => `#${number}`).join(', ')} starts only as a whole; ${reasons}; nothing was started`);
  }
  return plan.units.map(unit => unit.map(number => dispatched.get(number)!));
}

/**
 * Start each ready issue in plan order: worktree, claim comment, seat tab. The seat labels itself before its agent starts
 * (`seats argv`). A launch that failed before the request keeps no claim; one that may have created the tab keeps it and
 * stops, because a retry could start a second worker.
 */
export async function executeDispatch(plan: DispatchPlanV1, context: { readonly repositoryId: string; readonly parent: number; readonly repo_root: string; readonly dry_run: boolean; readonly model: (seat: SeatId) => string | null;
  readonly route?: (decision: DispatchedV1) => SeatRouteV1 | undefined;
  readonly alternatives?: (decision: DispatchedV1, attempted: Extract<SeatRouteV1, { id: SeatId }>, reason: string) => readonly Extract<SeatRouteV1, { id: SeatId }>[];
  readonly parent_comments?: BoardCommentPageV1 | null;
}, ports: DispatchPorts): Promise<DispatchResultV1['started']> {
  const started: Array<DispatchResultV1['started'][number]> = [];
  if (missingDispatchCoordinator(plan)) throw new DispatchError(`#${context.parent} has no active coordinator claim${plan.parent_comments_truncated ? ' in the comments that were read; older parent comments were not read' : ''}; nothing was started`);
  if (context.dry_run) return started;
  const dispatchUnits = units(plan);
  // Resolve the repository space before creating any worktree so a missing space leaves no unowned worktree (#3973, #4067).
  if (dispatchUnits.length > 0) withSpaceGuard(() => ports.resolveSpace(context.repo_root));
  const pendingByTab = new Map<string, Set<string>>();
  for (const unit of dispatchUnits) {
    const lead = unit[0]!;
    const worktree = ports.startWorktree(lead.issue);
    const labels = { repositoryId: context.repositoryId, issue: String(lead.issue), parent: String(context.parent) };
    const planned = context.route?.(lead);
    let route = planned?.id === null ? undefined : planned;
    let alternatives: readonly Extract<SeatRouteV1, { id: SeatId }>[] | undefined;
    const nextRoute = (reason: string) => {
      if (route === undefined) return undefined;
      alternatives ??= context.alternatives?.(lead, route, reason) ?? [];
      const [next, ...remaining] = alternatives;
      alternatives = remaining;
      return next;
    };
    for (;;) {
      let launch: Awaited<ReturnType<DispatchPorts['launch']>>;
      try {
        launch = await ports.launch(lead.seat, labels, worktree.path, route);
      } catch (error) {
        const next = isSeatProviderUnavailable(error) ? nextRoute('seat_provider_unavailable') : undefined;
        if (next === undefined) throw error;
        route = next;
        continue;
      }
      // The launch reads the seats configuration again, so the runtime that will run is checked here, not the planned one.
      if (lead.credentials && launch.runtime === 'pi') throw new DispatchError(`${issueList(unit)} touches credentials and its launch resolved to a Pi seat; nothing was started`);
      const untrusted = launch.runtime === 'claude' ? ports.claudeRepositoryRefusal() : null;
      if (untrusted !== null) throw new DispatchError(`${untrusted} Nothing was started for ${issueList(unit)}.`);
      // Read the space layout before posting claims so a failing `herdr-app ls` or a missing space leaves no orphaned claim.
      const space = withSpaceGuard(() => ports.resolveSpace(worktree.path));
      const tabs = withPendingTabPlacements(space.tabs, pendingByTab);
      const preview = planHerdrPlacement({ tabs, baseTabName: launch.tab });
      const resolvedTab = preview.action === 'tab.new' ? preview.name : (preview.tabName ?? launch.tab);
      const claims: { readonly issue: number; readonly url: string }[] = [];
      const model = claimModel(lead.seat, route === undefined ? context.model(lead.seat) : route.seat.model);
      const substitution = route?.substitution;
      try {
        for (const decision of unit) claims.push({ issue: decision.issue, url: ports.comment(decision.issue,
          claimBody(decision, unit, worktree.branch, resolvedTab, launch.runtime, model, plan.coordinator!, substitution)) });
      } catch (error) {
        // No tab opened yet, so the claims of a bundle that posted only in part hold no seat.
        releaseClaims(ports, claims);
        throw error;
      }
      try {
        const issueDocs: DispatchIssueDocumentV1[] = unit.map(decision => (
          ports.readIssueDocument !== undefined
            ? ports.readIssueDocument(decision.issue)
            : { status: 'unavailable', issue: decision.issue, title: decision.title, reason: 'issue document reader unavailable' }
        ));
        const modules = [...new Set([
          ...unit.flatMap(decision => decision.modules ?? []),
          ...issueDocs.flatMap(doc => (
            doc.status === 'observed'
              ? (doc.labels ?? [])
                  .filter(label => label.startsWith('module:'))
                  .map(label => label.slice('module:'.length).trim())
                  .filter(Boolean)
              : []
          )),
        ])].sort();
        const adrPaths = discoverWorktreeModuleAdrPaths(worktree.path, modules);
        const tier = resolveUnitTier([
          ...unit.map(decision => decision.tier),
          ...issueDocs.map(doc => (doc.status === 'observed' && doc.labels !== undefined ? safeTierOf(doc.labels) : null)),
        ]);
        const dispatchInputDoc = renderDispatchInputDocument({
          parent: context.parent,
          lead_issue: lead.issue,
          bundle_issues: unit.map(decision => decision.issue),
          route_class: lead.route_class,
          tier,
          branch: worktree.branch,
          claim_urls: claims,
          coordinator: plan.coordinator,
          dispatched_at: (ports.now?.() ?? new Date()).toISOString(),
          plan: plan.plan,
          plan_comment_url: plan.plan_comment_url ?? null,
          parent_comments: context.parent_comments ?? null,
          issues: issueDocs,
          adr_paths: adrPaths,
        });
        (ports.writeDispatchInputFile ?? ensureWorktreeDispatchInputFile)(worktree.path, lead.issue, dispatchInputDoc);
      } catch (error) {
        // Offline dispatch-input write failed closed before opening a tab; release posted claims and abort.
        releaseClaims(ports, claims);
        throw error;
      }
      const task = packet(unit, worktree.path, claims.map(claim => claim.url), context.repositoryId);
      let placed: Record<string, unknown> | void;
      try {
        const placement = buildHerdrSeatPlacement({
          space: space.id, folder: worktree.path, baseTabName: launch.tab, tabs,
          ...(launch.runtime === 'agy' ? { argv: [...launch.argv, '-i', task] } : { argv: launch.argv, task }),
        });
        placed = ports.placePane(placement);
        recordPendingTabPlacement(pendingByTab, placement, placed);
      } catch (error) {
        if (error instanceof HerdrCoreError && HERDR_APP_NOT_SENT.has(error.reason)) {
          releaseClaims(ports, claims);
          throw error;
        }
        throw new DispatchError(`launch_unknown for ${issueList(unit)}: ${(error as Error).message}. The claims ${claims.map(claim => claim.url).join(' ')} stay; check hc ls for the tab before a retry`);
      }
      if (launch.runtime === 'pi') {
        const startup = await waitForPiSeatStartup({
          placement: placed,
          expected: { repository: context.repositoryId, seat: lead.seat, issue: String(lead.issue) },
        }, ports.piStartup);
        if (startup.status === 'exited') {
          const next = context.alternatives !== undefined && route !== undefined && piExitedWithUnknownProvider(startup.terminal!, route.seat.model, ports.piStartup)
            ? nextRoute('Pi exited with unknown provider') : undefined;
          if (next !== undefined) {
            releaseClaims(ports, claims);
            route = next;
            continue;
          }
          throw new DispatchError(`launch_failed for ${issueList(unit)}: ${piSeatStartupFailedMessage({
            seat: lead.seat, terminal: startup.terminal!, keep: `The claims ${claims.map(claim => claim.url).join(' ')} stay.`,
          })}`);
        }
      }
      started.push(...unit.map((decision, index) => ({ issue: decision.issue, seat: decision.seat, worktree: worktree.path,
        claim_url: claims[index]!.url, ...(substitution === undefined ? {} : { substitution }) })));
      break;
    }
    try {
      ports.recordDispatch?.();
    } catch {
      // Dispatch telemetry never fails already-started worker seats.
    }
  }
  return started;
}

type DispatchRead = Pick<DispatchInput, 'repo_root' | 'parent' | 'env' | 'gh_runner' | 'host'>;

function dispatchTerminals(input: DispatchRead, repositoryId: string) {
  const terminals = input.host.seatTerminals(repositoryId);
  if (terminals.status === 'unavailable') throw new BoardCollectError(`hc could not list the seat terminals: ${terminals.reason}`);
  return terminals.terminals;
}

async function prepareDispatch(input: DispatchRead & Pick<DispatchInput, 'bundle' | 'earlyStart'>,
  parent: BoardParentReadV1, terminals: readonly DispatchTerminalV1[]) {
  const env = input.env ?? process.env;
  const { configuration, probes } = readSeatsConfigurationWithProbes(env);
  const { seats, overrides, enabled_runtimes, unavailable_defaults } = configuration;
  const quota = seatAccountQuotas((await readQuotaReport(env, seats.routing.exhausted_at_or_above_used, { seatsConfiguration: configuration })).accounts, seats.routing);
  const modelBlock = (id: SeatId, seat: SeatConfigV1) =>
    unavailableDefaultSeatReason(id, unavailable_defaults, overrides)
    ?? disabledAgySeat(seat, enabled_runtimes)
    ?? (isWorkerSeat(id) && seat.runtime === 'agy' && !seat.tools.includes('edit')
      ? `agy: ${id} is configured read-only (missing edit). Enable edit for ${seatConfigField(id, 'tools')} in Settings.`
      : seatModelBlock(id, seat, seats, probes));
  const plannedRoutes = new Map<number, SeatRouteV1>();
  const plannedRunning = new Map<number, RunningWorkersByAccount>();
  const fullThreads = new Map<number, BoardCommentPageV1>();
  const plan = planDispatch({ parent, terminals,
    seats, overrides, quota, earlyStart: input.earlyStart,
    readIssueThread: (repository, number) => {
      const page = readIssueComments(input, repository, number);
      if (repository.toLowerCase() === parent.repository.name_with_owner.toLowerCase()) fullThreads.set(number, page);
      return page;
    },
    route: (kind, credentials, runningWorkers, leadIssue) => {
      const route = selectSeatRoute(kind, seats, quota, credentials ? seat => seat.runtime !== 'pi' : undefined,
        modelBlock, overrides,
        (id, seat, accept) => rankWorkerPoolFallback(
          id,
          seatPoolRoutes(id, seat, configuration, probes, quota).filter(accept),
          quota,
          runningWorkers,
        )[0],
        runningWorkers);
      plannedRoutes.set(leadIssue, route);
      plannedRunning.set(leadIssue, runningWorkers);
      return route;
    },
    ...(input.bundle === null ? {} : { bundle: input.bundle }) });
  return { plan, configuration, probes, quota, plannedRoutes, plannedRunning, fullThreads };
}

export async function readNextDispatch(input: DispatchRead): Promise<NextDispatchV1> {
  const { parent } = readParent(input);
  if (dispatchPlanComment(parent) === null) {
    return { parent: input.parent, unit: null, reason: parent.parent.comments.truncated ? 'plan_unavailable' : 'plan_absent' };
  }
  const terminals = dispatchTerminals(input, String(readRepositoryId(input)));
  const { plan } = await prepareDispatch({ ...input, bundle: null }, parent, terminals);
  return nextDispatchUnit(input.parent, plan);
}

/** Plan the dispatch of one parent and, unless `dry_run`, execute it. */
export async function runDispatch(input: DispatchInput): Promise<DispatchResultV1> {
  const env = input.env ?? process.env;
  const { parent, bodies } = readParent(input);
  const repositoryId = String(readRepositoryId(input));
  const terminals = dispatchTerminals(input, repositoryId);
  const { plan, configuration, probes, quota, plannedRoutes, plannedRunning, fullThreads } = await prepareDispatch(input, parent, terminals);
  const { seats, overrides } = configuration;
  const subIssuesByNumber = new Map(parent.sub_issues.map(issue => [issue.number, issue] as const));
  const defaultReadIssueDocument = (issueNumber: number): DispatchIssueDocumentV1 => {
    const sub = subIssuesByNumber.get(issueNumber);
    const body = bodies.get(issueNumber);
    if (sub === undefined || body === undefined) {
      return {
        status: 'unavailable',
        issue: issueNumber,
        ...(sub === undefined ? {} : { title: sub.title }),
        reason: `issue #${issueNumber} body is unavailable in parent read`,
      };
    }
    const cachedThread = fullThreads.get(issueNumber);
    const comments = cachedThread !== undefined
      ? cachedThread
      : sub.comments.truncated
        ? readIssueComments(input, parent.repository.name_with_owner, issueNumber)
        : sub.comments;
    return {
      status: 'observed',
      issue: issueNumber,
      title: sub.title,
      body,
      labels: sub.labels,
      comments,
    };
  };
  const started = await executeDispatch(plan, { repositoryId, parent: input.parent, repo_root: input.repo_root, dry_run: input.dry_run,
    // The same projection that `seatLaunch` uses for the argv, so the claim names the model that runs.
    model: seat => effectiveSeatConfig(seat, seats, quota, overrides)?.model ?? null,
    route: decision => plannedRoutes.get(decision.issue),
    parent_comments: parent.parent.comments,
    alternatives: (decision, attempted, reason) => {
      const configured = effectiveSeatConfig(attempted.id, seats, quota, overrides)!;
      const eligible = seatPoolRoutes(attempted.id, configured, configuration, probes, quota)
        .filter(seat => (seat.runtime !== attempted.seat.runtime || seat.model !== attempted.seat.model)
          && (!decision.credentials || seat.runtime !== 'pi')
          && isRoutingClassSubstitutionEligible(decision.route_class, seat)
          && workerQuotaEligible(attempted.id, seat, quota));
      return rankWorkerPoolFallback(attempted.id, eligible, quota, plannedRunning.get(decision.issue))
        .map(seat => ({ id: attempted.id, seat, line: attempted.line, substitution: seatSubstitution(attempted.id, configured, seat, reason) }));
    },
  }, {
    startWorktree: input.ports?.startWorktree ?? (issue => startWorktree(input, issue)),
    comment: input.ports?.comment ?? ((issue, body) => runGhText(input, ['issue', 'comment', String(issue), '--body-file', '-'], withSeatLine(body, env))),
    readIssueDocument: input.ports?.readIssueDocument ?? defaultReadIssueDocument,
    ...(input.ports?.writeDispatchInputFile === undefined ? {} : { writeDispatchInputFile: input.ports.writeDispatchInputFile }),
    ...(input.ports?.now === undefined ? {} : { now: input.ports.now }),
    resolveSpace: input.ports?.resolveSpace ?? (folder => resolveRepositorySpace(folder, { env })),
    placePane: input.ports?.placePane ?? (placement => executeHerdrSeatPlacement(placement, { env })),
    claudeRepositoryRefusal: input.ports?.claudeRepositoryRefusal ?? (() => claudeRepositoryRefusal(input.repo_root, env)),
    launch: (seat, labels, cwd, route) => input.launch(seat, labels, cwd, {
      probes,
      ...(configuration.agy_probe === undefined ? {} : { agyProbe: configuration.agy_probe }),
      quota,
      route,
    }),
    piStartup: { env },
    recordDispatch: input.dry_run ? undefined : () => recordBoardDispatch({ repo_root: input.repo_root }),
  });
  return { plan, started };
}
