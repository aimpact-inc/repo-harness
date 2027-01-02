import { realpathSync } from 'node:fs';
import type { BbsHomeV1, FactoryLiveV1, FactoryPmV1, FactoryWorkerV1 } from '../../core/board/bbs';
import { hostConfigRepositoryKey } from '../git/repository-identity';
import { resolveGitCommonDirectory } from '../git/common-directory';
import { readRepoHarnessRegistryStrictSnapshot, repoCheckoutProbeEnv } from '../repo-registry';
import { repoHarnessHome } from '../repo-harness-home';
import { hcReadSnapshot, type HcTerminal } from '../terminal/herdr-core';
import { RH_LABEL, RH_NOTIFY_LABELS } from '../terminal/herdr-labels';
import { observeTerminal } from './mailbox-wake-adapter';
import type { MailboxAssignmentTarget, MailboxStore } from './mailbox-store';
import { readPmDocument } from './pm-configuration';

const UNOBSERVED_PM: FactoryPmV1 = { state: 'unobserved', observed_at: null };
const label = (value: string | undefined | null): string | null => value && /^[a-zA-Z0-9_.:-]{1,128}$/u.test(value) ? value : null;

export interface FactoryTerminalObservation {
  readonly observed_at: string;
  readonly terminals: readonly HcTerminal[];
}

/** The common board-bound worker label, one local source across all verified repositories.
 * The stream closes after its snapshot; no permanent subscription or GitHub read. */
export async function readFactoryTerminals(env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<FactoryTerminalObservation | null> {
  try {
    const snapshot = await hcReadSnapshot(RH_NOTIFY_LABELS, env, AbortSignal.any([signal, AbortSignal.timeout(2000)]));
    signal.throwIfAborted();
    return { observed_at: new Date().toISOString(), terminals: snapshot.terminals };
  } catch { return null; }
}

/** Join an active mailbox assignment to a current local Herdr observation. Never infer a run from dispatch,
 * a held execution slot, a foreign/mismatched label, an ambiguous address, or a history event. */
export function projectFactoryWorkers(
  bindings: readonly MailboxAssignmentTarget[], source: FactoryTerminalObservation | null,
): readonly FactoryWorkerV1[] {
  const addresses = new Map<string, number>();
  for (const { hc_address } of bindings) if (hc_address) addresses.set(hc_address, (addresses.get(hc_address) ?? 0) + 1);
  return bindings.map(binding => {
    const { seat, hc_address, host } = binding;
    const issueText = /^issue:([1-9]\d*)(?::|$)/u.exec(seat.thread_id)?.[1];
    const issue = issueText && Number.isSafeInteger(Number(issueText)) ? Number(issueText) : null;
    const unbound = !hc_address || seat.session_id.startsWith('launch:');
    const terminal = !unbound && addresses.get(hc_address) === 1
      ? source?.terminals.filter(t => t.address === hc_address) : undefined;
    const exact = terminal?.length === 1 ? terminal[0]! : null;
    const observed = exact !== null && observeTerminal(seat, hc_address!, exact);
    if (observed && observed.matched && observed.live && exact!.labels[RH_LABEL.service] === undefined) {
      return { id: seat.assignment_id, seat: label(exact!.labels[RH_LABEL.seat]), agent: label(exact!.status?.app) ?? host,
        issue, status: label(observed.statusState), state: 'observed', observed_at: source!.observed_at };
    }
    return { id: seat.assignment_id, seat: null, agent: host, issue, status: null, state: unbound ? 'assigned' : 'unobserved', observed_at: null };
  });
}

/** Read the currently configured PM, only for a repository whose checkout the BBS grant
 * just verified. A configuration for another repository (or an absent one) is not idle. */
function pmState(store: MailboxStore, card: BbsHomeV1['repositories'][number],
  registry: ReturnType<typeof readRepoHarnessRegistryStrictSnapshot>, env: NodeJS.ProcessEnv, at: string): FactoryPmV1 {
  try {
    const entry = registry.repos.find(repo => repo.id === card.operator_repository_id);
    if (!entry || entry.accessMode !== 'read_write') return UNOBSERVED_PM;
    const repo_key = hostConfigRepositoryKey(resolveGitCommonDirectory(entry.path, undefined, 2_000, repoCheckoutProbeEnv(env)));
    const doc = readPmDocument({ config_home: realpathSync(repoHarnessHome(env)), registration_id: entry.id,
      checkout: entry.path, repo_key, github: '' });
    if (doc.pm === null || String(doc.pm.repository_database_id) !== card.repository_id) return UNOBSERVED_PM;
    return { state: store.readFactoryPmState({ repository_id: card.repository_id, pm_id: doc.pm.pm_id,
      repo_key, config_revision: doc.config_revision }), observed_at: at };
  } catch { return UNOBSERVED_PM; }
}

export function projectFactoryHome(store: MailboxStore, home: BbsHomeV1, source: FactoryTerminalObservation | null,
  env: NodeJS.ProcessEnv, observed_at = new Date().toISOString()): FactoryLiveV1 {
  const registry = readRepoHarnessRegistryStrictSnapshot({ env });
  return { observed_at, repositories: home.repositories.map(card => {
    const bindings = store.listFactoryWorkerBindings(card.repository_id);
    return { repository_id: card.repository_id, operator_repository_id: card.operator_repository_id,
      pm: pmState(store, card, registry, env, observed_at),
      workers: projectFactoryWorkers(bindings, source), workers_observed_at: source?.observed_at ?? null };
  }) };
}
