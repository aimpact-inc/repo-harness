import { readGlobalArchitectureConfiguration } from '../../effects/architecture/projection-config';
import { inspectArchitectureProjectionReadiness, readArchitectureDocsAnchors } from '../../effects/architecture/archctx-provider';
import { architectureModelReady } from '../../effects/architecture/architecture-read';
import { gitExecFileSync } from '../../effects/git/runner';

/** `rh arch projection` loads this module only after the architecture selection check. */
export function policy(): void {
  try {
    const { path, initialized, policy } = readGlobalArchitectureConfiguration();
    write({ ...policy, configuration: { scope: 'global', path, initialized } });
  } catch (error) { fail(error); }
}

export function status(): void {
  try {
    const root = repositoryRoot();
    const { path, initialized } = readGlobalArchitectureConfiguration();
    write({ ...inspectArchitectureProjectionReadiness(root, architectureModelReady), configuration: { scope: 'global', path, initialized } });
  }
  catch (error) { fail(error); }
}

export function anchors(): void {
  try { write(readArchitectureDocsAnchors(repositoryRoot())); }
  catch (error) { fail(error); }
}

function fail(error: unknown): void {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}

function repositoryRoot(): string { return git(process.cwd(), ['rev-parse', '--show-toplevel']); }
function git(cwd: string, args: string[]): string { return gitExecFileSync(['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); }
function write(value: unknown): void { process.stdout.write(`${JSON.stringify(value, null, 2)}\n`); }
