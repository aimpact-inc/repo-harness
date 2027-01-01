import {
  DEFAULT_GLOBAL_ARCHITECTURE,
  validateGlobalArchitectureConfiguration,
} from '../../effects/architecture/projection-config';
import { globalConfigurationPath } from '../../effects/configuration/global-configuration';
import type { ArchitectureSetupStep, GlobalConfigurationWrite } from '../../core/architecture/contracts';

/** `write` runs each change under the runtime transaction of the caller. */
export function ensureGlobalArchitectureProjection(env: NodeJS.ProcessEnv, write: GlobalConfigurationWrite): ArchitectureSetupStep {
  try {
    const path = globalConfigurationPath(env);
    const detail = write((config) => {
      const settings = config.architecture;
      if (settings === undefined) return { config: { ...config, architecture: DEFAULT_GLOBAL_ARCHITECTURE }, value: `configured ${path}: archctx` };
      if (settings !== null && typeof settings === 'object' && !Array.isArray(settings) && Object.hasOwn(settings, 'projection_apply')) {
        const { projection_apply: retired, ...architecture } = settings as Record<string, unknown>;
        if (retired !== 'manual' && retired !== 'disabled') throw new Error(`Invalid retired global projection_apply: ${path}`);
        const next = { ...config, architecture };
        validateGlobalArchitectureConfiguration(next, path);
        return { config: next, value: `removed retired projection_apply from ${path}` };
      }
      validateGlobalArchitectureConfiguration(config, path);
      return { value: `using ${path}` };
    });
    return { step: 'global architecture projection', status: 'ok', detail };
  } catch (error) {
    return { step: 'global architecture projection', status: 'failed', detail: error instanceof Error ? error.message : String(error) };
  }
}
