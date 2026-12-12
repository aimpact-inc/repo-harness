import { isAbsolute, join } from 'node:path';

export const NATIVE_PI_AGENT_DIR_ENV = 'REPO_HARNESS_NATIVE_PI_AGENT_DIR';

/** Seat preparation targets the native Pi profile even when its caller runs in an isolated Pi profile. */
export function nativePiAgentEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const native = env[NATIVE_PI_AGENT_DIR_ENV];
  return native === undefined ? env : { ...env, PI_CODING_AGENT_DIR: native };
}

/** Pi expands only a leading home shorthand in its agent directory override. */
export function piAgentDir(home: string, env: Readonly<Record<string, string | undefined>> = process.env): string {
  const configured = env.PI_CODING_AGENT_DIR;
  let directory = configured || join(home, '.pi', 'agent');
  if (directory === '~') directory = home;
  else if (directory.startsWith('~/') || (process.platform === 'win32' && directory.startsWith('~\\'))) directory = join(home, directory.slice(2));
  if (!isAbsolute(directory)) throw new Error('PI_CODING_AGENT_DIR must be an absolute path or use ~/');
  return directory;
}
