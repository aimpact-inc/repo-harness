import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type Stats } from 'fs';
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from 'path';
import { requireHome } from '../repo-harness-home';

export const ANTIGRAVITY_BRAIN_ROOTS = [
  '.gemini/antigravity/brain',
  '.gemini/antigravity-cli/brain',
  '.gemini/antigravity-ide/brain',
] as const;

const TRANSCRIPT = 'transcript.jsonl';
const FULL_TRANSCRIPT = 'transcript_full.jsonl';

/** ENOENT means the candidate does not exist yet; every other error is a real fault. */
function lstatOrMissing(path: string): Stats | null {
  try { return lstatSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function inConversationLogs(home: string, sessionId: string, path: string): boolean {
  const withinHome = relative(home, path);
  return ANTIGRAVITY_BRAIN_ROOTS.some(root => withinHome.startsWith(`${join(root, sessionId, '.system_generated', 'logs')}${sep}`));
}

/**
 * Open the candidate only when it is a regular, non-symlink file at its own resolved path.
 * The caller closes the descriptor. Every mismatch fails closed with null.
 */
function openValidatedTranscript(home: string, sessionId: string, path: string, entry: Stats): { fd: number; bytes: number } | null {
  if (!inConversationLogs(home, sessionId, path)) return null;
  const expected = join(realpathSync(home), relative(home, path));
  if (!entry.isFile() || realpathSync(path) !== expected) return null;
  const fd = openSync(expected, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let file: Stats;
  try { file = fstatSync(fd); } catch (error) { closeSync(fd); throw error; }
  if (!file.isFile() || file.dev !== entry.dev || file.ino !== entry.ino) { closeSync(fd); return null; }
  return { fd, bytes: file.size };
}

/**
 * Open only a regular file in the named conversation's logs, keeping the descriptor open for the read.
 * A compacted `transcript.jsonl` loses entries that only the sibling `transcript_full.jsonl` keeps, so the
 * full sibling wins when it exists; a malformed sibling fails closed instead of reading the compacted file.
 */
export function withAntigravityTranscript<T>(sessionId: string, transcriptPath: string, env: NodeJS.ProcessEnv, read: (fd: number, bytes: number) => T): T | null {
  if (!/^[\w-]+$/.test(sessionId) || !isAbsolute(transcriptPath) || normalize(transcriptPath) !== transcriptPath) return null;
  const home = requireHome(env);
  let path = transcriptPath;
  let entry: Stats | null = null;
  if (basename(transcriptPath) === TRANSCRIPT) {
    const full = join(dirname(transcriptPath), FULL_TRANSCRIPT);
    const fullEntry = lstatOrMissing(full);
    if (fullEntry !== null) { path = full; entry = fullEntry; }
  }
  // A missing final candidate keeps its ENOENT for callers that treat it as not yet written.
  const opened = openValidatedTranscript(home, sessionId, path, entry ?? lstatSync(path));
  if (opened === null) return null;
  try {
    return read(opened.fd, opened.bytes);
  } finally {
    closeSync(opened.fd);
  }
}

export function readAntigravityTranscript(sessionId: string, transcriptPath: string, env: NodeJS.ProcessEnv) {
  return withAntigravityTranscript(sessionId, transcriptPath, env, (fd, bytes) => {
    for (let window = Math.min(1024 * 1024, bytes); ; window = Math.min(window * 2, bytes)) {
      const buffer = Buffer.alloc(window);
      if (readSync(fd, buffer, 0, window, bytes - window) !== window) return null;
      const lines = buffer.toString('utf8').split('\n');
      // A partial tail can begin inside a JSON line.
      for (let index = lines.length - 1; index >= (window < bytes ? 1 : 0); index -= 1) {
        const contextTokens = plannerContext(lines[index]!);
        if (contextTokens !== undefined) return { bytes, contextTokens };
      }
      if (window === bytes) return { bytes, contextTokens: null };
    }
  });
}

/** Undefined skips other lines. Null means the latest planner entry has invalid counts. */
function plannerContext(line: string): number | null | undefined {
  let entry: unknown;
  try { entry = JSON.parse(line); } catch { return undefined; }
  if (typeof entry !== 'object' || entry === null || !('type' in entry) || entry.type !== 'PLANNER_RESPONSE') return undefined;
  const input = 'input_tokens' in entry ? entry.input_tokens : 0;
  const cached = 'cache_read_tokens' in entry ? entry.cache_read_tokens : 0;
  if (typeof input !== 'number' || typeof cached !== 'number' || !Number.isSafeInteger(input) || !Number.isSafeInteger(cached) || input < 0 || cached < 0) return null;
  const total = input + cached;
  return Number.isSafeInteger(total) ? total : null;
}
