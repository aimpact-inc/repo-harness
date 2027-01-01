import { ARCHCONTEXT_NODE_RANGE, productVersionManifest } from 'archctx-contracts';
import { ARCHITECTURE_CONTRACT_VERSION, type ArchitectureSetupPort, type ManagedArchctxReadback } from '../../core/architecture/contracts';
import { archctxCapabilities, inspectArchitectureProjectionReadiness } from '../../effects/architecture/archctx-provider';
import { architectureModelReady } from '../../effects/architecture/architecture-read';
import { ARCHITECTURE_PROVIDERS } from '../../effects/architecture/providers';
import { readGlobalArchitectureConfiguration } from '../../effects/architecture/projection-config';
import { ARCHCTX_PACKAGES } from '../installer/install-profile';
import { ensureGlobalArchitectureProjection } from './architecture-configuration';
import { findInstalledPackageRoot, readPackageManifest, recordValue } from './global-runtime';

function readManagedPackages(globalPackageRoot: string, cwd: string, env: NodeJS.ProcessEnv): ManagedArchctxReadback {
  const dependencies = recordValue(readPackageManifest(globalPackageRoot).dependencies);
  const versions: string[] = [];
  for (const packageName of ARCHCTX_PACKAGES) {
    const expected = dependencies[packageName];
    if (typeof expected !== 'string') {
      return { status: 'package-mismatch', detail: `installed repo-harness does not declare mandatory dependency ${packageName}` };
    }
    const packageRoot = findInstalledPackageRoot(globalPackageRoot, packageName);
    if (packageRoot === null) {
      return { status: 'package-mismatch', detail: `mandatory dependency is missing: ${packageName}@${expected}` };
    }
    const actual = readPackageManifest(packageRoot).version;
    if (actual !== expected) {
      return { status: 'package-mismatch', detail: `mandatory dependency mismatch: expected ${packageName}@${expected}, got ${String(actual)}` };
    }
    versions.push(`${packageName}@${actual}`);
  }

  const archctxRoot = findInstalledPackageRoot(globalPackageRoot, 'archctx')!;
  const archctx = readPackageManifest(archctxRoot);
  const nodeRange = recordValue(archctx.engines).node;
  if (nodeRange !== ARCHCONTEXT_NODE_RANGE) {
    return { status: 'package-mismatch', detail: `archctx Node runtime contract mismatch: expected ${ARCHCONTEXT_NODE_RANGE}, got ${String(nodeRange)}` };
  }
  const codeFacts = productVersionManifest().runtime.codeFacts;
  if (codeFacts.provider !== 'builtin' || !Number.isInteger(codeFacts.extractionVersion) || codeFacts.extractionVersion < 1) {
    return { status: 'package-mismatch', detail: `archctx code-facts runtime contract mismatch: expected builtin extraction >= 1, got ${codeFacts.provider}@${String(codeFacts.extractionVersion)}` };
  }
  const grammarPackage = codeFacts.grammars.packageName;
  const expectedGrammar = codeFacts.grammars.version;
  const declaredGrammar = recordValue(archctx.dependencies)[grammarPackage];
  if (declaredGrammar !== expectedGrammar) {
    return { status: 'package-mismatch', detail: `archctx grammar dependency mismatch: expected ${grammarPackage}@${expectedGrammar}, got ${String(declaredGrammar)}` };
  }
  const grammarRoot = findInstalledPackageRoot(archctxRoot, grammarPackage);
  const actualGrammar = grammarRoot === null ? null : readPackageManifest(grammarRoot).version;
  if (actualGrammar !== expectedGrammar) {
    return { status: 'package-mismatch', detail: `archctx grammar package mismatch: expected ${grammarPackage}@${expectedGrammar}, got ${String(actualGrammar)}` };
  }

  try {
    archctxCapabilities(cwd, {
      consumerRoot: globalPackageRoot,
      env,
      policy: { provider: 'archctx', applyMode: 'manual', requiredVersion: String(dependencies.archctx), timeoutMs: 10_000 },
    }, archctxRoot);
  } catch (error) {
    return { status: 'runtime-mismatch', detail: error instanceof Error ? error.message : String(error) };
  }
  versions.push(`${grammarPackage}@${actualGrammar}`, `node=${ARCHCONTEXT_NODE_RANGE}`);
  return { status: 'ready', versions };
}

/** The setup provider that only the CLI root registers, and only when the architecture plugin is selected. */
export const ARCHITECTURE_SETUP_PROVIDER: ArchitectureSetupPort = {
  contractVersion: ARCHITECTURE_CONTRACT_VERSION,
  readManagedPackages,
  ensureGlobalConfiguration: ensureGlobalArchitectureProjection,
  readiness: (repoRoot, env) => inspectArchitectureProjectionReadiness(repoRoot, architectureModelReady, { env }),
  configuration: (env) => {
    const { path, initialized } = readGlobalArchitectureConfiguration(env);
    return { scope: 'global', path, initialized };
  },
};

/** The CLI and its setup child use the same selected architecture ports. */
export const CLI_ARCHITECTURE_PROVIDERS = { ...ARCHITECTURE_PROVIDERS, setup: ARCHITECTURE_SETUP_PROVIDER };
