export type ClaudeSettingSource = 'user' | 'project' | 'local';

/**
 * The one builder of claude launch arguments for operator-opened OAR sessions.
 * `--setting-sources` names the settings files claude loads (an empty list
 * loads none), `--tools` keeps only the named built-in tools,
 * `--permission-mode dontAsk` denies every tool call that is not pre-approved,
 * `--allowed-tools` pre-approves only the named rules, and `--disallowed-tools`
 * denies the named rules before any allow rule applies. No argument grants a
 * permission bypass. Callers must also open the session with an OAR
 * `userConfiguration` exclusion, which drops user hooks, plugins, skills and
 * MCP servers.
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
