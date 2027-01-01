import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { DevActivityProcessRunner } from '../dev-activity/collector';
import { repoHarnessHome } from '../repo-harness-home';
import { GH_TIMEOUT_MS } from './direction-collector';
import { operatorStateDir } from './write-audit';

/** The parsed answer of GitHub, or null when the write failed or its answer was lost. */
export type GithubWrite = (method: 'POST' | 'PATCH', path: string, input: Readonly<Record<string, unknown>>, jq: string, signal: AbortSignal, beforeSubmit?: () => void) => Promise<unknown>;

/**
 * The one way in which the operator writes a text to GitHub. The text goes through a private file: process arguments are
 * visible to other programs and too short on Windows. `gh` prints a jq string without quotes, so each filter selects an object.
 */
export function createGithubWrite({ env, run }: { readonly env: NodeJS.ProcessEnv; readonly run: DevActivityProcessRunner }): GithubWrite {
  return async (method, path, input, jq, signal, beforeSubmit) => {
    const directory = join(operatorStateDir(env), 'whiteboard');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = join(directory, `${randomUUID()}.json`);
    try {
      writeFileSync(file, JSON.stringify(input), { mode: 0o600, flag: 'wx' });
      signal.throwIfAborted();
      beforeSubmit?.();
      const result = await run('gh', ['api', '--method', method, path, '--input', file, '--jq', jq], { cwd: repoHarnessHome(env), env, timeout_ms: GH_TIMEOUT_MS, signal });
      return result.ok ? JSON.parse(result.stdout) : null;
    } catch {
      return null;
    } finally {
      rmSync(file, { force: true });
    }
  };
}
