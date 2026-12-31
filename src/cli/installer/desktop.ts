import { dirname, join } from 'path';
import { PACKAGE_ROOT } from './package-root';

/** Desktop ships Bun in the bin directory of its package. Its CLI changes only with the app. */
export function isDesktopRuntime(packageRoot = PACKAGE_ROOT): boolean {
  return dirname(process.execPath) === join(packageRoot, 'bin');
}

const SCRIPTS = 'https://raw.githubusercontent.com/aimpact-inc/repo-harness/main';
/** The terminal command that installs Desktop, and updates it. */
export function desktopInstallerCommand(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? `irm ${SCRIPTS}/install.ps1 | iex` : `curl -fsSL ${SCRIPTS}/install.sh | sh`;
}

/** Each release has a Desktop archive for these hosts. */
export function hasDesktopArchive(platform: NodeJS.Platform = process.platform, arch: string = process.arch): boolean {
  return ['darwin-arm64', 'darwin-x64', 'linux-x64', 'win32-x64'].includes(`${platform}-${arch}`);
}
