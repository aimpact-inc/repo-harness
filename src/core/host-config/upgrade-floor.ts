/** The oldest installation supported by the single install/update chain. */
export const DIRECT_UPGRADE_FLOOR = '0.45.0';

export function beforeUpgradeFloor(version: string): boolean {
  return Bun.semver.order(version, DIRECT_UPGRADE_FLOOR) < 0;
}

/** Older installations are not migrated. Keep all existing files until the user has reviewed them. */
export function upgradeFloorRefusal(evidence: string, current: string): string {
  return `${evidence}, so this installation is older than ${DIRECT_UPGRADE_FLOOR}. repo-harness ${current} changed nothing. `
    + 'Preserve the existing host and project data. A fresh install in a clean host environment is required; no automatic migration is supported.';
}
