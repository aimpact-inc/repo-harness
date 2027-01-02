import { lstatSync, realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { BbsHomeV1, FactoryLiveV2, FactoryPmV1, FactoryRepositoryV1, FactoryWorkerV1 } from '../../core/board/bbs';
import { FACTORY_LIVE_PROTOCOL } from '../../core/board/bbs/factory';
import { MAX_REPOSITORIES } from '../../core/board/bbs/contract';
import { githubRemoteRepository } from '../../core/board/source';
import { canonicalize } from '../../core/evidence/canonical-json';
import { sha256Hex } from '../../core/evidence/sha256';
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
    const safeHost = label(host);
    if (observed && observed.matched && observed.live && exact!.labels[RH_LABEL.service] === undefined) {
      return { id: seat.assignment_id, seat: label(exact!.labels[RH_LABEL.seat]), agent: label(exact!.status?.app) ?? safeHost,
        issue, status: label(observed.statusState), state: 'observed', observed_at: source!.observed_at };
    }
    return { id: seat.assignment_id, seat: null, agent: safeHost, issue, status: null, state: unbound ? 'assigned' : 'unobserved', observed_at: null };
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
function optionalPathIdentity(path: string): string | null {
  try { return pathIdentity(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}
function rootIdentity(entry: RepoHarnessRegisteredRepo): string {
  if (!registeredRootReadable(entry) || realpathSync(entry.path) !== entry.path) throw new Error('checkout unverified');
  return JSON.stringify([pathIdentity(entry.path), pathIdentity(join(entry.path, '.git'))]);
}
interface PmCheckout {
  readonly entry: RepoHarnessRegisteredRepo;
  readonly rootIdentity: string;
  readonly common: string;
  readonly commonIdentity: string;
  readonly configIdentity: string | null;
  readonly commonIno: bigint;
  readonly commonBirthtimeNs: bigint;
  readonly origin: string | null;
}
interface FactoryPmCheckouts {
  readonly authorizationRevision: number;
  readonly configHome: string | null;
  readonly homeIdentity: string | null;
  readonly checkouts: ReadonlyMap<string, PmCheckout>;
}

/** Resolve local Git common directories and origin slugs without blocking the Supervisor or calling GitHub.
 * The mailbox verifies its grant again after this async phase, before any PM document is read. */
export async function readFactoryPmCheckouts(home: BbsHomeV1, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<FactoryPmCheckouts> {
  signal.throwIfAborted();
  const registry = readRepoHarnessRegistryStrictSnapshot({ env });
  const entries = new Map(registry.repos.map(entry => [entry.id, entry]));
  let configHome: string, homeIdentity: string;
  try {
    configHome = realpathSync(repoHarnessHome(env));
    homeIdentity = pathIdentity(configHome);
  } catch { return { authorizationRevision: registry.authorizationRevision, configHome: null, homeIdentity: null, checkouts: new Map() }; }
  const clean = repoCheckoutProbeEnv(env);
  const selected = [...new Set([...home.repositories.map(card => card.operator_repository_id), ...registry.repos.map(entry => entry.id)])].slice(0, MAX_REPOSITORIES);
  const rows = await Promise.all(selected.map(async id => {
    const entry = id === null ? undefined : entries.get(id);
    if (!entry) return null;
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
      const commonIdentity = pathIdentity(common);
      const configIdentity = optionalPathIdentity(join(common, 'config'));
      const commonStat = statSync(common, { bigint: true });
      let origin: string | null = null;
      try {
        origin = githubRemoteRepository(await withGitSlot(() => gitExecFile(['remote', 'get-url', 'origin'], {
          cwd: entry.path, env: clean, signal, timeout: 2_000,
        }), signal));
      } catch {
        signal.throwIfAborted();
      }
      if (rootIdentity(entry) !== identity || realpathSync(common) !== common
        || pathIdentity(common) !== commonIdentity || optionalPathIdentity(join(common, 'config')) !== configIdentity
        || hasCommonPointer(common)) return null;
      return [entry.id, {
        entry, rootIdentity: identity, common, commonIdentity, configIdentity,
        commonIno: commonStat.ino, commonBirthtimeNs: commonStat.birthtimeNs, origin,
      }] as const;
    } catch {
      signal.throwIfAborted();
      return null;
    }
  }));
  signal.throwIfAborted();
  return { authorizationRevision: registry.authorizationRevision, configHome, homeIdentity, checkouts: new Map(rows.flatMap(row => row === null ? [] : [row])) };
}

/** Resolve one registered repository's logical id and PM state, failing closed on any rebind or remote mismatch. */
function resolveRepositoryPm(
  store: MailboxStore,
  operator_repository_id: string,
  card: BbsHomeV1['repositories'][number] | undefined,
  current: RepoHarnessRegisteredRepo | undefined,
  proof: FactoryPmCheckouts,
  configHome: string | null,
  at: string,
): { readonly repository_id: string | null; readonly pm: FactoryPmV1 } {
  const fallback = { repository_id: card?.repository_id ?? null, pm: UNOBSERVED_PM };
  try {
    const observed = proof.checkouts.get(operator_repository_id);
    if (!observed || !configHome || !current || current.path !== observed.entry.path
      || current.registeredAt !== observed.entry.registeredAt || rootIdentity(current) !== observed.rootIdentity
      || realpathSync(observed.common) !== observed.common || pathIdentity(observed.common) !== observed.commonIdentity
      || optionalPathIdentity(join(observed.common, 'config')) !== observed.configIdentity
      || hasCommonPointer(observed.common)) return fallback;
    const repo_key = hostConfigRepositoryKey(observed.common);
    const doc = readPmDocument({ config_home: configHome, registration_id: current.id, checkout: current.path, repo_key, github: '' });
    if (doc.pm === null) return fallback;
    if (doc.pm.repository_database_id === null) {
      const localId = `local-${sha256Hex(canonicalize([current.id, current.registeredAt, repo_key, String(observed.commonIno), String(observed.commonBirthtimeNs)]))}`;
      if (card !== undefined || doc.pm.local_repository_id !== localId) return fallback;
      return {
        repository_id: localId,
        pm: { state: store.readFactoryPmState({ repository_id: localId, pm_id: doc.pm.pm_id, repo_key, config_revision: doc.config_revision }), observed_at: at },
      };
    }
    const dbId = String(doc.pm.repository_database_id);
    if ((card !== undefined && dbId !== card.repository_id) || observed.origin === null || doc.pm.repository.toLowerCase() !== observed.origin) {
      return fallback;
    }
    return {
      repository_id: dbId,
      pm: { state: store.readFactoryPmState({ repository_id: dbId, pm_id: doc.pm.pm_id, repo_key, config_revision: doc.config_revision }), observed_at: at },
    };
  } catch { return fallback; }
}

export function projectFactoryHome(store: MailboxStore, home: BbsHomeV1, source: FactoryTerminalObservation | null,
  env: NodeJS.ProcessEnv, proof: FactoryPmCheckouts, observed_at = new Date().toISOString()): FactoryLiveV2 {
  const registry = readRepoHarnessRegistryStrictSnapshot({ env });
  const revisionMatches = registry.authorizationRevision === proof.authorizationRevision;
  const entries = new Map(registry.repos.map(entry => [entry.id, entry]));
  const cards = new Map(home.repositories.map(card => [card.operator_repository_id, card]));
  const bbsOwners = new Map(home.repositories.map(card => [card.repository_id, card.operator_repository_id]));
  let configHome: string | null = null;
  try {
    if (revisionMatches && proof.configHome !== null && realpathSync(repoHarnessHome(env)) === proof.configHome
      && pathIdentity(proof.configHome) === proof.homeIdentity) configHome = proof.configHome;
  } catch { /* No PM observation can cross an account home change. */ }
  const operatorIds = [...new Set([...home.repositories.map(card => card.operator_repository_id), ...registry.repos.map(entry => entry.id)])].slice(0, MAX_REPOSITORIES);
  const candidates = operatorIds.map(operator_repository_id => {
    const card = cards.get(operator_repository_id);
    const resolved = resolveRepositoryPm(store, operator_repository_id, card, entries.get(operator_repository_id), proof, configHome, observed_at);
    return { operator_repository_id, card, resolved };
  });
  const unownedCounts = new Map<string, number>();
  for (const { card, resolved } of candidates) {
    if (card === undefined && resolved.repository_id !== null) {
      unownedCounts.set(resolved.repository_id, (unownedCounts.get(resolved.repository_id) ?? 0) + 1);
    }
  }
  const repositories: FactoryRepositoryV1[] = candidates.map(({ operator_repository_id, card, resolved }) => {
    const colliding = card === undefined && resolved.repository_id !== null
      && (bbsOwners.has(resolved.repository_id) || (unownedCounts.get(resolved.repository_id) ?? 0) > 1);
    const repository_id = colliding ? null : resolved.repository_id;
    const pm = colliding ? UNOBSERVED_PM : resolved.pm;
    if (repository_id === null) {
      return { repository_id: null, operator_repository_id, pm: UNOBSERVED_PM, workers: [], workers_observed_at: null };
    }
    const bindings = store.listFactoryWorkerBindings(repository_id);
    return {
      repository_id, operator_repository_id, pm,
      workers: projectFactoryWorkers(bindings, source),
      workers_observed_at: source?.observed_at ?? null,
    };
  });
  return { protocol: FACTORY_LIVE_PROTOCOL, observed_at, repositories };
}
