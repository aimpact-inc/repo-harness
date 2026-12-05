/** The PreToolUse command route. */
import { isAbsolute } from 'path';
import { payloadString } from './hook-input';
import { runMutationDenial, type MutationGuardInput, type MutationGuardResult } from './mutation-guard';
import { bashSafetyDenial, windowsAntigravitySafetyDenial } from './safety-hook';

export function runBashMutationGuard(opts: MutationGuardInput, platform = process.platform): MutationGuardResult {
  const command = payloadString(opts.payload, 'tool_input.command');
  const cwd = payloadString(opts.payload, 'cwd');
  const scope = { repoRoot: opts.repoRoot, env: opts.env, host: opts.identity.host };
  // Without an absolute host cwd, a relative target is not known.
  const denial = platform === 'win32' && scope.host === 'antigravity'
    ? windowsAntigravitySafetyDenial(command, scope)
    : bashSafetyDenial(command, isAbsolute(cwd) ? cwd : null, scope);
  return denial ? runMutationDenial(opts, denial) : { exitCode: 0, stdout: '', stderr: '' };
}
