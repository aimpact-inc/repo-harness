/**
 * The one builder of claude launch arguments for operator-opened OAR sessions.
 * `--tools` keeps only the named built-in tools, `--permission-mode dontAsk`
 * denies every tool that is not pre-approved, and `--allowed-tools`
 * pre-approves only the named tools. No argument grants a permission bypass.
 * Callers must also open the session with OAR's `userConfiguration: "exclude"`,
 * which drops user hooks, plugins, skills and MCP servers.
 */
export function restrictedClaudeLaunchArgs(input: {
  readonly builtInTools: readonly string[];
  readonly allowedTools: readonly string[];
}): readonly string[] {
  return Object.freeze([
    '--tools', input.builtInTools.join(','),
    '--permission-mode', 'dontAsk',
    '--allowed-tools', input.allowedTools.join(','),
  ]);
}
