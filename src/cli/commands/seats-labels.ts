import { Command } from 'commander';
import { delimiter, dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { SeatPaneNameError, isPaneQualifier } from '../../core/board/seats-dispatch/seat-pane-name';
import { LAUNCH_ROLE_SEAT_IDS, isCouncilSeat, isLaunchSeatId, isReviewSeat, isWorkerSeat, type LaunchSeatId } from '../../core/board/seats-settings';
import { ORCHESTRATOR_THREAD_ID, type MailboxSeatRole } from '../../core/board/mailbox';
import type { CosignReviewV1 } from '../../core/review/cosign-mode';
import { shellQuote } from '../../core/shell-quote';
import { SEAT_ENV, SEAT_MAILBOX_KEY_ENV, SEAT_REPOSITORY_ENV } from '../../core/board/seats-dispatch/seat-reset';
import { githubRemoteRepository } from '../../core/board/source';
import { SECRET_DENYLIST_ENV_KEYS } from '../../core/evidence/redaction';
import { resolveGitCommonDirectory } from '../../effects/git/common-directory';
import { gitExecFileSync } from '../../effects/git/runner';
import { AGY_REVIEW_BINDING_ENV, AGY_REVIEW_LAUNCH_ENV, isAgyReviewLaunchId, type AgyReviewBinding } from '../../effects/board/agy-review-session';
import { canonicalRepoPath, readRepoHarnessRegistryStrictSnapshot, repoCheckoutProbeEnv } from '../../effects/repo-registry';
import { mailboxClientRequestAsync } from '../../effects/board/mailbox-client';
import { SEAT_BINDING_ENV, SUPERVISOR_BUN_FLAGS, SupervisorStartError, readSupervisorKey } from '../../effects/board/supervisor-start';
import { hcLabel } from '../../effects/terminal/herdr-core';
import { RH_LABEL, cosignMailboxThread, type HcLabels } from '../../effects/terminal/herdr-labels';

/** Set only by the launch wrapper, on the label child alone: the cosign request id has no `seats` flag. */
const COSIGN_REQUEST_ENV = 'REPO_HARNESS_COSIGN_REQUEST';
const CLI_ENTRY = fileURLToPath(new URL('../index.ts', import.meta.url));
const LABEL_HELPER_SECRETS = [...SECRET_DENYLIST_ENV_KEYS, 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN',
  'ANTHROPIC_AUTH_TOKEN', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'SSH_AGENT_PID'];

/** The pinned runtime and CLI entry that the launch wrapper and the mailbox MCP server of a seat run. */
export function seatCliArgv(): readonly string[] {
  return [process.execPath, CLI_ENTRY];
}

export class SeatsCommandError extends Error {
  constructor(readonly code: 'seat_unknown' | 'seat_not_configured' | 'seat_quota_exhausted' | 'seat_quota_reserved' | 'seat_provider_unavailable' | 'owner_exception_invalid' | 'config_invalid' | 'label_value_invalid' | 'repository_id_required' | 'terminal_unknown' | 'seat_identity_missing' | 'seat_session_unknown' | 'seat_context_unknown' | 'pi_extension_missing' | 'seat_space_missing' | 'seat_tab_failed' | 'seat_tab_unknown' | 'seat_startup_failed'
    | 'seat_runtime_missing' | 'seat_runtime_unsupported' | 'seat_runtime_signed_out' | 'seat_runtime_unknown' | 'seat_model_unavailable'
    | 'seat_checkout_not_opted_in' | 'antigravity_guard_unready' | 'seat_handoff_request_unavailable' | 'seat_handoff_write_failed'
    | 'seat_mailbox_unavailable' | 'seat_mailbox_binding_failed', message: string) {
    super(message);
  }
}

/** The dispatch values of the seat labels. Each is a positive decimal integer. */
export interface SeatLabelInput {
  readonly repositoryId?: string;
  readonly issue?: string;
  readonly pr?: string;
  readonly parent?: string;
  /** Pane name inputs only (#1544): the release item digits and the slice word. */
  readonly release?: string;
  readonly qualifier?: string;
  /** An owner decision URL on this repository (#2769): it lifts the quota reservation for this one launch. */
  readonly ownerException?: string;
  /** Internal input from the native board review launch. */
  readonly agyReview?: AgyReviewBinding;
  /** Internal input of a standalone cosign launch: a lowercase UUID that gives the seat its own mailbox thread. */
  readonly cosignRequestId?: string;
  /** Internal input of the one board review row that also cosigns. It keeps its ordinary review labels and thread. */
  readonly combinedCosign?: true;
  /** Internal input of the label step of a review seat: the pid that the launch shell keeps for the agent. */
  readonly agentPid?: string;
}

const POSITIVE = /^[1-9][0-9]*$/u;

export function consultIssueNumber(value: string, flag: '--issue' | '--parent'): number {
  const number = Number(value);
  if (!POSITIVE.test(value) || !Number.isSafeInteger(number)) {
    throw new SeatsCommandError('label_value_invalid', `${flag} must be a positive decimal integer.`);
  }
  return number;
}

/** The seat labels that the board reads (#1505), or none without `--repository-id`. The GitHub numeric repository id identifies the repository. */
const OWNER_DECISION_URL = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/(?:issues|pull)\/[1-9][0-9]*(?:#(?:issuecomment-|pullrequestreview-|discussion_r)[1-9][0-9]*)?$/u;

/** The `owner/name` of an owner decision URL, or the refusal. The URL shape keeps the label value free of shell and label syntax. */
function ownerDecisionRepository(url: string): string {
  const match = OWNER_DECISION_URL.exec(url);
  if (match === null) {
    throw new SeatsCommandError('owner_exception_invalid', '--owner-exception must be a https://github.com/<owner>/<repo>/issues/<n> or /pull/<n> URL, optionally with a comment or review anchor.');
  }
  return match[1]!.toLowerCase();
}

/** The owner exception must name an issue or PR of the origin repository of `cwd`. */
export function checkOwnerException(url: string, cwd: string, env: NodeJS.ProcessEnv): void {
  const repository = ownerDecisionRepository(url);
  let origin: string | null;
  try {
    origin = githubRemoteRepository(gitExecFileSync(['remote', 'get-url', 'origin'], { cwd, env: repoCheckoutProbeEnv(env), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  } catch {
    origin = null;
  }
  if (origin !== repository) {
    throw new SeatsCommandError('owner_exception_invalid', `--owner-exception names ${repository}, but the origin of ${cwd} is ${origin ?? 'no GitHub repository'}.`);
  }
}

/** The cosign request id of a complete standalone cosign launch, or undefined for every other launch. */
function checkedCosignRequestId(seat: LaunchSeatId, input: SeatLabelInput): string | undefined {
  const { cosignRequestId, repositoryId, pr, parent, combinedCosign } = input;
  if (cosignRequestId === undefined) return undefined;
  const refuse = (reason: string) => new SeatsCommandError('label_value_invalid', `A standalone cosign ${reason}.`);
  if (!isReviewSeat(seat)) throw refuse('needs a gatekeeper, gatekeeper-light or reviewer seat');
  if (!isAgyReviewLaunchId(cosignRequestId)) throw refuse('request id must be a lowercase UUID');
  if (repositoryId === undefined || !POSITIVE.test(repositoryId) || pr === undefined || !POSITIVE.test(pr)) throw refuse('needs a repository id and a PR');
  if (parent !== undefined || combinedCosign !== undefined) throw refuse('takes no parent; a review that also cosigns keeps its review labels');
  return cosignRequestId;
}

/** What this launch asks the seat to cosign, or undefined for an ordinary launch. The seat brief states the reply from it. */
export function seatCosignMode(seat: LaunchSeatId, input: SeatLabelInput): CosignReviewV1['mode'] | undefined {
  if (checkedCosignRequestId(seat, input) !== undefined) return 'standalone';
  return input.combinedCosign ? 'combined' : undefined;
}

export function seatLabels(seat: LaunchSeatId, input: SeatLabelInput): HcLabels | undefined {
  const cosign = checkedCosignRequestId(seat, input);
  const { repositoryId, release, qualifier, ownerException, agentPid, agyReview: _agyReview, cosignRequestId: _cosign, combinedCosign: _combined, ...dispatch } = input;
  if (ownerException !== undefined) {
    ownerDecisionRepository(ownerException);
    if (repositoryId === undefined) throw new SeatsCommandError('repository_id_required', '--owner-exception needs --repository-id, so the seat label records it.');
  }
  for (const [name, value] of Object.entries({ 'repository-id': repositoryId, 'agent-pid': agentPid, ...dispatch })) {
    if (value !== undefined && !POSITIVE.test(value)) throw new SeatsCommandError('label_value_invalid', `--${name} must be a positive decimal integer.`);
  }
  if (qualifier !== undefined && !isPaneQualifier(qualifier)) {
    throw new SeatPaneNameError(`Pane name: qualifier ${JSON.stringify(qualifier)} must match /^[a-z][a-z0-9]*$/u.`);
  }
  if (isReviewSeat(seat) && (input.pr === undefined || input.issue !== undefined || release !== undefined)) {
    throw new SeatPaneNameError(`The ${seat} seat needs --pr and takes no --issue or --release.`);
  }
  if (isCouncilSeat(seat) && (input.issue === undefined || input.pr !== undefined || release !== undefined)) {
    throw new SeatPaneNameError('The council seat needs --issue and takes no --pr or --release.');
  }
  if (repositoryId === undefined) {
    if (isReviewSeat(seat) && input.parent === undefined && qualifier === undefined) return undefined;
    if ([...Object.values(dispatch), release, qualifier].some(value => value !== undefined)) {
      throw new SeatsCommandError('repository_id_required', '--issue, --pr, --parent, --release and --qualifier need --repository-id.');
    }
    return undefined;
  }
  const isBoardBound = dispatch.issue !== undefined || dispatch.pr !== undefined || dispatch.parent !== undefined;
  return {
    [RH_LABEL.seat]: seat,
    [RH_LABEL.repository]: repositoryId,
    ...(dispatch.issue === undefined ? {} : { [RH_LABEL.issue]: dispatch.issue }),
    ...(dispatch.pr === undefined ? {} : { [RH_LABEL.pr]: dispatch.pr }),
    ...(dispatch.parent === undefined ? {} : { [RH_LABEL.parent]: dispatch.parent }),
    ...(cosign === undefined ? {} : { [RH_LABEL.cosign]: cosign }),
    ...(agentPid === undefined ? {} : { [RH_LABEL.agentPid]: agentPid }),
    ...(isBoardBound ? { [RH_LABEL.notify]: 'on' } : {}),
    ...(ownerException === undefined ? {} : { [RH_LABEL.ownerException]: ownerException }),
  };
}

/** The gatekeeper-fallback seat is no launch target: `seats argv gatekeeper` launches it when it is the effective gatekeeper. */
export function seatId(seat: string): LaunchSeatId {
  if (!isLaunchSeatId(seat)) {
    throw new SeatsCommandError('seat_unknown', `Unknown seat ${seat}. Use one of: ${LAUNCH_ROLE_SEAT_IDS.join(', ')}, or a worker-<model>-<effort> seat.`);
  }
  return seat;
}

const SOCKET_MISSING_REFUSAL = JSON.stringify({ ok: false, error: 'seat_mailbox_unavailable',
  message: 'The seat did not start: the mailbox service was not running when this argv was printed, so its sandbox mounts no mailbox socket. Start rh board supervisor and print the argv again, or use rh seats launch.' });

/**
 * Label the terminal before starting the agent. Keep the login shell's PATH order and append caller bun, rh,
 * and hc directories in caller PATH order before the launcher's Bun directory fallback for smaller-PATH panes.
 * `mailboxSocketMissing`: the printed sandbox argv mounts no mailbox socket, so a later run could bind a seat that cannot report.
 */
export function selfLabelingArgv(seat: LaunchSeatId, input: SeatLabelInput, agent: readonly string[], env: NodeJS.ProcessEnv, mailboxSocketMissing = false): string[] {
  if (input.qualifier !== undefined && !isPaneQualifier(input.qualifier)) {
    throw new SeatPaneNameError(`Pane name: qualifier ${JSON.stringify(input.qualifier)} must match /^[a-z][a-z0-9]*$/u.`);
  }
  const cosign = checkedCosignRequestId(seat, input);
  const flags = ([['--repository-id', input.repositoryId], ['--issue', input.issue], ['--pr', input.pr], ['--parent', input.parent],
    ['--qualifier', input.qualifier === undefined ? undefined : shellQuote(input.qualifier)]] as const)
    .flatMap(([flag, value]) => value === undefined ? [] : [flag, value]);
  // The shell expands `$$` to its own pid, also inside the command substitution that runs the label.
  if (isReviewSeat(seat)) flags.push('--agent-pid', '"$$"');
  const pathOrder = new Map<string, number>();
  for (const [index, entry] of (env.PATH ?? '').split(delimiter).entries()) {
    const normalized = resolve(entry);
    if (!pathOrder.has(normalized)) pathOrder.set(normalized, index);
  }
  const toolDirs = [...new Set(['bun', 'rh', 'hc'].flatMap(tool => {
    const path = Bun.which(tool, { PATH: env.PATH ?? '' });
    return path === null ? [] : [dirname(path)];
  }))].sort((left, right) =>
    (pathOrder.get(resolve(left)) ?? Number.MAX_SAFE_INTEGER) - (pathOrder.get(resolve(right)) ?? Number.MAX_SAFE_INTEGER),
  );
  const pathSetup = 'export PATH="${PATH:+$PATH:}${2:+$2:}${0%/*}"';
  // Only the label subprocess drops host authentication. The final agent keeps its login environment.
  // An inherited cosign id never reaches the label child of another launch.
  const cosignEnv = cosign === undefined ? `-u ${COSIGN_REQUEST_ENV}` : `${COSIGN_REQUEST_ENV}=${shellQuote(cosign)}`;
  const helper = `/usr/bin/env ${LABEL_HELPER_SECRETS.map(name => `-u ${name}`).join(' ')} ${cosignEnv} "$0" ${SUPERVISOR_BUN_FLAGS.map(shellQuote).join(' ')} "$1"`;
  const label = (extra: string) => `${helper} seats label ${[seat, ...flags, ...(extra === '' ? [] : [extra]), '--mailbox-binding'].join(' ')}`;
  const args = [...seatCliArgv(), toolDirs.join(delimiter)];
  // A fresh terminal can inherit the previous orchestrator's identity. Check the terminal's
  // environment at execution time, before dropping an inherited key or entering the new sandbox.
  const bindingMarkers = SEAT_BINDING_ENV.map(name => `\${${name}+x}`).join('');
  const address = launchMailboxAddress(seat, input);
  const resetIdentity = address === null ? '' :
    `if [ -z "${bindingMarkers}" ] && [ "$${SEAT_ENV}" = orchestrator ] && [ "$${SEAT_REPOSITORY_ENV}" = ${shellQuote(address.repository_id)} ]; `
    + `then unset ${SEAT_ENV} ${SEAT_REPOSITORY_ENV}; fi; `;
  const prepareLabel = `${pathSetup}; ${resetIdentity}unset ${SEAT_MAILBOX_KEY_ENV} _RH_KEY`;
  const exportKey = `if [ -n "$_RH_KEY" ]; then export ${SEAT_MAILBOX_KEY_ENV}="$_RH_KEY"; fi`;
  if (input.agyReview !== undefined) {
    const { label: binding, startup } = input.agyReview;
    const bind = `if ! _RH_KEY=$(${AGY_REVIEW_BINDING_ENV}="$3" ${label('')}); then /bin/mkdir "$4/failed"; exit 1; fi`;
    return ['/bin/sh', '-c', `${prepareLabel}; ${bind}; /bin/mkdir "$4/bound" || exit $?; ${exportKey}; shift 4 && exec "$@"`, ...args, binding, startup, ...agent];
  }
  // The owner exception URL is positional, so only checked seat and dispatch values enter the script.
  const refuse = mailboxSocketMissing ? `printf '%s\\n' ${shellQuote(SOCKET_MISSING_REFUSAL)} >&2; exit 1; ` : '';
  const command = input.ownerException === undefined
    ? `${refuse}${prepareLabel}; _RH_KEY=$(${label('')}) || exit $?; ${exportKey}; shift 2 && exec "$@"`
    : `${refuse}${prepareLabel}; _RH_KEY=$(${label('--owner-exception "$3"')}) || exit $?; ${exportKey}; shift 3 && exec "$@"`;
  return ['/bin/sh', '-c', command, ...args, ...(input.ownerException === undefined ? [] : [input.ownerException]), ...agent];
}

function launchMailboxRole(seat: LaunchSeatId): MailboxSeatRole | null {
  if (isWorkerSeat(seat)) return 'worker';
  if (seat === 'orchestrator') return 'orchestrator';
  if (isReviewSeat(seat)) return 'gatekeeper';
  return null;
}

function launchMailboxThread(seat: LaunchSeatId, input: SeatLabelInput): string | null {
  if (isReviewSeat(seat)) {
    if (input.pr === undefined) return null;
    const cosign = checkedCosignRequestId(seat, input);
    return cosign === undefined ? `pr:${input.pr}:${seat}` : cosignMailboxThread(input.pr, seat, cosign);
  }
  if (seat === 'orchestrator') return ORCHESTRATOR_THREAD_ID;
  if (input.issue !== undefined) return input.qualifier === undefined ? `issue:${input.issue}` : `issue:${input.issue}:${input.qualifier}`;
  if (input.pr !== undefined) return `pr:${input.pr}`;
  return null;
}

/** The mailbox address that this launch must hold, or null for a launch that takes no seat mail. */
export function launchMailboxAddress(seat: LaunchSeatId, input: SeatLabelInput): { readonly repository_id: string; readonly thread_id: string; readonly role: MailboxSeatRole } | null {
  const role = launchMailboxRole(seat);
  const threadId = launchMailboxThread(seat, input);
  return input.repositoryId === undefined || threadId === null || role === null ? null
    : { repository_id: input.repositoryId, thread_id: threadId, role };
}

/** The wrapper runs this in the pane, outside the seat sandbox, so it requires the service and never starts it. */
async function registerLaunchMailboxBinding(seat: LaunchSeatId, input: SeatLabelInput, env: NodeJS.ProcessEnv): Promise<string | null> {
  const address = launchMailboxAddress(seat, input);
  if (address === null) return null;
  const refuse = (reason: string) => new SeatsCommandError('seat_mailbox_binding_failed', `mailbox registration failed: ${reason}. The seat needs its mailbox to report. Check rh board supervisor, then launch again.`);
  let supervisorKey: string | null;
  try {
    supervisorKey = readSupervisorKey(env);
  } catch (error) {
    if (error instanceof SupervisorStartError) throw refuse(error.code);
    throw error;
  }
  if (supervisorKey === null) throw refuse('supervisor_not_running');
  const hcAddress = env.HC_TERMINAL_ID;
  const response = await mailboxClientRequestAsync(env, supervisorKey, {
    op: 'register_assignment',
    ...address,
    ...(hcAddress === undefined || hcAddress.length === 0 ? {} : { hc_address: hcAddress }),
  });
  if (!response.ok) throw refuse(response.error);
  const key = (response.result as { readonly key?: unknown } | null)?.key;
  if (typeof key !== 'string' || key.length === 0) throw refuse('mailbox_client_failed');
  return key;
}

/** `seats label`: set the seat labels on the calling hc terminal. The seat argv runs it before the agent starts. */
export async function labelOwnTerminal(seat: string, options: SeatLabelInput, env: NodeJS.ProcessEnv = process.env, mailboxBinding = false): Promise<string | null> {
  const id = seatId(seat);
  const { [COSIGN_REQUEST_ENV]: cosignRequestId, ...launchEnv } = env;
  const input: SeatLabelInput = mailboxBinding && cosignRequestId !== undefined ? { ...options, cosignRequestId } : options;
  const labels = seatLabels(id, input);
  if (labels === undefined) throw new SeatsCommandError('repository_id_required', 'seats label needs --repository-id.');
  const terminal = env.HC_TERMINAL_ID;
  if (!terminal) throw new SeatsCommandError('terminal_unknown', 'HC_TERMINAL_ID is not set: start the seat argv with herdr-app do tab.new or pane.split.');
  const { [AGY_REVIEW_BINDING_ENV]: binding, [AGY_REVIEW_LAUNCH_ENV]: _launchId, ...hcEnv } = launchEnv;
  delete hcEnv[SEAT_MAILBOX_KEY_ENV];
  if (mailboxBinding) for (const name of LABEL_HELPER_SECRETS) delete hcEnv[name];
  const boundLabels = isReviewSeat(id) && binding !== undefined ? { ...labels, [RH_LABEL.agyReview]: binding } : labels;
  hcLabel(terminal, boundLabels, { env: hcEnv });
  return mailboxBinding ? registerLaunchMailboxBinding(id, input, env) : null;
}

/** The registry entry of the primary checkout of `cwd` holds the pane prefix; a linked worktree resolves to its primary root. */
export function panePrefix(cwd: string, env: NodeJS.ProcessEnv): string {
  let root: string;
  try {
    root = canonicalRepoPath(dirname(resolveGitCommonDirectory(cwd, undefined, undefined, repoCheckoutProbeEnv(env))));
  } catch {
    throw new SeatPaneNameError(`Pane name: ${cwd} is not in a git repository, so its registry entry is unknown.`);
  }
  const registry = readRepoHarnessRegistryStrictSnapshot({ env });
  const prefix = registry.repos.find(repo => repo.path === root)?.panePrefix;
  if (prefix === undefined) throw new SeatPaneNameError(`Pane name: run rh seats prefix --repo ${root} --pane-prefix <prefix>.`);
  return prefix;
}

/** The label and pane name options that `seats argv` and `seats launch` share. */
export function withSeatLabelOptions(command: Command): Command {
  return command
    .argument('<seat>', `${LAUNCH_ROLE_SEAT_IDS.join('|')}|worker-<model>-<effort>`)
    .option('--repository-id <id>', 'GitHub numeric repository id; the argv then labels its own terminal before the agent starts')
    .option('--issue <n>', 'Issue number for the seat labels')
    .option('--pr <n>', 'PR number for the seat labels')
    .option('--parent <n>', 'Parent issue number for the seat labels and the tab name')
    .option('--release <digits>', 'Release item of a worker pane name, for example 0252 for rh-w-rel0252')
    .option('--qualifier <word>', 'Slice word of a worker or council pane name')
    .option('--owner-exception <url>', 'Owner decision URL on an issue or PR of this repository: lifts the quota reservation for this one launch; needs --repository-id');
}

export const labelInput = (options: SeatLabelInput): SeatLabelInput => ({
  repositoryId: options.repositoryId, issue: options.issue, pr: options.pr, parent: options.parent, release: options.release, qualifier: options.qualifier,
  ownerException: options.ownerException,
});
