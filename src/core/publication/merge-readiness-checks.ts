/**
 * Pure superseding selection for GitHub Actions required check runs.
 *
 * When a repository runs the same workflow + event multiple times on one head SHA
 * (for example a draft-fast `pull_request` run followed by a `ready_for_review`
 * `pull_request` run), GitHub's `check-runs?filter=latest` endpoint returns the
 * latest check run per check suite — including the superseded draft failure.
 *
 * This module owns the pure grouping and recency ordering rule. Candidates are
 * grouped ONLY on an exact verified `(name, app_id, workflow_id, path, event)`
 * tuple; every unverified, non-Actions, or incomplete candidate stays ungrouped
 * so merge readiness fails closed.
 */

export interface SupersedingActionsRunMetadata {
  readonly run_id: number;
  readonly job_id?: number | null;
  readonly workflow_id: number | null;
  readonly path: string;
  readonly event: string;
  readonly created_at: string | null;
}

export interface SupersedingCheckCandidate<TCheck> {
  readonly check: TCheck;
  readonly kind: 'check_run' | 'status';
  readonly name: string;
  readonly app_id: number | null;
  readonly app_slug: string | null;
  readonly id: number | null;
  readonly started_at: string | null;
  readonly completed_at: string | null;
  /** Verified repository Actions run metadata, or null when unverified / non-Actions. */
  readonly actions_run: SupersedingActionsRunMetadata | null;
}

const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/iu;

function positiveSafeIntOrNull(value: number | null): number | null {
  return value !== null && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** Parse a strict ISO-8601 timestamp with timezone into UTC epoch milliseconds. */
export function parseIsoTimestampMs(value: string | null): number | null {
  if (value === null || !ISO_TIMESTAMP.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

interface GroupableEntry {
  readonly index: number;
  readonly timestamp_ms: number | null;
  readonly run_id: number;
  readonly job_id: number | null;
  readonly check_id: number;
}

function groupableEntry<TCheck>(
  candidate: SupersedingCheckCandidate<TCheck>,
  index: number,
): { readonly key: string; readonly entry: GroupableEntry } | null {
  if (candidate.kind !== 'check_run' || candidate.app_slug !== 'github-actions') return null;
  const appId = positiveSafeIntOrNull(candidate.app_id);
  const run = candidate.actions_run;
  if (appId === null || run === null || candidate.name.trim() === '') return null;
  const runId = positiveSafeIntOrNull(run.run_id);
  const workflowId = positiveSafeIntOrNull(run.workflow_id);
  if (runId === null || workflowId === null || run.path.trim() === '' || run.event.trim() === '') return null;

  let timestampMs: number | null;
  if (run.created_at !== null) {
    timestampMs = parseIsoTimestampMs(run.created_at);
    // Reject malformed run.created_at rather than collapsing with an unparseable timestamp.
    if (timestampMs === null) return null;
  } else {
    timestampMs = parseIsoTimestampMs(candidate.started_at) ?? parseIsoTimestampMs(candidate.completed_at);
  }

  return {
    key: JSON.stringify([candidate.name, appId, workflowId, run.path, run.event]),
    entry: {
      index,
      timestamp_ms: timestampMs,
      run_id: runId,
      job_id: positiveSafeIntOrNull(run.job_id ?? null),
      check_id: positiveSafeIntOrNull(candidate.id) ?? -1,
    },
  };
}

function isNewerTimestamped(candidate: GroupableEntry, current: GroupableEntry): boolean {
  if (candidate.timestamp_ms !== current.timestamp_ms) return candidate.timestamp_ms! > current.timestamp_ms!;
  if (candidate.run_id !== current.run_id) return candidate.run_id > current.run_id;
  return candidate.check_id > current.check_id;
}

function isNewerById(candidate: GroupableEntry, current: GroupableEntry): boolean {
  if (candidate.run_id !== current.run_id) return candidate.run_id > current.run_id;
  return candidate.check_id > current.check_id;
}

/**
 * Pick the newest entry: select the best timestamped entry by (timestamp, run_id, check_id),
 * select the best untimestamped entry by (run_id, check_id), and compare those two winners
 * by (run_id, check_id) so an untimestamped mock run never reverses ordering between timestamped runs.
 */
function selectNewestEntry(entries: readonly GroupableEntry[]): GroupableEntry {
  let bestTimestamped: GroupableEntry | null = null;
  let bestUntimestamped: GroupableEntry | null = null;
  for (const entry of entries) {
    if (entry.timestamp_ms !== null) {
      if (bestTimestamped === null || isNewerTimestamped(entry, bestTimestamped)) bestTimestamped = entry;
    } else if (bestUntimestamped === null || isNewerById(entry, bestUntimestamped)) {
      bestUntimestamped = entry;
    }
  }
  if (bestTimestamped === null) return bestUntimestamped!;
  if (bestUntimestamped === null) return bestTimestamped;
  return isNewerById(bestUntimestamped, bestTimestamped) ? bestUntimestamped : bestTimestamped;
}

/**
 * Keep every ungrouped candidate, and within each exact
 * `(name, app_id, workflow_id, path, event)` Actions group keep every distinct
 * job from the newest workflow run (applying the check-ID tie-breaker only to
 * repeated observations of the same job ID).
 */
export function selectSupersedingRequiredChecks<TCheck>(
  candidates: readonly SupersedingCheckCandidate<TCheck>[],
): TCheck[] {
  const groups = new Map<string, GroupableEntry[]>();
  const keptIndices = new Set<number>();

  for (let index = 0; index < candidates.length; index++) {
    const grouped = groupableEntry(candidates[index]!, index);
    if (grouped === null) {
      keptIndices.add(index);
      continue;
    }
    const existing = groups.get(grouped.key);
    if (existing === undefined) groups.set(grouped.key, [grouped.entry]);
    else existing.push(grouped.entry);
  }

  for (const entries of groups.values()) {
    if (entries.length === 1) {
      keptIndices.add(entries[0]!.index);
      continue;
    }
    const winningRunId = selectNewestEntry(entries).run_id;
    const winningRunEntries = entries.filter(entry => entry.run_id === winningRunId);
    const byJobId = new Map<number, GroupableEntry[]>();
    for (const entry of winningRunEntries) {
      if (entry.job_id === null) {
        // Without a job ID we cannot prove two check runs observe the same job; keep all.
        keptIndices.add(entry.index);
        continue;
      }
      const existing = byJobId.get(entry.job_id);
      if (existing === undefined) byJobId.set(entry.job_id, [entry]);
      else existing.push(entry);
    }
    for (const jobEntries of byJobId.values()) {
      if (jobEntries.length === 1) {
        keptIndices.add(jobEntries[0]!.index);
        continue;
      }
      const winner = selectNewestEntry(jobEntries);
      for (const entry of jobEntries) {
        if (entry.index === winner.index
          || (entry.timestamp_ms === winner.timestamp_ms && entry.check_id === winner.check_id)) {
          keptIndices.add(entry.index);
        }
      }
    }
  }

  const surviving: TCheck[] = [];
  for (let index = 0; index < candidates.length; index++) {
    if (keptIndices.has(index)) surviving.push(candidates[index]!.check);
  }
  return surviving;
}
