import generated from './pm-brain-catalog.generated.json';
import { isAgentRuntimeId } from '../board/seats-dispatch/agents-settings';

export const OPERATOR_PM_BRAIN_CATALOG_PATH = '/api/v1/settings/pm-brains' as const;

export interface PmBrainCatalogEntry {
  readonly id: string;
  readonly label: string;
  readonly group: 'default' | 'opt_in' | 'community';
  /** Package registration is not an installation or a provider allowance. */
  readonly deployment: 'adapter_in_package' | 'host_dependency' | 'host_configuration';
}

export interface PmBrainCatalog {
  readonly protocol: 1;
  readonly kind: 'pm_brain_catalog';
  readonly source: '@botiverse/oar';
  readonly version: string;
  /** This catalog enumerates candidates, not verified models or runnable sessions. */
  readonly eligibility: 'not_checked';
  readonly entries: readonly PmBrainCatalogEntry[];
}

/** The single build projection of OAR's catalog. Neither reading it nor
 * selecting an ID verifies installation, model, permission or quota.
 * Do not feed this list into the worker/review agent settings writer.
 */
export function readPmBrainCatalog(): PmBrainCatalog {
  if (generated.protocol !== 1 || generated.kind !== 'pm_brain_catalog' || generated.source !== '@botiverse/oar' || generated.eligibility !== 'not_checked' || generated.version.trim() === '') throw new Error('PM Brain catalog invalid');
  const ids = new Set<string>();
  const entries = generated.entries.map(entry => {
    if (!isAgentRuntimeId(entry.id) || ids.has(entry.id) || entry.label.trim() === ''
      || !['default', 'opt_in', 'community'].includes(entry.group)
      || !['adapter_in_package', 'host_dependency', 'host_configuration'].includes(entry.deployment)) {
      throw new Error('PM Brain catalog invalid');
    }
    ids.add(entry.id);
    return Object.freeze({ ...entry }) as PmBrainCatalogEntry;
  });
  return { protocol: 1, kind: 'pm_brain_catalog', source: '@botiverse/oar', version: generated.version, eligibility: 'not_checked', entries };
}
