// One setup snapshot from the `rh setup check` builder. This module
// runs in the collector's child process (setup-check-child.ts), never in the
// `operator serve` event loop: the builder is synchronous and spawns its own
// probes. It reads only the builder result, the skill catalog that the skill
// projection check reads, the route registry, the packaged agent fleet, and
// the entry names of each host skill root and bounded global native tool metadata. It never runs the fleet install
// script, never reads credential files and never changes a host skill root.

import { lstatSync, readdirSync, readFileSync, readlinkSync, type BigIntStats } from 'node:fs';
import os from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { skillProjectionSourceRoot, type DoctorPorts } from './doctor';
import { buildSetupCheck, type SetupCheckBuild } from './setup-check';
import { HOOK_EVENT_TELEMETRY_PATH, HOOK_EVENT_TELEMETRY_PROTOCOL } from '../hook/event-telemetry';
import { ROUTES } from '../hook/route-registry';
import { resolveRepoRoot } from '../hook/runtime';
import { projectSetupSnapshot, type SetupRawCatalogPackage, type SetupRawFleetRole, type SetupRawSkillRoot } from '../../core/setup/projection';
import { SETUP_HOSTS, type SetupHookUsage, type SetupOtherSkill, type SetupSnapshotV3 } from '../../core/setup/types';
import { antigravitySkillRoot, hostSkillRoot, stagedSkillRoot } from '../../effects/host-skill-roots';
import { checkAntigravityPath } from '../../effects/host-config/gate';
import { readSkillSurfaceCatalog } from '../../effects/skill-catalog';
import { readSetupNativeTools } from '../../effects/setup/native-tools';
import { readHookUsage } from '../../effects/setup/hook-usage';
import { parseFrontmatter } from '../../effects/terminal/task-role-profiles';

/** The packaged fleet source, the same package-relative path the tooling check reads. */
export const SETUP_FLEET_SOURCE_DIR = fileURLToPath(new URL('../../../agents/fleet/', import.meta.url));

export function readFleetRoles(directory: string = SETUP_FLEET_SOURCE_DIR): SetupRawFleetRole[] {
  return readdirSync(directory)
    .filter(file => file.endsWith('.md'))
    .sort()
    .flatMap((file) => {
      const role = parseFrontmatter(readFileSync(join(directory, file), 'utf8'));
      return role === null ? [] : [{ name: role.name, description: role.description, model: role.model, effort: role.effort }];
    });
}

/** Catalog packages from the package root the skill projection check reads. Null when the catalog is unreadable. */
function skillCatalog(env: NodeJS.ProcessEnv): Map<string, SetupRawCatalogPackage> | null {
  try {
    const { packages } = readSkillSurfaceCatalog(skillProjectionSourceRoot(env));
    return new Map(packages.map(pkg => [pkg.name, { summary: pkg.summary, hosts: pkg.hosts }]));
  } catch {
    return null;
  }
}

/** The HOME that the skill projection check reads. */
function skillHome(env: NodeJS.ProcessEnv): string {
  return env.HOME ?? env.USERPROFILE ?? os.homedir();
}

/** Only lstat identities and exact link text are used for source evidence. */
type SkillStat = (path: string) => BigIntStats;
const skillStat: SkillStat = path => lstatSync(path, { bigint: true });
type DirectoryIdentity = { readonly path: string; readonly stat: BigIntStats };
function sameIdentity(a: BigIntStats, b: BigIntStats): boolean {
  return a.ino !== 0n && a.dev === b.dev && a.ino === b.ino;
}
function directoryChain(home: string, root: string, stat: SkillStat): DirectoryIdentity[] | null {
  if (!isAbsolute(home) || !isAbsolute(root)) return null;
  const tail = relative(home, root);
  if (!tail || isAbsolute(tail) || tail.split(sep).includes('..')) return null;
  try {
    let path = home;
    const chain: DirectoryIdentity[] = [];
    for (const part of ['', ...tail.split(sep)]) {
      path = part ? join(path, part) : path;
      const current = stat(path);
      if (!current.isDirectory() || current.ino === 0n) return null;
      chain.push({ path, stat: current });
    }
    return chain;
  } catch { return null; }
}
function sameDirectoryChain(chain: readonly DirectoryIdentity[] | null, stat: SkillStat): boolean {
  if (!chain) return false;
  try {
    return chain.every(item => {
      const current = stat(item.path);
      return current.isDirectory() && sameIdentity(item.stat, current);
    });
  } catch { return false; }
}

type SkillCandidate = { entry: SetupOtherSkill; verify: () => boolean };
/** Standard global root observation. A directory or link alone never proves runtime availability. */
export function readHostSkillRoots(env: NodeJS.ProcessEnv, antigravityOptedIn: boolean, stat: SkillStat = skillStat): SetupRawSkillRoot[] {
  const home = skillHome(env);
  const staged = stagedSkillRoot(home);
  const stageChain = directoryChain(home, staged, stat);
  let stageStable = stageChain !== null;
  const stageEntries = new Map<string, BigIntStats | null>();
  function stageIdentity(name: string): BigIntStats | null {
    if (!stageStable || !sameDirectoryChain(stageChain, stat)) {
      stageStable = false;
      return null;
    }
    try {
      const current = stat(join(staged, name));
      if (!sameDirectoryChain(stageChain, stat)) { stageStable = false; return null; }
      const prior = stageEntries.get(name);
      if (!current.isDirectory() || current.ino === 0n || (prior !== undefined && (!prior || !sameIdentity(prior, current)))) {
        stageEntries.set(name, null);
        return null;
      }
      if (prior === undefined) stageEntries.set(name, current);
      return prior ?? current;
    } catch {
      stageEntries.set(name, null);
      return null;
    }
  }

  const roots = SETUP_HOSTS.map((host): { host: typeof host; candidates: SkillCandidate[] | null; verifyRoot?: () => boolean } => {
    try {
      // This reader observes only standard global roots, not an overridden runtime profile.
      if ((host === 'claude' && env.CLAUDE_CONFIG_DIR !== undefined)
        || (host === 'codex' && env.CODEX_HOME !== undefined)
        || (host === 'pi' && env.PI_CODING_AGENT_DIR !== undefined)) return { host, candidates: null };
      const root = host === 'antigravity' ? antigravitySkillRoot(home) : hostSkillRoot(home, host, env);
      if (host === 'antigravity') {
        if (!antigravityOptedIn) return { host, candidates: null };
        checkAntigravityPath(root, 'directory');
      }
      const rootChain = directoryChain(home, root, stat);
      if (!rootChain) return { host, candidates: null };
      let rootStable = true;
      const verifyRoot = () => {
        if (!sameDirectoryChain(rootChain, stat)) rootStable = false;
        return rootStable;
      };
      if (!verifyRoot()) return { host, candidates: null };
      const entries = readdirSync(root, { withFileTypes: true });
      if (!verifyRoot()) return { host, candidates: null };
      const candidates = entries.filter(entry => entry.isDirectory() || entry.isSymbolicLink()).map((entry): SkillCandidate => {
        const name = entry.name;
        const unknown = { entry: { name, source: 'unknown' as const }, verify: () => false };
        // Only safe names under the proven root can supply source evidence.
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(name) || !verifyRoot()) return unknown;
        const path = join(root, name);
        try {
          const initial = stat(path);
          if (initial.ino === 0n) return unknown;
          if (entry.isDirectory() && initial.isDirectory()) {
            return { entry: { name, source: 'host_directory' }, verify: () => {
              if (!verifyRoot()) return false;
              const current = stat(path);
              return current.isDirectory() && sameIdentity(initial, current);
            } };
          }
          if (!entry.isSymbolicLink() || !initial.isSymbolicLink() || !verifyRoot()) return unknown;
          const target = join(staged, name);
          const link = readlinkSync(path);
          // Accept only the same-name fixed staging path, absolute or its exact relative spelling;
          // no realpath, arbitrary target stat, or intermediate traversal through link text.
          if ((link !== target && link !== relative(root, target)) || !verifyRoot()) return unknown;
          if (!stageIdentity(name)) return unknown;
          return { entry: { name, source: 'shared_staged' }, verify: () => {
            if (!verifyRoot() || !stageIdentity(name)) return false;
            const current = stat(path);
            return current.isSymbolicLink() && sameIdentity(initial, current) && verifyRoot() && readlinkSync(path) === link && verifyRoot();
          } };
        } catch { return unknown; }
      });
      return { host, candidates, verifyRoot };
    } catch {
      // An unreadable or unsupported root does not invalidate the other host observations.
      return { host, candidates: null };
    }
  });
  // Revalidate all host observations, then the shared stage as one pass; a changed
  // root or same-name staging inode invalidates every affected shared candidate.
  const observed = roots.map(({ host, candidates, verifyRoot }) => {
    const entries = candidates?.map(({ entry, verify }) => {
      try { return verify() ? entry : { name: entry.name, source: 'unknown' as const }; }
      catch { return { name: entry.name, source: 'unknown' as const }; }
    }) ?? null;
    return { host, entries: verifyRoot && !verifyRoot() ? null : entries };
  });
  if (stageStable && sameDirectoryChain(stageChain, stat)) {
    for (const name of stageEntries.keys()) stageIdentity(name);
    stageStable = stageStable && sameDirectoryChain(stageChain, stat);
  } else stageStable = false;
  return observed.map(({host, entries}) => ({
    host,
    entries: entries?.map(entry => entry.source === 'shared_staged' && (!stageStable || !stageEntries.get(entry.name))
      ? { name: entry.name, source: 'unknown' } : entry) ?? null,
  }));
}

export function projectSetupBuild(build: SetupCheckBuild, options: {
  readonly env: NodeJS.ProcessEnv;
  readonly collected_at: string;
  readonly fleet_dir?: string;
  readonly hook_usage?: SetupHookUsage | null;
}): SetupSnapshotV3 {
  const doctorCheck = (id: string) => build.doctor.checks.find(check => check.id === id);
  const codexVersion = doctorCheck('codex-cli-version')?.version;
  const piVersion = doctorCheck('pi-cli-version')?.version;
  const agyVersion = doctorCheck('agy-cli-version')?.version;
  const antigravityOptedIn = build.report.checks.some(check => check.id === 'status.adapter.antigravity' && (check.status === 'ok' || check.status === 'warn'));
  const tools = build.tooling?.tools as Record<string, { hosts?: unknown }> | undefined;
  const cargo = build.tooling?.tools?.huacnlee_cargo;
  return projectSetupSnapshot({
    huacnlee_cargo: cargo?.status === 'present' && cargo.version
      ? { status: 'present', version: cargo.version, upgrade: cargo.update_status === 'update-available' }
      : cargo?.status === 'other' || cargo?.status === 'missing' || cargo?.status === 'unavailable'
        ? { status: cargo.status } : null,
    collected_at: options.collected_at,
    setup_status: build.report.status,
    summary: build.report.summary,
    checks: build.report.checks,
    check_commands: new Map([...build.check_actions].map(([checkId, action]) => [checkId, action.command])),
    adapters: build.status.targets,
    cli_versions: {
      ...(codexVersion === undefined ? {} : { codex: codexVersion }),
      ...(piVersion === undefined ? {} : { pi: piVersion }),
      ...(agyVersion === undefined ? {} : { antigravity: agyVersion }),
    },
    skill_rows: [...(doctorCheck('skill-projection')?.skills ?? []), ...(doctorCheck('antigravity-skills')?.skills ?? [])],
    skill_catalog: skillCatalog(options.env),
    skill_roots: readHostSkillRoots(options.env, antigravityOptedIn),
    native_tools: readSetupNativeTools(options.env),
    install_selection: build.status.installState.recorded === true ? build.status.installState.selection : null,
    routes: ROUTES,
    fleet_roles: readFleetRoles(options.fleet_dir),
    fleet_hosts: tools?.agent_fleet?.hosts ?? null,
    hook_usage: options.hook_usage ?? null,
  });
}

/** Hook usage of the repository that contains `cwd`; null outside a repository or when a log is unreadable. */
function hookUsageAt(cwd: string, nowMs: number): SetupHookUsage | null {
  const repoRoot = resolveRepoRoot(cwd);
  if (repoRoot === null) return null;
  try {
    return readHookUsage(repoRoot, { path: HOOK_EVENT_TELEMETRY_PATH, protocol: HOOK_EVENT_TELEMETRY_PROTOCOL }, ROUTES, nowMs);
  } catch {
    return null;
  }
}

/** Run the setup check builder exactly as `rh setup check --target both` does (no --check-updates). */
export function collectSetupSnapshotNow(ports: DoctorPorts, options: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv; readonly now?: () => number } = {}): SetupSnapshotV3 {
  const env = options.env ?? process.env;
  const build = buildSetupCheck(ports, { cwd: options.cwd, target: 'both', checkUpdates: false });
  const now = (options.now ?? Date.now)();
  return projectSetupBuild(build, { env, collected_at: new Date(now).toISOString(), hook_usage: hookUsageAt(options.cwd ?? process.cwd(), now) });
}
