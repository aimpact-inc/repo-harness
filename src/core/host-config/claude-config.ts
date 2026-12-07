import { HostConfigError, type HostConfigBackupPolicy } from './types';

/**
 * Owner decisions on #2848 (2026-11-17). Claude Code rewrites `~/.claude.json`
 * itself and the file can hold a login key, so rh's add there keeps no
 * whole-file copy in the vault; a selected override still takes one.
 */
export const CLAUDE_ROOT_CONFIG_BACKUP: HostConfigBackupPolicy = 'overrides-only';

/** One owner per JSON fragment (#2841). */
export function claudeFragmentOwner(selector: string): 'core' {
  if (selector.startsWith('hooks.') || selector === 'statusLine') return 'core';
  throw new HostConfigError('host_config_invalid_state', `not a Claude configuration selector: ${selector}`);
}
