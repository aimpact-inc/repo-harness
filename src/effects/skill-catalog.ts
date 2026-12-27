import { readFileSync } from 'fs';
import { join } from 'path';
import { parseSkillSurfaceCatalog, type SkillSurfaceCatalog } from '../core/skill-surface/catalog';

/**
 * The catalog of the package at `packageRoot`, which can differ from the running package.
 * core/skill-surface/bundled-catalog.ts gives the running package's own catalog.
 */
export function readSkillSurfaceCatalog(packageRoot: string): SkillSurfaceCatalog {
  const manifestPath = join(packageRoot, 'assets', 'skill-commands', 'manifest.json');
  let source: string | null = null;
  try {
    source = readFileSync(manifestPath, 'utf8');
  } catch (error) {
    // Only an absent manifest is MANIFEST_MISSING. Another read failure keeps its own error.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const resolution = parseSkillSurfaceCatalog(source, { declared: true });
  if (resolution.status !== 'valid') {
    const detail = resolution.diagnostics.map((d) => `${d.code} ${d.path}: ${d.message}`).join('; ');
    throw new Error(`invalid skill-surface catalog at ${manifestPath}: ${detail}`);
  }
  return resolution.catalog;
}
