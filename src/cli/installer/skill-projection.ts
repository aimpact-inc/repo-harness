import { existsSync, lstatSync, realpathSync } from 'fs';
import { join, resolve } from 'path';
import { facadesForSelection, hostSkillPlacements, type SkillSurfaceCatalog } from '../../core/skill-surface/catalog';
import { type InstallProfile, type PluginId, type SurfaceOwner } from '../../core/skill-surface/plugin-manifest';
import { bunGlobalPackageRoot, hostSkillRoot, SKILL_HOSTS, type SkillHost } from '../../effects/host-skill-roots';

export { bunGlobalPackageRoot };

export function isBunGlobalPackageSource(sourceRoot: string, env?: NodeJS.ProcessEnv): boolean {
  const globalPackageRoot = bunGlobalPackageRoot(env);
  if (globalPackageRoot === null) return false;
  if (resolve(sourceRoot) === globalPackageRoot) return true;
  try {
    return realpathSync(join(sourceRoot, "package.json")) === realpathSync(join(globalPackageRoot, "package.json"));
  } catch (_error) {
    return false;
  }
}

/** Accept relative and absolute links only when they reach the declared skill. */
export function skillLinkMatches(destination: string, source: string): boolean {
  try {
    return lstatSync(destination).isSymbolicLink()
      && existsSync(join(source, 'SKILL.md'))
      && realpathSync(destination) === realpathSync(source);
  } catch {
    return false;
  }
}

/** The router first, then the selected catalog packages of one host in catalog order. */
export function skillRows(
  catalog: SkillSurfaceCatalog,
  host: SkillHost | 'antigravity',
  names: ReadonlySet<string>,
  sourceRoot: string,
  root: string,
): readonly { readonly name: string; readonly owner: SurfaceOwner; readonly source: string; readonly destination: string }[] {
  return [
    { name: catalog.router, owner: 'core', source: sourceRoot, destination: join(root, catalog.router) },
    ...catalog.packages.flatMap(({ name, owner, source, hosts }) => source !== null && hosts.includes(host) && names.has(name)
      ? [{ name, owner, source: join(sourceRoot, source), destination: join(root, name) }]
      : []),
  ];
}

export interface SkillProjection {
  readonly host: SkillHost;
  readonly name: string;
  readonly source: string;
  readonly destination: string;
  readonly staged: boolean;
}

/**
 * The catalog owns selection. Install ownership and doctor share these paths.
 * Mermaid retains transaction ownership and stays outside this diagnostic.
 * The Pi skill root belongs to the `pi` plugin, so it is projected only with it.
 */
export function expectedSkillProjections(
  catalog: SkillSurfaceCatalog,
  sourceRoot: string,
  home: string,
  plugins: readonly PluginId[],
  env: NodeJS.ProcessEnv = process.env,
  profile: InstallProfile = 'local',
): readonly SkillProjection[] {
  const facades = new Set(facadesForSelection(catalog, plugins, profile));
  const placements = hostSkillPlacements(catalog, plugins, profile);
  return SKILL_HOSTS.filter(host => host !== 'pi' || plugins.includes('pi')).flatMap(host => {
    const names = new Set([...facades, ...placements[host]]);
    return skillRows(catalog, host, names, sourceRoot, hostSkillRoot(home, host, env))
      .map(({ name, source, destination }) => ({ host, name, source, staged: false, destination }));
  });
}
