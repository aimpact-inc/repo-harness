import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { decodeQuotaReport, QUOTA_CACHE_PATH, type QuotaReport } from '../../core/board/quota';
import { publishFileByRename, retryWindowsSharingRace } from '../atomic-append';
import { withExclusiveDirectoryLock } from '../locking/exclusive-directory-lock';
import { requireHome } from '../repo-harness-home';

const QUOTA_CACHE_FILE_LIMIT = 64 * 1024;

export function quotaCachePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(requireHome(env), ...QUOTA_CACHE_PATH);
}

function checkQuotaCacheDirectories(path: string, create: boolean): void {
  for (const directory of [dirname(dirname(path)), dirname(path)]) {
    if (create) {
      try { mkdirSync(directory, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    if (!lstatSync(directory).isDirectory()) throw new Error('quota_cache_invalid_path');
  }
}

function readQuotaCacheFile(path: string): QuotaReport {
  if (!lstatSync(path).isFile()) throw new Error('quota_cache_invalid_path');
  const fd = retryWindowsSharingRace(() =>
    openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > QUOTA_CACHE_FILE_LIMIT) {
      throw new Error('quota_cache_invalid_path');
    }
    const report = decodeQuotaReport(JSON.parse(readFileSync(fd, 'utf8')));
    if (!Number.isFinite(Date.parse(report.read_at))) throw new Error('quota_cache_invalid_timestamp');
    return report;
  } finally {
    closeSync(fd);
  }
}

export function readQuotaCache(env: NodeJS.ProcessEnv = process.env): QuotaReport | null {
  try {
    const path = quotaCachePath(env);
    checkQuotaCacheDirectories(path, false);
    return readQuotaCacheFile(path);
  } catch {
    return null;
  }
}

export function readFreshQuotaCache(env: NodeJS.ProcessEnv, nowMs: number, maxAgeMs: number): QuotaReport | null {
  if (maxAgeMs <= 0) return null;
  const report = readQuotaCache(env);
  if (report === null) return null;
  const ageMs = nowMs - Date.parse(report.read_at);
  return ageMs >= 0 && ageMs < maxAgeMs ? report : null;
}

/**
 * Publishes a validated `repo-harness.quota.v1` report at `~/.repo-harness/quota/report.json` (mode 0600).
 * Refuses to overwrite a symlink or an unowned file, and keeps a strictly newer report within the clock.
 */
export function writeQuotaCache(report: QuotaReport, env: NodeJS.ProcessEnv = process.env, nowMs = Date.now()): void {
  const validated = decodeQuotaReport(report);
  const reportAtMs = Date.parse(validated.read_at);
  if (!Number.isFinite(reportAtMs)) throw new Error('quota_cache_invalid_timestamp');
  const path = quotaCachePath(env);
  checkQuotaCacheDirectories(path, true);
  withExclusiveDirectoryLock(realpathSync(dirname(path)), 'report.lock', () => {
    checkQuotaCacheDirectories(path, false);
    let previous: QuotaReport | undefined;
    try { previous = readQuotaCacheFile(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (previous !== undefined) {
      const previousAtMs = Date.parse(previous.read_at);
      if (previousAtMs > reportAtMs && previousAtMs <= nowMs) return;
    }
    publishFileByRename(path, Buffer.from(`${JSON.stringify(validated)}\n`), `${path}.tmp-${randomUUID()}`);
  }, { reclaimStaleOwner: true });
}
