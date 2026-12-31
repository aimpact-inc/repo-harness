import { GITHUB_REPOSITORY } from '../../core/board/github-repository';
import { isAgentRuntimeId } from '../../core/board/seats-dispatch/agents-settings';
import { canonicalize } from '../../core/evidence/canonical-json';
import { isRecord } from '../../core/evidence/is-record';
import { sha256Prefixed } from '../../core/evidence/sha256';
import { containsSecret } from '../../core/security/secret-patterns';
import { readBotRegistry } from '../bot-registry';
import { readGlobalConfiguration } from './global-configuration';

/** A project PM identity is independent of a session, host or account Bot record. */
export interface ProjectPmIdentity {
  readonly repository_database_id: number;
  readonly pm_id: string;
}

/** A configured Brain preference. A matching eligible catalog entry is required before use. */
export interface ProjectPmBrain {
  readonly harness: string;
  readonly model: string;
}

/**
 * Descriptive configuration only. Neither the identity nor the Brain list
 * proves a caller's authority, grants repository access, or binds an execution.
 */
export interface ProjectPmConfiguration {
  readonly identity: ProjectPmIdentity;
  /** Canonical configured GitHub slug; not an immutable identity or current repository proof. */
  readonly repository: string;
  /** Digest of this decoded configuration entry; not a stored revision or a grant. */
  readonly revision: string;
  /** Optional account Bot attribution. It is not the PM identity or a grant. */
  readonly bot_id: string | null;
  /** The first Brain is the default; the rest are ordered alternatives. */
  readonly brains: readonly ProjectPmBrain[];
}

const ID = /^[a-z][a-z0-9-]{0,62}$/u;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,255}$/u;
const FIELDS = ['bot_id', 'brains', 'pm_id', 'repository_database_id'];
const BRAIN_FIELDS = ['harness', 'model'];
const MAX_BRAINS = 32;

export class ProjectPmConfigurationError extends Error {
  constructor(readonly code: 'project_pm_invalid' | 'project_pm_bot_unknown') {
    super(code);
    this.name = 'ProjectPmConfigurationError';
  }
}

const invalid = (): never => { throw new ProjectPmConfigurationError('project_pm_invalid'); };
const validId = (value: unknown): value is string => typeof value === 'string' && ID.test(value) && !containsSecret(value);

function decodeBrain(value: unknown): ProjectPmBrain {
  if (!isRecord(value) || Object.keys(value).sort().join() !== BRAIN_FIELDS.join()) return invalid();
  const { harness, model } = value;
  // Shape only: do not limit the persisted ID to today's harness catalog.
  // Installation, available model, capability and authorization checks belong
  // to the eventual execution boundary and must never be inferred from this list.
  if (!isAgentRuntimeId(harness) || containsSecret(harness)
    || typeof model !== 'string' || !MODEL_ID.test(model) || containsSecret(model)) return invalid();
  return Object.freeze({ harness, model });
}

function decodeEntry(repository: string, value: unknown): ProjectPmConfiguration {
  if (!isRecord(value) || Object.keys(value).sort().join() !== FIELDS.join()) return invalid();
  const { pm_id, bot_id, brains, repository_database_id } = value;
  if (!validId(pm_id) || (bot_id !== null && !validId(bot_id))
    || typeof repository_database_id !== 'number' || !Number.isSafeInteger(repository_database_id) || repository_database_id < 1) return invalid();
  if (!Array.isArray(brains) || brains.length === 0 || brains.length > MAX_BRAINS) return invalid();
  const decoded = brains.map(decodeBrain);
  if (new Set(decoded.map(brain => JSON.stringify([brain.harness, brain.model]))).size !== decoded.length) return invalid();
  const configuration = {
    identity: Object.freeze({ repository_database_id, pm_id }),
    repository,
    bot_id,
    brains: Object.freeze(decoded),
  };
  return Object.freeze({ ...configuration, revision: sha256Prefixed(canonicalize(configuration)) });
}

/**
 * Read the explicit project_pm section of the existing local config.json.
 * Keys are lowercase GitHub owner/name values. A project absent from this
 * section is unconfigured; opening a conversation does not configure it.
 * An entry without a numeric repository database ID is invalid, not adopted.
 * This reader never resolves a remote: an authorized configuration writer
 * must obtain the immutable ID from the actual GitHub repository response.
 * A caller must independently verify the actual project's repository and
 * authorize every execution, message and write. Alternatives are preferences,
 * not permission to switch or repeat an interrupted turn.
 */
export function readProjectPmConfiguration(repository: string, env: NodeJS.ProcessEnv = process.env): ProjectPmConfiguration | null {
  if (!GITHUB_REPOSITORY.test(repository)) return invalid();
  const section = readGlobalConfiguration(env).config.project_pm;
  if (section === undefined) return null;
  if (!isRecord(section)) return invalid();
  // Check the map's keys as a whole so case aliases cannot name two PMs.
  // The body and account attribution of another project are not our config.
  for (const name of Object.keys(section)) {
    if (!GITHUB_REPOSITORY.test(name) || name !== name.toLowerCase() || containsSecret(name)) return invalid();
  }
  const name = repository.toLowerCase();
  if (!Object.hasOwn(section, name)) return null;
  const entry = decodeEntry(name, section[name]);
  if (entry.bot_id !== null && !readBotRegistry(env).some(bot => bot.bot_id === entry.bot_id)) {
    throw new ProjectPmConfigurationError('project_pm_bot_unknown');
  }
  return entry;
}
