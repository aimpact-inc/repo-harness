/** Node-safe process identity and durable session artifact I/O.
 * Keep profile and architecture observation in the task admission owner. */
import { constants, closeSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join, posix, win32 } from 'node:path';

declare const REPO_HARNESS_SINGLE_FILE_BUNDLE: boolean | undefined;
const IS_SINGLE_FILE_HOOK_BUNDLE = typeof REPO_HARNESS_SINGLE_FILE_BUNDLE === 'boolean' && REPO_HARNESS_SINGLE_FILE_BUNDLE;

export interface SessionProcessPorts {
  readonly platform?: NodeJS.Platform;
  readonly windowsStartTime?: (pid: number) => string | null;
  readonly execFile?: (file: string, args: readonly string[], options: { encoding: 'utf8'; env?: NodeJS.ProcessEnv }) => string;
}

function windowsStartTime(pid: number): string | null {
  // Only Bun reaches the Windows probe. Keep Bun's FFI out of the Node OAR bundle.
  const load = createRequire(import.meta.url);
  const { readProcessStartTime } = load(IS_SINGLE_FILE_HOOK_BUNDLE
    ? '../src/effects/locking/process-start-time.ts'
    : '../locking/process-start-time.ts') as typeof import('../locking/process-start-time');
  return readProcessStartTime(pid);
}

export function readSessionProcessIdentity(pid: number, ports: SessionProcessPorts): string | null {
  if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('task_agent_invalid_process');
  if ((ports.platform ?? process.platform) === 'win32') return (ports.windowsStartTime ?? windowsStartTime)(pid);
  const execFile: NonNullable<SessionProcessPorts['execFile']> = ports.execFile ?? execFileSync;
  const identity = execFile('ps', ['-p', String(pid), '-o', 'pid=,pgid=,lstart=,comm='], { encoding: 'utf8' }).trim();
  return identity || null;
}

export function parseWindowsFiletime(identity: string | null): bigint | null {
  if (identity === null) return null;
  const match = /^win32:(\d+)$/u.exec(identity);
  return match === null ? null : BigInt(match[1]!);
}

export function processIdentity(pid: number, ports: SessionProcessPorts = {}): string {
  const identity = readSessionProcessIdentity(pid, ports);
  if (identity === null) throw new Error('task_agent_process_identity_lost');
  return identity;
}
export function readSessionArtifact<T>(path: string): T {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { return JSON.parse(readFileSync(fd, 'utf8')) as T; } finally { closeSync(fd); }
}
export function writeSessionArtifact(path: string, value: unknown, immutable = true): void {
  writeSessionBytes(path, `${JSON.stringify(value, null, 2)}\n`, immutable);
}
export function writeSessionBytes(path: string, bytes: string, immutable = true, platform = process.platform): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
  try { if (immutable) linkSync(temporary, path); else renameSync(temporary, path); }
  finally { if (existsSync(temporary)) unlinkSync(temporary); }
  if (platform === 'win32') return;
  const directory = openSync(dirname(path), constants.O_RDONLY);
  try { fsyncSync(directory); } finally { closeSync(directory); }
}
export function sessionDirectoryParts(root: string, path: string, platform: NodeJS.Platform): string[] {
  const { relative, isAbsolute, sep } = platform === 'win32' ? win32 : posix;
  const rel = relative(root, path);
  if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw new Error('task_agent_unsafe_directory');
  return rel.split(sep);
}
export function sessionOutboxDirectory(executionRoot: string, sessionDir: string, platform: NodeJS.Platform = process.platform): string {
  const pathApi = platform === 'win32' ? win32 : posix;
  const key = pathApi.basename(sessionDir);
  if (!key || key === '.' || key === '..') throw new Error('task_agent_unsafe_directory');
  const outbox = pathApi.join(executionRoot, '.ai', 'harness', 'runs', 'task-agent-outbox', key);
  sessionDirectoryParts(executionRoot, outbox, platform);
  return outbox;
}
export function ensureSessionDirectory(root: string, path: string, platform = process.platform): void {
  let current = root;
  for (const part of sessionDirectoryParts(root, path, platform)) {
    current = join(current, part);
    try { mkdirSync(current, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    if (!lstatSync(current).isDirectory() || lstatSync(current).isSymbolicLink()) throw new Error('task_agent_unsafe_directory');
  }
}
/** File artifacts, never a new process/session, own the monotonic round budget. */
export function nextSessionRound<T>(dir: string, maximum: number, subject: string,
  subjectOf: (request: T, round: number) => string, completionPrefix = 'accepted',
  isCompleted?: (round: number, request: T) => boolean): number {
  let round = 1;
  for (; round <= maximum && existsSync(join(dir, `request-${round}.json`)); round++) {
    const previous = readSessionArtifact<T>(join(dir, `request-${round}.json`));
    const completed = existsSync(join(dir, `${completionPrefix}-${round}.json`))
      || (isCompleted?.(round, previous) ?? false);
    if (!completed) throw new Error('task_agent_ambiguous_round');
    if (subjectOf(previous, round) === subject) throw new Error('task_agent_duplicate_subject');
  }
  if (round > maximum) throw new Error('task_agent_round_budget_exhausted');
  return round;
}
