import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isRecord } from '../../core/evidence/is-record';
import { beforeUpgradeFloor } from '../../core/host-config/upgrade-floor';
import { HOST_CONFIG_LEDGER_PROTOCOL } from '../../core/host-config/types';
import { INSTALL_STATE_PROTOCOL, readRecordedInstallState } from '../../effects/host-config/install-state';
import { repositoryLedgers } from '../../effects/host-config/store';
import { requireHome } from '../../effects/repo-harness-home';
import { syncDirectoryDurably } from '../../effects/atomic-append';
import { globalRuntimeScope, withRuntimeTransactionLock } from '../../effects/locking/runtime-transaction-lock';

const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });

function assertRealPath(root: string, path: string): void {
  const rel = relative(root, path);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error('Installation metadata is outside its account root.');
  let current = path;
  while (current !== root) {
    if (stat(current)?.isSymbolicLink()) throw new Error(`Preserved linked installation metadata: ${current}. Use agent-assisted repair before retrying.`);
    current = dirname(current);
  }
}

function json(path: string): unknown {
  if (!stat(path)) return undefined;
  if (!stat(path)?.isFile()) throw new Error(`Preserved non-file installation metadata: ${path}`);
  return JSON.parse(readFileSync(path, 'utf8'));
}

function oldProtocol(raw: unknown, current: number): boolean {
  return isRecord(raw) && typeof raw.protocol === 'number' && Number.isInteger(raw.protocol) && raw.protocol >= 1 && raw.protocol < current;
}

function oldInstall(raw: unknown): boolean {
  return oldProtocol(raw, INSTALL_STATE_PROTOCOL) ||
    (isRecord(raw) && raw.protocol === INSTALL_STATE_PROTOCOL && isRecord(raw.core) && typeof raw.core.version === 'string' &&
      /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/u.test(raw.core.version) && beforeUpgradeFloor(raw.core.version));
}

/** Only fixed RH-private ownership metadata is retired. No historical fragment
 * replay, no whole user settings or project tree deletion. Old vaults remain
 * accessible in the private backup; external unknown effects are untouched. */
export function planCleanReinstall(env: NodeJS.ProcessEnv): readonly string[] {
  const home = realpathSync(requireHome(env));
  const root = join(home, '.repo-harness');
  assertRealPath(home, root);
  const state = join(root, 'install-state.json');
  assertRealPath(root, state);
  const old = oldInstall(json(state));
  if (stat(state) && !old) {
    readRecordedInstallState(env); // A damaged or unknown state is not proof of retirement.
    return [];
  }
  const paths: string[] = [];
  const add = (path: string) => {
    assertRealPath(root, path);
    if (stat(path)) paths.push(path);
  };
  const own = join(root, 'config', 'ledger.json');
  for (const ledger of [{ ledger: own, vault: join(root, 'config', 'vault') }, ...repositoryLedgers(env)]) {
    assertRealPath(root, ledger.ledger);
    if (oldProtocol(json(ledger.ledger), HOST_CONFIG_LEDGER_PROTOCOL) || (old && stat(ledger.ledger))) {
      add(ledger.vault);
      add(ledger.ledger);
    }
  }
  for (const name of ['agent-fleet-user-managed.json', 'configuration-restore.json']) {
    const path = join(root, name);
    assertRealPath(root, path);
    const raw = json(path);
    if (isRecord(raw) && raw.protocol === 1) add(path);
  }
  if (old) add(state); // state last: a stopped retirement remains discoverable.
  return paths;
}

/** The archive is a completed independent retirement before the ordinary
 * install transaction. A failed new setup never destroys the old bytes; retry
 * installs fresh and does not replay obsolete ownership. */
export function cleanReinstall(env: NodeJS.ProcessEnv): { readonly archived: string | null; readonly paths: readonly string[] } {
  const home = realpathSync(requireHome(env));
  const root = join(home, '.repo-harness');
  // Reject links before the runtime lock creates a directory.
  if (planCleanReinstall(env).length === 0) return { archived: null, paths: [] };
  return withRuntimeTransactionLock(globalRuntimeScope(env), lock => {
    const paths = planCleanReinstall(env);
    if (!paths.length) return { archived: null, paths: [] };
    const backups = join(root, 'retired-installations');
    assertRealPath(root, backups);
    mkdirSync(backups, { recursive: true, mode: 0o700 });
    const archive = join(backups, randomUUID());
    mkdirSync(archive, { mode: 0o700 });
    for (const path of paths) {
      lock.assertOwned();
      assertRealPath(root, path);
      const target = join(archive, relative(root, path));
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      renameSync(path, target);
      syncDirectoryDurably(dirname(path));
      syncDirectoryDurably(dirname(target));
    }
    console.error(`[setup] Saved obsolete RH installation metadata at ${archive}. Project files and user settings were kept. Installing the current version.`);
    return { archived: archive, paths };
  });
}
