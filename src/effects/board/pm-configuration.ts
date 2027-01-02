import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { canonicalize } from '../../core/evidence/canonical-json';
import { parseJsonText } from '../../core/evidence/file-syntax';
import { isRecord } from '../../core/evidence/is-record';
import { hasUniqueJsonMembers, renderJsonObjectUpdate } from '../../core/evidence/json-object-update';
import { sha256Prefixed } from '../../core/evidence/sha256';
import {
  decodeProjectPmConfiguration, decodeProjectPmSettingsRequest, initialProjectPmId, localProjectPmId, projectPmConfigRevision,
  type ProjectPmConfiguration, type ProjectPmSettingsRequest, type ProjectPmSettingsView, type ProjectPmSettingsResult,
} from '../../core/board/pm-configuration';
import { publishFileByRename, syncDirectoryDurably } from '../atomic-append';
import { isSeatContext } from './supervisor-start';
import { verifiedPmProject, type PmLocalProject, type LocalOnlyPmProject, type VerifiedPmProject } from './pm-project-identity';

export type PmConfigurationErrorCode = 'owner_required' | 'invalid_request' | 'project_unverified' | 'config_invalid'
  | 'config_is_link' | 'revision_conflict' | 'config_binding_mismatch' | 'pm_identity_conflict' | 'write_unavailable' | 'write_unknown';

export class PmConfigurationError extends Error {
  constructor(readonly code: PmConfigurationErrorCode, message: string) {
    super(message);
    this.name = 'PmConfigurationError';
  }
}

/** An optional already known logical PM identity from the same owning Supervisor; never a user-supplied id. */
export interface PmConfigurationAuthority {
  readonly knownPmId?: (repositoryId: string) => string | null;
}

interface PmDocument {
  readonly raw: string;
  readonly bytes_revision: string;
  readonly config: Record<string, unknown>;
  readonly pm: ProjectPmConfiguration | null;
  readonly config_revision: string;
}

const invalid = () => new PmConfigurationError('config_invalid', 'The project configuration must be a valid JSON object with one valid PM section.');
const linked = () => new PmConfigurationError('config_is_link', 'Project configuration requires real directories and a regular file, not a symbolic link.');
const stale = () => new PmConfigurationError('revision_conflict', 'The project configuration changed after it was read.');

function configPath(project: PmLocalProject | LocalOnlyPmProject): string {
  return join(project.config_home, 'repos', project.repo_key, 'config.json');
}

/** Readers and writers share one file and typed decoder; missing differs from an invalid existing document. */
export function readPmDocument(project: PmLocalProject | LocalOnlyPmProject): PmDocument {
  const path = configPath(project);
  for (const entry of [join(project.config_home, 'repos'), dirname(path)]) {
    const stat = lstatSync(entry, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) throw linked();
    if (stat && !stat.isDirectory()) throw invalid();
  }
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) throw linked();
  if (stat && !stat.isFile()) throw invalid();
  let bytes: Buffer | null = null;
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
    try {
      if (!fstatSync(fd).isFile()) throw invalid();
      bytes = readFileSync(fd);
    } finally { closeSync(fd); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  let raw = '{}\n';
  let config: unknown;
  try {
    if (bytes !== null) raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    config = parseJsonText(raw, path);
    if (!isRecord(config) || !hasUniqueJsonMembers(raw)) throw invalid();
  } catch { throw invalid(); }
  let pm: ProjectPmConfiguration | null = null;
  if (Object.hasOwn(config, 'pm')) {
    pm = decodeProjectPmConfiguration(config.pm);
    if (pm === null) throw invalid();
  }
  return { raw, bytes_revision: bytes === null ? 'absent' : sha256Prefixed(bytes), config, pm, config_revision: projectPmConfigRevision(pm) };
}

export function pmDocumentMatches(project: VerifiedPmProject, pm: ProjectPmConfiguration | null): boolean {
  return pm === null || (project.kind === 'local'
    ? pm.repository_database_id === null && pm.local_repository_id === project.repository_id
    : pm.repository === project.github && pm.repository_database_id === project.repository_database_id);
}

function ensureConfigDirectories(project: VerifiedPmProject): void {
  for (const dir of [join(project.config_home, 'repos'), dirname(configPath(project))]) {
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) throw linked();
    if (stat && !stat.isDirectory()) throw invalid();
    if (stat === undefined) {
      mkdirSync(dir, { mode: 0o700 });
      syncDirectoryDurably(dirname(dir));
    }
  }
}

function assertOwner(env: NodeJS.ProcessEnv): void {
  if (isSeatContext(env)) throw new PmConfigurationError('owner_required', 'Project PM configuration is an owner action, not a seat action.');
}

async function ownerProject(registrationId: string, env: NodeJS.ProcessEnv, signal: AbortSignal, localOnly = false): Promise<VerifiedPmProject> {
  assertOwner(env);
  let project: VerifiedPmProject | null = null;
  try {
    project = await verifiedPmProject(registrationId, env, signal, local => {
      const existing = readPmDocument(local).pm;
      if (existing !== null && existing.repository !== local.github) {
        throw new PmConfigurationError('config_binding_mismatch', 'The saved PM belongs to a different repository slug. Reconcile its identity explicitly.');
      }
      return true;
    }, undefined, 'write', local => {
      const existing = readPmDocument(local).pm;
      if (existing !== null && existing.repository_database_id === null) return true;
      if (localOnly && existing !== null) throw new PmConfigurationError('config_binding_mismatch', 'An existing GitHub PM is not a local-only PM.');
      return localOnly;
    });
  } catch (error) {
    if (error instanceof PmConfigurationError) throw error;
    // No cached or unqualified identity.
  }
  if (project === null) throw new PmConfigurationError('project_unverified', 'The current registered writable project and GitHub repository identity could not be verified.');
  return project;
}

function scopedDocument(project: VerifiedPmProject): PmDocument {
  let doc: PmDocument;
  try { doc = readPmDocument(project); }
  catch (error) { if (error instanceof PmConfigurationError) throw error; throw invalid(); }
  if (!pmDocumentMatches(project, doc.pm)) throw new PmConfigurationError('config_binding_mismatch', 'The saved PM belongs to a different repository ID or slug. Reconcile its identity explicitly.');
  return doc;
}

// The owner edit token additionally binds the exact registration/clone. The
// canonical PM-section revision used by the runtime remains independent.
const settingsRevision = (project: VerifiedPmProject, doc: PmDocument): string =>
  sha256Prefixed(canonicalize({ pm_revision: doc.config_revision, registration_id: project.registration_id, repo_key: project.repo_key,
    repository: project.github, repository_database_id: project.repository_database_id, ...(project.kind === 'local' ? { local_repository_id: project.repository_id } : {}) }));

function view(project: VerifiedPmProject, doc: PmDocument): ProjectPmSettingsView {
  return { registration_id: project.registration_id, repository_id: project.repository_id, github: project.github,
    config_revision: settingsRevision(project, doc), pm_config_revision: doc.pm === null ? null : doc.config_revision, pm: doc.pm };
}

/** Owner route should authenticate its own caller; this port rejects seat invocations as well. */
export async function readProjectPmSettings(registrationId: string, env: NodeJS.ProcessEnv, signal: AbortSignal, localOnly = false): Promise<ProjectPmSettingsView> {
  const project = await ownerProject(registrationId, env, signal, localOnly);
  try {
    const result = project.withCurrent(() => view(project, scopedDocument(project)));
    if (result !== null) return result;
  } catch (error) {
    if (error instanceof PmConfigurationError) throw error;
  }
  throw new PmConfigurationError('project_unverified', 'Project authorization could not be confirmed during the read.');
}

/** Native discovery observes the one verified checkout, without holding the registry lock during external model listing. */
export async function observeProjectPmSettings<T>(registrationId: string, env: NodeJS.ProcessEnv, signal: AbortSignal,
  observe: (checkout: string) => Promise<T>, localOnly = false): Promise<{ settings: ProjectPmSettingsView; observation: T }> {
  const project = await ownerProject(registrationId, env, signal, localOnly);
  const before = project.withCurrent(() => view(project, scopedDocument(project)));
  if (before === null) throw new PmConfigurationError('project_unverified', 'Project authorization changed before discovery.');
  const observation = await observe(project.checkout);
  signal.throwIfAborted();
  const settings = project.withCurrent(() => view(project, scopedDocument(project)));
  if (settings === null) throw new PmConfigurationError('project_unverified', 'Project authorization changed during discovery.');
  if (settings.config_revision !== before.config_revision) throw stale();
  return { settings, observation };
}

/** The owner edits choices, not project identity, the execution profile, or any other config section. */
export async function applyProjectPmSettings(registrationId: string, request: ProjectPmSettingsRequest, env: NodeJS.ProcessEnv,
  signal: AbortSignal, authority: PmConfigurationAuthority = {}): Promise<ProjectPmSettingsResult> {
  assertOwner(env);
  const decoded = decodeProjectPmSettingsRequest(request);
  if (decoded === null) throw new PmConfigurationError('invalid_request', 'Provide the expected revision and unique ordered Brain choices.');
  const project = await ownerProject(registrationId, env, signal, decoded.local_only === true);
  if (project.kind === 'local' && decoded.brains.some(brain => brain.approvals === 'host')) throw new PmConfigurationError('invalid_request', 'Local PM supports native runtime approval policy only.');
  let renameAttempted = false;
  try {
    const result = project.withCurrent(stillCurrent => {
      const doc = scopedDocument(project);
      if (settingsRevision(project, doc) !== decoded.expected_revision) throw stale();
      const fields = { bot_id: decoded.bot_id === undefined ? doc.pm?.bot_id ?? null : decoded.bot_id, brains: decoded.brains };
      const pm: ProjectPmConfiguration = project.kind === 'local'
        ? { ...fields, kind: 'local', repository: null, repository_database_id: null, local_repository_id: project.repository_id,
          pm_id: doc.pm?.pm_id ?? localProjectPmId(project.repository_id) }
        : { ...fields, repository: project.github, repository_database_id: project.repository_database_id,
          pm_id: doc.pm?.pm_id ?? initialProjectPmId(project.repository_database_id) };
      let known: string | null | undefined;
      try { known = authority.knownPmId?.(project.repository_id); }
      catch { throw new PmConfigurationError('project_unverified', 'The known logical PM identity could not be checked.'); }
      if (known !== undefined && known !== null && known !== pm.pm_id) {
        throw new PmConfigurationError('pm_identity_conflict', 'This repository has a different known logical PM identity. Reconcile it before changing this clone.');
      }
      const revision = projectPmConfigRevision(pm);
      if (revision === doc.config_revision) {
        if (!stillCurrent()) throw new PmConfigurationError('project_unverified', 'Project authorization changed during the edit.');
        const observed = scopedDocument(project);
        if (observed.bytes_revision !== doc.bytes_revision) throw stale();
        return { ...view(project, observed), changed: false };
      }
      const bytes = Buffer.from(renderJsonObjectUpdate(doc.raw, { ...doc.config, pm }), 'utf8');
      const path = configPath(project);
      ensureConfigDirectories(project);
      publishFileByRename(path, bytes, `${path}.tmp-${randomUUID()}`, () => {
        if (!stillCurrent()) throw new PmConfigurationError('project_unverified', 'Project authorization changed before the write.');
        if (scopedDocument(project).bytes_revision !== doc.bytes_revision) throw stale();
        renameAttempted = true;
      });
      const observed = scopedDocument(project);
      if (observed.config_revision !== revision || observed.bytes_revision !== sha256Prefixed(bytes)) {
        throw new PmConfigurationError('write_unknown', 'The saved project configuration could not be verified.');
      }
      return { ...view(project, observed), changed: true };
    });
    if (result === null) throw new PmConfigurationError('project_unverified', 'Project authorization changed before the write.');
    return result;
  } catch (error) {
    if (renameAttempted) throw new PmConfigurationError('write_unknown', 'The project configuration may have changed. Read the actual settings before retrying.');
    if (error instanceof PmConfigurationError) throw error;
    throw new PmConfigurationError('write_unavailable', 'The project configuration could not be written. No settings were replaced.');
  }
}
