import { sha256Prefixed } from '../../core/evidence/sha256';
import { existsSync, lstatSync, readFileSync, readdirSync } from 'fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { loadWorkflowContractAsset } from '../../core/adoption/workflow-contract-asset';
import { gitSpawnSync, withoutRepositorySelectingGitEnv } from '../git/runner';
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

const GENERATED_CONTEXT_SEED = `${JSON.stringify({
  version: 1,
  root_context_files: ['CLAUDE.md', 'AGENTS.md', 'docs/spec.md', '.ai/context/capabilities.json', '.ai/harness/policy.json'],
  discoverable_contexts: [],
}, null, 2)}\n`;
const GENERATED_CAPABILITY_SOURCE_SEED = '{\n  "version": 1,\n  "capabilities": {}\n}\n';

/** Exact historical output is evidence; matching a former schema or clean committed bytes is not. */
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
  '.ai/context/context-map.json': text => text === GENERATED_CONTEXT_SEED,
  '.ai/context/capability-source-map.json': text => text === GENERATED_CAPABILITY_SOURCE_SEED,
};

/** The bytes are not a released constant: removal needs a matching Git HEAD and index, not staged user changes. */
function classifyGeneratedShape(root: string, path: string, contractPath: string): Pick<LeftoverItem, 'ownership' | 'proof' | 'reason'> {
  const generated = GENERATED_SHAPES[contractPath];
  if (!generated) throw new Error(`no generated shape for ${contractPath}`);
  const bytes = readFileSync(path);
  const text = bytes.toString('utf8');
  if (!Buffer.from(text).equals(bytes) || !generated(text, root)) return { ownership: 'unowned', proof: null, reason: 'No reader uses this file, and it holds content that rh did not generate. Preserve for PM review; historic generation is not a current deletion authority.' };
  const entry = stat(path);
  const clean = entry?.isFile() && entry.nlink === 1 && restorableTrackedFile(root, contractPath, bytes, Number(entry.mode));
  return clean
    ? { ownership: 'owned-clean', proof: 'generated-shape' }
    : { ownership: 'owned-modified', proof: 'generated-shape', reason: 'Git HEAD, the index and the worktree must match. Keep this file.' };
}

function restorableTrackedFile(root: string, name: string, bytes: Buffer, mode: number): boolean {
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

function directoryHasOtherEntries(directory: string, ownName: string): boolean {
  try {
    // The transaction may hold a per-target lock beside the file.
    const ownLock = `${ownName}.repo-harness.lock`;
    return readdirSync(directory).some((name) => name !== ownName && name !== ownLock);
  } catch {
    return true;
  }
}

function insideNestedCheckout(root: string, path: string): boolean {
  for (let directory = dirname(path); directory !== root && directory !== dirname(directory); directory = dirname(directory)) {
    if (existsSync(join(directory, '.git'))) return true;
  }
  return false;
}


export function planRetiredProjectSeeds(root: string): { items: LeftoverItem[] } {
  root = resolve(root);
  const actions = loadWorkflowContractAsset<Contract>().migrations?.upgrade?.actions ?? [];
  const items: LeftoverItem[] = [];
  for (const action of actions) {
    if (action.action !== 'remove' || action.ownership !== 'known_generated' || (action.location ?? 'project') !== 'project') continue;
    for (const name of action.paths ?? []) {
      const generated = Object.hasOwn(GENERATED_SHAPES, name);
      if ((!generated && !name.startsWith('.ai/harness/')) || name.includes('*') || isAbsolute(name) || name.includes('\\') || name.split('/').includes('..')) continue;
      const path = join(root, name);
      if (!isLegacyPathSafe(root, path, false) || insideNestedCheckout(root, path)) continue;
      const entry = stat(path);
      if (!entry?.isFile() || entry.nlink !== 1) continue;
      const hash = sha256Prefixed(readFileSync(path));
      const ownership = generated ? classifyGeneratedShape(root, path, name)
        : ([...(action.historicalFingerprints?.[name] ?? []), action.fingerprints?.[name]].includes(hash)
          ? { ownership: 'owned-clean' as const, proof: 'historical-fingerprint' as const }
          : { ownership: 'unowned' as const, proof: null, reason: 'Current bytes do not match the declared retired generated asset.' });
      const blocked = action.onlyWhenSoleEntry?.includes(name) && directoryHasOtherEntries(dirname(path), basename(path));
      if (action.otherContent === 'user' && ownership.ownership === 'unowned') continue;
      items.push({ location: 'project', surface: 'file', path, retiredBy: action.id ?? 'retired-seed', ...ownership, action: ownership.ownership === 'owned-clean' && !blocked ? 'remove' : 'report', expectedContentHash: hash });
    }
  }
  return { items };
}
