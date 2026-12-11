import {
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  watch,
  type FSWatcher,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  extractBotIssueEventNumber,
  validateBotEventEnvelope,
} from '../../../core/board/seats-dispatch/autopilot-tick-delivery';
import { appendLineDurably } from '../../atomic-append';
import { resolveGitCommonDirectory } from '../../git/common-directory';
import {
  ADVISOR_TIMER_EVENTS_RELATIVE_PATH,
  ADVISOR_TIMER_EVENT_SPOOL_POLL_MS,
  AdvisorTimerError,
  type AdvisorTimerIssueEventSubscriber,
} from './advisor-timer-shared';
import type { GhCallResult } from '../collect-gh';
import { readDefaultGitHubRepository } from './triage-apply';

export type AdvisorTimerBotEventIngestResult =
  | { readonly ok: true; readonly accepted: true; readonly issue: number; readonly kind: string }
  | { readonly ok: true; readonly accepted: false; readonly reason: 'ignored' };

export interface AdvisorTimerEventSpoolSubscriberOptions {
  readonly repo_root: string;
  readonly repository?: string;
  readonly poll_backup_ms?: number;
}

/** Per-repository event spool path under `<git-common-dir>/repo-harness/advisor-timer-events.ndjson`. */
export function advisorTimerEventsPath(repoRoot: string): string {
  try {
    return join(resolveGitCommonDirectory(repoRoot), ADVISOR_TIMER_EVENTS_RELATIVE_PATH);
  } catch (error) {
    throw new AdvisorTimerError(
      `cannot resolve git common directory for ${repoRoot}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function assertSafeSpoolFile(target: string): void {
  const dir = dirname(target);
  const dirStat = lstatSync(dir, { throwIfNoEntry: false });
  if (dirStat !== undefined && (!dirStat.isDirectory() || dirStat.isSymbolicLink())) {
    throw new AdvisorTimerError(`advisor-timer event spool directory is not a regular directory: ${dir}`);
  }
  const fileStat = lstatSync(target, { throwIfNoEntry: false });
  if (fileStat !== undefined && (!fileStat.isFile() || fileStat.isSymbolicLink())) {
    throw new AdvisorTimerError(`advisor-timer event spool path is not a regular file: ${target}`);
  }
}

/**
 * Validate and append one pushed `repo-harness.bot-event/v1` issue event onto the repository's
 * advisor-timer event spool (#3833). Malformed JSON or invalid envelopes fail closed; unrelated
 * event kinds or repositories return `{ ok: true, accepted: false, reason: 'ignored' }` without writing.
 */
export async function ingestAdvisorTimerBotEvent(input: {
  readonly repo_root: string;
  readonly payload: string | unknown;
  readonly repository?: string;
  readonly gh_bin?: string;
  readonly gh_runner?: (args: readonly string[]) => GhCallResult;
}): Promise<AdvisorTimerBotEventIngestResult> {
  let parsed: unknown;
  if (typeof input.payload === 'string') {
    try {
      parsed = JSON.parse(input.payload);
    } catch {
      throw new AdvisorTimerError('invalid advisor-timer event payload: malformed JSON');
    }
  } else {
    parsed = input.payload;
  }
  const checked = await validateBotEventEnvelope(parsed);
  if (!checked.ok) {
    throw new AdvisorTimerError(`invalid repo-harness.bot-event/v1 envelope: ${checked.field}`);
  }
  const expectedRepository = input.repository ?? readDefaultGitHubRepository({
    repo_root: input.repo_root,
    ...(input.gh_bin === undefined ? {} : { gh_bin: input.gh_bin }),
    ...(input.gh_runner === undefined ? {} : { gh_runner: input.gh_runner }),
  });
  if (expectedRepository === null) {
    throw new AdvisorTimerError('cannot resolve checkout GitHub repository (owner/repo) for advisor-timer event ingestion');
  }
  const issue = extractBotIssueEventNumber(checked.event, expectedRepository);
  if (issue === null) {
    return { ok: true, accepted: false, reason: 'ignored' };
  }
  const eventsPath = advisorTimerEventsPath(input.repo_root);
  assertSafeSpoolFile(eventsPath);
  mkdirSync(dirname(eventsPath), { recursive: true, mode: 0o700 });
  appendLineDurably(eventsPath, JSON.stringify(checked.event), 0o600);
  return { ok: true, accepted: true, issue, kind: checked.event.kind };
}

/**
 * Tail `<git-common-dir>/repo-harness/advisor-timer-events.ndjson` from its EOF byte offset
 * via `fs.watch` + lightweight backup stat so pushed GitHub issue events wake `advisor-timer --watch`
 * immediately without replaying pre-existing lines on restart (#3833).
 */
export function createAdvisorTimerEventSpoolSubscriber(
  options: AdvisorTimerEventSpoolSubscriberOptions,
): AdvisorTimerIssueEventSubscriber {
  const backupMs = Math.max(20, options.poll_backup_ms ?? ADVISOR_TIMER_EVENT_SPOOL_POLL_MS);

  return (_repositoryId, onEvent) => {
    const eventsPath = advisorTimerEventsPath(options.repo_root);
    const spoolDir = dirname(eventsPath);
    const eventFilename = basename(eventsPath);
    let closed = false;
    let offset = 0;
    let remainder = Buffer.alloc(0);
    let scanning = false;
    let pendingScan = false;
    let watcher: FSWatcher | null = null;
    let resolveDone!: () => void;
    const done = new Promise<void>(resolve => {
      resolveDone = resolve;
    });

    assertSafeSpoolFile(eventsPath);
    mkdirSync(spoolDir, { recursive: true, mode: 0o700 });
    const initialStat = lstatSync(eventsPath, { throwIfNoEntry: false });
    if (initialStat !== undefined && initialStat.isFile() && !initialStat.isSymbolicLink()) {
      offset = initialStat.size;
    }

    const scan = (): void => {
      if (closed) return;
      if (scanning) {
        pendingScan = true;
        return;
      }
      scanning = true;
      try {
        do {
          pendingScan = false;
          const stat = lstatSync(eventsPath, { throwIfNoEntry: false });
          if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) {
            offset = 0;
            remainder = Buffer.alloc(0);
            continue;
          }
          if (stat.size < offset) {
            offset = 0;
            remainder = Buffer.alloc(0);
          }
          if (stat.size === offset) continue;
          const bytesToRead = stat.size - offset;
          const buf = Buffer.allocUnsafe(bytesToRead);
          const fd = openSync(eventsPath, constants.O_RDONLY | constants.O_NOFOLLOW);
          let bytesRead = 0;
          try {
            while (bytesRead < bytesToRead) {
              const chunk = readSync(fd, buf, bytesRead, bytesToRead - bytesRead, offset + bytesRead);
              if (chunk === 0) break;
              bytesRead += chunk;
            }
          } finally {
            closeSync(fd);
          }
          if (bytesRead === 0) continue;
          offset += bytesRead;
          const combined = remainder.length > 0
            ? Buffer.concat([remainder, buf.subarray(0, bytesRead)])
            : buf.subarray(0, bytesRead);
          const lastNewline = combined.lastIndexOf(0x0a);
          if (lastNewline === -1) {
            remainder = Buffer.from(combined);
            continue;
          }
          const text = combined.subarray(0, lastNewline).toString('utf8');
          remainder = Buffer.from(combined.subarray(lastNewline + 1));
          for (const rawLine of text.split('\n')) {
            if (closed) break;
            const trimmed = rawLine.trim();
            if (trimmed === '') continue;
            let parsed: unknown;
            try {
              parsed = JSON.parse(trimmed);
            } catch {
              continue;
            }
            if (options.repository === undefined || extractBotIssueEventNumber(parsed, options.repository) !== null) {
              onEvent(parsed);
            }
          }
        } while (pendingScan && !closed);
      } catch {
        // Keep watching across transient file rotation or stat errors.
      } finally {
        scanning = false;
      }
    };

    try {
      watcher = watch(spoolDir, { persistent: false }, (_eventType, filename) => {
        if (closed) return;
        if (filename !== null && String(filename) !== eventFilename) return;
        scan();
      });
      watcher.on('error', () => {
        watcher?.close();
        watcher = null;
      });
    } catch {
      // Fallback interval scan covers filesystems where fs.watch is unavailable.
    }

    const backupTimer = setInterval(() => {
      scan();
    }, backupMs);
    backupTimer.unref?.();

    return {
      done,
      close() {
        if (closed) return;
        closed = true;
        clearInterval(backupTimer);
        watcher?.close();
        watcher = null;
        resolveDone();
      },
    };
  };
}
