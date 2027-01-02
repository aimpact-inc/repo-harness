import { lstatSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { BbsHomeV1, FactoryLiveV1, FactoryPmV1, FactoryWorkerV1 } from '../../core/board/bbs';
import { hostConfigRepositoryKey } from '../git/repository-identity';
import { gitExecFile } from '../git/runner';
import { withGitSlot } from '../process-budget';
import { readRepoHarnessRegistryStrictSnapshot, registeredRootReadable, repoCheckoutProbeEnv, type RepoHarnessRegisteredRepo } from '../repo-registry';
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

/** These identities live only within one snapshot, never across polling cycles. */
function pathIdentity(path: string): string {
  const value = lstatSync(path, { bigint: true });
  // A filesystem can immediately allocate the same inode to a recreated directory.
  // Include creation/change metadata so an old snapshot cannot authorize a new path.
  return value.isDirectory() && !value.isSymbolicLink()
    ? `directory:${value.dev}:${value.ino}:${value.birthtimeNs}:${value.ctimeNs}`
    : `entry:${value.dev}:${value.ino}:${value.ctimeNs}:${value.mtimeNs}:${value.size}`;
}
const hasCommonPointer = (common: string): boolean => lstatSync(join(common, 'commondir'), { throwIfNoEntry: false }) !== undefined;
function rootIdentity(entry: RepoHarnessRegisteredRepo): string {
  if (!registeredRootReadable(entry) || realpathSync(entry.path) !== entry.path) throw new Error('checkout unverified');
  return JSON.stringify([pathIdentity(entry.path), pathIdentity(join(entry.path, '.git'))]);
}
interface PmCheckout {
  readonly entry: RepoHarnessRegisteredRepo;
  readonly rootIdentity: string;
  readonly common: string;
  readonly commonIdentity: string;
}
interface FactoryPmCheckouts {
  readonly configHome: string | null;
  readonly homeIdentity: string | null;
  readonly checkouts: ReadonlyMap<string, PmCheckout>;
}

/** Resolve local Git common directories without blocking the Supervisor or taking a write lock.
 * The mailbox checks its BBS grant again after this async phase, before any PM document is read. */
export async function readFactoryPmCheckouts(home: BbsHomeV1, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<FactoryPmCheckouts> {
  signal.throwIfAborted();
  const registry = readRepoHarnessRegistryStrictSnapshot({ env });
  const entries = new Map(registry.repos.map(entry => [entry.id, entry]));
  let configHome: string, homeIdentity: string;
  try {
    configHome = realpathSync(repoHarnessHome(env));
    homeIdentity = pathIdentity(configHome);
  } catch { return { configHome: null, homeIdentity: null, checkouts: new Map() }; }
  const clean = repoCheckoutProbeEnv(env);
  const selected = [...new Set(home.repositories.map(card => card.operator_repository_id))];
  const rows = await Promise.all(selected.map(async id => {
    const entry = id === null ? undefined : entries.get(id);
    if (!entry || entry.accessMode !== 'read_write') return null;
    try {
      const identity = rootIdentity(entry);
      const lines = await withGitSlot(() => gitExecFile(['rev-parse', '--git-dir', '--git-common-dir'], {
        cwd: entry.path, env: clean, signal, timeout: 2_000,
      }), signal);
      const paths = lines.trim().split(/\r?\n/u);
      if (paths.length !== 2) return null;
      const directory = realpathSync(resolve(entry.path, paths[0]!));
      const common = realpathSync(resolve(entry.path, paths[1]!));
      // Registered primary checkouts may have a separate Git directory, but
      // a linked worktree is not the primary checkout and must not borrow its PM.
      if (directory !== common || rootIdentity(entry) !== identity) return null;
      // A primary common directory has no commondir indirection. If one appears during
      // the probe, the topology is changing and must be re-observed next cycle.
      if (hasCommonPointer(common)) return null;
      return [entry.id, { entry, rootIdentity: identity, common, commonIdentity: pathIdentity(common) }] as const;
    } catch { return null; }
  }));
  signal.throwIfAborted();
  return { configHome, homeIdentity, checkouts: new Map(rows.flatMap(row => row === null ? [] : [row])) };
}

/** Read the latest PM only after the current BBS verification, and fail closed on a rebind. */
function pmState(store: MailboxStore, card: BbsHomeV1['repositories'][number], current: RepoHarnessRegisteredRepo | undefined,
  proof: FactoryPmCheckouts, configHome: string | null, at: string): FactoryPmV1 {
  try {
    const observed = card.operator_repository_id === null ? undefined : proof.checkouts.get(card.operator_repository_id);
    if (!observed || !configHome || !current || current.accessMode !== 'read_write' || current.path !== observed.entry.path
      || current.registeredAt !== observed.entry.registeredAt || rootIdentity(current) !== observed.rootIdentity
      || realpathSync(observed.common) !== observed.common || pathIdentity(observed.common) !== observed.commonIdentity
      || hasCommonPointer(observed.common)) return UNOBSERVED_PM;
    const repo_key = hostConfigRepositoryKey(observed.common);
    const doc = readPmDocument({ config_home: configHome, registration_id: current.id, checkout: current.path, repo_key, github: '' });
    if (doc.pm === null || String(doc.pm.repository_database_id) !== card.repository_id) return UNOBSERVED_PM;
    return { state: store.readFactoryPmState({ repository_id: card.repository_id, pm_id: doc.pm.pm_id,
      repo_key, config_revision: doc.config_revision }), observed_at: at };
  } catch { return UNOBSERVED_PM; }
}

export function projectFactoryHome(store: MailboxStore, home: BbsHomeV1, source: FactoryTerminalObservation | null,
  env: NodeJS.ProcessEnv, proof: FactoryPmCheckouts, observed_at = new Date().toISOString()): FactoryLiveV1 {
  const registry = readRepoHarnessRegistryStrictSnapshot({ env });
  const entries = new Map(registry.repos.map(entry => [entry.id, entry]));
  let configHome: string | null = null;
  try {
    if (proof.configHome !== null && realpathSync(repoHarnessHome(env)) === proof.configHome
      && pathIdentity(proof.configHome) === proof.homeIdentity) configHome = proof.configHome;
  } catch { /* No PM observation can cross an account home change. */ }
  return { observed_at, repositories: home.repositories.map(card => {
    const bindings = store.listFactoryWorkerBindings(card.repository_id);
    return { repository_id: card.repository_id, operator_repository_id: card.operator_repository_id,
      pm: pmState(store, card, card.operator_repository_id === null ? undefined : entries.get(card.operator_repository_id), proof, configHome, observed_at),
      workers: projectFactoryWorkers(bindings, source), workers_observed_at: source?.observed_at ?? null };
  }) };
}
