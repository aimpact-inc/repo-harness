/**
 * Per-command runtime environment declarations (`local`, `cloud`, `both`).
 *
 * Each command declares its environment once at its Commander registration site.
 * The root `preAction` hook, `rh commands --json`, `rh doctor`, and drift checks
 * all read this single WeakMap authority rather than maintaining separate lists.
 */

import type { Command } from 'commander';
import type { InstallProfile } from '../../core/skill-surface/plugin-manifest';

export const COMMAND_ENVIRONMENTS = ['local', 'cloud', 'both'] as const;
export type CommandEnvironment = (typeof COMMAND_ENVIRONMENTS)[number];

export interface DeclareCommandEnvironmentOptions {
  /** Whether subcommands inherit this declaration unless they declare their own. Defaults to `true`. */
  readonly inherit?: boolean;
}

interface CommandEnvironmentRecord {
  readonly environment: CommandEnvironment;
  readonly inherit: boolean;
}

const COMMAND_ENVIRONMENT_MAP = new WeakMap<Command, CommandEnvironmentRecord>();

export const REMOTE_ONLY_GUIDANCE = 'run it on a local host with Herdr, for example through Remote Control';

export class RemoteOnlyCommandError extends Error {
  readonly code = 'remote_only';
  constructor(readonly command: string) {
    super(`remote_only: rh ${command} needs Herdr seats or local accounts, which the cloud install profile does not install; ${REMOTE_ONLY_GUIDANCE}`);
    this.name = 'RemoteOnlyCommandError';
  }
}

export class CloudOnlyCommandError extends Error {
  readonly code = 'cloud_only';
  constructor(readonly command: string) {
    super(`cloud_only: rh ${command} runs only on the cloud install profile`);
    this.name = 'CloudOnlyCommandError';
  }
}

export class UndeclaredCommandEnvironmentError extends Error {
  readonly code = 'command_environment_undeclared';
  constructor(readonly commands: readonly string[]) {
    const label = commands.length === 1 ? `rh ${commands[0]}` : commands.map(path => `rh ${path}`).join(', ');
    super(`command_environment_undeclared: ${label} declares no environment (${COMMAND_ENVIRONMENTS.join(', ')})`);
    this.name = 'UndeclaredCommandEnvironmentError';
  }
}

/** Attach an environment declaration to `command` and return `command` for chaining. */
export function declareCommandEnvironment<T extends Command>(
  command: T,
  environment: CommandEnvironment,
  options: DeclareCommandEnvironmentOptions = {},
): T {
  const inherit = options.inherit ?? true;
  const existing = COMMAND_ENVIRONMENT_MAP.get(command);
  if (existing !== undefined && (existing.environment !== environment || existing.inherit !== inherit)) {
    throw new Error(`command "${command.name()}" already declares environment "${existing.environment}" (inherit=${existing.inherit})`);
  }
  COMMAND_ENVIRONMENT_MAP.set(command, { environment, inherit });
  return command;
}

/** The command path of `command` below the program, for example `board dispatch`. */
export function commandPath(command: Command): string {
  const names: string[] = [];
  for (let current: Command | null = command; current?.parent; current = current.parent) names.unshift(current.name());
  return names.join(' ');
}

/** Commander keeps the action handler private; this is the single reader. */
export function hasCommandAction(command: Command): boolean {
  // SAFETY: Commander 15 stores registered `.action(...)` callbacks on `_actionHandler`; the public type has no equivalent.
  return typeof (command as unknown as { _actionHandler?: unknown })._actionHandler === 'function';
}

/** Resolve the environment for the last command of `chain`: its own declaration, else the nearest inheritable ancestor's. */
export function commandEnvironmentFromChain(chain: readonly Command[]): CommandEnvironment | undefined {
  if (chain.length === 0) return undefined;
  const own = COMMAND_ENVIRONMENT_MAP.get(chain[chain.length - 1]);
  if (own !== undefined) return own.environment;
  for (let index = chain.length - 2; index >= 0; index -= 1) {
    const record = COMMAND_ENVIRONMENT_MAP.get(chain[index]);
    if (record !== undefined && record.inherit) return record.environment;
  }
  return undefined;
}

/** Resolve the environment of `command` from its declaration or nearest inheritable ancestor. */
export function commandEnvironment(command: Command): CommandEnvironment | undefined {
  const chain: Command[] = [];
  for (let current: Command | null = command; current; current = current.parent) chain.unshift(current);
  return commandEnvironmentFromChain(chain);
}

/** Resolve the environment of `command` or fail closed when none is declared. */
export function requireCommandEnvironment(command: Command): CommandEnvironment {
  const environment = commandEnvironment(command);
  if (environment === undefined) throw new UndeclaredCommandEnvironmentError([commandPath(command)]);
  return environment;
}

/**
 * Fail closed when `command` cannot run on `profile`.
 * - `local`: runs on `local` and when no install state is recorded (`null`); refused on `cloud` with `remote_only`.
 * - `cloud`: runs only on `cloud`; refused on `local` and `null` with `cloud_only`.
 * - `both`: runs on every profile.
 * - undeclared: always fails closed with `command_environment_undeclared`.
 */
export function assertCommandRunsInEnvironment(profile: InstallProfile | null, command: Command): void {
  const environment = requireCommandEnvironment(command);
  if (environment === 'local' && profile === 'cloud') throw new RemoteOnlyCommandError(commandPath(command));
  if (environment === 'cloud' && profile !== 'cloud') throw new CloudOnlyCommandError(commandPath(command));
}

/** Return sorted paths of every executable command (leaf or action-bearing parent) in `root` with no declared environment. */
export function undeclaredCommandPaths(root: Command): string[] {
  const missing: string[] = [];
  const walk = (chain: readonly Command[]): void => {
    const current = chain[chain.length - 1];
    for (const child of current.commands) {
      const childChain = [...chain, child];
      if ((child.commands.length === 0 || hasCommandAction(child)) && commandEnvironmentFromChain(childChain) === undefined) {
        missing.push(childChain.slice(1).map(node => node.name()).join(' '));
      }
      if (child.commands.length > 0) walk(childChain);
    }
  };
  walk([root]);
  return missing.sort((a, b) => a.localeCompare(b));
}

/** Fail closed when any executable command under `root` lacks an environment declaration. */
export function assertCommandTreeEnvironmentsDeclared(root: Command): void {
  const missing = undeclaredCommandPaths(root);
  if (missing.length > 0) throw new UndeclaredCommandEnvironmentError(missing);
}

/**
 * Project the collapsed, sorted list of visible local-only command paths from `root`.
 * A subtree whose visible executable commands are all `local` collapses to its subtree root
 * (for example `seats` or `board advisor`), matching `rh doctor`'s `install-profile.remote_only`.
 */
export function localOnlyCommandPaths(root: Command): string[] {
  const help = root.createHelp();
  const visibleChildren = (command: Command): readonly Command[] => {
    const visible = new Set(help.visibleCommands(command));
    return command.commands.filter(child => visible.has(child));
  };
  const collectVisibleEnvironments = (chain: readonly Command[]): Array<CommandEnvironment | undefined> => {
    const current = chain[chain.length - 1];
    const environments: Array<CommandEnvironment | undefined> = [];
    if (current.commands.length === 0 || hasCommandAction(current)) {
      environments.push(commandEnvironmentFromChain(chain));
    }
    for (const child of visibleChildren(current)) {
      environments.push(...collectVisibleEnvironments([...chain, child]));
    }
    return environments;
  };

  const paths: string[] = [];
  const walk = (chain: readonly Command[]): void => {
    const current = chain[chain.length - 1];
    for (const child of visibleChildren(current)) {
      const childChain = [...chain, child];
      const environments = collectVisibleEnvironments(childChain);
      if (environments.length > 0 && environments.every(environment => environment === 'local')) {
        paths.push(childChain.slice(1).map(node => node.name()).join(' '));
        continue;
      }
      if (hasCommandAction(child) && commandEnvironmentFromChain(childChain) === 'local') {
        paths.push(childChain.slice(1).map(node => node.name()).join(' '));
      }
      if (child.commands.length > 0) walk(childChain);
    }
  };
  walk([root]);
  return paths.sort((a, b) => a.localeCompare(b));
}
