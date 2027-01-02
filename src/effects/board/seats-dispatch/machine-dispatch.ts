/**
 * Start a unit on another machine that Herdr has added. rh there does the work, with its own checkout, seats and logins:
 * this side only chooses the machine and hands over the command. Herdr owns the connection, and rh holds no credential for it.
 */
import { execFile } from 'node:child_process';
import { isRecord } from '../../../core/evidence/is-record';
import { DispatchError } from '../../../core/board/seats-dispatch/dispatch';
import { rankMachines, type MachineCandidate } from '../../../core/board/seats-dispatch/machine-choice';
import { githubRemoteRepository } from '../../../core/board/source';
import { decodePosixLoad, POSIX_LOAD_ARGV, type MachineLoad } from '../../../core/terminal/machine-load';
import { gitSpawnSync } from '../../git/runner';
import { readRepoHarnessRegistryStrictSnapshot } from '../../repo-registry';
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
export function originRepository(repoRoot: string): string | null {
  const origin = gitSpawnSync(['remote', 'get-url', 'origin'], { cwd: repoRoot, encoding: 'utf8' });
  return origin.status === 0 ? githubRemoteRepository(origin.stdout) : null;
}

/** `--repository`: the registered checkout of a project on this machine, for a caller on another machine that cannot know its path. */
export function registeredCheckout(repository: string, env: NodeJS.ProcessEnv = process.env): string {
  const found = readRepoHarnessRegistryStrictSnapshot({ env }).repos.filter(repo => originRepository(repo.path) === repository.toLowerCase());
  if (found.length === 1) return found[0]!.path;
  throw new DispatchError(found.length === 0
    ? `${repository} is not registered here. Clone it, then run rh fleet register <path> in it.`
    : `${repository} has ${found.length} registered checkouts here. Keep one: rh fleet remove takes the others out of the list.`);
}

function localLoad(): Promise<MachineLoad | null> {
  return new Promise(resolve => {
    const [file, ...args] = POSIX_LOAD_ARGV;
    execFile(file!, args, { timeout: 15_000, encoding: 'utf8' }, (error, stdout) => resolve(error === null ? decodePosixLoad(stdout) : null));
  });
}

function defaultPorts(env: NodeJS.ProcessEnv): MachineDispatchPorts {
  return {
    machines: () => hcMachinesAsync({ env }),
    load: name => (name === null ? localLoad() : hcMachineLoadAsync(name, { env })).catch((error: unknown) => {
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

function decodeResult(run: HcMachineRun): { readonly text: string; readonly started: readonly MachineStartedV1[]; readonly checkout: string | null } | null {
  const result = run.code === 0 ? lastObject(run.stdout) : null;
  if (result?.kind !== 'repo-harness.dispatch-result' || typeof result.text !== 'string' || !Array.isArray(result.started)) return null;
  const started = result.started.filter((row): row is MachineStartedV1 =>
    isRecord(row) && typeof row.issue === 'number' && typeof row.seat === 'string' && typeof row.claim_url === 'string');
  return started.length === result.started.length 
    ? { text: result.text, started, checkout: typeof result.checkout === 'string' ? result.checkout : null } : null;
}

interface MachineAnswer { readonly ready: boolean; readonly text: string; readonly checkout?: string | null }

export async function dispatchOnMachine(input: MachineDispatchInput): Promise<MachineDispatchResult> {
  const ports = { ...defaultPorts(input.env ?? process.env), ...input.ports };
  const repository = originRepository(input.repo_root);
  if (repository === null) throw new DispatchError('this checkout has no GitHub origin, so another machine cannot find the project; nothing was started');
  const argv = (name: string, ...rest: readonly string[]) =>
    remoteRh(['board', 'dispatch', ...input.args, '--as-machine', name, '--repository', repository, '--json', ...rest]);

  /** The plan of rh on that machine: its text when the whole unit is ready there, else why not. It starts nothing. */
  const ask = async (name: string): Promise<MachineAnswer> => {
    try {
      const run = await ports.exec(name, argv(name, '--dry-run'), DRY_RUN_TIMEOUT_S);
      const plan = decodeResult(run);
      if (plan === null) return { ready: false, text: refusalText(run) };
      return { ready: input.issues.every(issue => new RegExp(`^#${issue} ready on `, 'mu').test(plan.text)), text: plan.text.trim(), checkout: plan.checkout };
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
    const candidates = await Promise.all([null, ...machines].map(async (machine): Promise<MachineCandidate> => {
      const name = machine?.name ?? null;
      const refusal = machine === null ? null : disconnected(machine.state);
      return { name, refusal, load: refusal === null ? await ports.load(name) : null };
    }));
    const { ranked, excluded } = rankMachines(candidates);
    const refusals = excluded.map(({ name, reason }) => `${name ?? 'this machine'}: ${reason}`);
    for (const name of ranked) {
      const answer: MachineAnswer = name === null ? await input.localRefusal().then(text => ({ ready: text === null, text: text ?? '' })) : await ask(name);
      if (!answer.ready) { refusals.push(`${name ?? 'this machine'}: ${answer.text}`); continue; }
      if (name === null) return { machine: null };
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
    run = await ports.exec(name, argv(name, ...(space === null ? [] : ['--space', space])), HC_MACHINE_EXEC_MAX_S);
  } catch (error) {
    if (error instanceof HerdrCoreError) throw unknown(error.reason === 'timeout' ? 'no answer in time' : error.message);
    throw error;
  }
  const result = decodeResult(run);
  if (result === null) {
    // Only the error line of rh there says what it kept: nothing, or a claim. An end without it can come after the seat started.
    const message = lastObject(run.stderr)?.message;
    throw typeof message === 'string' ? new DispatchError(`${name}: ${message}`) : unknown(`rh there ended with code ${run.code} and no result`);
  }
  const hidden = space === null ? `\nHerdr.app here has no space for the project on ${name}, so it does not show the seat; hc ls lists it.` : '';
  return { machine: name, text: result.text.trim() + hidden, started: result.started };
}
