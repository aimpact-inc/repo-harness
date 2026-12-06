import skillSurfaceManifest from '../../../assets/skill-commands/manifest.json';
import { validateSkillSurfaceCatalogValue, type SkillSurfaceCatalog } from './catalog';

/** The running package's catalog governs ownership of installed paths. */
export function loadSkillSurfaceCatalog(): SkillSurfaceCatalog {
  const resolution = validateSkillSurfaceCatalogValue(skillSurfaceManifest, { declared: true });
  if (resolution.status !== 'valid') {
    const detail = resolution.diagnostics.map((d) => `${d.code} ${d.path}: ${d.message}`).join('; ');
    throw new Error(`invalid skill-surface catalog assets/skill-commands/manifest.json: ${detail}`);
  }
  return resolution.catalog;
}
