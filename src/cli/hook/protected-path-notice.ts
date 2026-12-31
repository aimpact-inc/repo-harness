import { lstatSync, readdirSync, readFileSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import { assertSafeRepoWritePath, writeHookStateFile } from '../../effects/hook-state-file';
import { PROTECTED_REPO_DIRS } from './mutation-protected-dirs';
import { gitExecFileSync } from '../../effects/git/runner';

// Git does not observe changes inside these ignored directories.
const ROOTS = PROTECTED_REPO_DIRS;
const STATE = '.ai/harness/state/protected-paths.json';
const MAX_ENTRIES = 5_000;

type Manifest = Readonly<Record<string, readonly [size: number, mtimeMs: number]>>;
type ChangeKind = 'added' | 'modified' | 'deleted';

interface ProtectedPathState {
  readonly entries: Manifest;
  readonly notified: string | null;
}

interface Change {
  readonly kind: ChangeKind;
  readonly path: string;
}

/** lstat only: a symbolic link is one entry and is never followed. */
function scan(repoRoot: string): Manifest {
  const entries: Record<string, readonly [number, number]> = {};
  let count = 0;
  const record = (path: string, stat: Stats): void => {
    if (++count > MAX_ENTRIES) throw new Error(`more than ${MAX_ENTRIES} entries under _ops/ and _ref/`);
    if (stat.isDirectory()) {
      for (const name of readdirSync(join(repoRoot, path)).sort()) record(`${path}/${name}`, lstatSync(join(repoRoot, path, name)));
    } else entries[path] = [stat.size, stat.mtimeMs];
  };
  for (const root of ROOTS) {
    const stat = lstatSync(join(repoRoot, root), { throwIfNoEntry: false });
    if (stat) record(root, stat);
  }
  return entries;
}

function readState(repoRoot: string): ProtectedPathState | null {
  try { return JSON.parse(readFileSync(join(repoRoot, STATE), 'utf8')) as ProtectedPathState; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}

function compare(previous: Manifest, current: Manifest): Change[] {
  const changes: Change[] = [];
  for (const [path, [size, mtimeMs]] of Object.entries(current)) {
    const before = previous[path];
    if (!before) changes.push({ kind: 'added', path });
    else if (before[0] !== size || before[1] !== mtimeMs) changes.push({ kind: 'modified', path });
  }
  for (const path of Object.keys(previous)) if (!(path in current)) changes.push({ kind: 'deleted', path });
  return changes.sort((left, right) => left.path.localeCompare(right.path));
}

function stateIgnored(repoRoot: string, env: NodeJS.ProcessEnv): boolean {
  try {
    gitExecFileSync(['-C', repoRoot, 'check-ignore', '-q', '--', STATE], { env, stdio: 'ignore', timeout: 3_000 });
    return true;
  } catch { return false; }
}

/** The state file holds private path names, so it must be Git-ignored before the first write. */
function writeState(repoRoot: string, state: ProtectedPathState, env: NodeJS.ProcessEnv): void {
  assertSafeRepoWritePath(repoRoot, join(repoRoot, STATE));
  if (!stateIgnored(repoRoot, env)) throw new Error(`${STATE} is not Git-ignored`);
  writeHookStateFile(repoRoot, join(repoRoot, STATE), `${JSON.stringify(state)}\n`);
}

/** Compare only when requested. Each check observes changes since the last successful check. */
export function protectedPathChanges(repoRoot: string, env: NodeJS.ProcessEnv): string {
  const current = scan(repoRoot);
  const previous = readState(repoRoot);
  const changes = previous ? compare(previous.entries, current) : [];
  if (!previous || changes.length) writeState(repoRoot, { entries: current, notified: null }, env);
  if (!previous) return 'Baseline recorded for _ops/ and _ref/.';
  if (!changes.length) return 'No changes under _ops/ or _ref/.';
  return changes.map(change => `${change.kind} ${JSON.stringify(change.path)}`).join('\n');
}
