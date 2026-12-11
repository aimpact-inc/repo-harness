import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ADVISOR_STALL_THRESHOLD, isAutopilotStallSkipReason } from '../../../core/board/seats-dispatch/autopilot-tick-delivery';
import { isRecord } from '../../../core/evidence/is-record';
import { repoHarnessHome } from '../../repo-harness-home';

export function advisorTimerLogPath(repositoryId: number, env: NodeJS.ProcessEnv = process.env): string {
  return join(repoHarnessHome(env), 'board', `advisor-timer-${repositoryId}.jsonl`);
}

export interface AdvisorTimerLogRecordV1 {
  readonly at: string;
  readonly repository_id: number;
  readonly outcome: 'sent' | 'skipped' | 'send_failed' | 'unknown' | 'error';
  readonly terminal: string | null;
  readonly reason: string | null;
  readonly detail: string | null;
}

export function appendAdvisorTimerLog(path: string, record: AdvisorTimerLogRecordV1): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  appendFileSync(path, `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

export interface AdvisorTimerStallSummary {
  readonly consecutiveSkips: number;
  readonly reasons: readonly string[];
  readonly logPath: string;
}

export interface AdvisorTimerLatestSkipV1 {
  readonly reason: string;
  readonly at: string;
}

function readNonEmptyLogLines(logPath: string): readonly string[] | null {
  if (!existsSync(logPath)) return null;
  let content: string;
  try {
    content = readFileSync(logPath, 'utf8');
  } catch {
    return null;
  }
  const lines = content.split('\n').map(line => line.trim()).filter(Boolean);
  return lines.length === 0 ? null : lines;
}

export function readLastAdvisorTimerLogRecord(logPath: string): Partial<AdvisorTimerLogRecordV1> | null {
  const lines = readNonEmptyLogLines(logPath);
  if (lines === null) return null;
  try {
    const parsed: unknown = JSON.parse(lines[lines.length - 1]!);
    return isRecord(parsed) ? parsed as Partial<AdvisorTimerLogRecordV1> : null;
  } catch {
    return null;
  }
}

function readAdvisorTimerLogLines(repositoryId: number, env: NodeJS.ProcessEnv = process.env): { readonly logPath: string; readonly lines: readonly string[] } | null {
  const logPath = advisorTimerLogPath(repositoryId, env);
  const lines = readNonEmptyLogLines(logPath);
  return lines === null ? null : { logPath, lines };
}

/**
 * Count trailing consecutive advisor-timer log skips caused by any fault/stall skip reason (#3829).
 * Quiet idle skips (`board_unchanged`, `autopilot_off`, `not_due`) and deliveries (`sent`) break the streak.
 */
export function checkAdvisorTimerLogStall(
  repositoryId: number,
  env: NodeJS.ProcessEnv = process.env,
): AdvisorTimerStallSummary | null {
  const read = readAdvisorTimerLogLines(repositoryId, env);
  if (read === null) return null;
  const reasons: string[] = [];
  for (let index = read.lines.length - 1; index >= 0; index -= 1) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(read.lines[index]!);
    } catch {
      break;
    }
    if (!isRecord(parsed)) break;
    const record = parsed as Partial<AdvisorTimerLogRecordV1>;
    if (record.outcome !== 'skipped' || typeof record.reason !== 'string' || !isAutopilotStallSkipReason(record.reason)) {
      break;
    }
    reasons.push(record.reason);
  }
  if (reasons.length < ADVISOR_STALL_THRESHOLD) return null;
  return {
    consecutiveSkips: reasons.length,
    reasons: reasons.reverse(),
    logPath: read.logPath,
  };
}

const DOCTOR_MAX_DISPLAYED_SKIP_REASONS = 5;

/** Format a live `board-advisor-timer` doctor warning with bounded skip-reason history (#3829). */
export function formatAdvisorTimerDoctorStallDetail(
  liveDetail: string,
  stall: AdvisorTimerStallSummary,
): string {
  const summary = stall.reasons.length <= DOCTOR_MAX_DISPLAYED_SKIP_REASONS
    ? stall.reasons.join(', ')
    : `${stall.reasons.slice(-DOCTOR_MAX_DISPLAYED_SKIP_REASONS).join(', ')}; +${stall.reasons.length - DOCTOR_MAX_DISPLAYED_SKIP_REASONS} earlier`;
  return `${liveDetail} Latest ${stall.consecutiveSkips} consecutive cycles skipped (${summary}); inspect advisor timer and seat status.`;
}

/** Read the most recent logged non-`not_due` skip reason and timestamp for `rh autopilot status` (#3829). */
export function readAdvisorTimerLogLatestSkip(
  repositoryId: number,
  env: NodeJS.ProcessEnv = process.env,
): AdvisorTimerLatestSkipV1 | null {
  const read = readAdvisorTimerLogLines(repositoryId, env);
  if (read === null) return null;
  for (let index = read.lines.length - 1; index >= 0; index -= 1) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(read.lines[index]!);
    } catch {
      break;
    }
    if (!isRecord(parsed)) break;
    const record = parsed as Partial<AdvisorTimerLogRecordV1>;
    if (
      record.outcome === 'skipped'
      && typeof record.reason === 'string'
      && record.reason !== ''
      && record.reason !== 'not_due'
      && typeof record.at === 'string'
    ) {
      return { reason: record.reason, at: record.at };
    }
  }
  return null;
}
