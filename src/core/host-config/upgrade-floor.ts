import { CLI_NAME } from '../skill-surface/cli-name';

/** The oldest installation that this package upgrades directly (#4505). */
export const DIRECT_UPGRADE_FLOOR = '0.38.0';

/**
 * The release that upgrades an installation this package does not: it reads
 * every state from before the floor, and it is the only one that retires the
 * CodeGraph host configuration.
 */
export const UPGRADE_BRIDGE_VERSION = '0.40.2';

const BRIDGE_INSTALL = `bun add -g repo-harness@${UPGRADE_BRIDGE_VERSION} --no-cache`;

/** The command that brings a host to the bridge release; `steps` run between its installation and its update. */
export function upgradeBridgeCommand(steps: readonly string[] = [], update = `${CLI_NAME} update --version ${UPGRADE_BRIDGE_VERSION}`): string {
  return [BRIDGE_INSTALL, ...steps, update].join(' && ');
}

/** `version` was written by a release before the floor. */
export function beforeUpgradeFloor(version: string): boolean {
  return Bun.semver.order(version, DIRECT_UPGRADE_FLOOR) < 0;
}

/** The refusal of an installation from before the floor. `current` is the version that runs now. */
export function upgradeFloorRefusal(evidence: string, current: string, hasInstallState = true): string {
  const bridge = upgradeBridgeCommand(hasInstallState ? [] : [`${CLI_NAME} install --no-cli`]);
  return `${evidence}, so this installation is older than ${DIRECT_UPGRADE_FLOOR}. repo-harness ${current} changed nothing. `
    + `First run: ${bridge}. Then run: bun add -g repo-harness@${current} --no-cache && ${CLI_NAME} update`;
}
