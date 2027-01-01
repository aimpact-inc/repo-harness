import { isRecord } from '../evidence/is-record';
import { GITHUB_REPOSITORY } from '../board/github-repository';
import { decodeProjectPmConfiguration, projectPmConfigRevision, type ProjectPmSettingsView, type ProjectPmSettingsResult } from '../board/pm-configuration';

const PROJECT = String.raw`^\/api\/v1\/repositories\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})`;
export const OPERATOR_PM_CONFIGURATION_READ_ROUTE = new RegExp(String.raw`${PROJECT}\/pm-configuration\/read$`, 'u');
export const OPERATOR_PM_CONFIGURATION_APPLY_ROUTE = new RegExp(String.raw`${PROJECT}\/pm-configuration\/apply$`, 'u');
export const pmConfigurationPath = (id: string) => `/api/v1/repositories/${encodeURIComponent(id)}/pm-configuration`;

export function decodePmConfigurationView(raw: unknown, registrationId: string): ProjectPmSettingsView {
  if (!isRecord(raw) || Object.keys(raw).sort().join() !== 'config_revision,github,pm,pm_config_revision,registration_id,repository_id'
    || raw.registration_id !== registrationId || typeof raw.repository_id !== 'string' || !/^[1-9][0-9]*$/u.test(raw.repository_id)
    || !Number.isSafeInteger(Number(raw.repository_id)) || typeof raw.github !== 'string' || !GITHUB_REPOSITORY.test(raw.github)
    || raw.github !== raw.github.toLowerCase() || typeof raw.config_revision !== 'string' || !/^sha256:[0-9a-f]{64}$/u.test(raw.config_revision)) throw new Error('Invalid PM configuration view');
  const pm = raw.pm === null ? null : decodeProjectPmConfiguration(raw.pm);
  if (raw.pm !== null && pm === null || pm !== null && (pm.repository !== raw.github || String(pm.repository_database_id) !== raw.repository_id)
    || raw.pm_config_revision !== (pm === null ? null : projectPmConfigRevision(pm))) throw new Error('Invalid PM configuration identity');
  return { registration_id: registrationId, repository_id: raw.repository_id, github: raw.github, config_revision: raw.config_revision,
    pm_config_revision: raw.pm_config_revision as string | null, pm };
}

export function decodePmConfigurationResult(raw: unknown, registrationId: string): ProjectPmSettingsResult {
  if (!isRecord(raw) || typeof raw.changed !== 'boolean') throw new Error('Invalid PM configuration result');
  const { changed, ...view } = raw;
  const decoded = decodePmConfigurationView(view, registrationId);
  if (decoded.pm === null) throw new Error('Invalid PM configuration result');
  return { ...decoded, changed };
}
