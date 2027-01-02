/** The oldest installation supported by the single install/update chain. */
export const DIRECT_UPGRADE_FLOOR = '0.46.0';

export function beforeUpgradeFloor(version: string): boolean {
  return Bun.semver.order(version, DIRECT_UPGRADE_FLOOR) < 0;
}

/** Older installations are not migrated. Keep all existing files until the user has reviewed them. */
export function upgradeFloorRefusal(evidence: string, current: string): string {
  return `${evidence}, so this installation is older than ${DIRECT_UPGRADE_FLOOR}. repo-harness ${current} changed nothing. `
    + 'Preserve the existing host and project data. A fresh install in a clean host environment is required; no automatic migration is supported.';
}

/** The Desktop update of 0.46.0 kept the older version in the install state when no plugin changed. Its own install command records 0.46.0. */
export const STALE_RECORD_REPAIR = `If this host already runs rh ${DIRECT_UPGRADE_FLOOR}, only the record is old: run rh install --no-external-skills with that version, then update again.`;
