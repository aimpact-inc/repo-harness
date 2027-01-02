import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { DispatchError, dispatchPlanComment, dispatchSeatAllowed, missingDispatchCoordinator, NO_COORDINATOR_CLAIM, nextDispatchUnit, planDispatch, runningWorkersByAccount, type DispatchDecisionV1, type DispatchPlanV1, type DispatchSeatChoiceV1, type DispatchTerminalV1, type NextDispatchV1 } from '../../../core/board/seats-dispatch/dispatch';
import {
  dispatchExecutionModeLine,
  dispatchInputRelativePath,
  isHarnessOwnedDispatchInput,
  matchModuleAdrPaths,
  observedDispatchContract,
  renderDispatchInputDocument,
  resolveUnitTier,
  type DispatchAdrSourceV1,
  type DispatchIssueDocumentV1,
} from '../../../core/board/seats-dispatch/dispatch-input';
import { tierOf, type BoardTier } from '../../../core/board/tier';
import { piSeatStartupFailedMessage } from '../../../core/board/seats-dispatch/pi-seat-startup';
import { seatReportCommand } from '../../../core/board/seats-dispatch/seat-launch-brief';
import type { SeatLaunchV1 } from '../../../core/board/seats-dispatch/seat-launch';
import type { BoardHostPortsV1 } from '../../../core/board/board-contract';
import { disabledAgySeat, effectiveSeatConfig, isSeatProviderUnavailable, seatAccountQuotas, selectSeatRoute, shownModel, type SeatAccountQuotas, type WorkerRouteV1 } from '../../../core/board/seats-dispatch/seat-routing';
import { seatModelBlock, type SeatPoolProbe } from '../../../core/board/seats-dispatch/seat-pool';
import { withSeatLine } from '../../../core/board/seats-dispatch/seat-line';
import { renderBundleLine, type BoardCommentPageV1, type BoardParentReadV1 } from '../../../core/board/source';
import { seatConfigField, type RoutingClass, type SeatConfigV1, type SeatId, type WorkerSeatId } from '../../../core/board/seats-settings';
import { gitSpawnSync, withoutRepositorySelectingGitEnv } from '../../git/runner';
import { isPathInside } from '../../path-containment';
import {
  HERDR_APP_NOT_SENT, HERDR_SPACE_MISSING_CODE, HerdrSpaceMissingError, buildHerdrSeatPlacement, executeHerdrSeatPlacement,
  planHerdrPlacement, recordPendingTabPlacement, resolveRepositorySpace, runSeatWithoutApp, withPendingTabPlacements,
  type HerdrAppSpace, type HerdrSeatPlacement,
} from '../../terminal/herdr-app';
import { HerdrCoreError } from '../../terminal/herdr-core';
import { HERDR_APP_LABEL, RH_LABEL } from '../../terminal/herdr-labels';
import { runInternalHelper } from '../../runtime/helper-runner';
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
  readonly routeClass: RoutingClass;
}

type DispatchLaunchResult = Pick<SeatLaunchV1, 'argv' | 'runtime' | 'harness'> & { readonly tab: string | null };

/** What `seatLaunch` (the `seats argv` command) answers for one seat; the command layer owns it, so the caller passes it in. */
export type DispatchLaunch = (
  seat: SeatId,
  labels: { readonly repositoryId: string; readonly issue: string; readonly parent: string },
  cwd: string,
  preflight: DispatchLaunchPreflight,
) => Promise<DispatchLaunchResult>;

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
  readonly choice?: DispatchSeatChoiceV1;
  readonly earlyStart?: boolean;
  /** `--as-machine`: the machine of the project PM asked for this start and knows this machine by this name. Its Herdr.app shows the seat in `space`. */
  readonly machine?: { readonly name: string; readonly space: string | null; readonly repository: string } | null;
  /** Recheck the target registry/checkout at the actual remote write boundaries. */
  readonly authorizeRemoteWrite?: () => void;
  /** A remote caller may report a definite no-start only before it enters executeDispatch. */
  readonly onExecute?: () => void;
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
  readonly launch: (seat: SeatId, labels: { readonly repositoryId: string; readonly issue: string; readonly parent: string }, cwd: string, routeClass: RoutingClass) =>
    Promise<DispatchLaunchResult>;
  /** Optional wall-clock provider for deterministic `dispatched_at` metadata in dispatch-input files. */
  readonly now?: () => Date;
  /** Optional post-placement Pi startup check overrides. */
  readonly piStartup?: PiSeatStartupOptions;
}

export interface DispatchResultV1 {
  readonly plan: DispatchPlanV1;
  readonly started: readonly { readonly issue: number; readonly seat: SeatId; readonly route_line: string; readonly worktree: string; readonly claim_url: string }[];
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

/** The seat that starts now: the planned one, or the next entry of its list after a provider refused. */
type StartRoute = Extract<WorkerRouteV1, { id: WorkerSeatId }>;

/** The claim of one issue of a unit. A bundle claim carries the `Issues:` line that the board reads (`issueClaim`). */
function claimBody(decision: DispatchedV1, route: StartRoute, unit: readonly DispatchedV1[], branch: string, tab: string | null, launch: DispatchLaunchResult, model: string | null, coordinator: string, machine: string | null): string {
  const bundle = unit.length > 1;
  return [
    'repo-harness issue claim',
    'Status: active',
    'Role: writer',
    `Agent: ${route.id}, session ${tab ?? 'unnamed tab'}`,
    `Runtime: ${launch.runtime}`,
    ...(model === null ? [] : [`Model: ${model}`]),
    ...(launch.harness === undefined ? [] : [`Harness: ${launch.harness}`]),
    ...(machine === null ? [] : [`Machine: ${machine}`]),
    `Branch: ${branch}`,
    ...(bundle ? [renderBundleLine(unit.map(entry => entry.issue))] : []),
    bundle ? `Scope: issues ${issueList(unit)} and their current PM instructions and scope changes, when present` : `Scope: issue #${decision.issue} and its current PM instruction and scope changes, when present`,
    'Not in scope: changes outside the declared goal and limits.',
    `Coordinator: ${coordinator}`,
    `Dispatch reading: ${route.line}`,
    ...(decision.choice === undefined ? [] : [`Seat choice: ${decision.seat}; the selection returned ${decision.choice.selected ?? 'no seat'}; reason: ${decision.choice.reason}`]),
  ].join('\n');
}

/**
 * The worker's authority, verbatim (#2923). A worker whose packet is silent applies its global push rule and waits for a push go.
 * The emitted packet carries this authority; tests verify the actual worker launch.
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

/** How the worker reports. The mailbox is on the machine of the project PM, so a worker on another machine writes on its issue. */
function reportRule(issue: number, repositoryId: string, remoteRepository: string | null, claimUrls: readonly string[]): string {
  if (remoteRepository !== null) {
    return `report to the project PM when done or blocked with a comment: \`gh issue comment ${issue} --repo ${remoteRepository} --body '<message>'\`, with the first line \`repo-harness worker report\` and \`Claim: ${claimUrls[0]}\`. Include the actual completion or blocker evidence; this is a GitHub report, not an acceptance receipt. The project PM is on another machine than yours, so this replaces the \`rh mail send-pm\` command of your brief, which cannot reach it. Pass the body as one shell-quoted argument as data, never by interpolating untrusted text into the command.`;
  }
  return `report to the project PM with \`${seatReportCommand('report', repositoryId)}\` when done or blocked. Choose one message ID before sending and retain it for reconciliation. Pass the body as one shell-quoted argument as data, never by interpolating untrusted text into the command. If the send fails, keep its error output and the report evidence visible; do not fall back to a pane message.`;
}

function packet(unit: readonly DispatchedV1[], worktree: string, claimUrls: readonly string[], repositoryId: string, remoteRepository: string | null): string {
  const lead = unit[0]!;
  const inputPath = dispatchInputRelativePath(lead.issue);
  const modeLine = dispatchExecutionModeLine(lead.route_class);
  const repoFlag = remoteRepository === null ? '' : ` --repo ${remoteRepository}`;
  const authority = `Work as the writer assigned by the project PM. Read the applicable Feature Tree behavior and ADRs when present. Verify changed behavior and ${reportRule(lead.issue, repositoryId, remoteRepository, claimUrls)} Authority: ${WORKER_AUTHORITY}`;
  if (unit.length === 1) {
    return `Task: issue #${lead.issue} (${lead.title}). Worktree: ${worktree}. Claim: ${claimUrls[0]}. Read ${inputPath} first (online fallback: gh issue view ${lead.issue}${repoFlag} --comments). ${authority}\n${modeLine}`;
  }
  // `Closes #a, #b` closes only #a (parseClosingReferences), so the packet asks for one closing line per issue.
  const fallback = unit.map(decision => `gh issue view ${decision.issue}${repoFlag} --comments`).join('; ');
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
export async function executeDispatch(plan: DispatchPlanV1, context: { readonly repositoryId: string; readonly parent: number; readonly repo_root: string; readonly dry_run: boolean; readonly model: (seat: WorkerSeatId) => string | null;
  /** The next entry of the list of the decision, without the seats whose provider refused the start. `startedSeats` has one entry for each unit that this run started. */
  readonly next?: (decision: DispatchedV1, refused: ReadonlyMap<SeatId, string>, startedSeats: readonly WorkerSeatId[]) => WorkerRouteV1;
  readonly parent_comments?: BoardCommentPageV1 | null;
  /** The name of this machine on the machine of the project PM, when that one asked for the start; null on the PM's own machine. */
  readonly machine?: { readonly name: string; readonly repository: string } | null;
}, ports: DispatchPorts): Promise<DispatchResultV1['started']> {
  const started: Array<DispatchResultV1['started'][number]> = [];
  if (missingDispatchCoordinator(plan)) throw new DispatchError(`#${context.parent} ${NO_COORDINATOR_CLAIM}${plan.parent_comments_truncated ? ' in the comments that were read; older parent comments were not read' : ''}; nothing was started`);
  if (context.dry_run) return started;
  const dispatchUnits = units(plan);
  // Resolve the repository space before creating any worktree so a missing space leaves no unowned worktree (#3973, #4067).
  if (dispatchUnits.length > 0) withSpaceGuard(() => ports.resolveSpace(context.repo_root));
  const pendingByTab = new Map<string, Set<string>>();
  const startedSeats: WorkerSeatId[] = [];
  for (const unit of dispatchUnits) {
    const lead = unit[0]!;
    const worktree = ports.startWorktree(lead.issue);
    const labels = { repositoryId: context.repositoryId, issue: String(lead.issue), parent: String(context.parent) };
    let route: StartRoute = { id: lead.seat, line: lead.route_line };
    const refused = new Map<SeatId, string>();
    // A seat that the caller named has no replacement: the refusal goes back to the caller.
    const nextRoute = (reason: string): StartRoute | undefined => {
      if (lead.choice !== undefined || context.next === undefined) return undefined;
      const next = context.next(lead, refused.set(route.id, reason), startedSeats);
      return next.id === null ? undefined : next;
    };
    for (;;) {
      let launch: Awaited<ReturnType<DispatchPorts['launch']>>;
      try {
        launch = await ports.launch(route.id, labels, worktree.path, lead.route_class);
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
      const configuredModel = context.model(route.id);
      const model = claimModel(route.id, configuredModel);
      try {
        for (const decision of unit) claims.push({ issue: decision.issue, url: ports.comment(decision.issue,
          claimBody(decision, route, unit, worktree.branch, resolvedTab, launch, model, plan.coordinator!, context.machine?.name ?? null)) });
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
        const modules = [...new Set(unit.flatMap(decision => {
          const contract = observedDispatchContract(decision.issue, issueDocs, context.parent_comments);
          if (contract?.instruction || contract?.modules != null || contract?.work_intent != null) return contract.modules ?? [];
          // Only a complete observed thread without a PM brief is the manual
          // CLI route. Unknown/truncated context is not a second module source.
          const doc = issueDocs.find(entry => entry.issue === decision.issue);
          if (doc?.status !== 'observed' || doc.comments == null || doc.comments.truncated) return [];
          return [
            ...decision.modules ?? [],
            ...(doc.labels ?? []).filter(label => label.startsWith('module:')).map(label => label.slice('module:'.length).trim()).filter(Boolean),
          ];
        }))].sort();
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
      const task = packet(unit, worktree.path, claims.map(claim => claim.url), context.repositoryId, context.machine?.repository ?? null);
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
          expected: { repository: context.repositoryId, seat: route.id, issue: String(lead.issue) },
        }, ports.piStartup);
        if (startup.status === 'exited') {
          const next = piExitedWithUnknownProvider(startup.terminal!, configuredModel, ports.piStartup)
            ? nextRoute('Pi exited with unknown provider') : undefined;
          if (next !== undefined) {
            releaseClaims(ports, claims);
            route = next;
            continue;
          }
          throw new DispatchError(`launch_failed for ${issueList(unit)}: ${piSeatStartupFailedMessage({
            seat: route.id, terminal: startup.terminal!, keep: `The claims ${claims.map(claim => claim.url).join(' ')} stay.`,
          })}`);
        }
      }
      started.push(...unit.map((decision, index) => ({ issue: decision.issue, seat: route.id, route_line: route.line, worktree: worktree.path,
        claim_url: claims[index]!.url })));
      startedSeats.push(route.id);
      break;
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

async function prepareDispatch(input: DispatchRead & Pick<DispatchInput, 'bundle' | 'choice' | 'earlyStart'>,
  parent: BoardParentReadV1, terminals: readonly DispatchTerminalV1[]) {
  const env = input.env ?? process.env;
  const { configuration, probes } = readSeatsConfigurationWithProbes(env);
  const { seats, enabled_runtimes } = configuration;
  const quota = seatAccountQuotas((await readQuotaReport(env, seats.routing.exhausted_at_or_above_used, { seatsConfiguration: configuration })).accounts, seats.routing);
  const modelBlock = (id: SeatId, seat: SeatConfigV1) =>
    disabledAgySeat(seat, enabled_runtimes)
    ?? (seat.runtime === 'agy' && !seat.tools.includes('edit')
      ? `agy: ${id} is configured read-only (missing edit). Enable edit for ${seatConfigField(id, 'tools')} in Settings.`
      : seatModelBlock(id, seat, seats, probes));
  const fullThreads = new Map<number, BoardCommentPageV1>();
  const plan = planDispatch({ parent, terminals,
    seats, quota, modelBlock, choice: input.choice, earlyStart: input.earlyStart,
    readIssueThread: (repository, number) => {
      const page = readIssueComments(input, repository, number);
      if (repository.toLowerCase() === parent.repository.name_with_owner.toLowerCase()) fullThreads.set(number, page);
      return page;
    },
    ...(input.bundle === null ? {} : { bundle: input.bundle }) });
  const next = (decision: DispatchedV1, refused: ReadonlyMap<SeatId, string>, startedSeats: readonly WorkerSeatId[]): WorkerRouteV1 => selectSeatRoute(decision.route_class, seats, quota, {
    allow: dispatchSeatAllowed(decision.credentials), modelBlock: (id, seat) => refused.get(id) ?? modelBlock(id, seat),
    runningWorkers: runningWorkersByAccount(terminals, startedSeats, seats, quota),
  });
  return { plan, configuration, probes, quota, next, fullThreads };
}

export async function readNextDispatch(input: DispatchRead): Promise<NextDispatchV1> {
  const { parent } = await readParent(input);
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
  const machine = input.machine ?? null;
  if (machine !== null && !input.dry_run && input.authorizeRemoteWrite === undefined) throw new DispatchError('Remote dispatch has no write authorization; nothing was started.');
  const { parent, bodies } = await readParent(input);
  if (machine !== null && parent.repository.name_with_owner.toLowerCase() !== machine.repository) {
    throw new DispatchError('The remote GitHub board does not match the requested repository; nothing was started.');
  }
  const repositoryId = String(readRepositoryId(input));
  const terminals = dispatchTerminals(input, repositoryId);
  // Nobody works in this checkout, so its base can be old; `worktrees start` takes the base as it is here.
  if (machine !== null && !input.dry_run) {
    input.authorizeRemoteWrite?.();
    if (gitSpawnSync(['fetch', '--quiet', 'origin'], { cwd: input.repo_root, encoding: 'utf8', env: withoutRepositorySelectingGitEnv(env) }).status !== 0) {
      throw new BoardCollectError('Remote git fetch failed; nothing was started.');
    }
  }
  const { plan, configuration, probes, quota, next, fullThreads } = await prepareDispatch(input, parent, terminals);
  const { seats } = configuration;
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
  if (!input.dry_run) {
    input.authorizeRemoteWrite?.();
    input.onExecute?.();
  }
  const started = await executeDispatch(plan, { repositoryId, parent: input.parent, repo_root: input.repo_root, dry_run: input.dry_run,
    // The same projection that `seatLaunch` uses for the argv, so the claim names the model that runs.
    model: seat => effectiveSeatConfig(seat, seats, quota)?.model ?? null,
    next,
    parent_comments: parent.parent.comments,
    machine,
  }, {
    startWorktree: input.ports?.startWorktree ?? (issue => startWorktree(input, issue)),
    comment: input.ports?.comment ?? ((issue, body) => runGhText(input, ['issue', 'comment', String(issue), '--body-file', '-'], withSeatLine(body, env))),
    readIssueDocument: input.ports?.readIssueDocument ?? defaultReadIssueDocument,
    ...(input.ports?.writeDispatchInputFile === undefined ? {} : { writeDispatchInputFile: input.ports.writeDispatchInputFile }),
    ...(input.ports?.now === undefined ? {} : { now: input.ports.now }),
    // Herdr.app runs where the person is. Here the seat gets a terminal of the core, which Herdr.app reads over the machine connection.
    resolveSpace: input.ports?.resolveSpace ?? (machine === null ? folder => resolveRepositorySpace(folder, { env }) : () => ({ id: machine.name, tabs: [] })),
    placePane: input.ports?.placePane ?? (machine === null
      ? placement => executeHerdrSeatPlacement(placement, { env })
      : placement => runSeatWithoutApp(placement, { [RH_LABEL.repository]: repositoryId, ...(machine.space === null ? {} : { [HERDR_APP_LABEL.space]: machine.space }) }, { env })),
    claudeRepositoryRefusal: input.ports?.claudeRepositoryRefusal ?? (() => claudeRepositoryRefusal(input.repo_root, env)),
    launch: (seat, labels, cwd, routeClass) => input.launch(seat, labels, cwd, {
      probes,
      ...(configuration.agy_probe === undefined ? {} : { agyProbe: configuration.agy_probe }),
      quota,
      routeClass,
    }),
    piStartup: { env },
  });
  return { plan, started };
}
