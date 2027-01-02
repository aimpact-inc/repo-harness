// A local observation, not another persisted work queue.
import { d, invalid, list, MAX_REPOSITORIES, operatorId, positive, timestamp } from './contract';

export interface FactoryPmV1 {
  /** The first unresolved admitted input, or no unresolved input for the configured PM. This is not process uptime. */
  readonly state: 'idle' | 'queued' | 'running' | 'unknown' | 'deferred' | 'unobserved';
  readonly observed_at: string | null;
}
export interface FactoryWorkerV1 {
  readonly id: string;
  readonly seat: string | null;
  readonly agent: string | null;
  readonly issue: number | null;
  readonly status: string | null;
  /** Assignment alone proves no current execution. Observed means an exact matching local live terminal. */
  readonly state: 'assigned' | 'observed' | 'unobserved';
  readonly observed_at: string | null;
}
export interface FactoryRepositoryV1 {
  readonly repository_id: string | null;
  readonly operator_repository_id: string;
  readonly pm: FactoryPmV1;
  readonly workers: readonly FactoryWorkerV1[];
  /** A successful, scoped local Herdr observation; not a claim about other devices. */
  readonly workers_observed_at: string | null;
}
export const FACTORY_LIVE_PROTOCOL = 2 as const;
export interface FactoryLiveV2 {
  readonly protocol: typeof FACTORY_LIVE_PROTOCOL;
  readonly observed_at: string;
  readonly repositories: readonly FactoryRepositoryV1[];
}
const factoryRepositoryId = (value: unknown) => d.match(value, /^(?:[1-9][0-9]{0,19}|local-[0-9a-f]{64})$/u, 'factory repository');
const identifier = (value: unknown) => d.match(value, /^[a-zA-Z0-9_.:-]{1,128}$/u, 'factory id');
const label = (value: unknown) => d.match(value, /^[a-zA-Z0-9_.:-]{1,128}$/u, 'factory label');
const time = (value: unknown) => timestamp(value) ?? invalid();

export function decodeFactoryLive(value: unknown): FactoryLiveV2 {
  const root = d.obj(value, ['protocol', 'observed_at', 'repositories'], 'factory');
  if (root.protocol !== FACTORY_LIVE_PROTOCOL) invalid();
  const ids = new Set<string>();
  const operators = new Set<string>();
  const repositories = list(root.repositories, MAX_REPOSITORIES).map(raw => {
    const row = d.obj(raw, ['repository_id', 'operator_repository_id', 'pm', 'workers', 'workers_observed_at'], 'factory repository');
    const repo = d.nullable(row.repository_id, factoryRepositoryId);
    const operator_repository_id = operatorId(row.operator_repository_id);
    if (operators.has(operator_repository_id) || (repo !== null && ids.has(repo))) invalid();
    operators.add(operator_repository_id);
    if (repo !== null) ids.add(repo);
    const pmValue = d.obj(row.pm, ['state', 'observed_at'], 'factory pm');
    const pm = { state: d.oneOf(pmValue.state, ['idle','queued','running','unknown','deferred','unobserved'] as const, 'pm state'),
      observed_at: timestamp(pmValue.observed_at) };
    if ((pm.state === 'unobserved') !== (pm.observed_at === null)) invalid();
    const workerIds = new Set<string>();
    const workers = list(row.workers, 8192).map(value => {
      const w = d.obj(value, ['id','seat','agent','issue','status','state','observed_at'], 'factory worker');
      const id = identifier(w.id);
      if (workerIds.has(id)) invalid();
      workerIds.add(id);
      const worker = { id, seat: d.nullable(w.seat, label), agent: d.nullable(w.agent, label), issue: d.nullable(w.issue, positive),
        status: d.nullable(w.status, label), state: d.oneOf(w.state, ['assigned','observed','unobserved'] as const, 'worker state'),
        observed_at: timestamp(w.observed_at) };
      if ((worker.state === 'observed') !== (worker.observed_at !== null)
        || (worker.state !== 'observed' && (worker.seat !== null || worker.status !== null))) invalid();
      return worker;
    });
    const workers_observed_at = timestamp(row.workers_observed_at);
    if (workers.some(worker => worker.observed_at !== null && worker.observed_at !== workers_observed_at)) invalid();
    if (repo === null && (pm.state !== 'unobserved' || workers.length > 0 || workers_observed_at !== null)) invalid();
    return { repository_id: repo, operator_repository_id, pm, workers, workers_observed_at };
  });
  return { protocol: FACTORY_LIVE_PROTOCOL, observed_at: time(root.observed_at), repositories };
}
