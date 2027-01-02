import { canonicalize } from '../evidence/canonical-json';
import { isRecord } from '../evidence/is-record';
import { sha256Prefixed } from '../evidence/sha256';
import { containsSecret } from '../security/secret-patterns';
import { GITHUB_REPOSITORY } from './github-repository';
import { isAgentRuntimeId } from './seats-dispatch/agents-settings';

const ID = /^[a-z][a-z0-9-]{0,62}$/u;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,255}$/u;
const REVISION = /^sha256:[0-9a-f]{64}$/u;
const validId = (value: unknown): value is string => typeof value === 'string' && ID.test(value) && !containsSecret(value);

export interface PmConfiguredBrain {
  readonly harness: string;
  readonly model: string;
  /** Explicit owner opt-in; omission preserves the selected native adapter default. */
  readonly approvals?: 'host';
}

/** Clone-local configuration binds the stable project and PM; it grants no execution authority. */
interface PmConfigurationCommon {

  readonly pm_id: string;
  readonly bot_id: string | null;
  readonly brains: readonly PmConfiguredBrain[];
}
export type ProjectPmConfiguration = PmConfigurationCommon & (
  | { readonly repository: string; readonly repository_database_id: number }
  | { readonly kind: 'local'; readonly repository: null; readonly repository_database_id: null; readonly local_repository_id: string }
);
export const isLocalPmRepositoryId = (value: unknown): value is string =>
  typeof value === 'string' && /^local-[0-9a-f]{64}$/u.test(value);
export const isPmRepositoryId = (value: unknown): value is string =>
  isLocalPmRepositoryId(value) || (typeof value === 'string' && /^[1-9][0-9]*$/u.test(value) && Number.isSafeInteger(Number(value)));
export const localProjectPmId = (repositoryId: string): string => `pm-local-${repositoryId.slice(6, 54)}`;

export interface ProjectPmSettingsRequest {
  readonly expected_revision: string;
  readonly local_only?: true;
  readonly brains: readonly PmConfiguredBrain[];
  /** Omitted leaves the existing Bot binding untouched. */
  readonly bot_id?: string | null;
}

export interface ProjectPmSettingsView {
  readonly registration_id: string;
  readonly repository_id: string;
  readonly github: string | null;
  /** Owner compare-and-write token, bound to this clone and registration. */
  readonly config_revision: string;
  /** Canonical runtime PM section revision; null before configuration exists. */
  readonly pm_config_revision: string | null;
  readonly pm: ProjectPmConfiguration | null;
}

export interface ProjectPmSettingsResult extends ProjectPmSettingsView {
  readonly changed: boolean;
}

/** A receipt exposes only the configured harness and model identity, never a native session. */
export function decodePmBrainIdentity(value:unknown):Pick<PmConfiguredBrain,'harness'|'model'>|null {
  return isRecord(value)&&Object.keys(value).sort().join()==='harness,model'&&isAgentRuntimeId(value.harness)&&!containsSecret(value.harness)
    &&typeof value.model==='string'&&MODEL_ID.test(value.model)&&!containsSecret(value.model)?{harness:value.harness,model:value.model}:null;
}

/** Ordered choices are configuration, not a claim of actual installed/provider capability. */
function decodeBrains(value: unknown): readonly PmConfiguredBrain[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > 32) return null;
  const keys = new Set<string>();
  const brains: PmConfiguredBrain[] = [];
  for (const brain of value) {
    if (!isRecord(brain) || !['harness,model','approvals,harness,model'].includes(Object.keys(brain).sort().join())
      || (Object.hasOwn(brain,'approvals') && brain.approvals !== 'host')) return null;
    const identity=decodePmBrainIdentity({harness:brain.harness,model:brain.model});
    if(!identity)return null;
    const key = canonicalize(identity);
    if (keys.has(key)) return null;
    keys.add(key);
    brains.push(Object.freeze({ ...identity, ...(brain.approvals === 'host' ? { approvals: 'host' as const } : {}) }));
  }
  return Object.freeze(brains);
}

export function decodeProjectPmConfiguration(value: unknown): ProjectPmConfiguration | null {
  if (!isRecord(value) || !validId(value.pm_id) || (value.bot_id !== null && !validId(value.bot_id))) return null;
  const brains = decodeBrains(value.brains);
  if (brains === null) return null;
  const common = { pm_id: value.pm_id, bot_id: value.bot_id, brains };
  if (Object.keys(value).sort().join() === 'bot_id,brains,kind,local_repository_id,pm_id,repository,repository_database_id'
    && value.kind === 'local' && value.repository === null && value.repository_database_id === null
    && isLocalPmRepositoryId(value.local_repository_id) && value.pm_id === localProjectPmId(value.local_repository_id)) {
    return Object.freeze({ ...common, kind: 'local', repository: null, repository_database_id: null, local_repository_id: value.local_repository_id });
  }
  if (Object.keys(value).sort().join() !== 'bot_id,brains,pm_id,repository,repository_database_id'
    || typeof value.repository_database_id !== 'number' || !Number.isSafeInteger(value.repository_database_id) || value.repository_database_id < 1
    || typeof value.repository !== 'string' || value.repository !== value.repository.toLowerCase() || !GITHUB_REPOSITORY.test(value.repository)) return null;
  return Object.freeze({ ...common, repository: value.repository, repository_database_id: value.repository_database_id });
}

export function decodeProjectPmSettingsRequest(value: unknown): ProjectPmSettingsRequest | null {
  if (!isRecord(value) || Object.keys(value).some(key => !['brains','expected_revision','bot_id','local_only'].includes(key))
    || (Object.hasOwn(value, 'local_only') && value.local_only !== true)
    || typeof value.expected_revision !== 'string' || !REVISION.test(value.expected_revision)) return null;
  const brains = decodeBrains(value.brains);
  if (brains === null || (Object.hasOwn(value, 'bot_id') && value.bot_id !== null && !validId(value.bot_id))) return null;
  return { expected_revision: value.expected_revision, brains, ...(value.local_only === true ? { local_only: true as const } : {}), ...(Object.hasOwn(value, 'bot_id') ? { bot_id: value.bot_id as string | null } : {}) };
}

export const projectPmConfigRevision = (pm: ProjectPmConfiguration | null): string =>
  pm === null ? 'absent' : sha256Prefixed(canonicalize(pm));

/** Stable even when a *new* clone of this same repository is configured. */
export const initialProjectPmId = (repositoryDatabaseId: number): string => `pm-${repositoryDatabaseId}`;
