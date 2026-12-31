import { isRecord } from '../../core/evidence/is-record';
import type { PathRecord } from '../../core/host-config/types';
import { SHA256_PREFIXED_PATTERN } from '../../core/evidence/sha256-pattern';
import { sha256Prefixed } from '../../core/evidence/sha256';
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync } from 'fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { hashManagedTree, installedCopyTreeOptions, OWNER_MARKER } from '../managed-tree';
import { isRepoHarnessSourceCheckout } from '../source-checkout';
import { loadWorkflowContractAsset } from '../../core/adoption/workflow-contract-asset';
import { CLI_NAME, namesRetiredCli, RETIRED_CLI_NAME } from '../../core/skill-surface/cli-name';
import { gitSpawnSync, withoutRepositorySelectingGitEnv } from '../git/runner';
import { runGit } from '../git/run-git';
import { isReleasedPackageScript, isReleasedPackageScriptKey, isReleasedReferenceConfig, withoutReleasedRootRules } from './released-values';
import type { SkillSurfacePackage } from '../../core/skill-surface/catalog';
import { readSkillSurfaceCatalog } from '../skill-catalog';

export interface LeftoverItem {
  readonly location: 'project' | 'global';
  readonly surface: 'file' | 'directory' | 'skill' | 'symlink';
  readonly path: string;
  readonly retiredBy: string;
  readonly ownership: 'owned-clean' | 'owned-modified' | 'unowned';
  readonly proof: 'manifest' | 'owner-marker' | 'historical-fingerprint' | 'generated-shape' | 'released-root' | null;
  readonly action: 'remove' | 'refresh' | 'strip' | 'report';
  readonly sourcePath?: string;
  readonly expectedSourceHash?: string;
  readonly sourceSurface?: 'canonical-skill' | 'command-facade';
  readonly expectedContentHash?: string;
  readonly expectedSymlinkTarget?: string;
  readonly reason?: string;
  /** A notice only: the preview exit code and the pending state leave it out. */
  readonly advisory?: true;
  /** Set only by upgrade operator decisions; the inventory itself never writes it. */
  readonly operatorDecision?: { readonly decision: 'keep' | 'remove'; readonly status: 'applied' | 'stale' | 'rejected' };
}

export interface LegacyInventoryOptions {
  readonly skipRootContext?: boolean;
  readonly scope: 'project' | 'global' | 'all';
  readonly cwd: string;
  readonly home: string;
  readonly packageRoot: string;
  /**
   * The ledger's path records as a lookup by path, read at the CLI boundary.
   * It is a function because an upgrade run refreshes records between its plans.
   */
  readonly installOwnership: () => OwnedPathLookup;
}

interface RetirementAction {
  readonly id?: string;
  readonly action?: string;
  readonly ownership?: string;
  readonly location?: 'project' | 'global';
  readonly surface?: LeftoverItem['surface'];
  readonly retiredBy?: string;
  readonly cleanupMode?: string;
  readonly paths?: readonly string[];
  /** Exact-fingerprint removals that are skipped when the directory holds other entries. */
  readonly onlyWhenSoleEntry?: readonly string[];
  /** `user`: a path stays valid for user content, so a file with other bytes is not a leftover. */
  readonly otherContent?: 'user';
  readonly fingerprints?: Readonly<Record<string, string>>;
  readonly historicalFingerprints?: Readonly<Record<string, readonly string[]>>;
}
interface Contract { readonly installedCopyIncludes?: readonly string[]; readonly installedCopyExcludes?: readonly string[]; readonly helpers?: { readonly scripts?: readonly string[]; readonly internal?: readonly string[] }; readonly migrations?: { readonly upgrade?: { readonly actions?: readonly RetirementAction[] } } }
/** The path record of a host path, or null when the install owns no record of it. */
export type OwnedPathLookup = (path: string) => PathRecord | null;

const NONE_OWNED: OwnedPathLookup = () => null;

function stat(path: string): ReturnType<typeof lstatSync> | null {
  try { return lstatSync(path); } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return null;
    throw error;
  }
}

/**
 * Check the authority and all descendants without resolving a symlink. An
 * entry that rh cannot inspect (EACCES, EPERM, ELOOP) is not safe, so the
 * caller reports or skips that path and the inventory goes on.
 */
export function isLegacyPathSafe(root: string, path: string, allowLeafSymlink = true): boolean {
  const authority = resolve(root);
  const target = resolve(path);
  const rel = relative(authority, target);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
  try {
    const rootStat = stat(authority);
    if (rootStat?.isSymbolicLink() || (rootStat && !rootStat.isDirectory())) return false;
    let current = authority;
    const parts = rel.split(sep);
    for (let index = 0; index < parts.length; index++) {
      current = join(current, parts[index]!);
      const entry = stat(current);
      if (entry?.isSymbolicLink() && !(allowLeafSymlink && index === parts.length - 1)) return false;
      if (entry && index < parts.length - 1 && !entry.isDirectory()) return false;
    }
  } catch (error) {
    if (inaccessible(error)) return false;
    throw error;
  }
  return true;
}

/** An error that keeps rh from inspecting or reading one path: the inventory reports that path and goes on. */
function inaccessible(error: unknown): boolean {
  return ['EACCES', 'EPERM', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '');
}

export interface LegacyPathSnapshot {
  readonly kind: 'file' | 'directory' | 'symlink';
  readonly contentHash?: string;
  readonly symlinkTarget?: string;
}
/** Call only after checking the selected root with isLegacyPathSafe. */
export function legacyPathSnapshot(path: string): LegacyPathSnapshot | null {
  const entry = stat(path);
  if (!entry) return null;
  if (entry.isSymbolicLink()) return { kind: 'symlink', symlinkTarget: readlinkSync(path) };
  if (entry.isFile()) return { kind: 'file', contentHash: sha256Prefixed(readFileSync(path)) };
  if (entry.isDirectory()) return { kind: 'directory', contentHash: hashManagedTree(path) };
  return null;
}

function actionsOf(): readonly RetirementAction[] {
  const contract = loadWorkflowContractAsset<Contract>();
  const actions = [...(contract.migrations?.upgrade?.actions ?? [])];
  const packageRoot = resolve(import.meta.dir, '..', '..', '..');
  for (const pkg of readSkillSurfaceCatalog(packageRoot).retiredPackages) {
    for (const cleanup of pkg.cleanup ?? []) {
      const action = actions.find((entry) => entry.id === cleanup.actionId);
      if (!action || action.location !== 'global' || action.surface !== 'skill'
        || action.action !== 'remove' || action.ownership !== 'known_generated') {
        throw new Error(`retired package cleanup action is missing or unsafe: ${cleanup.actionId}`);
      }
      const paths = ['.claude', '.codex', '.agents'].map((host) => `${host}/skills/${pkg.name}`);
      actions.push({ ...action, paths, fingerprints: undefined,
        historicalFingerprints: Object.fromEntries(paths.map((path) => [path, cleanup.historicalFingerprints])) });
    }
  }
  for (const action of actions) {
    if (action.action !== 'remove' || action.ownership !== 'known_generated') continue;
    const paths = action.paths ?? [];
    if (action.cleanupMode === 'exact_fingerprint') {
      if (new Set(paths).size !== paths.length) throw new Error(`duplicate path in exact-fingerprint migration action ${action.id ?? '<unnamed>'}`);
      for (const path of paths) {
        if (path.includes('*')) throw new Error(`wildcard is not allowed in exact-fingerprint migration action: ${path}`);
        if (action.fingerprints?.[path] === undefined) throw new Error(`missing exact fingerprint for ${path} in migration action ${action.id ?? '<unnamed>'}`);
      }
      for (const path of Object.keys(action.fingerprints ?? {})) {
        if (!paths.includes(path)) throw new Error(`fingerprint declared for undeclared migration path ${path}`);
      }
      for (const path of action.onlyWhenSoleEntry ?? []) {
        if (!paths.includes(path)) throw new Error(`sole-entry path ${path} is not declared in migration action ${action.id ?? '<unnamed>'}`);
      }
    }
    if ((action.onlyWhenSoleEntry?.length ?? 0) > 0 && (action.action !== 'remove' || action.cleanupMode !== 'exact_fingerprint')) {
      throw new Error(`sole-entry guard requires an exact-fingerprint remove action: ${action.id ?? '<unnamed>'}`);
    }
    for (const digest of [...Object.values(action.fingerprints ?? {}), ...Object.values(action.historicalFingerprints ?? {}).flat()]) {
      if (!SHA256_PREFIXED_PATTERN.test(digest)) throw new Error(`invalid known-generated fingerprint in ${action.id ?? '<unnamed>'}`);
    }
  }
  return actions.map((action) => {
    if (action.action !== 'remove' || action.ownership !== 'known_generated') return action;
    const paths = new Set(action.paths ?? []);
    // Historical proof names retired candidates even after the runtime registry drops them.
    for (const [path, hashes] of Object.entries(action.historicalFingerprints ?? {})) {
      if (hashes.length === 0) continue;
      if (isAbsolute(path) || path.includes('\\') || path.includes('*') || path.split('/').some((part) => ['', '.', '..'].includes(part))) {
        throw new Error(`unsafe historical retirement path: ${path}`);
      }
      if (action.cleanupMode === 'exact_fingerprint' && !paths.has(path)) {
        throw new Error(`historical fingerprint declared for undeclared exact migration path ${path}`);
      }
      paths.add(path);
    }
    return { ...action, paths: [...paths] };
  });
}

function readJson(path: string): unknown {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return undefined; }
}

function classify(
  path: string, snapshot: LegacyPathSnapshot, action: RetirementAction, contractPath: string,
  owned: OwnedPathLookup,
): Pick<LeftoverItem, 'ownership' | 'proof' | 'reason'> {
  const declared = owned(path)?.committed;
  if (declared) {
    const matches = snapshot.kind === 'symlink'
      ? declared.type === 'symlink' && declared.target === snapshot.symlinkTarget
      : 'sha256' in declared && declared.sha256 === snapshot.contentHash;
    return { ownership: matches ? 'owned-clean' : 'owned-modified', proof: 'manifest', reason: matches ? undefined : 'The path record does not match current bytes.' };
  }
  if (snapshot.kind === 'directory') {
    const markerPath = join(path, OWNER_MARKER);
    const markerEntry = stat(markerPath);
    const marker = markerEntry?.isFile() ? readJson(markerPath) : undefined;
    if (isRecord(marker) && marker.owner === 'repo-harness' && ['canonical-skill', 'command-facade'].includes(String(marker.surface)) && typeof marker.content_hash === 'string') {
      const matches = marker.content_hash === snapshot.contentHash;
      return { ownership: matches ? 'owned-clean' : 'owned-modified', proof: 'owner-marker', reason: matches ? undefined : 'Owner marker does not match current tree.' };
    }
    // Tree hashes omit this marker. Unknown marker bytes cannot use a historical proof.
    if (markerEntry) return { ownership: 'unowned', proof: null, reason: 'Owner marker is invalid; preserve the tree.' };
  }
  const fingerprints = [...(action.historicalFingerprints?.[contractPath] ?? []), ...(action.fingerprints?.[contractPath] ? [action.fingerprints[contractPath]!] : [])];
  if (snapshot.contentHash && fingerprints.includes(snapshot.contentHash)) return { ownership: 'owned-clean', proof: 'historical-fingerprint' };
  return { ownership: 'unowned', proof: null, reason: fingerprints.length > 0 ? 'Current bytes do not match the declared retired generated asset.' : 'No ownership proof.' };
}

/** The purpose and path pairs that a release wrote. */
const GENERATED_CONTEXT_ENTRY = /^(?:capability-contract (?:.+\/)?(?:CLAUDE|AGENTS)\.md|capability-workstream tasks\/workstreams\/\*\*\/\*\.md|deep-doc docs\/reference-configs\/\*\.md)$/u;
const GENERATED_CONTEXT_OBJECTS = {
  budgets: ['root_total_chars', 'per_discoverable_file_chars'],
  functional_block_selector: ['script', 'config_file', 'env', 'legacy_env', 'rule'],
  lsp_profiles: ['default', 'selection', 'rule'],
};
const GENERATED_CONTEXT_MAP_KEYS = ['version', 'profile', 'root_context_files', 'discoverable_contexts', ...Object.keys(GENERATED_CONTEXT_OBJECTS)];
const GENERATED_CONTEXT_ENTRY_KEYS = ['path', 'priority', 'char_budget', 'purpose', 'capability_id', 'functional_block', 'matched_prefix', 'architecture_domain',
  'architecture_capability', 'target_agent', 'lsp_profile', 'doc_scope', 'verification_hint'];
const GENERATED_ROOT_CONTEXT_FILES = ['CLAUDE.md', 'AGENTS.md', 'GEMINI.md', 'docs/spec.md', 'tasks/current.md', 'tasks/todo.md', 'tasks/todos.md', 'tasks/lessons.md',
  '.ai/context/capabilities.json', '.ai/harness/policy.json'];
function allIn(values: unknown, released: readonly string[]): boolean {
  return Array.isArray(values) && values.every((value) => released.includes(value));
}

function onlyKeys(value: unknown, released: readonly string[]): value is Record<string, unknown> {
  return isRecord(value) && allIn(Object.keys(value), released);
}

/**
 * The files of a `generated_shape` action, whose released bytes differ per repository. Each test accepts only the keys, the
 * entries and the list values that a release wrote. A changed number or text of a generated key does not keep the file.
 */
const GENERATED_SHAPES: Readonly<Record<string, (text: string, root: string) => boolean>> = {
  // pre-2937 init generated these exact project-specific bytes when no manifest existed.
  '.ai/harness/brain-manifest.json': (text, root) => text === `${JSON.stringify({
    version: 1,
    project: basename(root),
    mode: 'repo-contract-external-knowledge',
    default_brain_path: 'brain/<project>/*',
    rules: [
      'repo-local contracts, hooks, scripts, checks, and evidence remain authoritative',
      'default brain stores long-lived explanations, runbooks, decisions, references, and patterns',
    ],
    entries: [],
  }, null, 2)}\n`,
  '.ai/context/context-map.json': (text) => {
    const map = parseRecord(text);
    return onlyKeys(map, GENERATED_CONTEXT_MAP_KEYS) && allIn(map.root_context_files, GENERATED_ROOT_CONTEXT_FILES)
      && Object.entries(GENERATED_CONTEXT_OBJECTS).every(([key, released]) => map[key] === undefined || onlyKeys(map[key], released))
      && Array.isArray(map.discoverable_contexts) && map.discoverable_contexts.every((entry) => onlyKeys(entry, GENERATED_CONTEXT_ENTRY_KEYS)
        && GENERATED_CONTEXT_ENTRY.test(`${entry.purpose} ${entry.path}`) && typeof entry.char_budget === 'number');
  },
  '.ai/context/capability-source-map.json': (text) => {
    const map = parseRecord(text);
    return onlyKeys(map, ['version', 'capabilities']) && onlyKeys(map.capabilities, []);
  },
  'docs/spec.md': (text) => /^# Product Spec: [^\n]+\n\nDescribe the product intent, users, workflows, acceptance scenarios, and constraints before implementation\.\n$/.test(text),
};

function parseRecord(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : null;
  } catch { return null; }
}

/** The bytes are not a released constant: removal needs a matching Git HEAD and index, not staged user changes. */
function classifyGeneratedShape(root: string, path: string, contractPath: string): Pick<LeftoverItem, 'ownership' | 'proof' | 'reason'> {
  const generated = GENERATED_SHAPES[contractPath];
  if (!generated) throw new Error(`no generated shape for ${contractPath}`);
  if (!generated(readFileSync(path, 'utf8'), root)) return { ownership: 'unowned', proof: null, reason: 'No reader uses this file, and it holds content that rh did not generate. Move the content, then record upgrade decide --remove or --keep.' };
  const committed = runGit(['-C', root, 'rev-parse', '--verify', '--quiet', `HEAD:${contractPath}`]);
  const current = runGit(['-C', root, 'hash-object', '--no-filters', '--', contractPath]);
  if (committed.ok && current.ok && committed.stdout.trim() === current.stdout.trim()) {
    const indexed = runGit(['-C', root, 'rev-parse', '--verify', '--quiet', `:${contractPath}`]);
    if (indexed.ok && indexed.stdout.trim() === current.stdout.trim()) return { ownership: 'owned-clean', proof: 'generated-shape' };
    return { ownership: 'owned-modified', proof: 'generated-shape', reason: 'Git index does not hold these bytes; preserve the staged content.' };
  }
  return { ownership: 'owned-modified', proof: 'generated-shape', reason: 'Git HEAD does not hold these bytes; commit the file, then run the upgrade again.' };
}

/** `docs/reference-configs` files that a release wrote. `rh docs show <doc id>` prints the packaged document. */
function scanReferenceConfigCopies(root: string, add: AddItem): void {
  const directory = join(root, 'docs/reference-configs');
  if (!isLegacyPathSafe(root, directory, false) || !stat(directory)?.isDirectory()) return;
  for (const name of readdirSync(directory).sort()) {
    const path = join(directory, name);
    if (!name.endsWith('.md') || !stat(path)?.isFile()) continue;
    const bytes = readFileSync(path);
    if (!isReleasedReferenceConfig(name.slice(0, -'.md'.length), bytes.toString('utf8'))) continue;
    add({ location: 'project', surface: 'file', path, retiredBy: '4447 retired-reference-config-copies', ownership: 'owned-clean', proof: 'historical-fingerprint',
      action: 'remove', expectedContentHash: sha256Prefixed(bytes) });
  }
}

/** Revalidate a refresh source against the same copy projection used by staging. */
export function hashUpgradeSource(
  sourcePath: string, packageRoot: string, sourceSurface: LeftoverItem['sourceSurface'],
): string | null {
  const root = resolve(packageRoot);
  const path = resolve(sourcePath);
  if (path === root ? !stat(root)?.isDirectory() : !isLegacyPathSafe(root, path, false)) return null;
  const entry = stat(path);
  if (entry?.isFile()) return sha256Prefixed(readFileSync(path));
  if (entry?.isDirectory()) {
    if (sourceSurface !== 'canonical-skill' && sourceSurface !== 'command-facade') {
      throw new Error('Directory refresh source surface is missing or invalid.');
    }
    return hashManagedTree(path, installedCopyTreeOptions(sourceSurface, loadWorkflowContractAsset<Contract>()));
  }
  return null;
}

type AddItem = (item: LeftoverItem) => void;

function skillRefreshItem(
  options: LegacyInventoryOptions, path: string, sourcePath: string, owned: OwnedPathLookup,
  sourceSurface: NonNullable<LeftoverItem['sourceSurface']>,
): LeftoverItem | null {
  const base = { location: 'global', surface: 'skill', path, retiredBy: 'current-package-skill' } as const;
  if (!isLegacyPathSafe(options.home, path)) return { ...base, ownership: 'unowned', proof: null, action: 'report', reason: 'Copy path has a protected symlink, a non-directory ancestor or an entry that rh cannot inspect.' };
  const snapshot = legacyPathSnapshot(path);
  if (!snapshot) return null;
  const expectedSourceHash = hashUpgradeSource(sourcePath, options.packageRoot, sourceSurface);
  if (expectedSourceHash === null || !stat(sourcePath)?.isDirectory()) return { ...base, ownership: 'unowned', proof: null, action: 'report', reason: 'Package source has a protected symlink or is missing.' };
  // A current source link needs no refresh. No link target is opened here.
  if (snapshot.kind === 'symlink' && resolve(dirname(path), snapshot.symlinkTarget!) === resolve(sourcePath)) return null;
  const ownership = classify(path, snapshot, {}, path, owned);
  if (snapshot.contentHash === expectedSourceHash) {
    // This item also prevents a retired-facade action from removing a current package copy.
    return { ...base, ...ownership, action: 'report',
      reason: ownership.ownership === 'owned-modified' ? ownership.reason : 'Installed copy already matches the current package.' };
  }
  return { ...base, ...ownership,
    action: ownership.ownership === 'owned-clean' ? 'refresh' : 'report',
    sourcePath, sourceSurface, expectedSourceHash,
    expectedContentHash: snapshot.contentHash, expectedSymlinkTarget: snapshot.symlinkTarget,
    reason: ownership.ownership === 'owned-clean' ? 'Refresh an unchanged owned copy from the current package.' : ownership.reason,
  };
}

function currentCatalogPackages(packageRoot: string): readonly SkillSurfacePackage[] {
  const path = join(packageRoot, 'assets/skill-commands/manifest.json');
  if (!isLegacyPathSafe(packageRoot, path, false) || !stat(path)?.isFile()) throw new Error('current package skill catalog is missing or has a protected symlink');
  return readSkillSurfaceCatalog(packageRoot).packages.filter((pkg) => pkg.source !== null && pkg.provider === null && pkg.kind !== 'external');
}

function scanInstalledSkills(options: LegacyInventoryOptions, owned: OwnedPathLookup, add: AddItem, packages: readonly SkillSurfacePackage[]): void {
  for (const pkg of packages) {
    const sourcePath = resolve(options.packageRoot, pkg.source!);
    for (const host of ['.claude', '.codex', '.agents']) {
      const contractPath = `${host}/skills/${pkg.name}`;
      const path = join(options.home, contractPath);
      const item = skillRefreshItem(options, path, sourcePath, owned,
        pkg.kind === 'router' ? 'canonical-skill' : 'command-facade');
      if (item && item.reason !== 'Installed copy already matches the current package.') add(item);
    }
  }
}

export const ROOT_CONTEXT_FILES = ['CLAUDE.md', 'AGENTS.md', 'GEMINI.md'] as const;

/** A staged edit can differ from HEAD even when the worktree bytes match it. */
function restorableRootFile(root: string, name: string, bytes: Buffer, mode: number): boolean {
  const env = withoutRepositorySelectingGitEnv();
  const git = (args: string[], input?: Buffer) => {
    const result = gitSpawnSync(['--no-optional-locks', '--no-replace-objects', '-C', root, ...args], { env, input, encoding: 'utf8' });
    return result.status === 0 ? result.stdout.trimEnd() : null;
  };
  const hash = git(['hash-object', '--stdin', '--no-filters'], bytes);
  if (!hash) return false;
  const listed = git(['ls-tree', 'HEAD', '--', name]);
  const permissions = listed?.split(' ')[0];
  if (permissions !== '100644' && permissions !== '100755') return false;
  if (process.platform !== 'win32' && Boolean(mode & 0o100) !== (permissions === '100755')) return false;
  return listed === `${permissions} blob ${hash}\t${name}`
    && git(['ls-files', '--stage', '--', name]) === `${permissions} ${hash} 0\t${name}`;
}

export function rootContextRemovals(root: string): LeftoverItem[] {
  if (isRepoHarnessSourceCheckout(root)) return [];
  const items: LeftoverItem[] = [];
  for (const name of ROOT_CONTEXT_FILES) {
    const path = join(root, name);
    if (!isLegacyPathSafe(root, path, false)) continue;
    const entry = stat(path);
    if (!entry?.isFile() || entry.nlink !== 1) continue;
    const bytes = readFileSync(path);
    const remaining = withoutReleasedRootRules(bytes);
    if (remaining === undefined) continue;
    const clean = restorableRootFile(root, name, bytes, Number(entry.mode));
    items.push({ location: 'project', surface: 'file', path, retiredBy: 'released-root-rules', proof: 'released-root',
      ownership: clean ? 'owned-clean' : 'owned-modified', expectedContentHash: sha256Prefixed(bytes),
      action: !clean ? 'report' : remaining === null ? 'remove' : 'strip',
      reason: clean ? 'Remove only released root rules. Git HEAD holds the original file.'
        : 'Git HEAD, the index and the worktree must match. Keep this file.' });
  }
  return items;
}

function scanGlobalDocuments(options: LegacyInventoryOptions, actions: readonly RetirementAction[], add: AddItem, packages: readonly SkillSurfacePackage[]): void {
  const retired = actions.filter((action) => action.action === 'remove' && action.otherContent !== 'user');
  const liveNames = new Set(packages.map((pkg) => pkg.name));
  const tokens = [
    ...retired.filter((action) => action.location !== 'global').flatMap((action) => [...(action.paths ?? [])]),
    'codex@openai-codex',
    ...retired.filter((action) => action.surface === 'skill').flatMap((action) => [...(action.paths ?? [])]).map((path) => path.split('/').at(-1)!).filter((name) => !liveNames.has(name)),
  ].filter((token) => token.length > 0 && !token.includes('*'));
  for (const name of ['.claude/CLAUDE.md', '.codex/AGENTS.md']) {
    const path = join(options.home, name);
    if (!isLegacyPathSafe(options.home, path, false) || !stat(path)?.isFile()) continue;
    const content = readFileSync(path, 'utf8');
    if (tokens.some((token) => content.includes(token))) add({ location: 'global', surface: 'file', path,
      retiredBy: 'retired-global-instructions', ownership: 'unowned', proof: null, action: 'report',
      reason: 'Document contains a retired instruction. Review the lines without automatic edits.' });
  }
}

function scanCodexPlugin(options: LegacyInventoryOptions, add: AddItem): void {
  const id = 'codex@openai-codex';
  const report = (path: string, reason: string): void => add({ location: 'global', surface: 'directory', path,
    retiredBy: id, ownership: 'unowned', proof: null, action: 'report', reason });
  const registryPath = join(options.home, '.claude/plugins/installed_plugins.json');
  if (isLegacyPathSafe(options.home, registryPath, false) && stat(registryPath)?.isFile()) {
    const registry = readJson(registryPath);
    const registrations = isRecord(registry) && isRecord(registry.plugins) ? registry.plugins[id] : undefined;
    if (Array.isArray(registrations)) for (const entry of registrations) {
      if (!isRecord(entry) || typeof entry.installPath !== 'string') continue;
      const path = resolve(entry.installPath);
      report(path, 'Third-party Codex plugin registration. Disable or remove it with the plugin manager.');
    }
  }
  const cache = join(options.home, '.claude/plugins/cache/openai-codex/codex');
  if (isLegacyPathSafe(options.home, cache, false) && stat(cache)?.isDirectory()) {
    for (const version of readdirSync(cache).sort()) {
      const path = join(cache, version);
      if (stat(path)) report(path, 'Third-party Codex plugin cache. Keep it outside owned cleanup.');
    }
  }
  const settings = join(options.home, '.claude/settings.json');
  if (isLegacyPathSafe(options.home, settings, false) && stat(settings)?.isFile()) {
    const value = readJson(settings);
    if (isRecord(value) && isRecord(value.enabledPlugins) && Object.hasOwn(value.enabledPlugins, id)) add({ location: 'global', surface: 'file', path: settings,
      retiredBy: id, ownership: 'unowned', proof: null, action: 'report', reason: 'Third-party Codex plugin has a settings registration. Review it with the plugin manager.' });
  }
}

// These flags run a script in another package or directory, or allow a missing script.
const RUN_SCOPE_FLAGS = new Set(['--filter', '-F', '-w', '--workspace', '--workspaces', '-ws', '--cwd', '--prefix', '-C', '--if-present']);
const RUN_SWITCHES = new Set(['-s', '--silent', '--bun']);

/**
 * Return the root script that one `bun run` / `npm run` invocation names, or
 * null when the invocation does not name a root script unambiguously. A flag
 * that may take a separate value makes the target unknown.
 */
function rootRunTarget(args: string): string | null {
  const tokens = args.split(/&&|\|\||[;|&()`\n]/)[0]!.trim().split(/\s+/).map((token) => token.replace(/^(['"])(.*)\1$/, '$2'));
  if (tokens.some((token) => RUN_SCOPE_FLAGS.has(token.split('=')[0]!))) return null;
  for (const token of tokens) {
    if (!token.startsWith('-')) return token || null;
    if (token === '--' || (!token.includes('=') && !RUN_SWITCHES.has(token))) return null;
  }
  return null;
}

/** Report broken script references and edits to previously shipped keys without changing the manifest. */
function scanPackageScripts(root: string, add: AddItem): void {
  const path = join(root, 'package.json');
  if (!isLegacyPathSafe(root, path, false) || !stat(path)?.isFile()) return;
  const value = readJson(path);
  if (!isRecord(value) || !isRecord(value.scripts)) return;
  const scripts = value.scripts;
  const helpers = loadWorkflowContractAsset<Contract>().helpers;
  if (!helpers?.scripts) throw new Error('package script inventory requires the helper registry');
  const internal = new Set(helpers.internal);
  const runnable = new Set(helpers.scripts.flatMap((name) => {
    const id = name.replace(/\.[^.]+$/, '');
    return internal.has(id) ? [] : [name, id];
  }));
  // `bun run` falls back to a file or a local binary; `npm run` runs only script keys.
  const resolves = (runner: string, target: string): boolean => Object.hasOwn(scripts, target)
    || (runner === 'bun' && (stat(join(root, target)) !== null || stat(join(root, 'node_modules/.bin', target)) !== null));
  const customized = Object.entries(scripts).flatMap(([key, command]) =>
    isReleasedPackageScriptKey(key) && !isReleasedPackageScript(key, command) ? [`${key}: ${JSON.stringify(command)}`] : []);
  const findings = Object.entries(scripts).flatMap(([key, command]) => {
    if (typeof command !== 'string' || isReleasedPackageScript(key, command)) return [];
    const retired = [...command.matchAll(/(?<![\w./@-])(?:rh|repo-harness) run ([^\s;&|'"`)]+)/g)]
      .map((match) => match[1]!).filter((helper) => !runnable.has(helper));
    const replacement = retired.some((helper) => ['contract-worktree', 'contract-worktree.sh'].includes(helper))
      ? [' (contract-worktree is internal; use rh worktrees start to start a worktree)'] : [];
    const retiredCli = namesRetiredCli(command) ? [` (the ${RETIRED_CLI_NAME} command is now ${CLI_NAME})`] : [];
    const missing = [...command.matchAll(/\b(bun|npm) run(?=\s)/g)].flatMap((match) => {
      const target = rootRunTarget(command.slice(match.index + match[0].length));
      return target === null || resolves(match[1]!, target) ? [] : [` (missing script "${target}")`];
    });
    return retired.length > 0 || missing.length > 0 || retiredCli.length > 0 ? [`${key}: ${command}${[...retiredCli, ...replacement, ...missing].join('')}`] : [];
  });
  const customizedNotice = customized.length === 0 ? ''
    : `These package scripts differ from every released value. Review them in package.json: ${customized.join('; ')}`;
  if (findings.length === 0) {
    if (customized.length > 0) {
      add({ location: 'project', surface: 'file', path, retiredBy: 'customized-managed-value', ownership: 'unowned', proof: null, action: 'report', advisory: true, reason: customizedNotice });
    }
    return;
  }
  add({ location: 'project', surface: 'file', path, retiredBy: 'retired-script-reference', ownership: 'unowned', proof: null, action: 'report',
    reason: `Package scripts call a helper that rh run does not expose, a script that package.json does not define, or the retired ${RETIRED_CLI_NAME} command; review them without automatic edits: ${findings.join('; ')}${customizedNotice && `. ${customizedNotice}`}` });
}

/** A name in prose is advisory. A script that invokes the retired command stays pending. */
const USER_OWNED_PROJECT_TEXT = [...ROOT_CONTEXT_FILES, 'tasks/lessons.md', '.ai/harness/policy.json'] as const;

function scanRetiredCliCalls(root: string, add: AddItem): void {
  for (const name of USER_OWNED_PROJECT_TEXT) {
    const path = join(root, name);
    if (!isLegacyPathSafe(root, path, false) || !stat(path)?.isFile()) continue;
    const lines = readFileSync(path, 'utf8').split('\n').flatMap((line, index) => namesRetiredCli(line) ? [index + 1] : []);
    if (lines.length === 0) continue;
    add({ location: 'project', surface: 'file', path, retiredBy: 'retired-cli-command', ownership: 'unowned', proof: null, action: 'report', advisory: true,
      reason: `Line ${lines.join(', ')} names ${RETIRED_CLI_NAME}; change each line that calls it to ${CLI_NAME}. Upgrade does not edit this file.` });
  }
}

/**
 * Rules that left the managed .gitignore block while older releases still
 * wrote their files. Removing a rule while its files exist turns that runtime
 * state into untracked files, so `runtime-state.gitignore` holds each rule for
 * `.git/info/exclude`, and the inventory lists the files that a rule matches.
 * Each rule is a path, a directory with a trailing `/`, or a name prefix with a trailing `*`.
 */
export const RETIRED_RUNTIME_IGNORE_RULES: readonly string[] = [
  '.claude/.session-id',
  '.claude/.trace.jsonl',
  '.ai/harness/active-plan',
  '.ai/harness/sprint/',
  '.ai/harness/handoff/current.md',
  '.ai/harness/handoff/resume.md',
  '.claude/.active-plan',
  '.claude/.plan-state/',
  'tasks/current.md',
  'tasks/.current.md.tmp.*',
  '.codegraph/',
  '.claude/.codegraph-state/',
];

/** A link counts as one file; it is never followed. */
function filesBelow(repoRoot: string, path: string): string[] {
  const entry = stat(join(repoRoot, path));
  if (!entry) return [];
  if (!entry.isDirectory()) return [path];
  return readdirSync(join(repoRoot, path)).sort().flatMap((name) => filesBelow(repoRoot, `${path}/${name}`));
}

/**
 * Walks non-symlink directories below `repoRoot` to find any nested directory
 * matching a basename-only Git directory rule (for example `.codegraph/`).
 */
function filesBelowMatchingDirectoryName(repoRoot: string, targetName: string): string[] {
  const rootStat = stat(repoRoot);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return [];
  const results: string[] = [];
  const walk = (dirRel: string): void => {
    const fullDir = dirRel ? join(repoRoot, dirRel) : repoRoot;
    let names: string[];
    try {
      names = readdirSync(fullDir).sort();
    } catch (error) {
      if (inaccessible(error)) return;
      throw error;
    }
    for (const name of names) {
      if (name === '.git' || name === 'node_modules') continue;
      const rel = dirRel ? `${dirRel}/${name}` : name;
      const fullPath = join(repoRoot, rel);
      let entry: ReturnType<typeof stat>;
      try {
        entry = stat(fullPath);
      } catch (error) {
        if (inaccessible(error)) continue;
        throw error;
      }
      if (!entry || entry.isSymbolicLink() || !entry.isDirectory()) continue;
      if (name === targetName) {
        if (isLegacyPathSafe(repoRoot, fullPath, false)) {
          results.push(...filesBelow(repoRoot, rel));
        }
        continue;
      }
      walk(rel);
    }
  };
  walk('');
  return results;
}

/**
 * Repo-relative POSIX paths of the files that a retired rule matches. A rule
 * below a symlinked ancestor matches nothing: those files are outside the repository.
 */
export function retiredRuntimeRuleFiles(repoRoot: string, rule: string): string[] {
  if (!rule.endsWith('*')) {
    const path = rule.replace(/\/$/, '');
    if (rule.endsWith('/') && !path.includes('/')) {
      return filesBelowMatchingDirectoryName(repoRoot, path);
    }
    return isLegacyPathSafe(repoRoot, join(repoRoot, path)) ? filesBelow(repoRoot, path) : [];
  }
  const parent = dirname(rule);
  const prefix = basename(rule).slice(0, -1);
  if (!isLegacyPathSafe(repoRoot, join(repoRoot, parent), false) || !stat(join(repoRoot, parent))?.isDirectory()) return [];
  return readdirSync(join(repoRoot, parent)).sort().filter((name) => name.startsWith(prefix))
    .flatMap((name) => filesBelow(repoRoot, `${parent}/${name}`));
}

/** Fail closed: an unreadable directory counts as user content. */
function directoryHasOtherEntries(directory: string, ownName: string): boolean {
  try {
    // The upgrade holds a per-target lock beside the file while it re-plans.
    const ownLock = `${ownName}.repo-harness.lock`;
    return readdirSync(directory).some((name) => name !== ownName && name !== ownLock);
  } catch {
    return true;
  }
}

/**
 * Fail closed when an entry exists behind an unsafe ancestor or cannot be
 * inspected; omit absent paths (`ENOENT` / `ENOTDIR`) so no leftover row is
 * reported when nothing exists there.
 */
function unsafeLegacyPathHasEntry(path: string): boolean {
  try {
    return stat(path) !== null;
  } catch {
    return true;
  }
}

/** A submodule or nested checkout between the root and the path is another repository, so its files are not leftovers of this one. */
function insideNestedCheckout(root: string, path: string): boolean {
  for (let directory = dirname(path); directory !== root && directory !== dirname(directory); directory = dirname(directory)) {
    if (existsSync(join(directory, '.git'))) return true;
  }
  return false;
}

/** Read-only inventory. Shipped retirement records define candidates and ownership proof. */
export function planLegacyLeftovers(options: LegacyInventoryOptions): { items: LeftoverItem[] } {
  const actions = actionsOf();
  const owned = options.installOwnership();
  const packages = options.scope === 'project' ? [] : currentCatalogPackages(options.packageRoot);
  const livePaths = new Set(packages.flatMap((pkg) => ['.claude', '.codex', '.agents'].map((host) => `${host}/skills/${pkg.name}`)));
  const items = new Map<string, LeftoverItem>();
  const projectEnabled = options.scope !== 'global' && !isRepoHarnessSourceCheckout(options.cwd);
  const add = (item: LeftoverItem): void => {
    if (item.location === 'project' && insideNestedCheckout(resolve(options.cwd), item.path)) return;
    const key = `${item.location}:${item.path}:${item.surface}`;
    const old = items.get(key);
    if (!old || item.retiredBy === 'current-package-skill' || (old.action === 'report' && item.action !== 'report')) items.set(key, item);
  };
  for (const action of actions) {
    if (action.action !== 'remove' || action.ownership !== 'known_generated') continue;
    const location = action.location ?? 'project';
    if (location === 'project' ? !projectEnabled : options.scope === 'project') continue;
    const root = resolve(location === 'project' ? options.cwd : options.home);
    for (const contractPath of action.paths ?? []) {
      if (contractPath.includes('*') || (location === 'global' && livePaths.has(contractPath))) continue;
      if (isAbsolute(contractPath) || contractPath.includes('\\') || contractPath.split('/').includes('..')) throw new Error(`unsafe legacy inventory path: ${contractPath}`);
      const path = resolve(root, contractPath);
      const base = { location, path, retiredBy: `${action.retiredBy ?? ''} ${action.id ?? 'retired-asset'}`.trim() };
      if (!isLegacyPathSafe(root, path)) {
        if (unsafeLegacyPathHasEntry(path)) {
          add({ ...base, surface: action.surface ?? 'file', ownership: 'unowned', proof: null, action: 'report', reason: 'Path has a protected symlink, a non-directory ancestor or an entry that rh cannot inspect.' });
        }
        continue;
      }
      const snapshot = legacyPathSnapshot(path);
      if (!snapshot) continue;
      const ownership = action.cleanupMode === 'generated_shape' && snapshot.kind === 'file' ? classifyGeneratedShape(root, path, contractPath)
        : classify(path, snapshot, action, contractPath, location === 'global' ? owned : NONE_OWNED);
      if (action.otherContent === 'user' && ownership.ownership === 'unowned') continue;
      // A placeholder file is removable only when no sibling entry needs its
      // directory; a populated directory is user content, so it stays reported.
      const soleEntryBlocked = snapshot.kind === 'file' && (action.onlyWhenSoleEntry ?? []).includes(contractPath)
        && directoryHasOtherEntries(dirname(path), basename(path));
      add({ ...base, surface: snapshot.kind === 'symlink' ? 'symlink' : snapshot.kind === 'directory' ? (action.surface === 'skill' ? 'skill' : 'directory') : 'file',
        ...ownership, action: ownership.ownership === 'owned-clean' && !soleEntryBlocked ? 'remove' : 'report',
        ...(soleEntryBlocked ? { reason: 'Directory contains user files; keep the placeholder and the directory.' } : {}),
        expectedContentHash: snapshot.contentHash, expectedSymlinkTarget: snapshot.symlinkTarget });
    }
  }
  if (options.scope !== 'project') {
    for (const name of ['.claude/skills', '.codex/skills', '.agents/skills']) {
      const root = join(resolve(options.home), name);
      if (!isLegacyPathSafe(options.home, root, false) || !stat(root)?.isDirectory()) continue;
      for (const name of readdirSync(root).sort()) {
        const path = join(root, name);
        if (!stat(path)?.isSymbolicLink() || existsSync(path)) continue;
        const target = readlinkSync(path);
        // An older package path is owned only by an exact link record in the ledger.
        const record = owned(path)?.committed;
        const linkOwned = record?.type === 'symlink' && record.target === target;
        add({ location: 'global', surface: 'symlink', path, retiredBy: 'dangling-skill-link', ownership: linkOwned ? 'owned-clean' : 'unowned', proof: linkOwned ? 'manifest' : null, action: linkOwned ? 'remove' : 'report', expectedSymlinkTarget: target, reason: linkOwned ? undefined : 'Dangling link has no exact path record in the host-config ledger.' });
      }
    }
  }
  if (projectEnabled) {
    const retiredPaths = actions.filter((action) => (action.location ?? 'project') === 'project' && action.action === 'remove' && action.otherContent !== 'user').flatMap((action) => [...(action.paths ?? [])]).filter((path) => !path.includes('*'));
    const root = resolve(options.cwd);
    if (!options.skipRootContext) rootContextRemovals(root).forEach(add);
    const scanDocument = (path: string): void => {
      if (!isLegacyPathSafe(root, path, false) || !stat(path)?.isFile()) return;
      const content = readFileSync(path, 'utf8');
      if (!retiredPaths.some((retired) => content.includes(retired))) return;
      add({ location: 'project', surface: 'file', path, retiredBy: 'retired-script-reference', ownership: 'unowned', proof: null, action: 'report',
        reason: 'Document refers to a retired path; review it without automatic edits.' });
    };
    for (const name of ROOT_CONTEXT_FILES) scanDocument(join(root, name));
    const walk = (directory: string): void => {
      if (!isLegacyPathSafe(root, directory, false) || !stat(directory)?.isDirectory()) return;
      for (const name of readdirSync(directory).sort()) {
        const path = join(directory, name);
        const entry = stat(path);
        if (entry?.isDirectory()) walk(path);
        else if (entry?.isFile() && name.endsWith('.md')) scanDocument(path);
      }
    };
    walk(join(root, '.ai'));
    scanPackageScripts(root, add);
    scanReferenceConfigCopies(root, add);
    scanRetiredCliCalls(root, add);
    for (const rule of RETIRED_RUNTIME_IGNORE_RULES) {
      for (const file of retiredRuntimeRuleFiles(root, rule)) {
        const path = resolve(root, file);
        add({ location: 'project', surface: stat(path)?.isSymbolicLink() ? 'symlink' : 'file', path, retiredBy: 'retired-runtime-ignore-rule',
          ownership: 'unowned', proof: null, action: 'report',
          reason: `Retired runtime state. The runtime-state block of .git/info/exclude ignores ${rule}; record upgrade decide --remove or --keep.` });
      }
    }
  }
  if (options.scope !== 'project') {
    scanInstalledSkills(options, owned, add, packages);
    scanGlobalDocuments(options, actions, add, packages);
    scanCodexPlugin(options, add);
  }
  const planned = [...items.values()];
  const liveRefreshPaths = new Set(planned.filter((item) => item.surface === 'skill' && (item.action === 'refresh' || item.retiredBy === 'current-package-skill')).map((item) => item.path));
  const selected = planned.filter((item) => !(item.action === 'remove' && liveRefreshPaths.has(item.path)));
  const preservedSkills = selected.filter((item) => item.surface === 'skill' && item.retiredBy === 'current-package-skill' && item.action === 'report');
  const preserved = selected.map((item) => item.action !== 'report' && preservedSkills.some((skill) => item.path.startsWith(`${skill.path}${sep}`))
    ? { ...item, action: 'report' as const, reason: 'Keep this entry inside an installed skill that cannot be refreshed.' } : item);
  const directories = preserved.filter((item) => ['remove', 'refresh'].includes(item.action) && (item.surface === 'directory' || item.surface === 'skill'));
  // A proved whole tree owns its children. Keep leaves visible when the tree differs.
  const visible = preserved.filter((item) => !directories.some((directory) => directory.location === item.location
    && item.path.startsWith(`${directory.path}${sep}`)));
  return { items: visible.sort((left, right) => `${left.location}:${left.surface}:${left.path}`.localeCompare(`${right.location}:${right.surface}:${right.path}`)) };
}

export function formatLegacyLeftoverSummary(plan: { readonly items: readonly LeftoverItem[] } | readonly LeftoverItem[]): string {
  const items = Array.isArray(plan) ? plan as readonly LeftoverItem[] : (plan as { readonly items: readonly LeftoverItem[] }).items;
  return `${items.length} leftovers (${items.filter((item) => item.action !== 'report').length} removable). Run: rh upgrade`;
}
