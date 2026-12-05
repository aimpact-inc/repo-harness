/**
 * Commands that need Herdr seats (hc), local provider accounts or a local
 * gateway. A host with the cloud install profile has none of them, so these
 * commands fail closed there before any action, and `rh doctor` lists them.
 */

import type { Command } from 'commander';
import type { InstallProfile } from '../../effects/host-config/install-state';

/** Command paths without the program name. A path covers its subcommands. */
export const REMOTE_ONLY_COMMANDS = [
  'autopilot',
  'board advisor',
  'board advisor-timer',
  'board attention',
  'board closeout',
  'board dispatch',
  'board reap',
  'board review',
  'board seats',
  'capacity publish',
  'events',
  'herdr',
  'quota',
  'review cancel',
  'review close',
  'review round',
  'review status',
  'seats',
] as const;

export const REMOTE_ONLY_GUIDANCE = 'run it on a local host with Herdr, for example through Remote Control';

export class RemoteOnlyCommandError extends Error {
  readonly code = 'remote_only';
  constructor(readonly command: string) {
    super(`remote_only: rh ${command} needs Herdr seats or local accounts, which the cloud install profile does not install; ${REMOTE_ONLY_GUIDANCE}`);
    this.name = 'RemoteOnlyCommandError';
  }
}

/** The command path of `command` below the program, for example `board dispatch`. */
export function commandPath(command: Command): string {
  const names: string[] = [];
  for (let current: Command | null = command; current?.parent; current = current.parent) names.unshift(current.name());
  return names.join(' ');
}

/** The remote-only entry that covers `path`, or null. */
export function remoteOnlyEntry(path: string): string | null {
  return REMOTE_ONLY_COMMANDS.find(entry => path === entry || path.startsWith(`${entry} `)) ?? null;
}

/** Fail closed when the cloud profile runs a remote-only command. A local profile runs every command. */
export function assertCommandRunsOnProfile(profile: InstallProfile | null, path: string): void {
  if (profile === 'cloud' && remoteOnlyEntry(path) !== null) throw new RemoteOnlyCommandError(path);
}
