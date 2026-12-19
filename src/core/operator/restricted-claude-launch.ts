export type ClaudeSettingSource = 'user' | 'project' | 'local';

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
