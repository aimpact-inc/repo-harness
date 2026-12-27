export type ClaudeSettingSource = 'user' | 'project' | 'local';

/** Built-in file tools for a worktree-scoped Claude session (no shell, no web). */
export const WORKTREE_CLAUDE_FILE_TOOLS = Object.freeze(['Read', 'Grep', 'Glob', 'Edit', 'Write'] as const);

/**
 * I1: no rule pre-approves Read, Grep or Glob. Under `dontAsk`, claude reads
 * inside the working directory without approval and denies reads outside it,
 * so `~/.ssh`, `~/.aws` and other home credentials stay out of reach. `Edit(./**)`
 * pre-approves file edits and writes inside the working directory only.
 */
export const WORKTREE_CLAUDE_ALLOWED_EDIT_RULES = Object.freeze(['Edit(./**)'] as const);

/** In-repository credential files a worktree-scoped session must not read or edit. */
export const WORKTREE_CLAUDE_CREDENTIAL_FILE_NAMES = Object.freeze([
  '.env', '.env.*', '.env_*', '.env-*', '.envrc',
  'auth.json', '*credentials*.json', 'secrets.json', 'token.json',
] as const);

export const WORKTREE_CLAUDE_DENIED_READ_RULES = Object.freeze(
  WORKTREE_CLAUDE_CREDENTIAL_FILE_NAMES.map(name => `Read(./**/${name})`),
);

/**
 * The one builder of tool restrictions for operator-opened Claude sessions.
 * `--setting-sources` names the settings files claude loads (an empty list
 * loads none), `--tools` keeps only the named built-in tools,
 * `--permission-mode dontAsk` denies every tool call that is not pre-approved,
 * `--allowed-tools` pre-approves only the named rules, and `--disallowed-tools`
 * denies the named rules before any allow rule applies. No argument grants a
 * permission bypass.
 */
export function restrictedClaudeLaunchArgs(input: {
  readonly settingSources?: readonly ClaudeSettingSource[];
  readonly builtInTools: readonly string[];
  readonly allowedTools: readonly string[];
  readonly deniedTools?: readonly string[];
}): readonly string[] {
  const denied = input.deniedTools ?? [];
  return Object.freeze([
    ...(input.settingSources === undefined ? [] : ['--setting-sources', input.settingSources.join(',')]),
    '--tools', input.builtInTools.join(','),
    '--permission-mode', 'dontAsk',
    '--allowed-tools', input.allowedTools.join(','),
    ...(denied.length > 0 ? ['--disallowed-tools', denied.join(',')] : []),
  ]);
}

/** Exclude user configuration while leaving Claude's native login and history in place. */
export function restrictedClaudeConfigurationArgs(
  excludeUserSettings: boolean,
  claudeMdExcludes: readonly string[],
): readonly string[] {
  return [
    ...(excludeUserSettings ? ['--setting-sources', 'project,local'] : []),
    '--strict-mcp-config',
    '--settings', JSON.stringify({ claudeMdExcludes }),
  ];
}
