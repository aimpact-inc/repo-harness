/**
 * Start a unit on another machine that Herdr has added. rh there does the work, with its own checkout, seats and logins:
 * this side only chooses the machine and hands over the command. Herdr owns the connection, and rh holds no credential for it.
 */
import { execFile } from 'node:child_process';
import { isRecord } from '../../../core/evidence/is-record';
import { DispatchError } from '../../../core/board/seats-dispatch/dispatch';
import { rankMachines, type MachineCandidate } from '../../../core/board/seats-dispatch/machine-choice';
import { commentId, githubRemoteRepository } from '../../../core/board/source';
import { isWorkerSeat } from '../../../core/board/seats-settings';
import { decodePosixLoad, decodeWindowsLoad, POSIX_LOAD_ARGV, WINDOWS_LOAD_ARGV, type MachineLoad } from '../../../core/terminal/machine-load';
import { gitSpawnSync, withoutRepositorySelectingGitEnv } from '../../git/runner';
import { readRepoHarnessRegistryStrictSnapshot, registeredRootReadable, repoHarnessCheckoutRejection, isRepoHarnessAdoptedPath } from '../../repo-registry';
import { spaceOnMachine } from '../../terminal/herdr-app';
import { HC_MACHINE_EXEC_MAX_S, HerdrCoreError, hcMachineExecAsync, hcMachineLoadAsync, hcMachinesAsync, type HcMachineRun, type HcMachines } from '../../terminal/herdr-core';

const DRY_RUN_TIMEOUT_S = 120;

export interface MachineDispatchPorts {
  readonly machines: () => Promise<HcMachines>;
  /** `name` null: this machine. */
  readonly load: (name: string | null) => Promise<MachineLoad | null>;
  readonly exec: (name: string, argv: readonly string[], timeoutS: number) => Promise<HcMachineRun>;
  /** The Herdr.app space here that shows a folder of that machine. */
  readonly space: (name: string, folder: string) => string | null;
}

export interface MachineDispatchInput {
  /** The checkout here: its origin names the project on the other machine. */
  readonly repo_root: string;
  /** A machine name of hc, or `auto`. */
  readonly machine: string;
  readonly issues: readonly number[];
  /** The `rh board dispatch` arguments of the caller, without the machine, `--json` and `--dry-run`. */
  readonly args: readonly string[];
  readonly dry_run: boolean;
  /** `auto` only: why this machine cannot start the unit; null when it can. */
  readonly localRefusal: () => Promise<string | null>;
  readonly env?: NodeJS.ProcessEnv;
  readonly ports?: Partial<MachineDispatchPorts>;
}

export interface MachineStartedV1 { readonly issue: number; readonly seat: string; readonly claim_url: string }

/** `machine` null: this machine takes the unit, and the caller starts it here. */
export type MachineDispatchResult =
  | { readonly machine: null }
  | { readonly machine: string; readonly text: string; readonly started: readonly MachineStartedV1[] };

/** `owner/name` of the origin of a checkout, lowercased; null when it has no GitHub origin. */
export function originRepository(repoRoot: string, env:NodeJS.ProcessEnv=process.env): string | null {
  const origin = gitSpawnSync(['remote', 'get-url', 'origin'], { cwd: repoRoot, encoding: 'utf8', env:withoutRepositorySelectingGitEnv(env) });
  return origin.status === 0 ? githubRemoteRepository(origin.stdout) : null;
}

/** `--repository`: the registered checkout of a project on this machine, for a caller on another machine that cannot know its path. */
export function registeredCheckout(repository: string, env: NodeJS.ProcessEnv = process.env): string {
  let entries;
  try { entries=readRepoHarnessRegistryStrictSnapshot({ env }).repos; }
  catch { throw new DispatchError('The repository registry on this machine is unavailable; nothing was started.'); }
  const found=entries.filter(repo=>registeredRootReadable(repo)&&originRepository(repo.path,env)===repository.toLowerCase());
  if(found.length!==1)throw new DispatchError(found.length===0
    ? 'The project has no readable registered checkout on this machine. Clone it, then run there: rh fleet register <path>'
    : 'The project has more than one registered checkout on this machine. Keep exactly one.');
  const entry=found[0]!;
  if(!isRepoHarnessAdoptedPath(entry.path)||repoHarnessCheckoutRejection(entry.path,env)!==null)
    throw new DispatchError('The registered checkout is not an adopted primary checkout; repair its registration before remote dispatch.');
  return entry.path;
}

function localLoad(env: NodeJS.ProcessEnv): Promise<MachineLoad | null> {
  return new Promise(resolve => {
    const windows = process.platform === "win32";
    const [file, ...args] = windows ? WINDOWS_LOAD_ARGV : POSIX_LOAD_ARGV;
    execFile(file!, args, { timeout: 15_000, encoding: 'utf8', env }, (error, stdout) => resolve(error === null ? (windows ? decodeWindowsLoad(stdout) : decodePosixLoad(stdout)) : null));
  });
}

function defaultPorts(env: NodeJS.ProcessEnv): MachineDispatchPorts {
  return {
    machines: () => hcMachinesAsync({ env }),
    load: name => (name === null ? localLoad(env) : hcMachineLoadAsync(name, { env })).catch((error: unknown) => {
      if (error instanceof HerdrCoreError) return null;
      throw error;
    }),
    exec: (name, argv, timeoutS) => hcMachineExecAsync(name, argv, timeoutS, { env }),
    space: (name, folder) => spaceOnMachine(name, folder, { env }),
  };
}

/** The interactive login shell has the PATH of the person: `rh` and the agents are often only there. */
const remoteRh = (args: readonly string[]): readonly string[] =>
  ['sh', '-c', 'exec "${SHELL:-/bin/sh}" -lic \'exec rh "$@"\' rh "$@"', 'rh', ...args];

/** The last line that is a JSON object: a login shell can print text of its own before it. */
function lastObject(text: string): Record<string, unknown> | null {
  for (const line of text.split(/\r?\n/u).reverse()) {
    if (!line.trimStart().startsWith('{')) continue;
    try {
      const value: unknown = JSON.parse(line);
      if (isRecord(value)) return value;
    } catch { /* not the result line */ }
  }
  return null;
}

function refusalText(run: HcMachineRun): string {
  const error = lastObject(run.stderr);
  if (typeof error?.message === 'string') return error.message;
  if (run.code === 127) return 'the login shell there finds no rh';
  // A usage error: that version does not know these options. Before 0.39 it also asks for others.
  if (/^error: /mu.test(run.stderr)) return 'rh there is another version and does not take this command; update it';
  return run.stderr.trim().split(/\r?\n/u).at(-1) || `rh there ended with code ${run.code}`;
}

/** An exact remote command result. The selected machine and registered repository are echoed by
 * the receiver, rather than inferred from arbitrary login-shell text. */
function decodeResult(run: HcMachineRun, repository: string, machine: string): {
  readonly text: string; readonly started: readonly MachineStartedV1[]; readonly ready: readonly number[]; readonly checkout: string | null; readonly space: string | null;
} | null {
  const result = run.code === 0 ? lastObject(run.stdout) : null;
  if (result?.kind !== 'repo-harness.dispatch-result' || result.repository !== repository || result.machine !== machine
    || typeof result.text !== 'string' || !Array.isArray(result.started) || !Array.isArray(result.ready)) return null;
  const started = result.started.filter((row): row is MachineStartedV1 =>
    isRecord(row) && typeof row.issue === 'number' && Number.isSafeInteger(row.issue) && row.issue > 0
    && typeof row.seat === 'string' && isWorkerSeat(row.seat)
    && typeof row.claim_url === 'string' && commentId(row.claim_url) !== null
    && row.claim_url.toLowerCase().startsWith(`https://github.com/${repository}/issues/${row.issue}#issuecomment-`));
  const ready = result.ready.filter((issue): issue is number => typeof issue === 'number' && Number.isSafeInteger(issue) && issue > 0);
  return started.length === result.started.length && new Set(started.map(row => row.issue)).size === started.length
    && new Set(started.map(row => row.claim_url)).size === started.length && new Set(started.map(row => row.seat)).size <= 1
    && ready.length === result.ready.length && new Set(ready).size === ready.length
    ? { text: result.text, started, ready, checkout: typeof result.checkout === 'string' && result.checkout.trim() !== '' ? result.checkout : null, space: typeof result.space === 'string' && result.space.trim() !== '' ? result.space : null } : null;
}

/** A space is only a presentation hint for the checkout observed during the dry run.
 * A newly registered checkout still starts, but never inherits another folder's space. */
export function spaceForCheckout(hint: string | undefined, checkout: string): string | null {
  if (hint === undefined) return null;
  try {
    const value: unknown = JSON.parse(hint);
    return isRecord(value) && value.checkout === checkout && typeof value.id === 'string' && value.id.trim() !== '' ? value.id : null;
  } catch { return null; }
}

function sameUnit(actual: readonly number[], requested: readonly number[]): boolean {
  return actual.length === requested.length && new Set(requested).size === requested.length && requested.every(issue => actual.includes(issue));
}

interface MachineAnswer { readonly ready: boolean; readonly text: string; readonly checkout?: string | null }

export async function dispatchOnMachine(input: MachineDispatchInput): Promise<MachineDispatchResult> {
  const ports = { ...defaultPorts(input.env ?? process.env), ...input.ports };
  let localReason: string | null = null;
  if (input.machine === 'auto') {
    const local = rankMachines([{ name: null, refusal: null, load: await ports.load(null) }]);
    if (local.ranked.length > 0) {
      localReason = await input.localRefusal();
      if (localReason === null) return { machine: null };
    } else localReason = local.excluded[0]!.reason;
  }
  const repository = originRepository(input.repo_root,input.env);
  if (repository === null) throw new DispatchError('this checkout has no GitHub origin, so another machine cannot find the project; nothing was started');
  const argv = (name: string, ...rest: readonly string[]) =>
    remoteRh(['board', 'dispatch', ...input.args, '--as-machine', name, '--repository', repository, '--json', ...rest]);

  /** The plan of rh on that machine: its text when the whole unit is ready there, else why not. It starts nothing. */
  const ask = async (name: string): Promise<MachineAnswer> => {
    try {
      const run = await ports.exec(name, argv(name, '--dry-run'), DRY_RUN_TIMEOUT_S);
      const plan = decodeResult(run, repository, name);
      if (plan === null) return { ready: false, text: refusalText(run) };
      return { ready: plan.started.length === 0 && sameUnit(plan.ready, input.issues) && plan.checkout !== null, text: plan.text.trim(), checkout: plan.checkout };
    } catch (error) {
      if (error instanceof HerdrCoreError) return { ready: false, text: error.reason === 'timeout' ? 'no answer in time' : error.kind === 'spawn_failed' ? 'it has no sh, and rh starts no seat on Windows for another machine yet' : error.message };
      throw error;
    }
  };

  const { machines } = await ports.machines();
  const disconnected = (state: string) => (state === 'connected' ? null : `it is ${state.replace('_', ' ')}`);
  let chosen: { readonly name: string; readonly text: string; readonly checkout: string | null } | null = null;
  if (input.machine !== 'auto') {
    const machine = machines.find(row => row.name === input.machine);
    if (machine === undefined) throw new DispatchError(`Herdr has no machine ${JSON.stringify(input.machine)}; hc machine ls lists them. Nothing was started`);
    const refusal = disconnected(machine.state);
    const answer: MachineAnswer = refusal === null ? await ask(machine.name) : { ready: false, text: refusal };
    if (!answer.ready) throw new DispatchError(`${machine.name} cannot take the work: ${answer.text}`);
    chosen = { name: machine.name, text: answer.text, checkout: answer.checkout ?? null };
  } else {
    const candidates = await Promise.all(machines.map(async (machine): Promise<MachineCandidate> => {
      const name = machine.name;
      const refusal = disconnected(machine.state);
      return { name, refusal, load: refusal === null ? await ports.load(name) : null };
    }));
    const { ranked, excluded } = rankMachines(candidates);
    const refusals = [...excluded.map(({ name, reason }) => `${name}: ${reason}`), `this machine: ${localReason}`];
    for (const name of ranked) {
      if (name === null) continue;
      const answer = await ask(name);
      if (!answer.ready) { refusals.push(`${name ?? 'this machine'}: ${answer.text}`); continue; }
      chosen = { name, text: answer.text, checkout: answer.checkout ?? null };
      break;
    }
    if (chosen === null) throw new DispatchError(`no machine can take the work; nothing was started. ${refusals.join('; ')}`);
  }

  const { name, checkout } = chosen;
  if (input.dry_run) return { machine: name, text: chosen.text, started: [] };
  const space = checkout === null ? null : ports.space(name, checkout);
  const unknown = (detail: string) => new DispatchError(
    `launch_unknown on ${name}: ${detail}. The seat may run there: read the claims on ${input.issues.map(issue => `#${issue}`).join(', ')} and hc ls before a retry`);
  let run: HcMachineRun;
  try {
    run = await ports.exec(name, argv(name, ...(space === null ? [] : ['--space', JSON.stringify({ checkout, id: space })])), HC_MACHINE_EXEC_MAX_S);
  } catch (error) {
    if (error instanceof HerdrCoreError) throw unknown(error.reason === 'timeout' ? 'no answer in time' : error.message);
    throw unknown('transport returned no complete result');
  }
  const result = decodeResult(run, repository, name);
  if (result === null) {
    // A generic JSON error may be printed after a claim or terminal was created.
    // Only RH's explicit pre-execution disposition can prove there was no start.
    const refusal=run.code!==0?lastObject(run.stderr):null;
    const beforeStart=refusal?.kind==='repo-harness.dispatch-refusal'&&refusal.ok===false&&refusal.disposition==='not_started'
      &&typeof refusal.error==='string'&&typeof refusal.message==='string'
      &&Object.keys(refusal).sort().join() === 'disposition,error,kind,message,ok';
    throw beforeStart?new DispatchError(`${name}: ${refusal.message}`):unknown(`rh there ended with code ${run.code} and no proven start or refusal`);
  }
  if (!sameUnit(result.started.map(row => row.issue), input.issues) || !sameUnit(result.ready, input.issues)) {
    throw unknown('no complete receipt for the requested unit');
  }
  const hidden = space === null || result.space !== space ? `\nHerdr.app here has no matching space for the current project checkout on ${name}, so it does not show the seat; hc ls lists it.` : '';
  return { machine: name, text: result.text.trim() + hidden, started: result.started };
}
