import { ARCHITECTURE_CONTRACT_VERSION, type ArchitecturePorts } from '../../core/architecture/contracts';
import { ARCHCTX_REQUIRED_VERSION } from '../../core/architecture/projection';
import {
  archcontextResolveFailure,
  formatArchcontextCapabilityError,
  readArchcontextCapabilityAuthority,
  readArchcontextCapabilityContext,
  readArchcontextPathOwners,
  resolveArchcontextCapabilityPaths,
} from './archcontext-owners';
import { resolvePackageLocalArchctx } from './archctx-provider';

/**
 * The archctx providers that every process entry registers. The two
 * composition roots add the hook notice and the architecture setup providers.
 */
export const ARCHITECTURE_PROVIDERS: Pick<ArchitecturePorts, 'ownership' | 'display' | 'runtime'> = {
  ownership: {
    contractVersion: ARCHITECTURE_CONTRACT_VERSION,
    readAuthority: readArchcontextCapabilityAuthority,
    readCapabilityContext: readArchcontextCapabilityContext,
    resolvePaths: resolveArchcontextCapabilityPaths,
    resolveFailure: archcontextResolveFailure,
    formatError: formatArchcontextCapabilityError,
  },
  display: {
    contractVersion: ARCHITECTURE_CONTRACT_VERSION,
    pathOwners: readArchcontextPathOwners,
  },
  runtime: {
    contractVersion: ARCHITECTURE_CONTRACT_VERSION,
    requiredArchctxVersion: ARCHCTX_REQUIRED_VERSION,
    resolvePackageLocalArchctx: (consumerRoot) => resolvePackageLocalArchctx(consumerRoot),
  },
};
