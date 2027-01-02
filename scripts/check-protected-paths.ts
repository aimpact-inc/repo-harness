#!/usr/bin/env bun
/** Git is the authority: NUL-delimited paths, with rename detection disabled. */
import { execFileSync } from 'node:child_process';
import { protectedPathChanges } from '../src/cli/hook/protected-path-notice';
import { protectedRepoDir, PROTECTED_REPO_DIRS } from '../src/cli/hook/mutation-protected-dirs';
import { writeAllSync } from '../src/effects/write-all-sync';

export function checkProtectedPaths(args: readonly string[], cwd = process.cwd(), env = process.env): number {
  if (args.length > 1 || (args.length === 1 && !['--staged', '--tracked', '--changes'].includes(args[0]!))) {
    process.stderr.write('Usage: rh run check-protected-paths [--staged|--tracked|--changes]\n');
    return 2;
  }
  const trackedMode = args[0] === '--tracked';
  try {
    const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    if (args[0] === '--changes') {
      try {
        // The entry point exits at once, which drops output that a pipe still queues.
        writeAllSync(1, protectedPathChanges(root, env) + '\n');
        return 0;
      } catch (error) {
        process.stderr.write(`Protected path check unavailable: ${(error as Error).message}\n`);
        return 2;
      }
    }
    const gitArgs = trackedMode
      ? ['--literal-pathspecs', 'ls-files', '--cached', '--full-name', '-z', '--', ...PROTECTED_REPO_DIRS]
      : ['--literal-pathspecs', '-c', 'diff.relative=false', 'diff', '--cached', '--name-only', '--no-renames', '-z', '--', ...PROTECTED_REPO_DIRS];
    const output = execFileSync('git', gitArgs, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5_000 });
    const paths = output.split('\0').filter(path => protectedRepoDir(path));

    let failed = false;
    if (paths.length > 0) {
      if (env.REPO_HARNESS_ALLOW_PROTECTED_PATHS === '1') {
        process.stderr.write('[ProtectedGitPaths] Explicit override REPO_HARNESS_ALLOW_PROTECTED_PATHS=1 permits protected paths.\n');
      } else {
        process.stderr.write(`[ProtectedGitPaths] Refused ${trackedMode ? 'tracked' : 'staged'} paths:\n${paths.map(path => `- ${JSON.stringify(path)}`).join('\n')}\nKeep _ops/ and _ref/ private and ignored. Only a human-approved operation may set REPO_HARNESS_ALLOW_PROTECTED_PATHS=1 for this command.\n`);
        failed = true;
      }
    }
    return failed ? 1 : 0;
  } catch {
    process.stderr.write('[ProtectedGitPaths] Git path inspection failed. No path clearance was established.\n');
    return 2;
  }
}

if (import.meta.main) process.exit(checkProtectedPaths(process.argv.slice(2)));
