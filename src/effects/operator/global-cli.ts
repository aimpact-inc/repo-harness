import { version as PACKAGE_VERSION } from '../../../package.json';
import { CLI_NAME } from '../../core/skill-surface/cli-name';
import { runHostProbe } from '../board/host-catalog-reader';
import { resolveWindowsPathCommand } from '../process-windows-launcher.mjs';

const VERSION_TIMEOUT_MS = 10_000;

export interface SharedSettingsRefusal {
  readonly code: 'global_cli_outdated' | 'global_cli_version_unknown';
  readonly message: string;
  readonly next_action: string;
}

function globalCli(env: NodeJS.ProcessEnv): string | null {
  if (process.platform !== 'win32') return Bun.which(CLI_NAME, { PATH: env.PATH ?? '' });
  return resolveWindowsPathCommand(CLI_NAME, { env, platform: process.platform })?.path ?? null;
}

/**
 * Why this process may not write the settings that it shares with the global CLI, or null (#4695).
 *
 * An older CLI refuses a form that it does not know, and it reads the seat settings before it installs an update. So the
 * command installs the package first: `rh update` alone cannot leave that state.
 */
export async function sharedSettingsRefusal(env: NodeJS.ProcessEnv = process.env): Promise<SharedSettingsRefusal | null> {
  const path = globalCli(env);
  if (path === null) return null;
  const next_action = `bun add -g repo-harness@${PACKAGE_VERSION} --no-cache && ${CLI_NAME} update --version ${PACKAGE_VERSION}`;
  const version = await runHostProbe(path, ['--version'], { env }, VERSION_TIMEOUT_MS)
    .then(({ status, stdout }) => (status === 0 && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/u.test(stdout.trim()) ? stdout.trim() : null), () => null);
  if (version === null) {
    return {
      code: 'global_cli_version_unknown', next_action,
      message: `The version of the global ${CLI_NAME} on this computer could not be read, so the shared settings were not changed.`,
    };
  }
  if (Bun.semver.order(version, PACKAGE_VERSION) >= 0) return null;
  return {
    code: 'global_cli_outdated', next_action,
    message: `The global ${CLI_NAME} on this computer is ${version}, older than Desktop ${PACKAGE_VERSION}. It could not read the new settings, so nothing was changed.`,
  };
}
