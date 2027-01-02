import { isRecord } from '../evidence/is-record';
import { GITHUB_REPOSITORY } from '../board/github-repository';
import { isLocalPmRepositoryId, isPmRepositoryId, decodePmBrainIdentity, decodeProjectPmConfiguration, projectPmConfigRevision, type PmConfiguredBrain, type ProjectPmSettingsView, type ProjectPmSettingsResult } from '../board/pm-configuration';

const PROJECT = String.raw`^\/api\/v1\/repositories\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})`;
export const OPERATOR_PM_CONFIGURATION_READ_ROUTE = new RegExp(String.raw`${PROJECT}\/pm-configuration\/read$`, 'u');
export const OPERATOR_PM_CONFIGURATION_APPLY_ROUTE = new RegExp(String.raw`${PROJECT}\/pm-configuration\/apply$`, 'u');
export const pmConfigurationPath = (id: string) => `/api/v1/repositories/${encodeURIComponent(id)}/pm-configuration`;

export function decodePmConfigurationView(raw: unknown, registrationId: string): ProjectPmSettingsView {
  if (!isRecord(raw) || Object.keys(raw).sort().join() !== 'config_revision,github,pm,pm_config_revision,registration_id,repository_id'
    || raw.registration_id !== registrationId || !isPmRepositoryId(raw.repository_id)
    || (isLocalPmRepositoryId(raw.repository_id) ? raw.github !== null : typeof raw.github !== 'string' || !GITHUB_REPOSITORY.test(raw.github) || raw.github !== raw.github.toLowerCase()) || typeof raw.config_revision !== 'string' || !/^sha256:[0-9a-f]{64}$/u.test(raw.config_revision)) throw new Error('Invalid PM configuration view');
  const pm = raw.pm === null ? null : decodeProjectPmConfiguration(raw.pm);
  if (raw.pm !== null && pm === null || pm !== null && (pm.repository !== raw.github || (pm.repository_database_id === null ? pm.local_repository_id : String(pm.repository_database_id)) !== raw.repository_id)
    || raw.pm_config_revision !== (pm === null ? null : projectPmConfigRevision(pm))) throw new Error('Invalid PM configuration identity');
  return { registration_id: registrationId, repository_id: raw.repository_id, github: raw.github as string | null, config_revision: raw.config_revision,
    pm_config_revision: raw.pm_config_revision as string | null, pm };
}

export function decodePmConfigurationResult(raw: unknown, registrationId: string): ProjectPmSettingsResult {
  if (!isRecord(raw) || typeof raw.changed !== 'boolean') throw new Error('Invalid PM configuration result');
  const { changed, ...view } = raw;
  const decoded = decodePmConfigurationView(view, registrationId);
  if (decoded.pm === null) throw new Error('Invalid PM configuration result');
  return { ...decoded, changed };
}


export type PmBrainChoice = Pick<PmConfiguredBrain, 'harness' | 'model'> & { readonly preferred: boolean };
export interface PmConfigurationDiscovery {
  readonly settings: ProjectPmSettingsView;
  readonly choices: readonly PmBrainChoice[];
  readonly default_brain: Pick<PmConfiguredBrain, "harness" | "model"> | null;
}

/** A native model list is observation, not a claim that an inference has run. */
export function decodePmBrainChoices(raw: unknown): readonly PmBrainChoice[] {
  if (!Array.isArray(raw) || raw.length > 128) throw new Error('Invalid PM Brain choices');
  const seen = new Set<string>();
  return raw.map(choice => {
    if (!isRecord(choice) || Object.keys(choice).sort().join() !== 'harness,model,preferred' || typeof choice.preferred !== 'boolean') throw new Error('Invalid PM Brain choice');
    const identity = decodePmBrainIdentity({ harness: choice.harness, model: choice.model });
    if (!identity) throw new Error('Invalid PM Brain choice');
    const key = JSON.stringify(identity);
    if (seen.has(key)) throw new Error('Duplicate PM Brain choice');
    seen.add(key);
    return { ...identity, preferred: choice.preferred };
  });
}

export function decodePmConfigurationDiscovery(raw: unknown, registrationId: string): PmConfigurationDiscovery {
  if (!isRecord(raw) || Object.keys(raw).sort().join() !== 'choices,default_brain,settings') throw new Error('Invalid PM Brain discovery');
  const settings = decodePmConfigurationView(raw.settings, registrationId);
  const default_brain = raw.default_brain === null ? null : decodePmBrainIdentity(raw.default_brain);
  if (raw.default_brain !== null && default_brain === null) throw new Error('Invalid PM default brain');
  return { settings, choices: decodePmBrainChoices(raw.choices), default_brain };
}

/** Never replace the owner's existing PM automatically; use only the explicitly configured local default when actually observed. */
export function automaticPmBrain(discovery: PmConfigurationDiscovery): PmBrainChoice | undefined {
  if (discovery.settings.pm !== null || discovery.default_brain === null) return undefined;
  const brain = discovery.default_brain;
  return discovery.choices.find(choice => choice.harness === brain.harness && choice.model === brain.model);
}
