import { PACKAGE_ROOT } from "../../installer/package-root";
import { bunGlobalPackageRoot } from "../../installer/skill-projection";
import { realPathOrResolved } from '../../../effects/path-identity';
import { join } from "path";
import { CLI_NAME } from "../../../core/skill-surface/cli-name";
import { DEFAULT_PROCESS_MAX_BUFFER_BYTES, redactProcessOutput, runProcess as runBoundedProcess } from "../../../effects/process-runner";
import { leftoverCheckWarning } from "../upgrade";
import { bindBunRuntimeEnv, resolveBunExecutable } from './bun-runtime';
import { commandEnv } from './shared';

/**
 * Run the installed package's read-only `upgrade` check. Bun replaces the
 * package files in place, but the updater keeps its predecessor modules. Old
 * modules cannot be trusted to parse new assets or output shapes, so the
 * package that now owns the runtime runs the check. Output stays raw: a JSON
 * payload is parsed before any redaction or cap, because a path such as
 * token=x would otherwise lose its closing quote.
 */
function runInstalledUpgrade(args: readonly string[], cwd: string, installedCli: boolean, timeoutMs?: number):
  { readonly stdout: string; readonly stderr: string } | { readonly failure: string } {
  const bunExecutable = resolveBunExecutable();
  const env = bindBunRuntimeEnv(commandEnv(PACKAGE_ROOT), bunExecutable);
  const packageRoot = installedCli ? bunGlobalPackageRoot(env) : PACKAGE_ROOT;
  if (packageRoot === null) return { failure: 'unable to resolve the installed package root' };
  const check = runBoundedProcess(bunExecutable, [join(realPathOrResolved(packageRoot), 'src', 'cli', 'index.ts'), 'upgrade', ...args], {
    cwd,
    env,
    redactions: [],
    maxOutputBytes: DEFAULT_PROCESS_MAX_BUFFER_BYTES,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
  return { stdout: check.stdout, stderr: (check.stderr || check.error || '').trim() };
}

/**
 * The installed package writes its own leftover summary line, and the updater
 * forwards it unparsed. The check exits 1 when work is pending, so only a
 * missing line is a failed check.
 */
export function updateLeftoverSummary(cwd: string, installedCli: boolean): string {
  const run = runInstalledUpgrade(['--summary-line'], cwd, installedCli);
  if ('failure' in run) return leftoverCheckWarning(run.failure);
  const line = run.stdout.trim();
  if (line === '') return leftoverCheckWarning(redactProcessOutput(run.stderr) || 'upgrade --summary-line printed no summary line');
  return line;
}

/** `update` must not wait the default two minutes on a hung git probe. */
const REGISTERED_PREVIEW_TIMEOUT_MS = 30_000;

/**
 * One read-only line: how many registered repos have pending project upgrade
 * work. It runs the `upgrade --registered` preview only and never fails update.
 * When the count cannot be computed, the line says so instead of a number.
 */
export function updateRegisteredUpgradeSummary(cwd: string, installedCli: boolean): string {
  const hint = 'Preview: rh upgrade --registered';
  const unavailable = (reason: string) => `Registered repo upgrade check could not be computed: ${reason}. ${hint}`;
  const run = runInstalledUpgrade(['--registered', '--json'], cwd, installedCli, REGISTERED_PREVIEW_TIMEOUT_MS);
  if ('failure' in run) return unavailable(run.failure);
  let payload: unknown;
  try {
    payload = JSON.parse(run.stdout);
  } catch {
    payload = null;
  }
  const record = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    ? payload as { repos?: unknown; error?: unknown; revision?: unknown } : null;
  const reportedError = typeof record?.error === 'string' ? record.error.trim() : '';
  if (!record || !Array.isArray(record.repos) || reportedError !== '') {
    return unavailable(redactProcessOutput(reportedError || run.stderr) || 'upgrade --registered --json returned no repo list');
  }
  const repos = record.repos.map((repo) => (repo !== null && typeof repo === 'object' ? repo : {}) as { path?: unknown; status?: unknown; pending?: unknown });
  const pending = repos.filter((repo) => repo.status === 'ready' && repo.pending === true);
  const skipped = repos.filter((repo) => repo.status === 'skipped').length;
  const failed = repos.filter((repo) => repo.status === 'failed').length;
  // Update writes no project file. The registered apply, bound to this preview revision, rewrites the managed references.
  const apply = pending.length > 0 && typeof record.revision === 'string'
    ? `. Apply: ${CLI_NAME} upgrade --registered --apply --expected-revision ${record.revision}` : '';
  const names = pending.map((repo) => String(repo.path));
  return `Registered repos: ${pending.length} of ${repos.length} have pending project upgrade work`
    + `${names.length > 0 ? ` (${names.join(', ')})` : ''}`
    + `${skipped > 0 ? `; ${skipped} skipped` : ''}${failed > 0 ? `; ${failed} failed` : ''}. ${hint}${apply}`;
}
