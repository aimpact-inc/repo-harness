/**
 * The one builder of claude launch arguments for operator-opened OAR sessions.
 * `--tools` keeps only the named built-in tools, `--permission-mode dontAsk`
 * denies every tool call that is not pre-approved, `--allowed-tools`
 * pre-approves only the named rules, and `--disallowed-tools` denies the named
 * rules before any allow rule applies. No argument grants a permission bypass.
 * Callers must also open the session with OAR's `userConfiguration: "exclude"`,
 * which drops user hooks, plugins, skills and MCP servers.
 */
export function restrictedClaudeLaunchArgs(input: {
  readonly builtInTools: readonly string[];
  readonly allowedTools: readonly string[];
  readonly deniedTools?: readonly string[];
}): readonly string[] {
  const denied = input.deniedTools ?? [];
  return Object.freeze([
    '--tools', input.builtInTools.join(','),
    '--permission-mode', 'dontAsk',
    '--allowed-tools', input.allowedTools.join(','),
    ...(denied.length > 0 ? ['--disallowed-tools', denied.join(',')] : []),
  ]);
}
