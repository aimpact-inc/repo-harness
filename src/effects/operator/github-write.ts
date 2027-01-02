import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { parseIncluded } from '../board/gh-included';
import type { DevActivityProcessRunner } from '../dev-activity/collector';
import { repoHarnessHome } from '../repo-harness-home';
import { GH_TIMEOUT_MS } from './direction-collector';
import { operatorStateDir } from './write-audit';

/** `refused`: GitHub did not take it. `unknown`: it went out without an answer, so GitHub can have it, or still get it. */
export type GithubSubmit = { readonly state: 'done'; readonly value: unknown } | { readonly state: 'refused' | 'unknown' };

/** The parsed answer of GitHub, or null when the write failed or its answer was lost. */
export type GithubWrite = (method: 'POST' | 'PATCH', path: string, input: Readonly<Record<string, unknown>>, jq: string, signal: AbortSignal, beforeSubmit?: () => void) => Promise<unknown>;

/**
 * The one way in which the operator writes a text to GitHub. The text goes through a private file: process arguments are
 * visible to other programs and too short on Windows. `gh` prints a jq string without quotes, so each filter selects an object.
 */
export function createGithubWrite(ports: WritePorts): GithubWrite {
  const submit = createGithubSubmit(ports);
  return async (...args) => {
    const answer = await submit(...args);
    return answer.state === 'done' ? answer.value : null;
  };
}

interface WritePorts { readonly env: NodeJS.ProcessEnv; readonly run: DevActivityProcessRunner }

export function createGithubSubmit({ env, run }: WritePorts): (...args: Parameters<GithubWrite>) => Promise<GithubSubmit> {
  return async (method, path, input, jq, signal, beforeSubmit) => {
    let submitted = false;
    const directory = join(operatorStateDir(env), 'whiteboard');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = join(directory, `${randomUUID()}.json`);
    try {
      writeFileSync(file, JSON.stringify(input), { mode: 0o600, flag: 'wx' });
      signal.throwIfAborted();
      beforeSubmit?.();
      submitted = true;
      // The headers say whether GitHub refused it: `gh` ends with the same error for a refusal and for a lost answer.
      const result = await run('gh', ['api', '--method', method, path, '--include', '--input', file, '--jq', jq], { cwd: repoHarnessHome(env), env, timeout_ms: GH_TIMEOUT_MS, signal });
      const { status, body } = parseIncluded(result.stdout ?? '');
      if (result.ok) return { state: 'done', value: JSON.parse(body) };
      return { state: status !== null && status >= 400 && status < 500 && status !== 408 ? 'refused' : 'unknown' };
    } catch {
      return { state: submitted ? 'unknown' : 'refused' };
    } finally {
      rmSync(file, { force: true });
    }
  };
}
