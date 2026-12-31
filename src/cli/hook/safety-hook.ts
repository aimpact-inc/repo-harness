import { existsSync, lstatSync, realpathSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { managedWorktreeRoot } from '../../effects/git/managed-worktree';
import { ANTIGRAVITY_BRAIN_ROOTS } from './host-adapter';
import type { Denial } from './guard-denial';
import type { RouteHost } from './route-registry';
import { writeThroughPath } from './write-through-path';

export interface SafetyScope {
  readonly repoRoot: string;
  readonly env: NodeJS.ProcessEnv;
  readonly host: RouteHost;
}

export type TargetKind = 'destroy' | 'overwrite';

interface WriteTarget {
  readonly kind: TargetKind;
  readonly via: string;
  readonly spelled: string;
  readonly path: string;
}

const inside = (rel: string) => !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
const atOrBelow = (root: string, path: string) => inside(relative(root, path));

/**
 * The host agent's memory, plans and artifacts below HOME. `*` is one path segment.
 */
const AGENT_OUTPUT: Readonly<Record<RouteHost, readonly string[]>> = {
  claude: ['.claude/projects/*/memory', '.claude/plans'],
  codex: ['.codex/memories'],
  pi: [],
  antigravity: ANTIGRAVITY_BRAIN_ROOTS.map(root => `${root}/*`),
};

/** An allowed root: a canonical directory, with `*` segments for the agent output patterns. */
type Root = readonly string[];

/**
 * The worktree, the managed worktree root (`/tmp` on POSIX unless REPO_HARNESS_WORKTREE_ROOT moves it), the system temp
 * directory and the host's agent output, canonical. A root that does not resolve adds nothing.
 */
function allowedRoots(scope: SafetyScope): Root[] {
  const roots: Root[] = [];
  const candidates: Array<() => string> = [
    () => realpathSync(scope.repoRoot),
    () => managedWorktreeRoot(scope.env),
    () => realpathSync(tmpdir()),
  ];
  for (const candidate of candidates) {
    try { roots.push(segments(candidate())); } catch { /* no allowance for this root */ }
  }
  let home: string;
  try { home = realpathSync(scope.env.HOME ?? homedir()); } catch { return roots; }
  for (const pattern of AGENT_OUTPUT[scope.host]) {
    // The literal part resolves through its links (a linked ~/.claude), so it compares with canonical targets.
    const parts = pattern.split('/');
    const glob = parts.indexOf('*');
    const literal = join(home, ...(glob < 0 ? parts : parts.slice(0, glob)));
    let base: string;
    try { base = writeThroughPath(literal); } catch { continue; }
    // A linked Antigravity brain root cannot grant write access outside the brain directory.
    if (scope.host === 'antigravity' && base !== literal) continue;
    roots.push([...segments(base), ...(glob < 0 ? [] : parts.slice(glob))]);
  }
  return roots;
}

const segments = (path: string): string[] => resolve(path).split(sep);

/** The path is strictly below the root, or also at it with `orAt`. */
export function underRoot(root: Root, path: string, orAt = false): boolean {
  const parts = segments(path);
  if (parts.length < root.length + (orAt ? 0 : 1)) return false;
  return root.every((part, n) => part === '*' ? parts[n] !== '..' && parts[n] !== '' : parts[n] === part);
}

/** A path separator of this platform at the end; a backslash is a name character on POSIX. */
const TRAILING_SEPARATOR = sep === '/' ? /\/$/ : /[\\/]$/;

/** The entry that a patch deletes, with every directory above it resolved and trailing separators removed; the leaf link is not followed. */
function leafPath(path: string): string {
  const name = basename(path);
  return name === '' || name === '.' || name === '..' ? writeThroughPath(path) : join(writeThroughPath(dirname(path)), name);
}

/** One `created` path record of the host-config ledger: its key, the type that rh wrote there, and whether it still holds that. */
export interface LedgerSurface {
  readonly path: string;
  readonly type: 'file' | 'symlink' | 'directory';
  readonly current: () => boolean;
}

/**
 * The installer owns the ledger reader, and the installer imports the route registry, so the hook process root registers the
 * reader here. Without a reader the ledger records nothing.
 */
let ledgerReader: ((env: NodeJS.ProcessEnv) => readonly LedgerSurface[]) | null = null;

export function registerInstallLedger(reader: (env: NodeJS.ProcessEnv) => readonly LedgerSurface[]): void {
  ledgerReader = reader;
}

/**
 * rh created the file when the install ledger records it, or a directory tree above it, as rh-written, and that path still holds
 * what rh wrote: a user's edit or replacement makes it the user's file again. An unreadable ledger records nothing.
 */
export function ledgerCreated(path: string, env: NodeJS.ProcessEnv): boolean {
  let surfaces: readonly LedgerSurface[];
  try { surfaces = ledgerReader?.(env) ?? []; } catch { return false; }
  return surfaces.some((surface) => {
    let recorded: string;
    try { recorded = leafPath(resolve(surface.path)); } catch { return false; }
    return (surface.type === 'directory' ? atOrBelow(recorded, path) : recorded === path) && surface.current();
  });
}

const rootList = (roots: readonly Root[]) => roots.map(root => root.join(sep)).join(', ');

function outsideDenial(target: WriteTarget, path: string, roots: readonly Root[], userStep: string, env: NodeJS.ProcessEnv): Denial {
  return {
    guard: 'UserFileGuard',
    reason: `I2: ${target.via} would ${target.kind === 'overwrite' ? 'overwrite' : 'remove or change'} ${path}, an existing file outside `
      + `the allowed roots (${rootList(roots)}), and rh's install ledger does not record it as rh-created.`,
    fix: `${worktreeStep(path, env) ?? 'Work on a copy inside an allowed root'}, or ${userStep}.`,
    askable: true,
  };
}

/**
 * Agents copy the location of a linked worktree outside the roots and then cannot change its files, so the fix names the
 * managed worktree root. A linked worktree has a `.git` file; a main checkout has a `.git` directory and gets no step.
 */
function worktreeStep(path: string, env: NodeJS.ProcessEnv): string | null {
  for (let dir = dirname(path); dirname(dir) !== dir; dir = dirname(dir)) {
    let git: ReturnType<typeof lstatSync>;
    try { git = lstatSync(join(dir, '.git'), { throwIfNoEntry: false }); } catch { return null; }
    if (git === undefined) continue;
    if (!git.isFile()) return null;
    try {
      return `${dir} is a linked Git worktree outside the allowed roots: create the task worktree at ${join(managedWorktreeRoot(env), '<repo>-wt-<slug>')}`;
    } catch { return null; }
  }
  return null;
}

function unknownTargetDenial(target: WriteTarget, roots: readonly Root[], userStep: string): Denial {
  return {
    guard: 'UserFileGuard',
    reason: `I2: the target ${target.spelled} of ${target.via} is not known before the command runs, `
      + `and ${target.via} ${target.kind === 'overwrite' ? 'overwrites' : 'removes or changes'} an existing file. Allowed roots: ${rootList(roots)}.`,
    fix: `Write the target as a literal path inside an allowed root from a known working directory, or ${userStep}.`,
    askable: true,
  };
}

export function writeTargetDenial(targets: readonly WriteTarget[], scope: SafetyScope, userStep: (path: string) => string): Denial | null {
  const roots = allowedRoots(scope);
  for (const target of targets) {
    if (target.path.startsWith('/dev/')) continue;
    let paths: string[];
    try {
      // A patch deletes the leaf itself. A trailing separator also resolves its referent.
      paths = target.kind === 'destroy'
        ? [leafPath(target.path), ...(TRAILING_SEPARATOR.test(target.path) ? [writeThroughPath(target.path)] : [])]
        : [writeThroughPath(target.path)];
    } catch {
      if (target.kind === 'destroy') return unknownTargetDenial(target, roots, userStep(target.path));
      continue;
    }
    for (const path of paths) {
      if (roots.some(root => underRoot(root, path))) continue;
      const exists = target.kind === 'destroy' ? lstatSync(path, { throwIfNoEntry: false }) !== undefined : existsSync(path);
      if (exists && !ledgerCreated(path, scope.env)) return outsideDenial(target, path, roots, userStep(target.path), scope.env);
    }
  }
  return null;
}
