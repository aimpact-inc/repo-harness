import { accessSync, closeSync, constants, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { sha256Hex, sha256Prefixed } from '../../core/evidence/sha256';
import { parseJsonText } from '../../core/evidence/file-syntax';
import { isRecord } from '../../core/evidence/is-record';
import { publishFileByRename, retryWindowsSharingRace, syncDirectoryDurably } from '../atomic-append';
import { ensureSelfIgnoringDirectory } from '../self-ignoring-directory';
import { planFile, type FilePlan, type PlannedFragment } from '../../core/host-config/plan';
import { fileFormatOf, fragmentFormat, type FragmentFormat } from '../../core/host-config/registry';
import { isMarkedBlockSelector } from '../../core/host-config/marked-block';
import { hostConfigRepositoryKey } from '../git/repository-identity';
import {
  HOST_CONFIG_LEDGER_PROTOCOL,
  HostConfigError,
  expectedFromCommitted,
  sameExpected,
  type ExpectedFile,
  type CodegraphRetiredMarker,
  type CodegraphRetirementHost,
  type FileBaseline,
  type FileCommitted,
  type FileFormat,
  type FileRecord,
  type FileRecordKind,
  type FragmentEdit,
  type FragmentRecord,
  type FragmentRequest,
  type HostConfigBackupPolicy,
  EMPTY_LEDGER,
  type HostConfigLedger,
  type HostPath,
  type PathCommitted,
  type PathRecord,
  type RetiredMaterial,
  type Sha256,
  type SkippedOverride,
  type ToolId,
  type ToolRecord,
} from '../../core/host-config/types';
import { insertUserPathEntry, listsUserPathEntry, type UserPathPort } from '../../core/host-config/path-entry';
import { loadSkillSurfaceCatalog } from '../../core/skill-surface/bundled-catalog';
import { facadesForSelection, hostSkillPlacements } from '../../core/skill-surface/catalog';
import { INSTALL_PROFILES } from '../../core/skill-surface/plugin-manifest';
import {
  createDirectories,
  ensurePrivateDirectory,
  expectedOf,
  hostConfigPaths,
  missingDirectories,
  observeFile,
  parseSnapshotLedger,
  hostPathKey,
  pathRecordOf,
  putVault,
  readLedger,
  readProjectedLedger,
  readVault,
  vaultPath,
  removeCreatedDirectories,
  removeTarget,
  replaceTarget,
  resolveHostPath,
  validPathRecord,
  writeLedger,
  writeLedgerBytes,
  type HostConfigPaths,
} from './store';
import { isPathInside } from '../path-containment';
import { antigravityAgentRoot, antigravitySkillRoot, bunGlobalPackageRoot, resolvesIntoGlobalPackage, syncSkillRoots } from '../host-skill-roots';
import { requireHome } from '../repo-harness-home';
import { jsonFragment } from '../../core/host-config/json-fragment';
import { CODEGRAPH_MCP_SELECTOR } from '../../core/host-config/claude-config';
import { antigravityDirMatches, canonicalAntigravityDir, pathRecordHostRoot, pathRecordIsCurrent, pathRecordProof } from './path-records';
import {
  discardStagedEntry,
  hasPreimage,
  isEntryIdentity,
  keepPreimage,
  matchesRecordedEntryIdentity,
  observeEntryIdentity,
  observePathEntry,
  pathRecordContentHolds,
  pathRecordEntry,
  preimagePath,
  publishPathEntry,
  removePathEntry,
  restorePreimage,
  sameCommitted,
  stagePathEntry,
  type EntryIdentityMatch,
  type PathEntry,
} from './whole-path';
import { locatedText, observeDeclaredFragments, settleDelegatedFragments, type HostConfigFragmentDeclaration, type HostConfigUnattributedDiff } from './delegated';
import { validCodegraphRetiredMarker } from './ledger-validation';
import { activeHostConfigFileTransaction, restoreHostConfigFiles, snapshotHostConfigWrite } from './transaction-files';

export interface HostConfigFileChange {
  readonly path: string;
  readonly fragments: readonly FragmentRequest[];
  /** An earlier rh version wrote this path before the ledger existed. */
  readonly baselineUnknown?: boolean;
  /** Default `whole-file`. */
  readonly backup?: HostConfigBackupPolicy;
}

export interface HostConfigApplyResult {
  readonly written: readonly string[];
  readonly skipped: readonly SkippedOverride[];
}

export interface HostConfigDelegateResult {
  /** The path-record keys whose entry the writer changed, and the files whose declared fragment records changed. */
  readonly changed: readonly string[];
  /** The declared files that the writer changed outside their declared fragments. */
  readonly unattributed: readonly HostConfigUnattributedDiff[];
}

/** A whole path, the declared fragments of a shared host file (the `delegated` strategy, #2852), or a shared tool (#2853). */
export type HostConfigDelegateDeclaration = HostConfigPathDeclaration | HostConfigFragmentDeclaration | HostConfigToolDeclaration;

function isFragmentDeclaration(declaration: HostConfigDelegateDeclaration): declaration is HostConfigFragmentDeclaration {
  return 'selectors' in declaration;
}

function isToolDeclaration(declaration: HostConfigDelegateDeclaration): declaration is HostConfigToolDeclaration {
  return 'tool' in declaration;
}

/**
 * The entries of a shared tool in its install directory, outside the host
 * roots (#2853). The writer gets the directory, links followed. An entry that
 * the writer creates gets a tool record; a recorded entry that still held its
 * recorded bytes follows the writer; an entry that existed with no record is
 * never claimed.
 */
export interface HostConfigToolDeclaration {
  readonly tool: ToolId;
  readonly version: string;
  readonly directory: string;
  readonly entries: readonly string[];
}

/** A tool entry that is gone now, so its record goes (`releaseAbsentTools`). */
export interface HostConfigToolRevertEntry {
  readonly tool: ToolId;
  readonly path: string;
  readonly action: 'already_absent';
}

/** The label of the user PATH entry in a tool release. */
export const userPathLabel = (entry: string): string => `HKCU\\Environment\\Path: ${entry}`;

/** One whole entry for the gate to write at a host path, owned by `owner` (`core` or a plugin id). */
export interface HostConfigPathWrite {
  readonly path: string;
  readonly owner: string;
  readonly entry: PathEntry;
  /**
   * The user's word to replace a file that rh does not own (`--force`): the
   * gate keeps that file in the vault first and records `replaced`.
   */
  readonly replace?: boolean;
  /** The file that the caller planned from: the gate writes and keeps a vault copy only while the entry still holds these bytes. */
  readonly expected?: Sha256;
}

/** A host path that an out-of-process writer may write, owned by `owner`. */
export interface HostConfigPathDeclaration {
  readonly path: string;
  readonly owner: string;
  /** As in `HostConfigPathWrite`: the writer may replace a file that rh does not own. */
  readonly replace?: boolean;
  /**
   * The exact link target that makes an unrecorded link rh's: the gate adopts
   * the path only while no record names it and the link still holds this target.
   */
  readonly adopt?: string;
}

export interface HostConfigPathOptions {
  /**
   * The runtime transaction directory. Before the gate replaces or removes an
   * entry that rh owns, it keeps a copy here, so a rollback of the transaction
   * can put it back; the transaction deletes the directory at commit.
   */
  readonly transaction?: string;
  /**
   * Where a write puts its bytes before the rename onto `target`; by default
   * a name beside the target. The repository scope stages in a guarded rh
   * directory instead, so a kill leaves no copy that Git can stage (#2854).
   */
  readonly stage?: (target: string) => string;
}


export interface HostConfigRevertEntry {
  readonly path: string;
  /**
   * `released`: the file already equals its backup (rh's fragments were its
   * text), so only the records go. `already_absent`: the file is missing, so
   * only its records go. `kept_edited`: the file and its records stay because
   * the file is not as rh recorded it. `failed`: the reverted bytes would not
   * equal the known baseline, so nothing is written and every record and
   * vault copy stays.
   */
  readonly action: 'removed' | 'restored' | 'text_removed' | 'released' | 'already_absent' | 'kept_edited' | 'failed';
  /** The selectors of the fragments that stay in a kept file. */
  readonly kept?: readonly string[];
  /** The selectors whose lookup was refused or unreadable during revert (unparseable file, ambiguous entry, unsupported spelling). */
  readonly uninspected?: readonly string[];
  /** The selectors whose text changes in a file that also keeps edited fragments. */
  readonly changed?: readonly string[];
  /** The vault copy of the file that rh replaced, when a kept record has one: the user's way back. */
  readonly vault?: string;
  /**
   * `proved`: the result was checked equal to the file before rh. `unknown`:
   * rh has no record of the file before it, so equality cannot be proved.
   */
  readonly baseline?: 'proved' | 'unknown';
  /**
   * With `kept_edited`: `host_config_entry_replaced` when the path holds rh's bytes in another file-system entry (a copy or a
   * restore), `host_config_identity_missing` when its record has no identity (#3266).
   */
  readonly code?: 'host_config_restore_mismatch' | 'host_config_entry_replaced' | 'host_config_identity_missing' | 'host_config_entry_absent' | 'host_config_retired_link';
}

/** A fragment that an earlier rh version wrote, as its old record names it. */
export interface AdoptedFragment {
  readonly owner: string;
  readonly selector: string;
  readonly kind: FragmentRecord['kind'];
  readonly inserted: string;
  readonly preimage?: string;
  readonly historical_ownership?: FragmentRecord['historical_ownership'];
}

/**
 * One-shot migration of a file that an earlier rh version wrote before the
 * ledger existed. `backup` is the file before rh, rebuilt from the old record.
 * The kind is `created` when `backup` is null, unless the migration names
 * `text_block` for a file that rh only added to and keeps no copy of.
 */
export interface HostConfigAdoption {
  readonly kind?: 'created' | 'text_block';
  readonly backup: Buffer | null;
  readonly fragments: readonly AdoptedFragment[];
  readonly externalChange: boolean;
}

export interface HostConfigRevertOptions {
  /** Report what the revert would do and write nothing. */
  readonly dryRun?: boolean;
  /** Take out only the fragments of this owner; the file records stay. */
  readonly owner?: string;
  /** Take out only the fragments at these selectors; the file records stay. */
  readonly selectors?: readonly string[];
  /** Require each requested file that exists to be a readable JSON object, even without records. */
  readonly requireJsonObject?: boolean;
}

export interface HostConfigGateOptions {
  readonly env?: NodeJS.ProcessEnv;
  /**
   * A dry run or a preview: the gate reads the ledger as the schema move would
   * leave it (`readProjectedLedger`), every revert is a dry run, and every
   * other write is refused.
   */
  readonly preview?: boolean;
}

/** The result of `removeEditedBlock`: the vault path of the whole-file copy; null in a dry run. */
export interface HostConfigBlockRemoval {
  readonly path: string;
  readonly selector: string;
  readonly recovery: string | null;
}

export interface HostConfigPlannedPath {
  readonly path: string;
  readonly key: string;
  readonly host: PathRecord['host'];
  readonly action: 'create' | 'update' | 'unchanged';
}

export interface HostConfigPathPlan {
  readonly entries: readonly HostConfigPlannedPath[];
  readonly refusals: readonly Error[];
}

export interface HostConfigGate {
  apply(changes: readonly HostConfigFileChange[]): HostConfigApplyResult;
  /**
   * Read-only preflight and action planner for whole-path writes, using the
   * same admission, overlap, link-boundary, and ownership checks as
   * `writePaths` without writing anything to disk.
   */
  planPaths(writes: readonly HostConfigPathWrite[]): HostConfigPathPlan;
  /**
   * Write whole entries (a file, a link, a directory tree) and record each as
   * a path record before it is published. An existing path must be rh's (a
   * current record of the same owner), an adoptable host symlink, or
   * a file under `replace`, which goes to the vault first.
   */
  writePaths(writes: readonly HostConfigPathWrite[], options?: HostConfigPathOptions): readonly string[];
  /**
   * Only for out-of-process writers: `run` gets one destination per
   * declaration, in order: the path-record key of a whole path (parent links
   * followed, leaf kept), and the file of a fragment declaration (links
   * followed). The gate keeps the files that `replace` lets the writer replace
   * in the vault before `run`, and records each entry that the writer changed
   * after it, and each adopted link also when the writer left it unchanged. A
   * changed path that rh did not own and that `replace` did not allow is
   * reported and not recorded. A fragment declaration records only the
   * declared fragments by `settleDelegatedFragments`; a change outside them is
   * returned in `unattributed` and marks the file `external_change`, so no
   * revert restores or removes the whole file. A failed `run` still gets its
   * records, so that a transaction rollback can undo them, and then throws.
   */
  delegate(declared: readonly HostConfigDelegateDeclaration[], run: (destinations: readonly string[]) => void, options?: HostConfigPathOptions): HostConfigDelegateResult;
  /**
   * Append `entry` to the user `Path` value for a tool that has a record,
   * unless an entry already lists it. The tool record gets the exact text
   * before the write; a failed write takes it out again.
   */
  addUserPathEntry(tool: ToolId, entry: string, port: UserPathPort): 'listed' | 'added';
  /**
   * Release each tool entry that is gone now: a file, link or tree that is
   * absent, a created directory that is absent, and, with `port`, a user PATH
   * entry that no entry of the value lists. A target that comes back later is
   * then not rh's. A dry run (or a preview gate) reports and writes nothing.
   */
  releaseAbsentTools(port: (() => UserPathPort) | null, options?: { readonly dryRun?: boolean }): readonly HostConfigToolRevertEntry[];
  /**
   * Undo the path records of the named paths, which the caller takes from the
   * records that may grant a removal (`readPathRecords`): a `created` entry goes
   * while it is current, a `replaced` file gets the user file back while it
   * still holds rh's bytes, and a `user_managed` record is released. A changed
   * entry stays with its record and is reported `kept_edited`. Retirement
   * releases edited created claims and keeps unresolved replaced claims with
   * their vault paths.
   */
  revertPaths(paths: readonly string[], options?: WholePathRevertOptions): readonly HostConfigRevertEntry[];
  /** Prune recorded Antigravity agent directories in the caller's plan after its transaction commits. */
  cleanupAntigravityAgentDirectories(directories: readonly string[]): void;
  /**
   * The user's word that they keep each file in `kept`: its record becomes
   * `user_managed` with the file's current hash. Every other `user_managed`
   * record of a path in `scope` goes. `kept` must be inside `scope`.
   */
  keepUserPaths(owner: string, scope: readonly string[], kept: readonly string[]): void;
  /**
   * One-shot migration: rh's current file at `path` replaced the user file
   * `backup` before the ledger had path records. The backup goes to the vault
   * and the record becomes `replaced`. The path must have no record or a
   * current `created` record of `owner`. The transaction records the import so that
   * a rollback can undo it without replacing the live file.
   */
  adoptReplacedPath(path: string, owner: string, backup: Buffer, transaction?: string): void;
  /**
   * Undo rh's recorded writes, for the named paths or for all; a path without
   * a record is not touched. With an owner or selector filter, only the
   * matching fragments go, by the per-fragment rule.
   */
  revert(paths?: readonly string[], options?: HostConfigRevertOptions): readonly HostConfigRevertEntry[];
  /**
   * Record a file that has no record, with `baseline.state: unknown` and
   * `committed` set to the current file. It writes no host file. A path that
   * already has a record keeps it (`recorded`), so a migration can run again.
   */
  adopt(path: string, adoption: HostConfigAdoption): 'adopted' | 'recorded';
  /**
   * Take out text that no fragment record names (a hook entry that an earlier
   * rh version wrote) from a file that hashes to `expectedSha256`. Each removal
   * gets the content after the removals before it and must return a pure
   * deletion of text in it. The file before goes to the vault as the record's
   * `external_backup`, and no fragment record is added: a revert never puts
   * the removed text back. The hash of the written file, or null when the
   * removals change nothing.
   */
  removeUnrecordedText(path: string, expectedSha256: Sha256, removals: readonly ((content: string) => FragmentEdit)[]): Sha256 | null;
  /** The fragment records of one path, its links followed. */
  recorded(path: string): readonly FragmentRecord[];
  /**
   * The user's word to take out the one recorded marked block of `path`, also
   * when the user edited it. The whole file goes to the vault as a recovery
   * copy, recorded before the write; GC never deletes it.
   */
  removeEditedBlock(path: string, options?: { readonly dryRun?: boolean }): HostConfigBlockRemoval;
  /**
   * Record durable per-host proof in the ledger that the one-shot CodeGraph
   * host-config retirement ran for `host` in `release`. Requires an active
   * host-config file transaction so rollback leaves no marker. Returns `true`
   * when written and `false` when the host already carries a marker.
   */
  recordCodegraphRetired(host: CodegraphRetirementHost, release: string, options?: { readonly at?: string }): boolean;
}

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** The one strict UTF-8 reading of a host file: a planner that edits its text reads it the same way. */
export function decode(bytes: Buffer | null, path: string): string {
  try { return bytes === null ? '' : UTF8.decode(bytes); }
  catch { throw new HostConfigError('host_config_invalid_state', `not UTF-8 text: ${path}`); }
}

export const ANTIGRAVITY_HOOK_SELECTOR = 'repo-harness';

function antigravityHooksPathAt(home: string): string {
  return join(home, '.gemini', 'config', 'hooks.json');
}

function antigravityGlobalRulesPathAt(home: string): string {
  return join(home, '.gemini', 'config', 'AGENTS.md');
}

function antigravityMcpConfigPathAt(home: string): string {
  return join(home, '.gemini', 'config', 'mcp_config.json');
}

export function antigravityHooksPath(env: NodeJS.ProcessEnv): string {
  return antigravityHooksPathAt(requireHome(env));
}

export function antigravityGlobalRulesPath(env: NodeJS.ProcessEnv): string {
  return antigravityGlobalRulesPathAt(requireHome(env));
}

export function antigravityMcpConfigPath(env: NodeJS.ProcessEnv): string {
  return antigravityMcpConfigPathAt(requireHome(env));
}

export function antigravitySkillsDirPath(env: NodeJS.ProcessEnv): string {
  return antigravitySkillRoot(requireHome(env));
}

export function antigravityAgentsDirPath(env: NodeJS.ProcessEnv): string {
  return antigravityAgentRoot(requireHome(env));
}

/** Canonicalize HOME only. The configuration entries below it must never resolve through links. */
export function antigravityHostPath(env: NodeJS.ProcessEnv, paths = hostConfigPaths(env)): HostPath {
  return antigravityHooksPathAt(resolveHostPath(paths, requireHome(env))) as HostPath;
}

export function antigravityGlobalRulesHostPath(env: NodeJS.ProcessEnv, paths = hostConfigPaths(env)): HostPath {
  return antigravityGlobalRulesPathAt(resolveHostPath(paths, requireHome(env))) as HostPath;
}

export function antigravityMcpConfigHostPath(env: NodeJS.ProcessEnv, paths = hostConfigPaths(env)): HostPath {
  return antigravityMcpConfigPathAt(resolveHostPath(paths, requireHome(env))) as HostPath;
}

export function antigravitySkillsDirHostPath(env: NodeJS.ProcessEnv, paths = hostConfigPaths(env)): HostPath {
  return canonicalAntigravityDir(resolveHostPath(paths, requireHome(env)), 'skills') as HostPath;
}

export function antigravityAgentsDirHostPath(env: NodeJS.ProcessEnv, paths = hostConfigPaths(env)): HostPath {
  return canonicalAntigravityDir(resolveHostPath(paths, requireHome(env)), 'agents') as HostPath;
}

export class AntigravityHooksPathError extends Error {
  readonly code = 'antigravity_hooks_path_linked';

  constructor(entry: string, kind: 'regular file' | 'directory') {
    super(`antigravity_hooks_path_linked: expected a ${kind} at ${entry} without a symbolic link`);
    this.name = 'AntigravityHooksPathError';
  }
}

export function checkAntigravityPath(path: string, leafKind: 'regular file' | 'directory' = 'regular file'): void {
  checkUnlinkedHostPath(path, leafKind, (entry, kind) => new AntigravityHooksPathError(entry, kind));
}

function checkUnlinkedHostPath(path: string, leafKind: 'regular file' | 'directory',
  error: (entry: string, kind: 'regular file' | 'directory') => Error): void {
  for (const entry of [dirname(dirname(path)), dirname(path), path]) {
    const stat = lstatSync(entry, { throwIfNoEntry: false });
    const expected = entry === path ? leafKind : 'directory';
    if (stat && (expected === 'regular file' ? !stat.isFile() : !stat.isDirectory())) throw error(entry, expected);
  }
}

interface AntigravityGuardedPaths {
  readonly hooks: HostPath;
  readonly hooksRequested: string;
  readonly rules: HostPath;
  readonly rulesRequested: string;
  readonly mcp: HostPath;
  readonly mcpRequested: string;
  readonly skillsDir: HostPath;
  readonly skillsDirRequested: string;
  readonly agentsDir: HostPath;
  readonly agentsDirRequested: string;
}

function antigravityGuardedPaths(env: NodeJS.ProcessEnv, paths: HostConfigPaths): AntigravityGuardedPaths {
  const home = requireHome(env);
  const resolvedHome = resolveHostPath(paths, home);
  let cachedSkillsDir: HostPath | null = null;
  let cachedAgentsDir: HostPath | null = null;
  return {
    hooks: antigravityHooksPathAt(resolvedHome) as HostPath,
    hooksRequested: antigravityHooksPathAt(home),
    rules: antigravityGlobalRulesPathAt(resolvedHome) as HostPath,
    rulesRequested: antigravityGlobalRulesPathAt(home),
    mcp: antigravityMcpConfigPathAt(resolvedHome) as HostPath,
    mcpRequested: antigravityMcpConfigPathAt(home),
    skillsDirRequested: antigravitySkillRoot(home),
    agentsDirRequested: antigravityAgentRoot(home),
    get skillsDir(): HostPath {
      return (cachedSkillsDir ??= canonicalAntigravityDir(resolvedHome, 'skills') as HostPath);
    },
    get agentsDir(): HostPath {
      return (cachedAgentsDir ??= canonicalAntigravityDir(resolvedHome, 'agents') as HostPath);
    },
  };
}

function checkAntigravityParentDir(entry: string): void {
  const stat = lstatSync(entry, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new AntigravityHooksPathError(entry, 'directory');
}

function checkAntigravityGuardedRecord(key: string, antigravity: Pick<AntigravityGuardedPaths, 'skillsDir' | 'agentsDir'>): void {
  const skillsDir = antigravity.skillsDir;
  if (key !== skillsDir && (isPathInside(skillsDir, key) || antigravityDirMatches(skillsDir, dirname(key)))) {
    checkAntigravityPath(skillsDir, 'directory');
    return;
  }
  const agentsDir = antigravity.agentsDir;
  if (key !== agentsDir && (isPathInside(agentsDir, key)
    || antigravityDirMatches(agentsDir, dirname(key))
    || antigravityDirMatches(agentsDir, dirname(dirname(key))))) {
    checkAntigravityPath(agentsDir, 'directory');
    if (dirname(key) !== agentsDir && !antigravityDirMatches(agentsDir, dirname(key))) {
      checkAntigravityParentDir(dirname(key));
    }
    return;
  }
  // An unexpected out-of-root Antigravity key fails closed against both guarded roots.
  checkAntigravityPath(skillsDir, 'directory');
  checkAntigravityPath(agentsDir, 'directory');
}

/** Guard an Antigravity path record against its own root (`skillsDir` vs `agentsDir`). */
export function checkAntigravityRecordPath(key: string, env: NodeJS.ProcessEnv, paths = hostConfigPaths(env)): void {
  checkAntigravityGuardedRecord(key, {
    skillsDir: antigravitySkillsDirHostPath(env, paths),
    agentsDir: antigravityAgentsDirHostPath(env, paths),
  });
}

function isAntigravityContainerDir(directory: string, antigravity: AntigravityGuardedPaths): boolean {
  const configDir = dirname(antigravity.hooks);
  const geminiDir = dirname(configDir);
  return directory === configDir
    || directory === geminiDir
    || directory.toLowerCase() === configDir.toLowerCase()
    || directory.toLowerCase() === geminiDir.toLowerCase();
}

function isAntigravitySkillsDirectoryPath(directory: string): boolean {
  const configDir = dirname(directory);
  const geminiDir = dirname(configDir);
  return basename(directory).toLowerCase() === 'skills'
    && basename(configDir).toLowerCase() === 'config'
    && basename(geminiDir).toLowerCase() === '.gemini';
}

function isAntigravityAgentsDirectoryPath(directory: string): boolean {
  const configDir = dirname(directory);
  const geminiDir = dirname(configDir);
  return basename(directory).toLowerCase() === 'agents'
    && basename(configDir).toLowerCase() === 'config'
    && basename(geminiDir).toLowerCase() === '.gemini';
}

/** True for `~/.gemini/config/agents` or a direct seat-agent child directory beneath it (pure lexical check). */
function isAntigravityAgentContainerDir(directory: string): boolean {
  return isAntigravityAgentsDirectoryPath(directory) || isAntigravityAgentsDirectoryPath(dirname(directory));
}

function antigravityAgentDirIdentities(
  recordedDirs: readonly string[],
  createdIdentities: Readonly<Record<string, string>>,
  antigravity?: AntigravityGuardedPaths,
): Record<string, string> {
  if (!antigravity) return {};
  const identities: Record<string, string> = {};
  for (const directory of recordedDirs) {
    if (isAntigravityAgentContainerDir(directory) && createdIdentities[directory] !== undefined) {
      identities[directory] = createdIdentities[directory]!;
    }
  }
  return identities;
}

function observeDirectoryIdentities(directories: readonly string[]): Record<string, string> {
  const identities: Record<string, string> = {};
  for (const directory of directories) {
    const identity = observeEntryIdentity(directory);
    if (identity !== null) identities[directory] = identity;
  }
  return identities;
}

const REMOVED_DIRECTORIES_FILE = 'host-config-removed-directories.json';
const RELEASED_PATH_CLAIMS_FILE = 'host-config-released-path-claims.json';

function readTransactionPathSet(transaction: string, fileName: string): Set<string> {
  const path = join(transaction, fileName);
  const { observation, bytes } = observeFile(path);
  if (!observation.existed) return new Set();
  if (bytes === null) throw new HostConfigError('host_config_invalid_state', `invalid transaction path marker: ${path}`);
  let parsed: unknown;
  try { parsed = JSON.parse(bytes.toString('utf8')); } catch {
    throw new HostConfigError('host_config_invalid_state', `invalid transaction path marker: ${path}`);
  }
  if (!Array.isArray(parsed) || !parsed.every((entry): entry is string => typeof entry === 'string' && isAbsolute(entry))) {
    throw new HostConfigError('host_config_invalid_state', `invalid transaction path marker: ${path}`);
  }
  return new Set(parsed);
}

function appendTransactionPathSet(transaction: string, fileName: string, pathsToAdd: readonly string[]): void {
  if (pathsToAdd.length === 0) return;
  const recorded = readTransactionPathSet(transaction, fileName);
  let changed = false;
  for (const entry of pathsToAdd) {
    if (!recorded.has(entry)) {
      recorded.add(entry);
      changed = true;
    }
  }
  if (!changed) return;
  mkdirSync(transaction, { recursive: true, mode: 0o700 });
  const marker = join(transaction, fileName);
  publishFileByRename(marker, Buffer.from(JSON.stringify([...recorded])), `${marker}.${randomUUID()}.tmp`);
}

/** Record ledger-only path claim releases in the active transaction so rollback restores their snapshot claims without writing disk. */
export function recordReleasedPathClaims(transaction: string, keys: readonly string[]): void {
  appendTransactionPathSet(transaction, RELEASED_PATH_CLAIMS_FILE, keys);
}

function cleanupCreatedDirectories(
  paths: HostConfigPaths,
  state: HostConfigLedger,
  attempted: readonly string[],
  antigravity?: AntigravityGuardedPaths,
  transaction?: string,
): void {
  const requireIdentity = antigravity ? isAntigravityAgentContainerDir : undefined;
  const sorted = [...new Set(attempted)].sort((a, b) => b.length - a.length);
  const resolved = new Set<string>();
  const persist = () => {
    const nextDirectories = state.directories.filter((directory) => !resolved.has(directory));
    writeLedger(paths, withDirectoryIdentities(state, nextDirectories, state.directory_identities ?? {}));
  };
  try {
    for (const directory of sorted) {
      const existed = lstatSync(directory, { throwIfNoEntry: false }) !== undefined;
      const kept = removeCreatedDirectories([directory], { identities: state.directory_identities, requireIdentity });
      if (kept.length === 0) {
        resolved.add(directory);
        // Record each successful removal immediately so rollback still recreates it if a later rmdir throws.
        if (transaction && existed && !lstatSync(directory, { throwIfNoEntry: false })) {
          appendTransactionPathSet(transaction, REMOVED_DIRECTORIES_FILE, [directory]);
        }
      }
    }
  } catch (error) {
    if (resolved.size > 0) {
      try { persist(); } catch { /* Transaction marker already recorded removed directories for rollback. */ }
    }
    throw error;
  }
  persist();
}

function withDirectoryIdentities(
  ledger: HostConfigLedger,
  directories: readonly string[],
  identities: Readonly<Record<string, string>>,
): HostConfigLedger {
  const remaining = new Set(directories);
  const filtered = Object.fromEntries(
    Object.entries(identities).filter(([directory]) => remaining.has(directory)),
  );
  if (Object.keys(filtered).length === 0) {
    const { directory_identities: _omitted, ...rest } = ledger;
    return { ...rest, directories };
  }
  return { ...ledger, directories, directory_identities: filtered };
}

// Pi 1.6.0 resource-loader.js, loadContextFileFromDir, selects the first readable regular file.
const PI_CONTEXT_OVERRIDE = 'AGENTS.override.md';
const PI_CONTEXT_FILE = 'AGENTS.md';
const PI_CONTEXT_FALLBACKS = ['AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD'] as const;

export function piGlobalRulesPathAt(home: string): string {
  return join(home, '.pi', 'agent', PI_CONTEXT_FILE);
}

function readablePiContext(path: string): boolean {
  try {
    if (!statSync(path, { throwIfNoEntry: false })?.isFile()) return false;
    accessSync(path, constants.R_OK);
    return true;
  } catch { return false; }
}

function piContextFallback(path: string, omit?: string): string | undefined {
  return PI_CONTEXT_FALLBACKS.map(name => join(dirname(path), name)).find(candidate =>
    readablePiContext(candidate) && (omit === undefined || realpathSync.native(candidate) !== omit));
}

function piContextOverride(path: string): string | undefined {
  const override = join(dirname(path), PI_CONTEXT_OVERRIDE);
  return readablePiContext(override) ? override : undefined;
}

/** Call after the Pi path guard, before reading or writing AGENTS.md. */
export function piRulesPrecedenceConflict(path: string): string | null {
  const override = piContextOverride(path);
  if (override !== undefined) return `${override} takes precedence over ${path} in Pi`;
  const fallback = readablePiContext(path) ? undefined : piContextFallback(path);
  return fallback === undefined ? null : `${path} would take precedence over ${fallback} in Pi`;
}

export function piGlobalRulesHostPath(env: NodeJS.ProcessEnv, paths = hostConfigPaths(env)): HostPath {
  return piGlobalRulesPathAt(resolveHostPath(paths, requireHome(env))) as HostPath;
}

function checkPiRulesPath(path: HostPath): void {
  checkUnlinkedHostPath(path, 'regular file', (entry, kind) =>
    new HostConfigError('host_config_invalid_path', `Pi Global Working Rules need a ${kind} at ${entry} without a symbolic link`));
}

function userConfigFiles(env: NodeJS.ProcessEnv, paths: HostConfigPaths, antigravity: AntigravityGuardedPaths) {
  const piRules = piGlobalRulesHostPath(env, paths);
  const guarded = [
    [antigravity.hooks, antigravity.hooksRequested],
    [antigravity.rules, antigravity.rulesRequested],
    [antigravity.mcp, antigravity.mcpRequested],
    [piRules, piGlobalRulesPathAt(requireHome(env))],
  ] as const;
  const checkFile = (path: HostPath): void => {
    if (path === piRules) checkPiRulesPath(path);
    else if (guarded.some(([host]) => path === host)) checkAntigravityPath(path);
  };
  const resolveFile = (target: string): HostPath => {
    const absolute = isAbsolute(target) ? resolve(target) : null;
    for (const [host, requested] of guarded) {
      if (absolute !== requested && absolute !== host) continue;
      if (isPathInside(paths.harness, host)) {
        const label = host === piRules ? 'Pi Global Working Rules' : 'Antigravity configuration';
        throw new HostConfigError('host_config_invalid_path', `${label} is inside the repo-harness state directory: ${host}`);
      }
      checkFile(host);
      return host;
    }
    const resolved = resolveHostPath(paths, target);
    checkFile(resolved);
    return resolved;
  };
  return { antigravity, piRules, checkFile, resolveFile };
}

type UserConfigFiles = ReturnType<typeof userConfigFiles>;

/** Host config operations follow legacy host links and guard the exact Antigravity and Pi entries. */
export function resolveUserConfigFile(env: NodeJS.ProcessEnv, target: string, paths = hostConfigPaths(env)): HostPath {
  return userConfigFiles(env, paths, antigravityGuardedPaths(env, paths)).resolveFile(target);
}

function isAntigravityFragment(fragment: { readonly owner: string; readonly selector: string }): boolean {
  return fragment.owner === 'core' && fragment.selector === ANTIGRAVITY_HOOK_SELECTOR;
}

function isAntigravityCodegraphFragment(fragment: { readonly owner: string; readonly selector: string }): boolean {
  return fragment.owner === 'architecture' && fragment.selector === CODEGRAPH_MCP_SELECTOR;
}

/** Two aliases of one file are one path. */
function admitPaths(paths: HostConfigPaths, targets: readonly string[], resolveFile = (target: string) => resolveHostPath(paths, target)): HostPath[] {
  const admitted = targets.map(resolveFile);
  if (new Set(admitted).size !== admitted.length) throw new HostConfigError('host_config_invalid_state', 'a call names one path twice');
  ensurePrivateDirectory(paths.vault);
  return admitted;
}

/**
 * An install owns the whole path of a path record (a skill, a link, a fleet
 * file); no gate operation acts on it until #2850 gives the gate that strategy.
 */
function refuseRecordedPaths(ledger: HostConfigLedger, targets: readonly HostPath[]): void {
  for (const target of targets) {
    const key = pathRecordOf(ledger, target);
    if (key !== null) throw new HostConfigError('host_config_invalid_state', `an install owns this whole path (${key}), so the gate does not write it: ${target}`);
  }
}

function committedOf(expected: ExpectedFile): FileCommitted {
  return expected.existed ? { type: 'file', sha256: expected.sha256 } : { type: 'absent' };
}

function isCommitted(record: FileRecord, observed: ExpectedFile): boolean {
  return sameExpected(observed, expectedFromCommitted(record.committed));
}

/**
 * The first record of a path fixes its kind and baseline. Later writes update
 * `committed`, set a new backup when they replace bytes that rh did not write,
 * and keep `external_change` once the file differed from `committed`.
 */
function nextFileRecord(previous: FileRecord | undefined, first: { kind: FileRecordKind; backup: Sha256 | null; baselineUnknown: boolean; format: FileFormat | undefined },
  preimage: ExpectedFile, written: ExpectedFile): FileRecord {
  const format = previous?.format ?? first.format;
  if (!previous) {
    return {
      kind: first.kind,
      baseline: first.baselineUnknown ? { state: 'unknown' }
        : preimage.existed ? { state: 'known', existed: true, sha256: preimage.sha256 } : { state: 'known', existed: false },
      committed: committedOf(written),
      backup: first.backup,
      external_change: false,
      ...(format ? { format } : {}),
    };
  }
  // The first backup stays the restore target; a later copy of an outside edit is kept apart for the report. A file
  // that rh adopted has no backup: its first copy, taken while it holds what rh recorded, becomes the restore target.
  const adopted = previous.backup === null && isCommitted(previous, preimage) ? first.backup : null;
  const externalBackup = adopted ? previous.external_backup : first.backup ?? previous.external_backup;
  return {
    ...previous,
    backup: previous.backup ?? adopted,
    committed: committedOf(written),
    ...(externalBackup ? { external_backup: externalBackup } : {}),
    external_change: previous.external_change || !isCommitted(previous, preimage),
    ...(format ? { format } : {}),
  };
}

/** An outside edit since rh's last write is recorded also when rh writes nothing now. */
function markExternalChange(files: Record<string, FileRecord>, path: string, preimage: ExpectedFile): boolean {
  const recorded = files[path];
  if (!recorded || recorded.external_change || isCommitted(recorded, preimage)) return false;
  files[path] = { ...recorded, external_change: true };
  return true;
}

/** True when the ledger does not already hold this fragment with this text. */
function fragmentChanges(fragment: PlannedFragment): boolean {
  return !fragment.previous || fragment.previous.inserted !== fragment.text;
}

/**
 * The whole file goes to the vault before rh writes over bytes that rh did not
 * write. A file as rh recorded it needs no copy when its backup already holds
 * those bytes or when rh wrote all of it (`created`); an adopted file has
 * neither, so an edit that removes user bytes copies it.
 */
function backupUserBytes(paths: HostConfigPaths, previous: FileRecord | undefined, preimage: ExpectedFile, bytes: Buffer | null, removesUserBytes: boolean): Sha256 | null {
  if (bytes === null) return null;
  const copied = previous && isCommitted(previous, preimage) && (!removesUserBytes || previous.backup !== null || previous.kind === 'created');
  return copied ? null : putVault(paths, bytes);
}

/**
 * A planned fragment replaces its earlier record. A refresh keeps the first
 * kind for revert. A re-added selector starts a new record.
 */
function fileFragments(plan: FilePlan, recorded: readonly FragmentRecord[]): FragmentRecord[] {
  const replaced = new Set(plan.fragments.map((fragment) => fragment.previous));
  return [
    ...recorded.filter((entry) => !replaced.has(entry)),
    ...plan.fragments.map(({ owner, selector, kind, previous: record, readded, text, created }): FragmentRecord => {
      const previous = readded ? null : record;
      const container = previous?.created ?? created;
      return { file: plan.file, owner, selector, kind: previous?.kind ?? kind, inserted: text, ...(container ? { created: container } : {}),
        ...(previous?.separator !== undefined ? { separator: previous.separator } : {}),
        ...(previous?.preimage !== undefined ? { preimage: previous.preimage } : {}),
        ...(previous?.historical_ownership !== undefined ? { historical_ownership: previous.historical_ownership } : {}) };
    }),
  ];
}

/** The admission of the files of one call: the user scope admits any host path, a repository scope only its own files. */
type FileAdmission = (paths: HostConfigPaths, targets: readonly string[]) => HostPath[];

interface FileMutationScope {
  readonly admit: FileAdmission;
  readonly saveLedger?: typeof writeLedger;
}

function planGuardedJsonFile(path: HostPath, content: string, fragments: readonly FragmentRequest[], recorded: readonly FragmentRecord[], mcp: boolean): FilePlan {
  const requests = fragments.map((request): FragmentRequest => {
    const allowed = mcp ? isAntigravityCodegraphFragment(request) : isAntigravityFragment(request);
    if (!allowed || request.strategy !== jsonFragment || request.kind === 'override' || request.selected) {
      const member = mcp ? 'CodeGraph MCP' : 'repo-harness hook';
      throw new HostConfigError('host_config_invalid_state', `${path}: only the ${member} member can be installed`);
    }
    return { ...request, kind: jsonFragment.locate(content, request.selector) ? 'refresh' : 'add' };
  });
  return planFile(path, content, requests, recorded);
}

/** Each record reaches the ledger before its write, so every write has its record. */
function applyChanges(paths: HostConfigPaths, changes: readonly HostConfigFileChange[], { admit, saveLedger = writeLedger }: FileMutationScope,
  user?: UserConfigFiles): HostConfigApplyResult {
  const antigravity = user?.antigravity;
  const targets = admit(paths, changes.map((change) => change.path));
  const ledger = readLedger(paths);
  const files = { ...ledger.files };
  let { fragments, directories, retired } = ledger;
  refuseRecordedPaths(ledger, targets);
  const persist = () => saveLedger(paths, { ...ledger, files, fragments, directories, retired });
  const skipped: SkippedOverride[] = [];
  const written: HostPath[] = [];
  for (const [index, change] of changes.entries()) {
    const path = targets[index]!;
    const isHooks = path === antigravity?.hooks;
    const isMcp = path === antigravity?.mcp;
    const guarded = isHooks || isMcp || path === antigravity?.rules || path === user?.piRules;
    user?.checkFile(path);
    if (path === user?.piRules) {
      const conflict = piRulesPrecedenceConflict(path);
      if (conflict !== null) throw new HostConfigError('host_config_invalid_path', conflict);
    }
    const { observation, bytes } = observeFile(path);
    const preimage = expectedOf(observation, path);
    const content = decode(bytes, path);
    const recorded = fragments.filter((entry) => entry.file === path);
    const plan = isHooks || isMcp ? planGuardedJsonFile(path, content, change.fragments, recorded, isMcp)
      : planFile(path, content, change.fragments, recorded);
    skipped.push(...plan.skipped);
    const unchanged = plan.result === content;
    // A fragment whose text is already in place is still recorded, but its file is not written.
    if (unchanged && !plan.fragments.some(fragmentChanges)) {
      if (markExternalChange(files, path, preimage)) persist();
      continue;
    }
    const previous = files[path];
    const format = fileFormatOf(change.path);
    // Once every recorded fragment is gone, a file that exists has no remaining creation proof.
    const resetBaseline = previous?.kind === 'created' && preimage.existed && recorded.length > 0
      && recorded.every(({ selector }) => {
        const registered = fragmentFormat(previous.format ?? format, selector);
        return registered !== null && locatedText(registered, content, selector) === null;
      });
    const before = { fragments, directories, retired };
    const baseline = resetBaseline ? undefined : previous;
    const result = Buffer.from(plan.result, 'utf8');
    const createdDirs = unchanged ? [] : missingDirectories(path);
    user?.checkFile(path);
    const removesUserBytes = plan.fragments.some((fragment) => fragment.action === 'override');
    const backup = isMcp || (change.backup === 'overrides-only' && !removesUserBytes) ? null : backupUserBytes(paths, baseline, preimage, bytes, removesUserBytes);
    snapshotHostConfigWrite(path, preimage, bytes, unchanged ? bytes : result);
    fragments = [...fragments.filter((entry) => entry.file !== path), ...fileFragments(plan, recorded)];
    if (!guarded) directories = [...directories, ...createdDirs];
    if (resetBaseline) retired = retire(retired, materialOf(previous));
    files[path] = nextFileRecord(baseline, { kind: preimage.existed ? 'text_block' : 'created', backup, baselineUnknown: !resetBaseline && change.baselineUnknown === true, format },
      preimage, unchanged ? preimage : { existed: true, sha256: sha256Prefixed(result) });
    persist();
    if (unchanged) continue;
    try {
      createDirectories(createdDirs);
      replaceTarget(path, result, preimage);
    } catch (error) {
      removeCreatedDirectories(createdDirs);
      ({ fragments, directories, retired } = before);
      if (previous) files[path] = previous; else delete files[path];
      persist();
      throw error;
    }
    written.push(path);
  }
  return { written, skipped };
}

// ---- whole paths --------------------------------------------------------

/** A path record key, the host and install root that hold the path, and the record of another key whose directory holds it. */
function admitWholePath(env: NodeJS.ProcessEnv, paths: HostConfigPaths, ledger: HostConfigLedger, path: string): { key: string; host: PathRecord['host']; root: string } {
  const held = pathRecordHostRoot(env, path);
  if (held === null) throw new HostConfigError('host_config_invalid_path', `not inside an install root, so rh records no whole path there: ${path}`);
  const { host, root } = held;
  if (host === 'antigravity') {
    const agentsDir = antigravityAgentsDirHostPath(env, paths);
    const resolvedHome = resolveHostPath(paths, requireHome(env));
    const guardDir = root === antigravityAgentsDirPath(env)
      || root === antigravityAgentRoot(resolvedHome)
      || root === agentsDir
      ? agentsDir
      : antigravitySkillsDirHostPath(env, paths);
    checkAntigravityPath(guardDir, 'directory');
  }
  const key = hostPathKey(paths, path);
  const holder = pathRecordOf(ledger, key as HostPath);
  if (holder !== null && toolOf(ledger, holder) !== null) throw new HostConfigError('host_config_invalid_state', `rh records this path for the tool ${toolOf(ledger, holder)}, so it does not write it as an install path: ${path}`);
  if (holder !== null && holder !== key) throw new HostConfigError('host_config_invalid_state', `the recorded directory ${holder} holds this path, so rh does not write it on its own: ${path}`);
  // A whole entry would replace rh's text blocks and the user's bytes around them with no record of either.
  if (ledger.files[key]?.kind === 'text_block') throw new HostConfigError('host_config_invalid_state', `rh text blocks are recorded in this file, so rh does not write it as a whole path: ${path}`);
  return { key, host, root };
}

/**
 * A write below an install root goes through real directories only (#3266). A link between the root and the leaf puts the
 * entry, and each directory that rh creates for it, outside the root, where no record reaches it. A link at the root or above
 * it (`~/.claude` for the root `~/.claude/skills`) is the user's layout and stays while it names an existing path; a dangling
 * one would make rh create its missing target.
 */
function refuseLinkedParents(root: string, path: string): void {
  const base = resolve(root);
  for (let ancestor = base; ; ancestor = dirname(ancestor)) {
    if (lstatSync(ancestor, { throwIfNoEntry: false })?.isSymbolicLink() && !statSync(ancestor, { throwIfNoEntry: false })) {
      throw new HostConfigError('host_config_replacement_refused', `${ancestor} is a link to a missing path, so rh writes nothing below it: ${path}`);
    }
    if (dirname(ancestor) === ancestor) break;
  }
  let component = base;
  for (const part of relative(base, dirname(resolve(path))).split(sep).filter(Boolean)) {
    component = join(component, part);
    const stat = lstatSync(component, { throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isSymbolicLink()) throw new HostConfigError('host_config_replacement_refused', `${component} is a link below the install root ${root}, so rh writes nothing through it: ${path}`);
  }
}

/** The user-scope admission of a written path: `admitWholePath` and real directories below the root. */
function admitUserWrite(env: NodeJS.ProcessEnv, paths: HostConfigPaths, ledger: HostConfigLedger, path: string): { key: string; host: PathRecord['host'] } {
  const { key, host, root } = admitWholePath(env, paths, ledger, path);
  refuseLinkedParents(root, path);
  return { key, host };
}

/** True when the entry at the key is rh's to replace for `owner`: a current record of that owner that the user does not keep. */
export function ownsPathEntry(record: PathRecord | undefined, owner: string, key: string, match?: EntryIdentityMatch): boolean {
  return record !== undefined && record.owner === owner && record.kind !== 'user_managed' && pathRecordIsCurrent(key, record, match);
}

/** A restored link proves its recorded target. An unrecorded link needs a core package projection. */
export function canAdoptHostSymlink(env: NodeJS.ProcessEnv, key: string, host: PathRecord['host'], owner: string, record: PathRecord | undefined, target: string): boolean {
  if (record) return record.owner === owner && record.host === host && record.kind === 'created'
    && record.committed.type === 'symlink' && record.committed.target === target;
  if (owner !== 'core' || (host !== 'codex' && host !== 'claude' && host !== 'antigravity')) return false;
  const paths = hostConfigPaths(env);
  const syncRoot = host === 'antigravity' ? null : syncSkillRoots(env, requireHome(env), [])[host];
  const atSkillRoot = host === 'antigravity'
    ? antigravityDirMatches(antigravitySkillsDirHostPath(env, paths), dirname(key))
    : syncRoot !== null && dirname(key) === resolveHostPath(paths, syncRoot);
  const root = bunGlobalPackageRoot(env);
  if (!atSkillRoot || root === null) return false;
  const catalog = loadSkillSurfaceCatalog();
  const name = basename(key);
  let source = root;
  if (name !== catalog.router) {
    const pkg = catalog.packages.find((entry) => entry.name === name);
    if (!pkg || pkg.owner !== owner || pkg.source === null || !pkg.hosts.includes(host)) return false;
    const profiles = host === 'antigravity' ? ['local'] as const : INSTALL_PROFILES;
    const projected = profiles.some((profile) => facadesForSelection(catalog, [], profile).includes(name)
      || hostSkillPlacements(catalog, [], profile)[host].includes(name));
    if (!projected) return false;
    source = join(root, pkg.source);
  }
  try {
    const actual = realpathSync.native(key);
    return actual === realpathSync.native(source) && resolvesIntoGlobalPackage(actual, env);
  } catch {
    return false;
  }
}

/**
 * The refusal of a write over an entry that is not rh's for `owner`. A same-bytes copy and a record with no identity name their
 * recovery: `--force` for a file that the user's word can replace (`forceable`), else moving the entry aside.
 */
function refusal(path: string, record: PathRecord | undefined, owner: string, key: string, forceable: boolean): HostConfigError {
  const proof = record && record.owner === owner && record.kind !== 'user_managed' ? pathRecordProof(key, record) : null;
  const reason = !record ? 'rh has no record of it' : record.owner !== owner ? `rh records it for ${record.owner}`
    : record.kind === 'user_managed' ? 'the user keeps it'
      : proof === 'replaced' ? 'it holds the bytes that rh wrote, but it is another file-system entry (a copy or a restore)'
        : proof === 'unproved' ? 'rh recorded no identity for it, so nothing proves that rh wrote it' : 'it changed since rh wrote it';
  const recovery = proof !== 'replaced' && proof !== 'unproved' ? ''
    : forceable ? '. To let rh write it, run the command again with --force: rh keeps this file in the vault first' : '. Move it aside, then run rh install';
  return new HostConfigError('host_config_replacement_refused', `${reason}, so rh does not replace it: ${path}${recovery}`);
}

/** Two records that differ at most in their identity. */
/** A rollback or a writer that puts an entry back makes a new file-system entry: only its identity differs. */
export function sameApartFromIdentity(left: PathRecord, right: PathRecord): boolean {
  return JSON.stringify({ ...left, identity: undefined }) === JSON.stringify({ ...right, identity: undefined });
}

/** The bytes of a user file that `replace` lets rh write over, in the vault. */
function vaultUserFile(paths: HostConfigPaths, entry: string, observed: Extract<PathCommitted, { type: 'file' }>, path: string): Sha256 {
  const kept = putVault(paths, readFileSync(entry));
  // The copy must be the file that the record names as replaced, not a later edit.
  if (kept !== observed.sha256) throw new HostConfigError('host_config_target_changed', `the file changed while rh kept its copy, so rh writes nothing to it: ${path}`);
  return kept;
}

/**
 * The file that a user link at the key names, when rh writes a file there: rh
 * follows the link, writes that file and keeps the link. A link that rh
 * recorded as its own entry is replaced as a link.
 */
function linkTargetOf(paths: HostConfigPaths, key: string, previous: PathRecord | undefined, entry: PathEntry): string | undefined {
  if (entry.type !== 'file' || previous?.committed.type === 'symlink' || !lstatSync(key, { throwIfNoEntry: false })?.isSymbolicLink()) return undefined;
  return resolveHostPath(paths, key);
}

function nextPathRecord(previous: PathRecord | undefined, owner: string, host: PathRecord['host'], observed: PathCommitted | null,
  committed: PathCommitted, backup: Sha256 | undefined, identity: string | null, linkTarget?: string): PathRecord {
  const baseline = previous?.baseline ?? (observed === null ? { state: 'known' as const, existed: false as const }
    : observed.type === 'file' ? { state: 'known' as const, existed: true as const, sha256: observed.sha256 } : { state: 'unknown' as const });
  const kept = backup ?? (previous?.kind === 'replaced' ? previous.backup : undefined);
  return { owner, host, kind: kept ? 'replaced' : 'created', baseline, committed, ...(kept ? { backup: kept } : {}), ...(linkTarget ? { link_target: linkTarget } : {}),
    ...(identity !== null ? { identity } : {}) };
}

/**
 * One call checks every destination against the disk before the first write, so no destination may be another one or lie
 * below it: a write of the outer path would change what the inner one reaches.
 */
function refuseOverlappingPaths(admitted: readonly { readonly path: string; readonly key: string }[]): void {
  if (new Set(admitted.map(({ key }) => key)).size !== admitted.length) throw new HostConfigError('host_config_invalid_state', 'a call names one path twice');
  const nested = admitted.find(({ key }) => admitted.some((other) => other.key !== key && isPathInside(other.key, key)));
  if (nested) throw new HostConfigError('host_config_invalid_state', `a call names this path and a path above it, so rh writes neither: ${nested.path}`);
}

/** The record key and host of a whole path that a scope admits; it throws for any other path. */
type WholePathAdmit = (ledger: HostConfigLedger, path: string) => { key: string; host: PathRecord['host'] };

/** One admitted whole-path write, checked against what is at its entry now. */
interface WholePathPlan {
  readonly write: HostConfigPathWrite;
  readonly key: string;
  readonly host: PathRecord['host'];
  readonly previous: PathRecord | undefined;
  /** The record that still binds to the entry. */
  readonly prior: PathRecord | undefined;
  readonly entry: string;
  readonly linkTarget: string | undefined;
  readonly observed: PathCommitted | null;
  readonly current: boolean;
  readonly refreshIdentity: boolean;
  /** The user file that `replace` lets rh write over; it goes to the vault first. */
  readonly replaces: Extract<PathCommitted, { type: 'file' }> | undefined;
}

/** Every refusal of one write, with no change on disk. */
function planWholePath(paths: HostConfigPaths, write: HostConfigPathWrite, key: string, host: PathRecord['host'], previous: PathRecord | undefined, env?: NodeJS.ProcessEnv): WholePathPlan {
  const linkTarget = linkTargetOf(paths, key, previous, write.entry);
  const entry = linkTarget ?? key;
  // A record binds to its entry. When the key now reaches another file (a re-pointed link), the record does not
  // move with it: a replaced user file keeps its record and vault copy and stops the write; any other record starts again.
  const recorded = previous && pathRecordEntry(key, previous);
  if (previous?.kind === 'replaced' && recorded !== entry) {
    throw new HostConfigError('host_config_replacement_refused', `rh replaced the user file ${recorded} and keeps it in the vault, but this path now reaches ${entry}, so rh does not write it. Point it back to ${recorded}, then run the command again: ${write.path}`);
  }
  const prior = recorded === entry ? previous : undefined;
  const observed = observePathEntry(entry);
  if (linkTarget !== undefined && observed === null) {
    throw new HostConfigError('host_config_replacement_refused', `this path is a link to the missing ${linkTarget}, so rh creates nothing through it: ${write.path}`);
  }
  if (write.expected !== undefined && !(observed?.type === 'file' && observed.sha256 === write.expected)) {
    throw new HostConfigError('host_config_target_changed', `the file changed since rh planned its write, so rh writes nothing to it: ${write.path}`);
  }
  let replaces: WholePathPlan['replaces'];
  let refreshIdentity = false;
  const current = observed !== null && ownsPathEntry(prior, write.owner, key, 'refresh');
  if (observed !== null && !current) {
    const adopt = env !== undefined && observed.type === 'symlink' && write.entry.type === 'symlink'
      && canAdoptHostSymlink(env, key, host, write.owner, previous, observed.target);
    refreshIdentity = adopt && prior !== undefined && write.entry.target === observed.target;
    if (!adopt) {
      if (!write.replace) throw refusal(write.path, prior, write.owner, key, observed.type === 'file' && linkTarget === undefined);
      if (observed.type !== 'file') throw new HostConfigError('host_config_invalid_state', `only a file can be replaced on the user's word: ${write.path}`);
      if (linkTarget !== undefined) throw new HostConfigError('host_config_replacement_refused', `this path is a link to ${linkTarget}, and the user's word to replace a file does not reach through a link: ${write.path}`);
      replaces = observed;
    }
  }
  // `validPathRecord` holds a `replaced` record to a file: the user file that it replaced comes back as a file.
  if ((replaces || prior?.kind === 'replaced') && write.entry.type !== 'file') {
    throw new HostConfigError('host_config_invalid_state', `rh replaced a user file here, so it writes only a file at this path: ${write.path}`);
  }
  return { write, key, host, previous, prior, entry, linkTarget, observed, current, refreshIdentity, replaces };
}

function expectedWriteCommitted(entry: PathEntry): PathCommitted | null {
  if (entry.type === 'symlink') return { type: 'symlink', target: entry.target };
  if (entry.type === 'file') return { type: 'file', sha256: sha256Prefixed(entry.bytes) };
  return null;
}

/**
 * Read-only preflight and action planner for whole-path writes. Runs the same
 * admission, overlap, link-boundary, and ownership checks as `writeWholePaths`
 * without touching disk.
 */
function planWholePaths(
  admit: WholePathAdmit,
  paths: HostConfigPaths,
  writes: readonly HostConfigPathWrite[],
  read: LedgerReader,
  antigravity?: AntigravityGuardedPaths,
  env?: NodeJS.ProcessEnv,
): HostConfigPathPlan {
  if (writes.length === 0) return { entries: [], refusals: [] };
  const ledger = read(paths);
  const admitted: Array<{ write: HostConfigPathWrite; key: string; host: PathRecord['host'] }> = [];
  const refusals: Error[] = [];
  const seenRefusals = new Set<string>();
  const recordRefusal = (error: unknown) => {
    const err = error instanceof Error ? error : new Error(String(error));
    if (seenRefusals.has(err.message)) return;
    seenRefusals.add(err.message);
    refusals.push(err);
  };
  for (const write of writes) {
    try {
      admitted.push({ write, ...admit(ledger, write.path) });
    } catch (error) {
      recordRefusal(error);
    }
  }
  if (admitted.length > 0) {
    try {
      refuseOverlappingPaths(admitted.map(({ write, key }) => ({ path: write.path, key })));
    } catch (error) {
      recordRefusal(error);
      return { entries: [], refusals };
    }
  }
  const entries: HostConfigPlannedPath[] = [];
  for (const { write, key, host } of admitted) {
    try {
      if (host === 'antigravity' && antigravity) checkAntigravityGuardedRecord(key, antigravity);
      const plan = planWholePath(paths, write, key, host, ledger.paths[key], env);
      let action: HostConfigPlannedPath['action'];
      if (plan.observed === null) {
        action = 'create';
      } else if (plan.current && plan.prior) {
        const committed = expectedWriteCommitted(write.entry);
        const unchanged = committed !== null
          && sameCommitted(plan.observed, committed)
          && sameApartFromIdentity(
            plan.prior,
            nextPathRecord(plan.prior, write.owner, host, plan.observed, committed, undefined, null, plan.linkTarget),
          );
        action = unchanged ? 'unchanged' : 'update';
      } else {
        action = 'update';
      }
      entries.push({ path: write.path, key, host, action });
    } catch (error) {
      recordRefusal(error);
    }
  }
  return { entries, refusals };
}

/**
 * Each record reaches the ledger before its entry is published, so every whole-path write has its record. Every write is
 * checked before the first one lands (#3266): a refusal of any destination leaves every entry and record as it was.
 */
function writeWholePaths(admit: WholePathAdmit, paths: HostConfigPaths, writes: readonly HostConfigPathWrite[], options: HostConfigPathOptions, antigravity?: AntigravityGuardedPaths, env?: NodeJS.ProcessEnv): string[] {
  const ledger = readLedger(paths);
  const records = { ...ledger.paths };
  let directories = ledger.directories;
  let directoryIdentities: Record<string, string> = { ...(ledger.directory_identities ?? {}) };
  const persist = () => writeLedger(paths, withDirectoryIdentities({ ...ledger, paths: records }, directories, directoryIdentities));
  const admitted = writes.map((write) => ({ write, ...admit(ledger, write.path) }));
  refuseOverlappingPaths(admitted.map(({ write, key }) => ({ path: write.path, key })));
  const plans = admitted.map(({ write, key, host }) => planWholePath(paths, write, key, host, records[key], env));
  const written: string[] = [];
  const refreshRecord = (key: string, prior: PathRecord, identity: string) => {
    const refreshed = { ...prior, identity };
    if (options.transaction) recordIdentityRefresh(options.transaction, key, refreshed);
    records[key] = refreshed;
    persist();
  };
  for (const { write, key, host, previous, prior, entry, linkTarget, observed, current, refreshIdentity, replaces } of plans) {
    if (host === 'antigravity' && antigravity) checkAntigravityGuardedRecord(key, antigravity);
    if (refreshIdentity && prior) {
      const identity = observeEntryIdentity(entry);
      if (identity === null || !sameCommitted(observed, observePathEntry(entry)) || observeEntryIdentity(entry) !== identity) {
        throw new HostConfigError('host_config_target_changed', `the link changed since rh planned its write, so rh writes nothing to it: ${write.path}`);
      }
      refreshRecord(key, prior, identity);
      written.push(key);
      continue;
    }
    const backup = replaces ? vaultUserFile(paths, entry, replaces, write.path) : undefined;
    const createdDirs = missingDirectories(entry as HostPath);
    const recordedDirs = host === 'antigravity' && antigravity
      ? createdDirs.filter((directory) => !isAntigravityContainerDir(directory, antigravity))
      : createdDirs;
    createDirectories(createdDirs);
    const createdIdentities = observeDirectoryIdentities(createdDirs);
    const recordedIdentities = antigravityAgentDirIdentities(recordedDirs, createdIdentities, antigravity);
    let staged: string | null = null;
    try {
      const stage = stagePathEntry(entry, write.entry, options.stage?.(entry));
      staged = stage.staged;
      const next = nextPathRecord(prior, write.owner, host, observed, stage.committed, backup, observeEntryIdentity(staged), linkTarget);
      const identity = current && prior?.identity !== undefined ? observeEntryIdentity(entry) : null;
      if (current && prior?.identity !== undefined && identity !== prior.identity
        && (!matchesRecordedEntryIdentity(identity, prior.identity, 'refresh')
          || !pathRecordContentHolds(key, prior) || observeEntryIdentity(entry) !== identity)) {
        throw new HostConfigError('host_config_target_changed', `the entry changed since rh planned its write, so rh writes nothing to it: ${write.path}`);
      }
      // A forced replacement always publishes, so its record follows the entry that it writes.
      if (current && prior && sameCommitted(observed, stage.committed) && sameApartFromIdentity(prior, next)) {
        discardStagedEntry(staged);
        staged = null;
        if (identity !== null && identity !== prior.identity) refreshRecord(key, prior, identity);
        continue;
      }
      if (backup === undefined && options.transaction) keepPreimage(options.transaction, entry);
      records[key] = next;
      directories = [...new Set([...directories, ...recordedDirs])];
      directoryIdentities = { ...directoryIdentities, ...recordedIdentities };
      persist();
      publishPathEntry(staged, entry);
      staged = null;
      // A rename on one file system keeps the identity; where the published entry shows another one, the record follows it.
      const published = observeEntryIdentity(entry);
      if (published !== null && published !== next.identity) {
        records[key] = { ...next, identity: published };
        persist();
      }
      written.push(key);
    } catch (error) {
      if (staged) discardStagedEntry(staged);
      if (previous) records[key] = previous; else delete records[key];
      directories = directories.filter((directory) => !recordedDirs.includes(directory));
      for (const directory of recordedDirs) delete directoryIdentities[directory];
      removeCreatedDirectories(createdDirs, { identities: createdIdentities });
      persist();
      throw error;
    }
  }
  return written;
}

/** A declared host file before the call: its bytes, and the declared selectors' text. */
interface DelegatedFile {
  readonly declaration: HostConfigFragmentDeclaration;
  readonly path: HostPath;
  readonly format: FileFormat | undefined;
  readonly preimage: ExpectedFile;
  readonly content: string | null;
  readonly observed: ReadonlyMap<string, string | null>;
}

function observeDelegatedFiles(paths: HostConfigPaths, ledger: HostConfigLedger, declared: readonly HostConfigFragmentDeclaration[]): DelegatedFile[] {
  const targets = declared.length ? admitPaths(paths, declared.map((declaration) => declaration.path)) : [];
  refuseRecordedPaths(ledger, targets);
  return declared.map((declaration, index) => {
    const path = targets[index]!;
    const { observation, bytes } = observeFile(path);
    const preimage = expectedOf(observation, path);
    const content = preimage.existed ? decode(bytes, path) : null;
    const format = ledger.files[path]?.format ?? fileFormatOf(declaration.path);
    return { declaration, path, format, preimage, content, observed: observeDeclaredFragments(path, format, content, declaration.selectors) };
  });
}

/**
 * The records of the declared files after the call. A file whose declared
 * fragments all go and that holds no other record loses its file record; the
 * file itself stays. A file with no record before and no fragment now gets
 * no record: rh claims nothing there.
 */
function settleDelegatedFiles(after: HostConfigLedger, observed: readonly DelegatedFile[]):
  { files: Record<string, FileRecord>; fragments: readonly FragmentRecord[]; changed: string[]; unattributed: HostConfigUnattributedDiff[]; released: Sha256[] } {
  const files = { ...after.files };
  let fragments = after.fragments;
  const changed: string[] = [];
  const unattributed: HostConfigUnattributedDiff[] = [];
  const released: Sha256[] = [];
  for (const { declaration, path, format, preimage, content, observed: declared } of observed) {
    const { observation, bytes } = observeFile(path);
    const now = expectedOf(observation, path);
    const recorded = fragments.filter((entry) => entry.file === path);
    let text: string | null = null;
    try { text = now.existed ? decode(bytes, path) : null; } catch (error) { if (!(error instanceof HostConfigError)) throw error; }
    const outcome = now.existed && text === null
      ? { fragments: recorded, unattributed: true }
      : settleDelegatedFragments({ path, owner: declaration.owner, fileFormat: format, before: content, after: text, observed: declared, recorded });
    if (outcome.unattributed) unattributed.push({ code: 'host_config_unattributed_diff', path, sha256: now.existed ? now.sha256 : null });
    const same = outcome.fragments.length === recorded.length && outcome.fragments.every((entry, index) => entry === recorded[index]);
    if (!same) changed.push(path);
    fragments = [...fragments.filter((entry) => entry.file !== path), ...outcome.fragments];
    const previous = files[path];
    if (!outcome.fragments.length) {
      if (previous && !same) { released.push(...materialOf(previous)); delete files[path]; }
      continue;
    }
    if (same && sameExpected(preimage, now) && !outcome.unattributed) continue;
    const next = nextFileRecord(previous, { kind: preimage.existed ? 'text_block' : 'created', backup: null, baselineUnknown: false, format }, preimage, now);
    files[path] = outcome.unattributed ? { ...next, external_change: true } : next;
  }
  return { files, fragments, changed, unattributed, released };
}

/**
 * The out-of-process form of `writeWholePaths`, with the declared fragments
 * of shared host files. Every destination is checked before `run`: an
 * existing entry must be rh's, an adoptable host symlink, an unrecorded
 * link that holds the declaration's `adopt` target, or a file under `replace`,
 * which goes to the vault first; a declared file must be one that its strategy reads; any other
 * destination stops the call before the writer runs. Records follow the
 * writer: a path that it did not change keeps the record that the ledger then
 * holds, so the writer's own record changes (a `user_managed` claim) stay; an
 * adopted link with no record then is recorded. The ledger is written once,
 * after `run`.
 */
function delegateWrites(env: NodeJS.ProcessEnv, paths: HostConfigPaths, declared: readonly HostConfigDelegateDeclaration[],
  run: (destinations: readonly string[]) => void, options: HostConfigPathOptions): HostConfigDelegateResult {
  const ledger = readLedger(paths);
  const wholes = declared.filter((declaration): declaration is HostConfigPathDeclaration => !isFragmentDeclaration(declaration) && !isToolDeclaration(declaration));
  const admitted = wholes.map((declaration) => ({ declaration, ...admitUserWrite(env, paths, ledger, declaration.path) }));
  refuseOverlappingPaths(admitted.map(({ declaration, key }) => ({ path: declaration.path, key })));
  const delegatedFiles = observeDelegatedFiles(paths, ledger, declared.filter(isFragmentDeclaration));
  const tools = observeTools(paths, ledger, declared.filter(isToolDeclaration));
  const checked = admitted.map(({ declaration, key, host }) => {
    const previous = ledger.paths[key];
    const observed = observePathEntry(key);
    const current = ownsPathEntry(previous, declaration.owner, key, 'refresh');
    // Adoption needs the transaction's preimage: a failure must put the link back.
    const adopted = !current && options.transaction !== undefined && observed?.type === 'symlink'
      && ((previous === undefined && declaration.adopt !== undefined && observed.target === declaration.adopt)
        || canAdoptHostSymlink(env, key, host, declaration.owner, previous, observed.target));
    const owned = observed === null || current || adopted;
    if (!owned && !(declaration.replace && observed.type === 'file')) {
      throw observed.type === 'file' || !declaration.replace ? refusal(declaration.path, previous, declaration.owner, key, observed.type === 'file')
        : new HostConfigError('host_config_invalid_state', `only a file can be replaced on the user's word: ${declaration.path}`);
    }
    return { declaration, key, host, previous, observed, owned, adopted };
  });
  const before = checked.map((entry) => {
    const backup = entry.owned ? undefined : putVault(paths, readFileSync(entry.key));
    const refreshIdentity = entry.owned && options.transaction && entry.previous?.identity !== undefined && !hasPreimage(options.transaction, entry.key)
      ? observeEntryIdentity(entry.key) : null;
    if (entry.owned && options.transaction) keepPreimage(options.transaction, entry.key);
    return { ...entry, backup, refreshIdentity };
  });
  const keys = new Map(admitted.map(({ declaration, key }) => [declaration, key]));
  const files = new Map<HostConfigDelegateDeclaration, string>([
    ...delegatedFiles.map((file) => [file.declaration, file.path] as const),
    ...tools.map((tool) => [tool.declaration, tool.directory] as const),
  ]);
  let failure: unknown = null;
  try { run(declared.map((declaration) => keys.get(declaration as HostConfigPathDeclaration) ?? files.get(declaration)!)); } catch (error) { failure = error; }

  const after = readLedger(paths);
  const records = { ...after.paths };
  const changed: string[] = [];
  const invalid: string[] = [];
  for (const { declaration, key, host, previous, observed, owned, adopted, backup, refreshIdentity } of before) {
    const now = observePathEntry(key);
    if (adopted && previous === undefined && failure !== null) {
      // No record names the link, so the transaction rollback does not see it: a failed writer leaves it as rh found it.
      if (!sameCommitted(now, observed)) restorePreimage(options.transaction!, key);
      continue;
    }
    const kept = records[key];
    const needsAdoptionRecord = adopted && (kept === undefined || (previous !== undefined && JSON.stringify(kept) === JSON.stringify(previous)));
    if (sameCommitted(now, observed) && !needsAdoptionRecord) {
      // A writer that put rh's bytes back as a new entry keeps rh's claim on it: the record follows the entry that it owned.
      const identity = observeEntryIdentity(key);
      if (owned && observed !== null && previous?.identity !== undefined && kept && JSON.stringify(kept) === JSON.stringify(previous)
        && identity !== null && identity !== previous.identity) {
        const refreshed = { ...previous, identity };
        if (options.transaction && identity === refreshIdentity && matchesRecordedEntryIdentity(identity, previous.identity, 'refresh')) {
          // The writer left the entry intact. Discard only the preimage this call added.
          recordIdentityRefresh(options.transaction, key, refreshed);
          const preimage = preimagePath(options.transaction, key);
          discardStagedEntry(preimage);
          syncDirectoryDurably(dirname(preimage));
        }
        records[key] = refreshed;
      }
      continue;
    }
    // A failed replacement must keep the vault reference, also when the writer removed the entry.
    if ((backup !== undefined || previous?.kind === 'replaced') && now?.type !== 'file') {
      records[key] = backup !== undefined
        ? nextPathRecord(undefined, declaration.owner, host, observed, observed!, backup, null)
        : previous!;
      invalid.push(declaration.path);
      continue;
    }
    const next = now === null ? null : nextPathRecord(owned ? previous : undefined, declaration.owner, host, observed, now, backup, observeEntryIdentity(key));
    if (next === null) delete records[key]; else records[key] = next;
    changed.push(key);
  }
  const settled = settleDelegatedFiles(after, delegatedFiles);
  writeLedger(paths, { ...after, paths: records, files: settled.files, fragments: settled.fragments, retired: retire(after.retired, settled.released), tools: settleTools(after.tools, tools) });
  if (failure !== null) throw failure;
  if (invalid.length) throw new HostConfigError('host_config_invalid_state', `rh replaced a user file at these paths, but the delegated writer did not leave a file there: ${invalid.join(', ')}`);
  return { changed: [...changed, ...settled.changed], unattributed: settled.unattributed };
}

// ---- shared tools (#2853) -------------------------------------------------

/** The tool whose record holds the key. */
function toolOf(ledger: HostConfigLedger, key: string): ToolId | null {
  return (Object.entries(ledger.tools) as [ToolId, ToolRecord][]).find(([, record]) => key in record.paths)?.[0] ?? null;
}

interface ObservedTool {
  readonly declaration: HostConfigToolDeclaration;
  readonly directory: string;
  /** The directories that are missing before the writer runs, outermost first. */
  readonly missing: readonly string[];
  readonly before: ReadonlyMap<string, PathCommitted | null>;
}

function observeTools(paths: HostConfigPaths, ledger: HostConfigLedger, declared: readonly HostConfigToolDeclaration[]): ObservedTool[] {
  if (new Set(declared.map((declaration) => declaration.tool)).size !== declared.length) throw new HostConfigError('host_config_invalid_state', 'a call names one tool twice');
  return declared.map((declaration) => {
    const directory = resolveHostPath(paths, declaration.directory);
    const keys = declaration.entries.map((name) => join(directory, name));
    for (const key of keys) {
      const holder = pathRecordOf(ledger, key as HostPath) ?? (ledger.files[key] ? key : null);
      if (holder !== null && toolOf(ledger, holder) !== declaration.tool) throw new HostConfigError('host_config_invalid_state', `another ledger record owns this path, so rh does not install ${declaration.tool} there: ${key}`);
    }
    return { declaration, directory, missing: missingDirectories(join(directory, '_') as HostPath), before: new Map(keys.map((key) => [key, observePathEntry(key)])) };
  });
}

/**
 * The tool records after the writer: an entry that it created is recorded, a
 * recorded entry that held its recorded bytes before follows it, and every
 * other entry keeps the record that it had. A record with nothing left goes.
 */
function settleTools(current: HostConfigLedger['tools'], observed: readonly ObservedTool[]): HostConfigLedger['tools'] {
  const tools = { ...current };
  for (const { declaration, missing, before } of observed) {
    const previous = tools[declaration.tool];
    const recorded: Record<string, { committed: PathCommitted; identity?: string }> = { ...previous?.paths };
    let wrote = false;
    for (const [key, prior] of before) {
      const now = observePathEntry(key);
      const owned = prior === null || (recorded[key] !== undefined && sameCommitted(prior, recorded[key].committed));
      if (!owned || sameCommitted(prior, now)) continue;
      wrote = true;
      if (now === null) delete recorded[key]; else recorded[key] = { committed: now, identity: observeEntryIdentity(key)! };
    }
    const directories = [...(previous?.directories ?? []), ...missing.filter((directory) => lstatSync(directory, { throwIfNoEntry: false })?.isDirectory())];
    if (!Object.keys(recorded).length && !previous?.path_entry) { delete tools[declaration.tool]; continue; }
    tools[declaration.tool] = {
      installed_by: 'rh-install', removable: true, ...previous,
      version: wrote || !previous ? declaration.version : previous.version,
      paths: recorded, directories: [...new Set(directories)],
    };
  }
  return tools;
}

function addUserPathEntry(paths: HostConfigPaths, tool: ToolId, entry: string, port: UserPathPort): 'listed' | 'added' {
  const ledger = readLedger(paths);
  const record = ledger.tools[tool];
  if (!record) throw new HostConfigError('host_config_invalid_state', `rh has no record of ${tool}, so it adds no PATH entry for it`);
  const value = port.read();
  if (listsUserPathEntry(value.raw, entry)) return 'listed';
  const { next, record: pathEntry } = insertUserPathEntry(value, entry);
  writeLedger(paths, { ...ledger, tools: { ...ledger.tools, [tool]: { ...record, path_entry: pathEntry } } });
  try { port.write(value, next); }
  catch (error) { writeLedger(paths, ledger); throw error; }
  return 'added';
}

function releaseAbsentTools(paths: HostConfigPaths, port: (() => UserPathPort) | null, dryRun: boolean, read: LedgerReader): HostConfigToolRevertEntry[] {
  const ledger = read(paths);
  const tools = { ...ledger.tools };
  const released: HostConfigToolRevertEntry[] = [];
  let user: UserPathPort | null = null;
  for (const [tool, record] of Object.entries(ledger.tools) as [ToolId, ToolRecord][]) {
    const gone = Object.keys(record.paths).filter((key) => observePathEntry(key) === null);
    const goneDirectories = record.directories.filter((directory) => !lstatSync(directory, { throwIfNoEntry: false }));
    user ??= record.path_entry && port ? port() : null;
    const goneEntry = record.path_entry !== undefined && user !== null && !listsUserPathEntry(user.read().raw, record.path_entry.entry);
    if (!gone.length && !goneDirectories.length && !goneEntry) continue;
    released.push(...[...gone, ...goneDirectories].map((path) => ({ tool, path, action: 'already_absent' as const })));
    if (goneEntry) released.push({ tool, path: userPathLabel(record.path_entry!.entry), action: 'already_absent' });
    const { path_entry: pathEntry, ...rest } = record;
    const kept = Object.fromEntries(Object.entries(record.paths).filter(([key]) => !gone.includes(key)));
    const keptEntry = goneEntry ? undefined : pathEntry;
    if (!Object.keys(kept).length && !keptEntry) delete tools[tool];
    else tools[tool] = { ...rest, paths: kept, directories: record.directories.filter((directory) => !goneDirectories.includes(directory)), ...(keptEntry ? { path_entry: keptEntry } : {}) };
  }
  if (!dryRun && released.length) writeLedger(paths, { ...ledger, tools });
  return released;
}

/**
 * The tool records after a rollback. A rollback does not undo a tool install,
 * and a record that a run released on observation (its target was absent) is
 * a fact, not an effect of the transaction: it never comes back. So a tool or
 * entry that the ledger no longer holds stays released, and an entry that it
 * holds stays only while the target holds those recorded bytes, or the bytes
 * recorded before the transaction. The user PATH entry stays as the ledger
 * holds it: the rollback does not undo the registry.
 */
function rollbackTools(before: HostConfigLedger['tools'], now: HostConfigLedger['tools']): HostConfigLedger['tools'] {
  const tools: Partial<Record<ToolId, ToolRecord>> = {};
  for (const [tool, record] of Object.entries(now) as [ToolId, ToolRecord][]) {
    const earlier = before[tool];
    if (JSON.stringify(earlier) === JSON.stringify(record)) { tools[tool] = record; continue; }
    const recorded: Record<string, { committed: PathCommitted }> = {};
    for (const [key, entry] of Object.entries(record.paths)) {
      const observed = observePathEntry(key);
      if (sameCommitted(observed, entry.committed)) recorded[key] = entry;
      else if (earlier?.paths[key] && sameCommitted(observed, earlier.paths[key].committed)) recorded[key] = earlier.paths[key];
    }
    if (!Object.keys(recorded).length && !record.path_entry) continue;
    tools[tool] = { ...record, paths: recorded, directories: record.directories.filter((directory) => lstatSync(directory, { throwIfNoEntry: false })) };
  }
  return tools;
}

function keepUserPaths(env: NodeJS.ProcessEnv, paths: HostConfigPaths, owner: string, scope: readonly string[], kept: readonly string[]): void {
  const ledger = readLedger(paths);
  const records = { ...ledger.paths };
  const inScope = new Map(scope.map((path) => { const admitted = admitWholePath(env, paths, ledger, path); return [admitted.key, admitted.host]; }));
  for (const key of inScope.keys()) if (records[key]?.kind === 'user_managed') delete records[key];
  for (const path of kept) {
    const key = hostPathKey(paths, path);
    const host = inScope.get(key);
    if (host === undefined) throw new HostConfigError('host_config_invalid_path', `a kept path must be inside the scope: ${path}`);
    const committed = observePathEntry(key);
    if (committed?.type !== 'file') throw new HostConfigError('host_config_invalid_state', `the user keeps only a file: ${path}`);
    records[key] = { owner, host, kind: 'user_managed', baseline: { state: 'unknown' }, committed };
  }
  writeLedger(paths, { ...ledger, paths: records });
}

function replacedPathAdoption(transaction: string, key: string): string {
  return join(transaction, 'host-config-path-adoptions', sha256Hex(key));
}

function identityRefreshMarker(transaction: string, key: string): string {
  return join(transaction, 'host-config-path-identity-refreshes', sha256Hex(key));
}

function recordIdentityRefresh(transaction: string, key: string, record: PathRecord): void {
  const marker = identityRefreshMarker(transaction, key);
  const directory = dirname(marker);
  ensurePrivateDirectory(directory);
  const { observation } = observeFile(marker);
  replaceTarget(marker as HostPath, Buffer.from(sha256Hex(JSON.stringify(record))), expectedOf(observation, marker));
  syncDirectoryDurably(directory);
  syncDirectoryDurably(transaction);
}

function adoptReplacedPath(env: NodeJS.ProcessEnv, paths: HostConfigPaths, path: string, owner: string, backup: Buffer, transaction?: string): void {
  const ledger = readLedger(paths);
  const { key, host } = admitWholePath(env, paths, ledger, path);
  const previous = ledger.paths[key];
  const committed = observePathEntry(key);
  if (committed?.type !== 'file') throw new HostConfigError('host_config_invalid_state', `only a file can have replaced a user file: ${path}`);
  if (previous && !(previous.kind === 'created' && ownsPathEntry(previous, owner, key))) throw refusal(path, previous, owner, key, false);
  // Only a current record proves the entry. A copy with no record can be a file that the user put back after a revert
  // released its record, so its record stays unproved and a revert keeps the file (#3266).
  const identity = previous ? observeEntryIdentity(key) : null;
  const record: PathRecord = { owner, host, kind: 'replaced', baseline: previous?.baseline ?? { state: 'unknown' }, committed, backup: putVault(paths, backup), ...(identity !== null ? { identity } : {}) };
  if (transaction !== undefined) {
    const marker = replacedPathAdoption(transaction, key);
    ensurePrivateDirectory(dirname(marker));
    writeFileSync(marker, sha256Hex(JSON.stringify(record)), { mode: 0o600, flag: 'wx' });
  }
  writeLedger(paths, { ...ledger, paths: { ...ledger.paths, [key]: record } });
}

/**
 * The undo that a path record gets now, with no write: a caller that plans
 * from records that the ledger does not hold yet (a dry-run migration) uses
 * the same rule as `revertPaths`.
 */
export function planPathRevert(key: string, record: PathRecord): HostConfigRevertEntry['action'] {
  if (record.kind === 'user_managed') return 'released';
  // A missing entry ends the claim at this read: a file that appears later is not the one that rh wrote.
  if (!lstatSync(pathRecordEntry(key, record), { throwIfNoEntry: false })) return 'released';
  if (!pathRecordIsCurrent(key, record)) return 'kept_edited';
  return record.kind === 'replaced' ? 'restored' : 'removed';
}

interface RetiredPathWrite {
  readonly record: PathRecord;
  readonly transaction: string | null;
  readonly forwardIdentity: string | null;
  readonly rollbackIdentity?: string;
  readonly staged?: string;
}

function retiredPathWritePath(paths: HostConfigPaths, key: string): string {
  return join(paths.root, 'retired-path-writes', sha256Hex(key));
}

function readRetiredPathWrite(paths: HostConfigPaths, key: string): RetiredPathWrite | null {
  const path = retiredPathWritePath(paths, key);
  const bad = () => new HostConfigError('host_config_invalid_state', `invalid retirement record: ${path}`);
  if (lstatSync(dirname(path), { throwIfNoEntry: false })?.isSymbolicLink()) throw bad();
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw bad();
  const text = readFileSync(path, 'utf8');
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw bad(); }
  if (!isRecord(value) || !validPathRecord(value.record) || value.record.committed.type !== 'file'
    || value.record.identity === undefined || value.record.link_target !== undefined
    || !(value.transaction === null || typeof value.transaction === 'string')
    || !(value.record.kind === 'created' ? value.forwardIdentity === null : isEntryIdentity(value.forwardIdentity))
    || (value.rollbackIdentity !== undefined && !isEntryIdentity(value.rollbackIdentity))
    || (value.staged !== undefined && (typeof value.staged !== 'string' || !value.staged.startsWith(`${key}.`)
      || !/^[a-f0-9-]{36}\.rh-stage$/u.test(value.staged.slice(key.length + 1))))) throw bad();
  return { record: value.record, transaction: value.transaction, forwardIdentity: value.forwardIdentity as string | null,
    ...(value.rollbackIdentity === undefined ? {} : { rollbackIdentity: value.rollbackIdentity }),
    ...(value.staged === undefined ? {} : { staged: value.staged }) };
}

function retirementLanded(key: string, write: RetiredPathWrite): boolean {
  return write.forwardIdentity === null ? !lstatSync(key, { throwIfNoEntry: false })
    : pathRecordIsCurrent(key, { ...write.record, identity: write.forwardIdentity, committed: { type: 'file', sha256: write.record.backup! } });
}

function rollbackLanded(key: string, write: RetiredPathWrite): PathRecord | undefined {
  if (write.rollbackIdentity === undefined) return undefined;
  const restored = { ...write.record, identity: write.rollbackIdentity };
  return pathRecordIsCurrent(key, restored) ? restored : undefined;
}

function setRetiredPathRecord(ledger: HostConfigLedger, key: string, record?: PathRecord, backup?: Sha256): HostConfigLedger {
  const { [key]: _gone, ...paths } = ledger.paths;
  return { ...ledger, paths: record ? { ...paths, [key]: record } : paths,
    retired: backup && !ledger.retired.some(entry => entry.sha256 === backup) ? retire(ledger.retired, [backup]) : ledger.retired };
}

function clearRetiredPathWrite(paths: HostConfigPaths, key: string): void {
  const marker = retiredPathWritePath(paths, key);
  rmSync(marker);
  syncDirectoryDurably(dirname(marker));
}

/** Reconcile an earlier writer's journal using the caller's current retirement paths. Recovery itself changes only the ledger. */
export function recoverRetiredPathWrites(paths: HostConfigPaths, keys: ReadonlyMap<string, PathRecord['host']>, transaction?: string): void {
  let ledger = readLedger(paths);
  for (const [key, host] of keys) {
    const write = readRetiredPathWrite(paths, key);
    if (!write || write.record.host !== host || write.record.owner !== 'core') continue;
    const current = ledger.paths[key];
    if (current && !sameApartFromIdentity(current, write.record)) continue;
    // The staged rollback can only regain ownership after its identity lands at the target.
    // Otherwise an intact forward result is final. An external edit keeps any unresolved backup.
    const restored = rollbackLanded(key, write);
    const forward = !restored && retirementLanded(key, write);
    const unsettledBackup = write.record.kind === 'replaced' && write.rollbackIdentity !== undefined;
    const { identity: _identity, ...unproved } = write.record;
    const final = restored ?? (forward ? undefined : current ?? (unsettledBackup ? unproved : undefined));
    const next = setRetiredPathRecord(ledger, key, final, forward ? write.record.backup : undefined);
    if (JSON.stringify(current) !== JSON.stringify(final) || next.retired !== ledger.retired) {
      writeLedger(paths, next);
      ledger = next;
    }
    // A created-file rollback can stop after publishing a hard link to its staged entry.
    const stagedIdentity = write.rollbackIdentity ?? write.forwardIdentity;
    if (write.staged && stagedIdentity !== null && matchesRecordedEntryIdentity(observeEntryIdentity(write.staged), stagedIdentity)) {
      discardStagedEntry(write.staged);
      syncDirectoryDurably(dirname(write.staged));
    }
    // A candidate can recover after its parent took the snapshot. Preserve this proof for their rollback.
    if (transaction === undefined) clearRetiredPathWrite(paths, key);
  }
}

/** Describe a whole-path revert, including the proof and recovery copy when the file stays. */
export function planPathRevertEntry(paths: HostConfigPaths, key: string, record: PathRecord, retire = false): HostConfigRevertEntry {
  const vault = record.backup ? vaultPath(paths, record.backup) : undefined;
  if (retire && record.link_target !== undefined) {
    return { path: key, action: 'kept_edited', code: 'host_config_retired_link', vault };
  }
  const pending = retire && record.kind !== 'user_managed' ? readRetiredPathWrite(paths, key) : null;
  if (pending && sameApartFromIdentity(pending.record, record) && retirementLanded(key, pending)) return { path: key, action: 'released' };
  const action = planPathRevert(key, record);
  if (action === 'released' && retire && record.kind === 'replaced') {
    return { path: key, action: 'kept_edited', code: 'host_config_entry_absent', vault };
  }
  if (action !== 'kept_edited') return { path: key, action };
  const proof = pathRecordProof(key, record);
  const entry: HostConfigRevertEntry = { path: key, action, ...(vault && { vault }) };
  if (proof === 'replaced') return { ...entry, code: 'host_config_entry_replaced' };
  if (proof === 'unproved') return { ...entry, code: 'host_config_identity_missing' };
  return entry;
}

/** One write of a revert and the ledger change that it makes. */
export interface RevertStep {
  /**
   * `delete`: the write takes an entry or rh's added text away, so its claim
   * leaves the ledger before it. `restore`: the write gives the user's bytes
   * back, so its claim stays until it lands. `release`: no write; the claim
   * goes at once.
   */
  readonly kind: 'delete' | 'restore' | 'release';
  readonly write?: () => void;
  readonly commit: (ledger: HostConfigLedger) => HostConfigLedger;
}

/**
 * The order of a revert without a path journal (P4, #2854). One durable ledger write takes out
 * each claim whose write deletes an entry or only takes out rh's added text
 * (#3227), and each release, before the first
 * write: a failure or a kill then leaves an entry with no claim, never a claim
 * without its entry, so a later run cannot delete an entry that the user put
 * back. The deletions run next. A restore keeps its claim and vault copy
 * until its write lands, so a failed restore can run again; each landed
 * restore reaches the ledger also when a later write fails. The caller writes
 * the returned ledger with its closing state.
 */
export function retireThenDestroy(paths: HostConfigPaths, ledger: HostConfigLedger, steps: readonly RevertStep[]): HostConfigLedger {
  const early = steps.filter((step) => step.kind !== 'restore');
  let state = early.reduce((current, step) => step.commit(current), ledger);
  if (early.length) writeLedger(paths, state);
  for (const step of early) step.write?.();
  try {
    for (const step of steps.filter((entry) => entry.kind === 'restore')) {
      step.write!();
      state = step.commit(state);
    }
  } catch (error) {
    writeLedger(paths, state);
    throw error;
  }
  return state;
}

function syncRetirementFile(path: string): void {
  // Windows FlushFileBuffers needs a handle opened for write access.
  const access = process.platform === 'win32' ? constants.O_RDWR : constants.O_RDONLY | constants.O_NOFOLLOW;
  const fd = openSync(path, access);
  try { fsyncSync(fd); } finally { closeSync(fd); }
  syncDirectoryDurably(dirname(path));
}

function persistRetiredPathWrite(path: string, write: RetiredPathWrite): void {
  if (lstatSync(dirname(path), { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new HostConfigError('host_config_invalid_state', `retirement journal directory is a link: ${dirname(path)}`);
  }
  ensureSelfIgnoringDirectory(dirname(path));
  publishFileByRename(path, Buffer.from(JSON.stringify(write)), `${path}.${randomUUID()}.tmp`);
  syncDirectoryDurably(dirname(dirname(path)));
}

/** Publish after the journal records the staged identity and the original claim, including its vault reference. */
function writeRetiredEntry(paths: HostConfigPaths, key: string, entry: Extract<PathEntry, { type: 'file' }> | null,
  from: () => boolean, absent: boolean, intent: (identity: string | null) => RetiredPathWrite): RetiredPathWrite {
  const check = () => {
    if (hostPathKey(paths, key) !== key || !from()) {
      throw new HostConfigError('host_config_target_changed', `the target changed before retirement write: ${key}`);
    }
  };
  check();
  const staged = entry ? stagePathEntry(key, entry).staged : null;
  const identity = staged ? observeEntryIdentity(staged) : null;
  try {
    if (staged && identity === null) throw new HostConfigError('host_config_target_changed', `the retirement staging file vanished: ${key}`);
    if (staged) syncRetirementFile(staged);
    const write = { ...intent(identity), ...(staged ? { staged } : {}) };
    persistRetiredPathWrite(retiredPathWritePath(paths, key), write);
    retryWindowsSharingRace(() => {
      if (staged && (!observeFile(staged).bytes?.equals(entry!.bytes) || observeEntryIdentity(staged) !== identity)) {
        throw new HostConfigError('host_config_target_changed', `the retirement staging file changed: ${key}`);
      }
      check();
      if (staged) {
        if (absent) linkSync(staged, key);
        else renameSync(staged, key);
      } else {
        removeTarget(key as HostPath, { existed: true, sha256: (write.record.committed as Extract<PathCommitted, { type: 'file' }>).sha256 });
      }
    });
    syncDirectoryDurably(dirname(key));
    return write;
  } finally {
    if (staged && identity !== null && observeEntryIdentity(staged) === identity) discardStagedEntry(staged);
  }
}

function writeRetiredPath(paths: HostConfigPaths, key: string, record: PathRecord, options: HostConfigPathOptions): void {
  const current = () => pathRecordIsCurrent(key, record);
  if (!current()) throw new HostConfigError('host_config_target_changed', `the target changed before retirement: ${key}`);
  if (options.transaction) {
    keepPreimage(options.transaction, key);
    syncRetirementFile(preimagePath(options.transaction, key));
    syncDirectoryDurably(options.transaction);
  }
  const entry = record.kind === 'replaced'
    ? { type: 'file' as const, bytes: readVault(paths, record.backup!), mode: statSync(key).mode }
    : null;
  writeRetiredEntry(paths, key, entry, current, false,
    forwardIdentity => ({ record, transaction: options.transaction ?? null, forwardIdentity }));
}

function rollbackRetiredPath(paths: HostConfigPaths, key: string, write: RetiredPathWrite, transaction: string): PathRecord | undefined {
  const preimage = preimagePath(transaction, key);
  const { observation, bytes } = observeFile(preimage);
  const { record } = write;
  if (!bytes || !observation.existed || observation.type !== 'file' || record.committed.type !== 'file'
    || observation.sha256 !== record.committed.sha256) return undefined;
  const pending = writeRetiredEntry(paths, key, { type: 'file', bytes, mode: statSync(preimage).mode }, () => retirementLanded(key, write),
    write.forwardIdentity === null, identity => ({ ...write, rollbackIdentity: identity! }));
  return rollbackLanded(key, pending);
}

function resolveRevertLedgerKey(paths: HostConfigPaths, ledger: HostConfigLedger, rawPath: string): string {
  const canonical = hostPathKey(paths, rawPath);
  if (ledger.paths[canonical]) return canonical;
  const resolvedRaw = resolve(rawPath);
  const matchesAlias = (candidate: string): boolean => {
    const rec = ledger.paths[candidate];
    if (rec?.host !== 'antigravity' || candidate.toLowerCase() !== canonical.toLowerCase()) return false;
    return antigravityDirMatches(dirname(canonical), dirname(candidate))
      || (basename(canonical) === basename(candidate) && antigravityDirMatches(dirname(dirname(canonical)), dirname(dirname(candidate))));
  };
  if (matchesAlias(resolvedRaw)) return resolvedRaw;
  return Object.keys(ledger.paths).find(matchesAlias) ?? canonical;
}

type WholePathRevertOptions = HostConfigPathOptions & (
  { readonly retire?: false; readonly expected?: readonly HostConfigRevertEntry[] }
  | { readonly retire: true; readonly expected?: never }
);

function revertWholePaths(paths: HostConfigPaths, only: readonly string[], options: WholePathRevertOptions, antigravity?: AntigravityGuardedPaths): HostConfigRevertEntry[] {
  let ledger = readLedger(paths);
  const report: HostConfigRevertEntry[] = [];
  /** The entries of the dropped records: a created directory goes only with an entry inside it. */
  const dropped: string[] = [];
  const steps: RevertStep[] = [];
  for (const rawPath of only) {
    if (!antigravity) continue;
    const resolvedRaw = resolve(rawPath);
    if (isPathInside(antigravity.skillsDirRequested, resolvedRaw) || isAntigravitySkillsDirectoryPath(dirname(resolvedRaw))) {
      checkAntigravityPath(antigravity.skillsDir, 'directory');
    }
    if (isPathInside(antigravity.agentsDirRequested, resolvedRaw)
      || isAntigravityAgentsDirectoryPath(dirname(resolvedRaw))
      || isAntigravityAgentsDirectoryPath(dirname(dirname(resolvedRaw)))) {
      checkAntigravityPath(antigravity.agentsDir, 'directory');
      if (isAntigravityAgentsDirectoryPath(dirname(dirname(resolvedRaw)))) {
        checkAntigravityParentDir(dirname(resolvedRaw));
      }
    }
  }
  for (const key of new Set(only.map((path) => resolveRevertLedgerKey(paths, ledger, path)))) {
    const record = ledger.paths[key];
    if (!record) continue;
    if (record.host === 'antigravity' && antigravity) checkAntigravityGuardedRecord(key, antigravity);
    const planned = planPathRevertEntry(paths, key, record, options.retire);
    report.push(planned);
    const { action } = planned;
    const releaseEdited = options.retire && action === 'kept_edited' && record.kind === 'created';
    if (action === 'kept_edited' && !releaseEdited) continue;
    const entry = pathRecordEntry(key, record);
    if (!releaseEdited) dropped.push(entry);
    const commit = (state: HostConfigLedger): HostConfigLedger => {
      const { [key]: _gone, ...records } = state.paths;
      return { ...state, paths: records, retired: retire(state.retired, record.backup ? [record.backup] : []) };
    };
    if (options.retire) {
      const changesEntry = action === 'removed' || action === 'restored';
      const pending = record.kind !== 'user_managed' ? readRetiredPathWrite(paths, key) : null;
      if (changesEntry) writeRetiredPath(paths, key, record, options);
      else if (action === 'released' && pending && sameApartFromIdentity(pending.record, record) && !retirementLanded(key, pending)) {
        throw new HostConfigError('host_config_target_changed', `the target changed before releasing its retirement record: ${key}`);
      }
      ledger = commit(ledger);
      writeLedger(paths, ledger);
      // Keep the same journal available for compensation until the enclosing install finishes.
      if (!options.transaction && (changesEntry || pending)) clearRetiredPathWrite(paths, key);
      continue;
    }
    if (action === 'released') { steps.push({ kind: 'release', commit }); continue; }
    steps.push({ kind: action === 'removed' ? 'delete' : 'restore', commit, write: () => {
      if (record.host === 'antigravity' && antigravity) checkAntigravityGuardedRecord(key, antigravity);
      if (options.transaction) keepPreimage(options.transaction, entry);
      if (record.kind === 'replaced') {
        const committed = record.committed as Extract<PathCommitted, { type: 'file' }>;
        replaceTarget(entry as HostPath, readVault(paths, record.backup!), { existed: true, sha256: committed.sha256 }, options.stage?.(entry));
      } else removePathEntry(entry);
    } });
  }
  if (options.expected && !isDeepStrictEqual(options.expected, report)) {
    throw new HostConfigError('host_config_target_changed', 'configuration changed after preview: ' + only.join(', '));
  }
  const state = retireThenDestroy(paths, ledger, steps);
  const attempted = ledger.directories.filter((directory) =>
    (!antigravity || (!isAntigravityContainerDir(directory, antigravity)
      // Rollback needs the original parent for the restored agent file.
      && !(options.transaction && isAntigravityAgentContainerDir(directory))))
    && dropped.some((key) => isPathInside(directory, key)));
  cleanupCreatedDirectories(paths, state, attempted, antigravity, options.transaction);
  return report;
}

interface FragmentRevert {
  readonly content: string;
  readonly removed: readonly FragmentRecord[];
  readonly kept: readonly string[];
  readonly uninspected: readonly string[];
  readonly changed: readonly string[];
  /** Records that went with no edit, since their text was already at the inverse: the user changed the file there. */
  readonly atInverse: number;
  /** An edit set text back from the backup; with none, the revert only took out rh's added text. */
  readonly restored: boolean;
}

/**
 * The per-fragment rule: a fragment goes only while the text at its selector
 * is still byte-identical to what rh recorded. An `add` is taken out. An
 * override (or a selected refresh of text that rh never recorded) is set back
 * to its text in the backup, which holds the file before rh's first write
 * over the user's bytes and never changes; with no backup it stays. Every
 * other fragment stays. `all` holds every record of the file: a container
 * that a removal empties goes only when one of them proves that rh created it.
 */
function revertFragments(fileFormat: FileFormat | undefined, content: string, records: readonly FragmentRecord[], all: readonly FragmentRecord[], backup: string | null): FragmentRevert {
  const removed: FragmentRecord[] = [];
  const kept: string[] = [];
  const uninspected: string[] = [];
  const changed: string[] = [];
  let atInverse = 0;
  let restored = false;
  for (const record of records) {
    const format = fragmentFormat(fileFormat, record.selector);
    // A file that the strategy can no longer read keeps every fragment and marks the selector uninspected.
    const located = format ? locatedText(format, content, record.selector) : undefined;
    if (!format || located === undefined) {
      kept.push(record.selector);
      uninspected.push(record.selector);
      continue;
    }
    if (isInverse(format, record, located, backup)) {
      // The text is already what the revert would leave: only the record goes.
      removed.push(record);
      atInverse += 1;
      continue;
    }
    const intact = record.inserted !== '' && located === record.inserted;
    if (!intact || (record.kind !== 'add' && backup === null)) {
      kept.push(record.selector);
      continue;
    }
    const edit = record.kind === 'add' ? format.remove(content, record.selector, all) : format.restore(content, record.selector, backup!, all);
    if (edit.removed !== edit.inserted) changed.push(record.selector);
    content = content.slice(0, edit.at) + edit.inserted + content.slice(edit.at + edit.removed.length);
    removed.push(record);
    restored ||= record.kind !== 'add';
  }
  return { content, removed, kept, uninspected, changed, atInverse, restored };
}

/**
 * The inverse of a fragment: no text for an `add`, and the selector's text in
 * the backup for any other kind. With no backup, or a backup that the strategy
 * cannot read, there is no proof.
 */
function isInverse(format: FragmentFormat, record: FragmentRecord, located: string | null, backup: string | null): boolean {
  if (record.kind === 'add') return located === null;
  if (backup === null) return false;
  const before = locatedText(format, backup, record.selector);
  return before !== undefined && before === located;
}

/** What a revert knows about one recorded file. */
export interface FileRevertInput {
  readonly path: string;
  /** The file record's format; absent on an older record, where the path's name gives it. */
  readonly format?: FileFormat;
  readonly kind: FileRecord['kind'];
  readonly hasBackup: boolean;
  readonly externalChange: boolean;
  /** The file hashes to the record's `committed`. */
  readonly committed: boolean;
  readonly existed: boolean;
  /** The requested path is there while the file that it names is missing: a link that dangles. */
  readonly requestedPresent?: boolean;
  /** The file's bytes; null when it is missing or not a regular file. */
  readonly bytes: Buffer | null;
  /** The bytes before rh, for the whole-file restore. */
  readonly backup: () => Buffer;
  /** The records that this revert takes out, after its filter. */
  readonly own: readonly FragmentRecord[];
  /** Every record of the file. */
  readonly all: readonly FragmentRecord[];
  readonly filtered: boolean;
  /** The caller scopes the revert to an exact addition and keeps the container. */
  readonly preserveContainer?: boolean;
  /** The file before rh; absent for a record that a migration has not written yet, which counts as unknown. */
  readonly baseline?: FileBaseline;
  /** The vault reference of `backup`. */
  readonly backupReference?: Sha256 | null;
}

export interface FileRevertPlan {
  readonly entry: HostConfigRevertEntry;
  /** `restores`: the write puts user bytes back; false when it only takes out rh's added text, which makes it a removal. */
  readonly write: { readonly kind: 'remove' } | { readonly kind: 'replace'; readonly content: Buffer; readonly restores: boolean } | null;
  /** `drop`: the file record goes; `update`: it stays and `committed` follows the write; `keep`: it stays as it is. */
  readonly record: 'drop' | 'update' | 'keep';
  readonly removed: readonly FragmentRecord[];
}

/**
 * The revert of one recorded file, with no read or write: `revert` carries it
 * out, and a dry run before a migration reports it for records not written yet.
 */
export function planFileRevert(input: FileRevertInput): FileRevertPlan {
  return checkBaseline(input, planRevertWrite(input));
}

/**
 * A whole-file restore needs a backup that is the file before rh: an
 * `overrides-only` file takes its backup at the first override, after rh may
 * have added to it, so it goes by the per-fragment rule. An unknown baseline
 * keeps the backup as the restore target (a migration's adopted state).
 */
function backupIsBaseline(input: FileRevertInput): boolean {
  const baseline = input.baseline;
  return baseline?.state !== 'known' || (baseline.existed && input.backupReference === baseline.sha256);
}

function planRevertWrite(input: FileRevertInput): FileRevertPlan {
  const { path, kind, own, all, filtered } = input;
  const format = input.format ?? fileFormatOf(path);
  const selectors = own.map((entry) => entry.selector);
  const uninspectedEntry = (): HostConfigRevertEntry => ({
    path,
    action: 'kept_edited',
    kept: selectors,
    ...(selectors.length ? { uninspected: selectors } : {}),
  });
  // A dangling link is still there, so the file is not absent: it and its records stay.
  if (!input.existed && input.requestedPresent) return { entry: uninspectedEntry(), write: null, record: 'keep', removed: [] };
  if (!input.existed && (!filtered || input.preserveContainer)) {
    return { entry: { path, action: 'already_absent' }, write: null, record: own.length === all.length ? 'drop' : 'keep', removed: own };
  }
  if (!filtered && !input.externalChange && input.committed && (kind === 'created' || (input.hasBackup && backupIsBaseline(input)))) {
    if (kind === 'created') return { entry: { path, action: 'removed' }, write: { kind: 'remove' }, record: 'drop', removed: all };
    const backup = input.backup();
    if (input.bytes !== null && backup.equals(input.bytes)) return { entry: { path, action: 'released' }, write: null, record: 'drop', removed: all };
    // The file is exactly what rh last wrote over its backup: with only `add` fragments, the backup is the file without rh's bytes.
    return { entry: { path, action: 'text_removed' }, write: { kind: 'replace', content: backup, restores: all.some((record) => record.kind !== 'add') }, record: 'drop', removed: all };
  }
  if (!input.existed || input.bytes === null) return { entry: uninspectedEntry(), write: null, record: 'keep', removed: [] };
  const original = decode(input.bytes, path);
  const result = revertFragments(format, original, own, all, input.hasBackup ? decode(input.backup(), path) : null);
  const removed = new Set(result.removed);
  const remaining = all.filter((entry) => !removed.has(entry));
  const textChanged = result.content !== original;
  const content = Buffer.from(result.content, 'utf8');
  const withKept = (action: HostConfigRevertEntry['action']): HostConfigRevertEntry => ({
    path,
    action,
    ...(result.kept.length ? { kept: result.kept, ...(textChanged ? { changed: result.changed } : {}) } : {}),
    ...(result.uninspected.length ? { uninspected: result.uninspected } : {}),
  });
  if (input.preserveContainer && !remaining.length) {
    return { entry: withKept(textChanged ? 'text_removed' : 'released'), write: textChanged ? { kind: 'replace', content, restores: false } : null, record: 'drop', removed: result.removed };
  }
  if (filtered || result.kept.length || remaining.length) {
    // The file keeps its record; `committed` follows the write, and an outside edit stays recorded.
    const action = result.kept.length || !removed.size ? 'kept_edited' : textChanged ? 'text_removed' : 'released';
    return { entry: withKept(action), write: textChanged ? { kind: 'replace', content, restores: result.restored } : null, record: textChanged ? 'update' : 'keep', removed: result.removed };
  }
  // A changed file with no fragment to take out (a created file) stays with its record.
  if (!removed.size && !(kind === 'text_block' && !input.hasBackup)) return { entry: withKept('kept_edited'), write: null, record: 'keep', removed: [] };
  // An outside edit or a fragment the user already removed leaves the file in the user's control.
  const empty = kind === 'created' && !input.externalChange && result.atInverse === 0 && all.some((record) => fragmentFormat(format, record.selector)?.empty(result.content) === true);
  const write = empty ? { kind: 'remove' as const } : textChanged ? { kind: 'replace' as const, content, restores: result.restored } : null;
  return { entry: withKept(empty ? 'removed' : textChanged ? 'text_removed' : 'released'), write, record: 'drop', removed: result.removed };
}

/**
 * The check before a write (D1, #2851): when the baseline is known, the file
 * has no outside change and every fragment goes, the result must be the file
 * before rh, by hash or by absence. A mismatch writes nothing and keeps every
 * record. A filtered revert, an outside change or an unknown baseline proves
 * nothing about the baseline and is not checked.
 */
function checkBaseline(input: FileRevertInput, plan: FileRevertPlan): FileRevertPlan {
  const baseline = input.baseline;
  if (plan.record !== 'drop' || !input.existed) return plan;
  if (baseline?.state !== 'known') return { ...plan, entry: { ...plan.entry, baseline: 'unknown' } };
  if (input.filtered || input.externalChange || !input.committed) return plan;
  const result = plan.write === null ? input.bytes : plan.write.kind === 'remove' ? null : plan.write.content;
  const equal = baseline.existed ? result !== null && sha256Prefixed(result) === baseline.sha256 : result === null;
  if (equal) return { ...plan, entry: { ...plan.entry, baseline: 'proved' } };
  return { entry: { path: input.path, action: 'failed', code: 'host_config_restore_mismatch' }, write: null, record: 'keep', removed: [] };
}

/** The requested path itself is there, before its links are followed: lstat of the leaf. */
function requestedPresent(path: string): boolean {
  return lstatSync(resolve(path), { throwIfNoEntry: false }) !== undefined;
}

/**
 * The revert of the file that `adopt` would record now, with no write: a dry
 * run before a migration observes the file as `revert` does after it (links
 * followed, then lstat) and plans by the same rule, also for an absent file.
 */
export function planAdoptedRevert(env: NodeJS.ProcessEnv, path: string, adoption: HostConfigAdoption): HostConfigRevertEntry {
  const resolved = resolveHostPath(hostConfigPaths(env), path);
  const { observation, bytes } = observeFile(resolved);
  const records = adoption.fragments.map((fragment) => ({ file: resolved, ...fragment }));
  return planFileRevert({
    path: resolved, format: fileFormatOf(path), kind: adoption.kind ?? (adoption.backup === null ? 'created' : 'text_block'), hasBackup: adoption.backup !== null,
    externalChange: adoption.externalChange, committed: true, existed: expectedOf(observation, resolved).existed, requestedPresent: requestedPresent(path), bytes,
    backup: () => adoption.backup!, own: records, all: records, filtered: false,
  }).entry;
}

interface RevertFilter {
  readonly owner?: string;
  readonly selectors?: readonly string[];
}

function matchesFilter(record: FragmentRecord, filter: RevertFilter): boolean {
  return (filter.owner === undefined || record.owner === filter.owner) && (filter.selectors === undefined || filter.selectors.includes(record.selector));
}

function planPiRulesContainerRevert(path: HostPath, record: FileRecord, committed: boolean, plan: FileRevertPlan): FileRevertPlan {
  if (record.kind !== 'created' || record.baseline.state !== 'known' || record.baseline.existed
    || !committed || plan.write?.kind !== 'replace' || plan.write.content.length !== 0 || piContextOverride(path) !== undefined) return plan;
  // A case-insensitive lookup of AGENTS.MD can name the same entry as AGENTS.md.
  if (piContextFallback(path, realpathSync.native(path)) === undefined) return plan;
  return { ...plan, entry: { path, action: 'removed', baseline: 'proved' }, write: { kind: 'remove' } };
}

/**
 * A file that hashes to `committed` with no external change and a backup (or
 * that rh created) reverts as a whole: the backup, or no file, is exactly the
 * state before rh, whatever the order of rh's edits. Any other file, and every
 * file under an owner or selector filter, goes by the per-fragment rule; the
 * file keeps its record while a fragment of it stays. Created directories go
 * after all files, only in an unfiltered revert; a directory that still holds
 * content keeps its record for a later revert.
 */
function revertFiles(paths: HostConfigPaths, only: readonly string[] | undefined, options: HostConfigRevertOptions, read: LedgerReader,
  user?: UserConfigFiles): HostConfigRevertEntry[] {
  const dryRun = options.dryRun === true;
  const filter: RevertFilter = { owner: options.owner, selectors: options.selectors };
  const filtered = filter.owner !== undefined || filter.selectors !== undefined;
  const ledger = read(paths);
  const report: HostConfigRevertEntry[] = [];
  const steps: RevertStep[] = [];
  const targets = only ? only.map((path) => user ? user.resolveFile(path) : resolveHostPath(paths, path)) : (Object.keys(ledger.files) as HostPath[]);
  refuseRecordedPaths(ledger, targets);
  const seen = new Set<string>();
  for (const [index, path] of targets.entries()) {
    const record = ledger.files[path];
    if (seen.has(path) || (!record && !options.requireJsonObject)) continue;
    seen.add(path);
    const isHooks = path === user?.antigravity.hooks;
    const isMcp = path === user?.antigravity.mcp;
    const fragmentOnly = isHooks || isMcp;
    // The fragment ledger does not prove ownership of a Pi file recreated with the same bytes.
    const preserveContainer = fragmentOnly || (path === user?.piRules && record.kind === 'created');
    user?.checkFile(path);
    const { observation, bytes } = observeFile(path);
    const current = expectedOf(observation, path);
    if (options.requireJsonObject && bytes !== null && !isRecord(parseJsonText(decode(bytes, path), path))) {
      throw new HostConfigError('host_config_unparseable_target', `${path}: the file is not a JSON object`);
    }
    if (!record) continue;
    const all = ledger.fragments.filter((entry) => entry.file === path);
    const own = all.filter((entry) => matchesFilter(entry, filter) && (!fragmentOnly || (entry.kind === 'add'
      && (isHooks ? isAntigravityFragment(entry) : isAntigravityCodegraphFragment(entry)))));
    if ((filtered || fragmentOnly) && !own.length) continue;
    const committed = isCommitted(record, current);
    const revert = planFileRevert({
      path, format: record.format, kind: record.kind, hasBackup: !fragmentOnly && record.backup !== null, externalChange: record.external_change, committed,
      existed: current.existed, requestedPresent: only !== undefined && requestedPresent(only[index]!), bytes, backup: () => readVault(paths, record.backup!), own, all,
      filtered: filtered || preserveContainer, preserveContainer, baseline: record.baseline, backupReference: record.backup,
    });
    const plan = !filtered && path === user?.piRules ? planPiRulesContainerRevert(path, record, committed, revert) : revert;
    report.push(plan.entry);
    const removed = new Set(plan.removed);
    const write = plan.write;
    if (!dryRun && write !== null) {
      snapshotHostConfigWrite(path, current, bytes, write.kind === 'remove' ? null : write.content);
    }
    const commit = (state: HostConfigLedger): HostConfigLedger => {
      const files = { ...state.files };
      if (plan.record === 'drop') delete files[path];
      else if (plan.record === 'update' && write?.kind === 'replace') {
        files[path] = { ...record, committed: { type: 'file', sha256: sha256Prefixed(write.content) }, external_change: record.external_change || !committed };
      }
      return { ...state, files, fragments: state.fragments.filter((entry) => !removed.has(entry)),
        retired: plan.record === 'drop' ? retire(state.retired, materialOf(record)) : state.retired };
    };
    steps.push(write === null ? { kind: 'release', commit }
      : write.kind === 'remove' ? { kind: 'delete', commit, write: () => {
        user?.checkFile(path);
        removeTarget(path, current);
      } }
        : { kind: write.restores ? 'restore' : 'delete', commit, write: () => {
          user?.checkFile(path);
          replaceTarget(path, write.content, current);
        } });
  }
  if (dryRun) return report;
  const state = retireThenDestroy(paths, ledger, steps);
  const attempted = filtered ? [] : ledger.directories.filter((directory) =>
    (!user || !isAntigravityContainerDir(directory, user.antigravity)) && (!only || targets.some((path) => isPathInside(directory, path))));
  cleanupCreatedDirectories(paths, state, attempted, user?.antigravity);
  return report;
}

/** The vault copies that a file record holds. */
function materialOf(record: FileRecord): Sha256[] {
  return [record.backup, record.external_backup].filter((reference): reference is Sha256 => typeof reference === 'string');
}

/** Retire released vault copies now; a copy retired before restarts its 30 days. */
function retire(retired: readonly RetiredMaterial[], released: readonly Sha256[]): RetiredMaterial[] {
  if (!released.length) return [...retired];
  const at = new Date().toISOString();
  const fresh = [...new Set(released)];
  return [...retired.filter((entry) => !fresh.includes(entry.sha256)), ...fresh.map((sha256) => ({ sha256, at }))];
}

function adoptFile(paths: HostConfigPaths, target: string, adoption: HostConfigAdoption,
  { admit, saveLedger = writeLedger }: FileMutationScope): 'adopted' | 'recorded' {
  const [path] = admit(paths, [target]) as [HostPath];
  const ledger = readLedger(paths);
  refuseRecordedPaths(ledger, [path]);
  if (ledger.files[path]) return 'recorded';
  const current = expectedOf(observeFile(path).observation, path);
  const kind = adoption.kind ?? (adoption.backup === null ? 'created' : 'text_block');
  if (kind === 'created' && adoption.backup !== null) throw new HostConfigError('host_config_invalid_state', `a created file has no backup: ${path}`);
  const format = fileFormatOf(target);
  const record: FileRecord = {
    kind,
    baseline: { state: 'unknown' },
    committed: committedOf(current),
    backup: adoption.backup === null ? null : putVault(paths, adoption.backup),
    external_change: adoption.externalChange,
    ...(format ? { format } : {}),
  };
  const fragments = adoption.fragments.map((fragment) => ({ file: path, ...fragment }));
  saveLedger(paths, { ...ledger, files: { ...ledger.files, [path]: record }, fragments: [...ledger.fragments, ...fragments] });
  return 'adopted';
}

/**
 * A file with no record gets `text_block` with an unknown baseline and no
 * backup, so a revert releases it. A recorded file keeps its backup, which
 * may still hold the removed text, so it is marked `external_change` and a
 * revert takes out rh's fragments one by one instead of restoring that backup.
 */
function removeUnrecordedText(paths: HostConfigPaths, target: string, expectedSha256: Sha256, removals: readonly ((content: string) => FragmentEdit)[]): Sha256 | null {
  const [path] = admitPaths(paths, [target]) as [HostPath];
  const ledger = readLedger(paths);
  refuseRecordedPaths(ledger, [path]);
  const { observation, bytes } = observeFile(path);
  const preimage = expectedOf(observation, path);
  if (!preimage.existed || preimage.sha256 !== expectedSha256) {
    throw new HostConfigError('host_config_invalid_state', `the file changed since rh planned its removal, so rh writes nothing to it: ${path}`);
  }
  const content = decode(bytes, path);
  let result = content;
  for (const removal of removals) {
    const edit = removal(result);
    if (edit.inserted !== '' || result.slice(edit.at, edit.at + edit.removed.length) !== edit.removed) {
      throw new HostConfigError('host_config_invalid_state', `a removal must only take out text that is in the file, so rh writes nothing to it: ${path}`);
    }
    result = result.slice(0, edit.at) + result.slice(edit.at + edit.removed.length);
  }
  if (result === content) return null;
  const written = Buffer.from(result, 'utf8');
  const committed: FileCommitted = { type: 'file', sha256: sha256Prefixed(written) };
  const external_backup = putVault(paths, bytes!);
  const previous = ledger.files[path];
  const record: FileRecord = previous ? { ...previous, committed, external_backup, external_change: true }
    : { kind: 'text_block', baseline: { state: 'unknown' }, committed, backup: null, external_backup, external_change: false };
  writeLedger(paths, { ...ledger, files: { ...ledger.files, [path]: record } });
  try {
    replaceTarget(path, written, preimage);
  } catch (error) {
    writeLedger(paths, ledger);
    throw error;
  }
  return committed.sha256;
}

/** Diagnostics for entries that a transaction rollback could not restore. */
export interface HostConfigRollbackResult {
  readonly unresolved: readonly string[];
}

const fragmentKey = (record: FragmentRecord): string => `${record.owner}\0${record.selector}`;

/**
 * The rollback of the gate writes of one transaction on the ledger at `paths`,
 * from the ledger as it was before the transaction (`snapshot`, null when there
 * was none), and the transaction directory that holds the path preimages
 * (`transaction`). A path entry goes back through `options.stage` (#2903). It
 * writes the host files and then the ledger: the snapshot's records, except
 * the path record of each entry that it cannot undo, which stays so that the
 * entry keeps its owner.
 * Runtime fragment writes restore their pre-transaction file copies first.
 * A file can change even when its new fragment records match the old ones.
 * For other files whose records changed, an intact fragment goes back to its
 * state before the transaction: to its snapshot text after a refresh, to its
 * adopted text when the transaction adopted it, out when the transaction
 * added it, and to its backup text when the transaction overrode a user
 * value. A file of which the transaction took a whole copy goes back to that
 * copy first. A file that the transaction created goes only when the file did not
 * exist before it and still holds exactly what it wrote. A file whose
 * unrecorded text the transaction removed (a new `external_backup` and no
 * fragment change) gets its record before the transaction only when the
 * caller already put the file back to that backup; otherwise the record
 * stays. A dropped file record stays dropped with its fragments and the
 * retirement of its vault copies (P4, #3227).
 */
export function rollbackHostConfigTransaction(paths: HostConfigPaths, snapshot: Buffer | null, transaction: string, options: Pick<HostConfigPathOptions, 'stage'> & {
  readonly piRules?: HostPath;
} = {}): HostConfigRollbackResult {
  const unresolved: string[] = [];
  const before = snapshot === null ? EMPTY_LEDGER : parseSnapshotLedger(snapshot, `${paths.ledger} (transaction snapshot)`);
  const now = readLedger(paths);
  const snapshotted = restoreHostConfigFiles(paths, transaction, unresolved);
  const releasedFiles = new Set(Object.keys(before.files).filter(path => !now.files[path] && !snapshotted.has(path)));
  const files = Object.fromEntries(Object.entries(before.files).filter(([path]) => !releasedFiles.has(path)));
  const releasedMaterial = new Set([...releasedFiles].flatMap((path) => materialOf(before.files[path]!)));
  for (const path of Object.keys(now.files) as HostPath[]) {
    if (snapshotted.has(path)) continue;
    const record = now.files[path]!;
    const previous = before.files[path];
    const all = now.fragments.filter((entry) => entry.file === path);
    const earlier = before.fragments.filter((entry) => entry.file === path);
    const changed = all.filter((entry) => earlier.find((old) => fragmentKey(old) === fragmentKey(entry))?.inserted !== entry.inserted);
    const dropped = earlier.filter((old) => !all.some((entry) => fragmentKey(entry) === fragmentKey(old)));
    unresolved.push(...dropped.map((old) => `${path}: ${old.selector}`));
    if (path === options.piRules) {
      try { checkPiRulesPath(path); }
      catch (error) { unresolved.push((error as Error).message); continue; }
    }
    if (!changed.length && !dropped.length && record.external_backup && record.external_backup !== previous?.external_backup) {
      const current = expectedOf(observeFile(path).observation, path);
      if (!current.existed || current.sha256 !== record.external_backup) {
        files[path] = record;
        unresolved.push(path);
      }
      continue;
    }
    if (!changed.length) continue;
    const { observation, bytes } = observeFile(path);
    const current = expectedOf(observation, path);
    if (bytes === null || !isCommitted(record, current)) {
      unresolved.push(...changed.map((entry) => `${path}: ${entry.selector}`));
      continue;
    }
    // The bytes before an override in this transaction: the copy that it took of an outside edit, or the first backup.
    const source = previous && record.external_backup !== previous.external_backup ? record.external_backup : record.backup;
    const backup = source ? decode(readVault(paths, source), path) : null;
    // A whole-file copy that this transaction took holds every byte that its later writes changed, also outside the
    // fragments (a legacy migration): the file goes back to it, and only a fragment that it still shows as written,
    // by an earlier write of this transaction, gets its own edit.
    const copy = !previous || record.backup !== previous.backup ? record.backup
      : record.external_backup !== previous.external_backup ? record.external_backup ?? null : null;
    let content = decode(copy ? readVault(paths, copy) : bytes, path);
    const fileFormat = record.format ?? fileFormatOf(path);
    for (const entry of [...changed].reverse()) {
      const format = fragmentFormat(fileFormat, entry.selector);
      const range = format?.strategy.locate(content, entry.selector) ?? null;
      const old = earlier.find((candidate) => fragmentKey(candidate) === fragmentKey(entry));
      if (copy && (!range || content.slice(range.start, range.end) !== entry.inserted)) continue;
      if (!format || !range || content.slice(range.start, range.end) !== entry.inserted || (!old && entry.preimage === undefined && entry.kind !== 'add' && backup === null)) {
        unresolved.push(`${path}: ${entry.selector}`);
        continue;
      }
      const edit: FragmentEdit = old ? { at: range.start, removed: entry.inserted, inserted: old.inserted }
        : entry.preimage !== undefined ? { at: range.start, removed: entry.inserted, inserted: entry.preimage }
          : entry.kind === 'add' ? format.remove(content, entry.selector, all)
            : format.restore(content, entry.selector, backup!, all);
      content = content.slice(0, edit.at) + edit.inserted + content.slice(edit.at + edit.removed.length);
    }
    const created = !previous && record.kind === 'created' && record.baseline.state === 'known' && record.baseline.existed === false;
    if (created && all.some((entry) => fragmentFormat(fileFormat, entry.selector)?.empty(content) === true)) removeTarget(path, current);
    else if (content !== decode(bytes, path)) replaceTarget(path, Buffer.from(content, 'utf8'), current);
  }
  const restoredDirectories = new Set<string>();
  const removedDirectories = readTransactionPathSet(transaction, REMOVED_DIRECTORIES_FILE);
  const releasedPathClaims = readTransactionPathSet(transaction, RELEASED_PATH_CLAIMS_FILE);
  const pathRecords = rollbackWholePaths(paths, before, now, transaction, unresolved, releasedMaterial, removedDirectories, releasedPathClaims, restoredDirectories, options.stage);
  const addedDirs = now.directories.filter((directory) => !before.directories.includes(directory));
  const kept = removeCreatedDirectories(addedDirs, {
    identities: now.directory_identities,
    requireIdentity: isAntigravityAgentContainerDir,
  });
  const nextIdentities: Record<string, string> = { ...(before.directory_identities ?? {}) };
  for (const directory of restoredDirectories) {
    if (before.directory_identities?.[directory] !== undefined) {
      const identity = observeEntryIdentity(directory);
      if (identity !== null) nextIdentities[directory] = identity;
    }
  }
  for (const directory of kept) {
    const identity = now.directory_identities?.[directory];
    if (identity !== undefined) nextIdentities[directory] = identity;
  }
  const restored: HostConfigLedger = withDirectoryIdentities({
    ...before,
    files,
    fragments: before.fragments.filter((entry) => !releasedFiles.has(entry.file)),
    retired: [...before.retired.filter((entry) => !releasedMaterial.has(entry.sha256)), ...now.retired.filter((entry) => releasedMaterial.has(entry.sha256))],
    paths: pathRecords,
    tools: rollbackTools(before.tools, now.tools),
  }, [...before.directories, ...kept], nextIdentities);
  // No ledger before the transaction and no record left: the ledger file goes, as it was.
  if (snapshot === null && JSON.stringify(restored) === JSON.stringify(EMPTY_LEDGER)) rmSync(paths.ledger, { force: true });
  // A clean rollback puts the snapshot back as it was: a parent of an older protocol reads its ledger again. A protocol 4
  // snapshot cannot hold the identities that the live move added, so they alone do not keep a protocol 5 ledger (#3266).
  else if (snapshot !== null && (JSON.stringify(restored) === JSON.stringify(before)
    || (!unresolved.length && snapshotProtocol(snapshot) !== HOST_CONFIG_LEDGER_PROTOCOL && JSON.stringify(withoutIdentities(restored)) === JSON.stringify(before)))) writeLedgerBytes(paths, snapshot);
  else writeLedger(paths, restored);
  return { unresolved };
}

/** The protocol that a snapshot was written with; `parseSnapshotLedger` already checked its shape. */
function snapshotProtocol(snapshot: Buffer): unknown {
  return (JSON.parse(snapshot.toString('utf8')) as { protocol?: unknown }).protocol;
}

function withoutIdentities(ledger: HostConfigLedger): HostConfigLedger {
  const { directory_identities: _directoryIdentities, ...rest } = ledger;
  return { ...rest, paths: Object.fromEntries(Object.entries(ledger.paths).map(([key, { identity: _identity, ...record }]) => [key, record])) };
}

/**
 * Recreate missing parent directories for a path that rollback is restoring,
 * strictly when every missing ancestor was recorded in `before.directories`
 * and was removed during this transaction (dropped from `now.directories` or
 * recorded in `removedDirectories` before a later directory cleanup failed).
 */
function restoreRemovedParentDirectories(
  paths: HostConfigPaths,
  path: string,
  before: HostConfigLedger,
  now: HostConfigLedger,
  removedDirectories: ReadonlySet<string>,
  restoredDirectories: Set<string>,
): void {
  const missing = missingDirectories(path as HostPath);
  if (!missing.length) return;
  if (!missing.every((directory) => before.directories.includes(directory)
    && (!now.directories.includes(directory) || removedDirectories.has(directory)))) return;
  if (hostPathKey(paths, path) !== path) return;
  createDirectories(missing);
  for (const directory of missing) restoredDirectories.add(directory);
}

/**
 * The path records after a rollback. A path that the transaction wrote goes
 * back to its entry before the transaction: out when it was absent, the user
 * file from the vault when the transaction replaced one, and the transaction's
 * preimage when it refreshed or removed rh's entry. An entry that is no longer
 * what the transaction recorded stays with that record, and is returned.
 */
function rollbackWholePaths(paths: HostConfigPaths, before: HostConfigLedger, now: HostConfigLedger, transaction: string, unresolved: string[], releasedMaterial: Set<Sha256>, removedDirectories: ReadonlySet<string>, releasedPathClaims: ReadonlySet<string>, restoredDirectories: Set<string>, stage?: (target: string) => string): Record<string, PathRecord> {
  const records: Record<string, PathRecord> = { ...before.paths };
  for (const key of new Set([...Object.keys(before.paths), ...Object.keys(now.paths)])) {
    const old = before.paths[key];
    const current = now.paths[key];
    // A linked record acts on the file that its link names, also for the transaction's preimage.
    const record = current ?? old!;
    const at = pathRecordEntry(key, record);
    const preimage = hasPreimage(transaction, at);
    const retirement = at === key && record.committed.type === 'file' ? readRetiredPathWrite(paths, key) : null;
    if (retirement && (!old || sameApartFromIdentity(old, retirement.record))
      && (!current || sameApartFromIdentity(current, retirement.record))) {
      if (retirement.transaction !== transaction) {
        // The candidate finished an earlier transaction before running this one.
        if (current) records[key] = current;
        else {
          delete records[key];
          if (retirement.record.backup) releasedMaterial.add(retirement.record.backup);
        }
      } else {
        const original = old ?? retirement.record;
        const restored = rollbackLanded(key, retirement)
          ?? (current && pathRecordIsCurrent(key, current) ? current : undefined)
          ?? (preimage && retirementLanded(key, retirement)
            ? (restoreRemovedParentDirectories(paths, key, before, now, removedDirectories, restoredDirectories), rollbackRetiredPath(paths, key, retirement, transaction))
            : undefined);
        records[key] = restored ?? original;
        if (!restored && !pathRecordIsCurrent(key, original)) unresolved.push(key);
      }
      continue;
    }
    const marker = replacedPathAdoption(transaction, key);
    const adopted = lstatSync(marker, { throwIfNoEntry: false })?.isFile() ? readFileSync(marker, 'utf8') : null;
    // The imported record alone changed no live entry. A later force that backed up the live file changes the record.
    if (!preimage && adopted !== null && (!current || adopted === sha256Hex(JSON.stringify(current)))) continue;
    if (!preimage && old && current && old.identity !== current.identity) {
      const refreshed = observeFile(identityRefreshMarker(transaction, key)).bytes?.toString('utf8');
      // The snapshot already holds the prior record. A record-only refresh leaves the entry in place.
      if (refreshed === sha256Hex(JSON.stringify(current))) continue;
    }
    if (old && current && !preimage
      && (JSON.stringify(old) === JSON.stringify(current) || (old.identity === undefined && sameApartFromIdentity(old, current)))) {
      // A protocol 4 snapshot has no identities: the record keeps the one that the move of the live ledger gave it.
      records[key] = current;
      continue;
    }
    // A claim or release of a file that the user keeps changes no entry.
    if (current?.kind === 'user_managed' || (!current && old?.kind === 'user_managed')) continue;
    if (!current) {
      // A ledger-only path release recorded by this transaction restores its snapshot claim without writing disk.
      if (!preimage && releasedPathClaims.has(key)) continue;
      // Retirement can release a created claim after an edit, without a preimage or a write to the file.
      if (!preimage && old!.kind === 'created' && !pathRecordIsCurrent(key, old!)) {
        delete records[key];
        continue;
      }
      const entry = observePathEntry(at);
      // A revert in this transaction took the record out: the entry is gone, or it is the user file that came back from the vault.
      const reverted = entry === null || (old!.kind === 'replaced' && entry.type === 'file' && entry.sha256 === old!.backup);
      if (reverted && preimage) {
        if (!lstatSync(`${preimagePath(transaction, at)}.absent`, { throwIfNoEntry: false })) {
          restoreRemovedParentDirectories(paths, at, before, now, removedDirectories, restoredDirectories);
        }
        restorePreimage(transaction, at, stage?.(at));
        records[key] = restoredRecord(old!, at);
      }
      // A claim released on observation is a fact, not an effect of this transaction: it stays released (P4).
      else if (entry === null) delete records[key];
      else if (!pathRecordIsCurrent(key, old!)) unresolved.push(key);
      continue;
    }
    if (!pathRecordIsCurrent(key, current)) { records[key] = current; unresolved.push(key); continue; }
    if (current.kind === 'replaced' && current.backup !== old?.backup && !(adopted !== null && preimage)) {
      const committed = current.committed as Extract<PathCommitted, { type: 'file' }>;
      replaceTarget(at as HostPath, readVault(paths, current.backup!), { existed: true, sha256: committed.sha256 }, stage?.(at));
    } else if (!old && !preimage) removePathEntry(at);
    // A link that this transaction adopted has a preimage of itself, so it comes back; a created entry has an absent preimage.
    else if (preimage) {
      restorePreimage(transaction, at, stage?.(at));
      if (old) records[key] = restoredRecord(old, at);
    }
    else { records[key] = current; unresolved.push(key); }
  }
  return records;
}

/**
 * The record of an entry that a rollback put back from the transaction's preimage, which is a new file-system entry. The
 * transaction replaced or removed only an entry that rh owned then, so the copy of it is rh's entry, with its new identity.
 */
function restoredRecord(record: PathRecord, entry: string): PathRecord {
  const identity = observeEntryIdentity(entry);
  return record.kind === 'user_managed' || 'proof' in record.committed || identity === null ? record : { ...record, identity };
}

type LedgerReader = (paths: HostConfigPaths) => HostConfigLedger;

/**
 * The one recorded marked block of the file goes, with no check of its text.
 * The recovery copy and its record reach the vault and the ledger before the
 * write; a failed write puts the other records back and keeps the copy.
 */
function removeEditedBlock(paths: HostConfigPaths, target: string, dryRun: boolean, read: LedgerReader,
  resolveFile: (target: string) => HostPath = (entry) => resolveHostPath(paths, entry)): HostConfigBlockRemoval {
  const path = dryRun ? resolveFile(target) : admitPaths(paths, [target], resolveFile)[0]!;
  const ledger = read(paths);
  refuseRecordedPaths(ledger, [path]);
  const record = ledger.files[path];
  const blocks = ledger.fragments.filter((entry) => entry.file === path && isMarkedBlockSelector(entry.selector));
  if (!record || blocks.length !== 1) throw new HostConfigError('host_config_invalid_state', `rh records no single marked block in this file: ${path}`);
  const block = blocks[0]!;
  const { observation, bytes } = observeFile(path);
  if (bytes === null) throw new HostConfigError('host_config_invalid_state', `not a regular file: ${path}`);
  const content = decode(bytes, path);
  const format = fragmentFormat(record.format ?? fileFormatOf(path), block.selector)!;
  // An unbalanced block throws here, before any copy or write.
  if (!format.strategy.locate(content, block.selector)) throw new HostConfigError('host_config_invalid_state', `the recorded block is not in the file: ${path}`);
  const all = ledger.fragments.filter((entry) => entry.file === path);
  const edit = format.remove(content, block.selector, all);
  const result = Buffer.from(content.slice(0, edit.at) + edit.inserted + content.slice(edit.at + edit.removed.length), 'utf8');
  if (dryRun) return { path, selector: block.selector, recovery: null };
  const copy = putVault(paths, bytes);
  const at = new Date().toISOString();
  const fragments = ledger.fragments.filter((entry) => entry !== block);
  const files = { ...ledger.files };
  const remains = fragments.some((entry) => entry.file === path);
  if (remains) files[path] = { ...record, committed: { type: 'file', sha256: sha256Prefixed(result) } };
  else delete files[path];
  const recovery = [...ledger.recovery, { file: path, sha256: copy, at }];
  writeLedger(paths, { ...ledger, files, fragments, recovery, retired: remains ? [...ledger.retired] : retire(ledger.retired, materialOf(record)) });
  try { replaceTarget(path, result, expectedOf(observation, path)); }
  catch (error) {
    writeLedger(paths, { ...ledger, recovery });
    throw error;
  }
  return { path, selector: block.selector, recovery: join(paths.vault, copy.slice('sha256:'.length)) };
}

function refusePreview(): never {
  throw new HostConfigError('host_config_invalid_state', 'a preview gate writes nothing');
}

function recordCodegraphRetired(
  paths: HostConfigPaths,
  host: CodegraphRetirementHost,
  release: string,
  options: { readonly at?: string } = {},
): boolean {
  if (activeHostConfigFileTransaction() === undefined) {
    throw new HostConfigError('host_config_invalid_state', 'recording a CodeGraph retirement marker requires an active host-config file transaction');
  }
  const marker: CodegraphRetiredMarker = { host, release, at: options.at ?? new Date().toISOString() };
  if (!validCodegraphRetiredMarker(host, marker)) {
    throw new HostConfigError('host_config_invalid_state', `invalid CodeGraph retirement marker for host ${String(host)}`);
  }
  const ledger = readLedger(paths);
  if (ledger.codegraph_retired?.[host] !== undefined) return false;
  ensurePrivateDirectory(paths.root);
  writeLedger(paths, {
    ...ledger,
    codegraph_retired: {
      ...(ledger.codegraph_retired ?? {}),
      [host]: marker,
    },
  });
  return true;
}

export function openHostConfigGate(options: HostConfigGateOptions = {}): HostConfigGate {
  const env = options.env ?? process.env;
  const paths = hostConfigPaths(env);
  const preview = options.preview === true;
  const read: LedgerReader = preview ? readProjectedLedger : readLedger;
  const antigravity = antigravityGuardedPaths(env, paths);
  const user = userConfigFiles(env, paths, antigravity);
  const { resolveFile } = user;
  const admitUserFiles: FileAdmission = (layout, targets) => admitPaths(layout, targets, resolveFile);
  const scope = { admit: admitUserFiles };
  const recorded = (path: string) => {
    const resolved = resolveFile(path);
    return read(paths).fragments.filter((entry) => entry.file === resolved);
  };
  const planPaths = (writes: readonly HostConfigPathWrite[]) =>
    planWholePaths((ledger, path) => admitUserWrite(env, paths, ledger, path), paths, writes, read, antigravity, env);
  if (preview) {
    return {
      apply: refusePreview, planPaths, writePaths: refusePreview, delegate: refusePreview, revertPaths: refusePreview, addUserPathEntry: refusePreview,
      cleanupAntigravityAgentDirectories: refusePreview,
      releaseAbsentTools: (port) => releaseAbsentTools(paths, port, true, read),
      keepUserPaths: refusePreview, adoptReplacedPath: refusePreview, adopt: refusePreview, removeUnrecordedText: refusePreview,
      revert: (only, revertOptions) => revertFiles(paths, only, { ...revertOptions, dryRun: true }, read, user),
      removeEditedBlock: (path) => removeEditedBlock(paths, path, true, read, resolveFile),
      recordCodegraphRetired: refusePreview,
      recorded,
    };
  }
  return {
    apply: (changes) => applyChanges(paths, changes, scope, user),
    planPaths,
    writePaths: (writes, pathOptions) => writeWholePaths((ledger, path) => admitUserWrite(env, paths, ledger, path), paths, writes, pathOptions ?? {}, antigravity, env),
    delegate: (declared, run, pathOptions) => delegateWrites(env, paths, declared, run, pathOptions ?? {}),
    addUserPathEntry: (tool, entry, port) => addUserPathEntry(paths, tool, entry, port),
    releaseAbsentTools: (port, releaseOptions) => releaseAbsentTools(paths, port, releaseOptions?.dryRun === true, read),
    revertPaths: (only, revertOptions) => revertWholePaths(paths, only, revertOptions ?? {}, antigravity),
    cleanupAntigravityAgentDirectories: (directories) => {
      if (directories.length === 0) return;
      checkAntigravityPath(antigravity.agentsDir, 'directory');
      const ledger = readLedger(paths);
      const attempted = ledger.directories.filter(directory => directories.includes(directory)
        && (antigravityDirMatches(antigravity.agentsDir, directory) || antigravityDirMatches(antigravity.agentsDir, dirname(directory))));
      cleanupCreatedDirectories(paths, ledger, attempted, antigravity);
    },
    keepUserPaths: (owner, scope, kept) => keepUserPaths(env, paths, owner, scope, kept),
    adoptReplacedPath: (path, owner, backup, transaction) => adoptReplacedPath(env, paths, path, owner, backup, transaction),
    revert: (only, revertOptions) => revertFiles(paths, only, revertOptions ?? {}, read, user),
    adopt: (path, adoption) => adoptFile(paths, path, adoption, scope),
    removeUnrecordedText: (path, expectedSha256, removals) => removeUnrecordedText(paths, path, expectedSha256, removals),
    recorded,
    removeEditedBlock: (path, removeOptions) => removeEditedBlock(paths, path, removeOptions?.dryRun === true, read, resolveFile),
    recordCodegraphRetired: (host, release, recordOptions) => recordCodegraphRetired(paths, host, release, recordOptions),
  };
}

// ---- repository scope (#2854) ---------------------------------------------

/** The gate of one repository ledger: whole files that rh writes inside a worktree, outside the user ledger. */
export interface HostConfigRepositoryGate {
  /** As `HostConfigGate.writePaths`, for files inside the worktree only. */
  writePaths(writes: readonly HostConfigPathWrite[]): readonly string[];
  /**
   * Create each missing directory and its missing ancestors; the ledger lists
   * them before the `mkdir`, so a revert or rollback removes them when empty.
   * Returns the directories that it created.
   */
  createDirectories(directories: readonly string[]): readonly string[];
  /** As `HostConfigGate.revertPaths`, over the records of this repository ledger. */
  revertPaths(paths: readonly string[]): readonly HostConfigRevertEntry[];
}

/** What the repository scope adds to a whole-path write: the worktree, its target rule and its staging. */
export interface HostConfigRepositoryScope {
  /** The worktree root, links followed. */
  readonly worktree: string;
  /** Why rh may not write the target, or null; from the file system only. */
  readonly refusal: (target: string) => string | null;
  /** Where the bytes for one target wait before the rename; it checks the target again and throws when no safe place exists. */
  readonly stage: (target: string) => string;
  /** As `HostConfigPathOptions.transaction`: the run that keeps a preimage of each rh entry that it replaces. */
  readonly transaction?: string;
}

/** The host of a repository file, from its first path segment in the worktree; any other file is `repository` (#2903). */
const REPOSITORY_HOSTS: Readonly<Record<string, PathRecord['host']>> = { '.claude': 'claude', '.codex': 'codex' };

/** Git's own directory, rh's state and rh's in-checkout storage: never a repository record. */
const REPOSITORY_UNRECORDED = ['.git', '.repo-harness', '.ai/harness/backups'];

/**
 * A repository file is admitted anywhere in the worktree except
 * `REPOSITORY_UNRECORDED`, and only when the scope's target rule passes. A file
 * that the user ledger records stays with that ledger: one file never has two
 * owners (D10). The user ledger is read as the schema move would leave it,
 * since this gate never moves it.
 */
function admitRepositoryPath(env: NodeJS.ProcessEnv, paths: HostConfigPaths, scope: HostConfigRepositoryScope, path: string): { key: string; host: PathRecord['host'] } {
  const refused = scope.refusal(path);
  if (refused !== null) throw new HostConfigError('host_config_invalid_path', `rh does not write this repository file: ${refused}: ${path}`);
  const key = hostPathKey(paths, path);
  const rel = relative(scope.worktree, key).split(sep).join('/');
  if (!isPathInside(scope.worktree, key) || REPOSITORY_UNRECORDED.some((root) => rel === root || rel.startsWith(`${root}/`))) {
    throw new HostConfigError('host_config_invalid_path', `rh records no repository file in ${REPOSITORY_UNRECORDED.join(', ')} or outside the worktree ${scope.worktree}: ${path}`);
  }
  const host = REPOSITORY_HOSTS[rel.split('/')[0]!] ?? 'repository';
  const user = readProjectedLedger(hostConfigPaths(env));
  if (user.files[key] || pathRecordOf(user, key as HostPath) !== null) {
    throw new HostConfigError('host_config_invalid_state', `the user-level ledger records this file, so rh does not record it for the repository: ${path}`);
  }
  return { key, host };
}

/** Repository directories keep the default mode: the worktree is shared with Git and the user's tools. */
function createRepositoryDirectories(paths: HostConfigPaths, keys: readonly string[]): string[] {
  const created: string[] = [];
  for (const key of keys) {
    const missing = missingDirectories(join(key, '_') as HostPath);
    if (!missing.length) continue;
    const ledger = readLedger(paths);
    writeLedger(paths, { ...ledger, directories: [...ledger.directories, ...missing] });
    try { for (const directory of missing) { mkdirSync(directory); created.push(directory); } }
    catch (error) {
      removeCreatedDirectories(missing);
      writeLedger(paths, ledger);
      throw error;
    }
  }
  return created;
}

/** `paths` is the repository ledger layout. */
export function openRepositoryHostConfigGate(env: NodeJS.ProcessEnv, paths: HostConfigPaths, scope: HostConfigRepositoryScope): HostConfigRepositoryGate {
  return {
    writePaths: (writes) => {
      ensurePrivateDirectory(paths.root);
      return writeWholePaths((_ledger, path) => admitRepositoryPath(env, paths, scope, path), paths, writes, { stage: scope.stage, transaction: scope.transaction });
    },
    createDirectories: (directories) => {
      ensurePrivateDirectory(paths.root);
      return createRepositoryDirectories(paths, directories.map((directory) => admitRepositoryPath(env, paths, scope, directory).key));
    },
    revertPaths: (only) => revertWholePaths(paths, only, { stage: scope.stage }),
  };
}

/** The file records of one repository ledger (#3080): today only the `.git/info/exclude` of the clone. */
export interface HostConfigRepositoryFileGate {
  apply(changes: readonly HostConfigFileChange[]): HostConfigApplyResult;
  adopt(path: string, adoption: HostConfigAdoption): 'adopted' | 'recorded';
  /** Revert every file record of the ledger; each target passes the admission again first. A dry run writes nothing. */
  revert(options?: { readonly dryRun?: boolean }): readonly HostConfigRevertEntry[];
  recorded(path: string): readonly FragmentRecord[];
}

/**
 * The only file that a repository ledger records: `<common dir>/info/exclude`
 * of the clone whose key names the ledger, so no other repository ledger can
 * record it. The common dir must be canonical and `info` and `exclude` must be
 * no links (P6); a file that the user ledger records stays with it (D10).
 * Write and revert check it the same way, from the file system only. A common
 * dir that is gone has nothing to write over: its record can only be released.
 */
function admitRepositoryExclude(env: NodeJS.ProcessEnv, paths: HostConfigPaths, target: string): HostPath {
  const refuse = (reason: string): never => {
    throw new HostConfigError('host_config_invalid_path', `rh does not write this repository exclude file: ${reason}: ${target}`);
  };
  const info = dirname(target);
  const common = dirname(info);
  if (!isAbsolute(target) || basename(target) !== 'exclude' || basename(info) !== 'info') refuse('it is not <Git common dir>/info/exclude');
  // The same canonical form that keyed the ledger (`resolveGitCommonDirectory`).
  if (lstatSync(common, { throwIfNoEntry: false }) && realpathSync(common) !== common) refuse(`${common} is not a canonical path`);
  if (hostConfigRepositoryKey(common) !== basename(paths.root)) refuse(`the repository ledger ${paths.ledger} is not the ledger of ${common}`);
  for (const part of [info, target]) if (lstatSync(part, { throwIfNoEntry: false })?.isSymbolicLink()) refuse(`${part} is a link`);
  const path = resolveHostPath(paths, target);
  const user = readProjectedLedger(hostConfigPaths(env));
  if (user.files[path] || pathRecordOf(user, path) !== null) {
    throw new HostConfigError('host_config_invalid_state', `the user-level ledger records this file, so rh does not record it for the repository: ${target}`);
  }
  return path;
}

/** `paths` is the repository ledger layout. */
export function openRepositoryFileGate(env: NodeJS.ProcessEnv, paths: HostConfigPaths): HostConfigRepositoryFileGate {
  const admit: FileAdmission = (_paths, targets) => {
    const admitted = targets.map((target) => admitRepositoryExclude(env, paths, target));
    if (new Set(admitted).size !== admitted.length) throw new HostConfigError('host_config_invalid_state', 'a call names one path twice');
    ensurePrivateDirectory(paths.root);
    return admitted;
  };
  const saveLedger = (paths: HostConfigPaths, ledger: HostConfigLedger) => writeLedger(paths, ledger, (next) => {
    const { observation, bytes } = observeFile(paths.ledger);
    snapshotHostConfigWrite(paths.ledger, expectedOf(observation, paths.ledger), bytes, next);
  });
  const scope = { admit, saveLedger };
  return {
    apply: (changes) => applyChanges(paths, changes, scope),
    adopt: (path, adoption) => adoptFile(paths, path, adoption, scope),
    revert: (options) => {
      // A dry run reads an older ledger as the move leaves it; a revert reads only the current protocol.
      const read = options?.dryRun === true ? readProjectedLedger : readLedger;
      const keys = Object.keys(read(paths).files);
      for (const key of keys) admitRepositoryExclude(env, paths, key);
      return keys.length ? revertFiles(paths, keys, { dryRun: options?.dryRun === true }, read) : [];
    },
    recorded: (path) => {
      const resolved = admitRepositoryExclude(env, paths, path);
      return readLedger(paths).fragments.filter((entry) => entry.file === resolved);
    },
  };
}
