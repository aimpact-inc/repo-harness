#!/usr/bin/env bun
import {
  chmodSync, closeSync, constants, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync,
  renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { spawnSync } from 'child_process';
import { createHash, randomUUID } from 'crypto';
import { isDeepStrictEqual } from 'util';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { acquireExpensiveRunLock } from '../src/effects/expensive-run-lock';
import { terminateProcessGroup } from '../src/effects/process-group-termination';
import type { ExclusiveDirectoryLockHandle } from '../src/effects/locking/exclusive-directory-lock';
import {
  HOOK_EVENT_TELEMETRY_PATH,
  HOOK_EVENT_TELEMETRY_PROTOCOL,
  type HookEventTelemetryRecord,
} from '../src/cli/hook/event-telemetry';
import { preflightGlobalContextRefresh } from '../src/cli/installer/global-context';
import { readSegmentedLog } from '../src/effects/segmented-log';
import { dispatchInputRelativePath, isHarnessOwnedDispatchInput, renderDispatchInputDocument } from '../src/core/board/seats-dispatch/dispatch-input';
import { MODEL_CATALOG } from '../src/core/board/model-catalog';
import { claudeLaunch } from '../src/core/board/seats-dispatch/seat-launch-runtimes';
import { newWorkerSeat, type RoutingClass } from '../src/core/board/seats-settings';
import { workerSeatId } from '../src/core/board/worker-seat-id';
import { MAGPIE_EXTENSION_PATH } from '../src/core/board/seats-dispatch/seat-pool';
import { ensureWorktreeInputFile } from '../src/effects/board/seats-dispatch/worktree-input-file';
import { piAgentDir } from '../src/effects/pi-agent-dir';

const ROOT = resolve(import.meta.dir, '..');
const DEFAULT_MANIFEST = join(ROOT, 'evals/harness/scenarios.json');
const DEFAULT_REPORT = join(ROOT, 'evals/harness/reports/profile-comparison.json');
const IMPLICIT_RUNS_DIR = join(ROOT, '.ai/harness/runs');
export const STANDARD_BENCHMARK_PROFILES = ['no-harness', 'adaptive-lite', 'strict-harness'] as const;
export const BENCHMARK_PROFILES = [...STANDARD_BENCHMARK_PROFILES, 'slim-worker'] as const;
export type BenchmarkProfile = (typeof BENCHMARK_PROFILES)[number];
export const ABLATION_PROFILES = ['without-rule', 'with-rule'] as const;
export type AblationProfile = (typeof ABLATION_PROFILES)[number];
export type BenchmarkArmProfile = BenchmarkProfile | AblationProfile;
export const BENCHMARK_PROVIDERS = ['codex', 'claude', 'pi', 'pi-light'] as const;
export type BenchmarkProvider = (typeof BENCHMARK_PROVIDERS)[number];
export const BENCHMARK_WALL_TIME_BUDGET_MS = 50 * 60 * 1000;
export const BENCHMARK_MAX_CONCURRENCY = 2;
export const CODEX_DEFAULT_PROJECT_DOC_MAX_BYTES = 32_768;
const BENCHMARK_TERMINATION_GRACE_MS = 500;
const ACTIVE_PROVIDER_PROCESS_GROUPS = new Set<number>();
let ACTIVE_EXPENSIVE_RUN_LOCK: ExclusiveDirectoryLockHandle | null = null;
let PRODUCER_TERMINATING = false;
let PRODUCER_SIGNAL_TERMINATING = false;
let PRESERVE_EXPENSIVE_RUN_LOCK = false;

const SOL_MODEL = 'gpt-6.2-sol';
const COMPARISON_EFFORT = 'high';
const PI_PROVIDER = 'magpie';
const WORKER_LIGHT_ROUTE = MODEL_CATALOG['glm-5.3-flash'].magpie;
if (!WORKER_LIGHT_ROUTE || WORKER_LIGHT_ROUTE.runtime !== 'pi' || !WORKER_LIGHT_ROUTE.model.includes('/')) {
  throw new Error('MODEL_CATALOG glm-5.3-flash magpie route is missing or malformed');
}
const WORKER_LIGHT_SLASH = WORKER_LIGHT_ROUTE.model.indexOf('/');
const PI_LIGHT_PROVIDER = WORKER_LIGHT_ROUTE.model.slice(0, WORKER_LIGHT_SLASH);
const PI_LIGHT_MODEL = WORKER_LIGHT_ROUTE.model.slice(WORKER_LIGHT_SLASH + 1);

const PROVIDER_INVOCATION_SCHEMA = {
  codex: {
    common: ['exec', '--json', '--ephemeral', '--sandbox', 'workspace-write'],
    no_harness: ['--ignore-user-config', '--ignore-rules'],
    harness: ['--dangerously-bypass-hook-trust'],
    comparison: ['--model', SOL_MODEL, '-c', `model_reasoning_effort=${JSON.stringify(COMPARISON_EFFORT)}`],
  },
  claude: {
    common: [
      '-p', '--output-format', 'stream-json', '--verbose', '--include-hook-events',
      '--permission-mode', 'bypassPermissions', '--no-session-persistence', '--disable-slash-commands',
    ],
    no_harness: ['--safe-mode'],
    harness: ['--setting-sources', 'project'],
    comparison: ['--model', 'opus', '--effort', COMPARISON_EFFORT],
  },
  pi: {
    common: [
      '--mode', 'json', '--no-session', '--no-extensions', '--no-prompt-templates', '--no-mcp',
      '--provider', PI_PROVIDER, '--model', `codex/${SOL_MODEL}`, '--thinking', COMPARISON_EFFORT,
    ],
    no_harness: ['--no-skills', '--no-context-files'],
  },
  'pi-light': {
    common: [
      '--mode', 'json', '--no-session', '--no-extensions', '--no-prompt-templates', '--no-mcp',
      '--provider', PI_LIGHT_PROVIDER, '--model', PI_LIGHT_MODEL,
      ...(WORKER_LIGHT_ROUTE.effort ? ['--thinking', WORKER_LIGHT_ROUTE.effort] : []),
    ],
    no_harness: ['--no-skills', '--no-context-files'],
  },
} as const;

function isPiProvider(provider: BenchmarkProvider): provider is 'pi' | 'pi-light' {
  return provider === 'pi' || provider === 'pi-light';
}

function providerBinary(provider: BenchmarkProvider): 'codex' | 'claude' | 'pi' {
  return isPiProvider(provider) ? 'pi' : provider;
}

/** Map each benchmark provider to its ADR-0006 execution tier route class. */
export function benchmarkDispatchRouteClass(provider: BenchmarkProvider): RoutingClass {
  if (provider === 'claude') return 'deep';
  if (provider === 'pi-light') return 'fast';
  return 'normal';
}

const OPUS_WORKER = newWorkerSeat({ runtime: 'claude', model: 'opus', effort: 'xhigh' });
const DISPATCH_ISSUE = 1;
const DISPATCH_INPUT = dispatchInputRelativePath(DISPATCH_ISSUE);

class BenchmarkUsageError extends Error {}

interface BenchmarkPair {
  provider: BenchmarkProvider;
  profile: BenchmarkProfile;
}

type ComparisonPairs = [BenchmarkPair, BenchmarkPair];

interface BenchmarkComparison {
  pairs: ComparisonPairs;
  interpretation: string;
  deltas: Array<{
    scenario_id: string;
    turn_count: number | null;
    input_tokens: number | null;
    cached_input_tokens: number | null;
    pass: number | null;
  }>;
}

const INSTALL_PROFILE_INPUTS = ['package.json', 'src/cli', 'assets'] as const;

export interface HarnessScenario {
  id: string;
  category: string;
  prompt: string;
  expected_paths: string[];
  acceptance_command: string;
}

export interface HarnessScenarioManifest {
  protocol: 'repo-harness-profile-benchmark/scenarios/v1';
  seed: string;
  profiles: BenchmarkProfile[];
  scenarios: HarnessScenario[];
}

export interface LoadedAblationRule {
  path: string;
  displayPath: string;
  directiveBody: string;
  sha256: string;
}

export interface BenchmarkRunRecord {
  run_id: string;
  provider?: BenchmarkProvider;
  turn_count?: number | null;
  profile: BenchmarkArmProfile;
  scenario_id: string;
  profile_base_id: string;
  workspace: string;
  home: string;
  baseline_revision: string | null;
  command: string[];
  status: 'dry-run' | 'passed' | 'failed';
  provider_exit_code: number | null;
  usage_authority: 'structured-provider' | 'unavailable';
  provider_unavailable_reason: string | null;
  input_tokens: number | null;
  cached_input_tokens: number | null;
  output_tokens: number | null;
  model_call_count: number | null;
  subagent_call_count: number | null;
  time_to_first_edit_ms: number | null;
  total_duration_ms: number | null;
  hook_invocation_count: number;
  hook_total_duration_ms: number;
  hook_p50_ms: number | null;
  hook_p95_ms: number | null;
  hook_p99_ms: number | null;
  guard_block_count: number;
  repeated_guard_fingerprint_count: number;
  artifact_files_created: number;
  artifact_files: string[];
  profile_projection_artifact_files: number;
  grader_acceptance: 'passed' | 'failed' | 'unavailable';
  no_harness_isolation: 'passed' | 'failed' | 'not_applicable' | 'unavailable';
  evidence_hashes: {
    provider_stream: string | null;
    provider_stderr: string | null;
    grader_stdout: string | null;
    grader_stderr: string | null;
    workspace: string | null;
  };
}

export interface HarnessBenchmarkReport {
  protocol: 'repo-harness-profile-benchmark/report/v2';
  generated_at: string;
  run_id: string;
  authoritative: boolean;
  provider: BenchmarkProvider;
  manifest: string;
  source_commit: string;
  benchmark_subject_sha256: string;
  runner_sha256: string;
  scenario_manifest_sha256: string;
  fixture_set_sha256: string;
  install_profile_inputs_sha256: string;
  provider_invocation_schema_sha256: string;
  ablation_rule_path?: string;
  ablation_rule_sha256?: string;
  comparison?: BenchmarkComparison;
  report_byte_binding: string;
  provider_version: string;
  profiles: BenchmarkArmProfile[];
  scenario_count: number;
  records: BenchmarkRunRecord[];
  provenance: {
    producer: 'repo-harness-profile-benchmark';
    profile_base_count: number;
    arm_count: number;
    profile_bases: Array<{
      id: string;
      provider?: BenchmarkProvider;
      profile: BenchmarkArmProfile;
      workspace_sha256: string | null;
      home_sha256: string | null;
    }>;
  };
}

export interface HarnessBenchmarkReportByteBinding {
  protocol: 'repo-harness-profile-benchmark/report-bytes/v1';
  benchmark_subject_sha256: string;
  files: {
    json: { path: string; bytes: number; sha256: string };
    markdown: { path: string; bytes: number; sha256: string };
  };
}

interface CliOptions {
  execute: boolean;
  regradeExisting?: boolean;
  provider?: BenchmarkProvider;
  requireAuthoritative?: boolean;
  profile?: BenchmarkProfile[];
  scenario: string[];
  manifest: string;
  report: string;
  ablationRule?: string;
  compare?: ComparisonPairs;
}

interface BenchmarkArmOptions {
  comparison: boolean;
  piExtension?: string;
}

interface ProviderProcessResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  signalCode: NodeJS.Signals | number | null;
  timedOut: boolean;
}

function benchmarkPair(value: string): BenchmarkPair {
  const [provider, profile, extra] = value.split(':');
  if (extra !== undefined || !BENCHMARK_PROVIDERS.includes(provider as BenchmarkProvider)
    || !BENCHMARK_PROFILES.includes(profile as BenchmarkProfile)) {
    throw new BenchmarkUsageError(`invalid --compare provider/profile pair: ${value || '(empty)'}`);
  }
  return { provider: provider as BenchmarkProvider, profile: profile as BenchmarkProfile };
}

function parseComparison(value: string): ComparisonPairs {
  const pairs = value.split(',');
  if (pairs.length !== 2 || pairs[0] === pairs[1]) {
    throw new BenchmarkUsageError('--compare requires two distinct provider:profile pairs');
  }
  return [benchmarkPair(pairs[0]!), benchmarkPair(pairs[1]!)];
}

function parseArgs(argv: string[]): CliOptions {
  let reportSpecified = false;
  let standaloneSelection = false;
  const options: CliOptions = {
    execute: false,
    regradeExisting: false,
    provider: 'codex',
    requireAuthoritative: false,
    profile: [],
    scenario: [],
    manifest: DEFAULT_MANIFEST,
    report: DEFAULT_REPORT,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--execute') options.execute = true;
    else if (arg === '--dry-run') options.execute = false;
    else if (arg === '--regrade-existing') options.regradeExisting = true;
    else if (arg === '--require-authoritative') {
      options.requireAuthoritative = true;
      options.execute = true;
    } else if (arg === '--compare') {
      if (options.compare) throw new BenchmarkUsageError('--compare can be passed once');
      options.compare = parseComparison(argv[++index] ?? '');
    } else if (arg === '--profile') {
      standaloneSelection = true;
      const value = argv[++index] ?? '';
      if (value !== 'all' && !BENCHMARK_PROFILES.includes(value as BenchmarkProfile)) {
        throw new BenchmarkUsageError(`invalid profile: ${value}`);
      }
      if (value !== 'all') options.profile!.push(value as BenchmarkProfile);
    } else if (arg === '--provider') {
      standaloneSelection = true;
      const value = argv[++index] ?? '';
      if (!BENCHMARK_PROVIDERS.includes(value as BenchmarkProvider)) {
        throw new BenchmarkUsageError(`invalid provider: ${value}`);
      }
      options.provider = value as BenchmarkProvider;
    } else if (arg === '--scenario') {
      const value = argv[++index] ?? '';
      if (value !== 'all') options.scenario.push(value);
    } else if (arg === '--ablation-rule') {
      const value = argv[++index];
      if (!value || value.trim().length === 0) throw new BenchmarkUsageError('missing value for --ablation-rule');
      options.ablationRule = value;
    }
    else if (arg === '--manifest') {
      const value = argv[++index];
      if (!value || value.trim().length === 0) throw new BenchmarkUsageError('missing value for --manifest');
      options.manifest = resolve(value);
    }
    else if (arg === '--report') {
      const value = argv[++index];
      if (!value || value.trim().length === 0) throw new BenchmarkUsageError('missing value for --report');
      options.report = resolve(value);
      reportSpecified = true;
    }
    else throw new BenchmarkUsageError(`unknown argument: ${arg}`);
  }
  if (options.compare && (standaloneSelection || options.ablationRule !== undefined || options.regradeExisting)) {
    throw new BenchmarkUsageError('--compare cannot be combined with --provider, --profile, --ablation-rule, or --regrade-existing');
  }
  if (options.regradeExisting && options.ablationRule !== undefined) {
    throw new BenchmarkUsageError('--ablation-rule cannot be combined with --regrade-existing; pass --report <path> to select an existing ablation report');
  }
  if (!reportSpecified) {
    if (options.regradeExisting && !isDefaultManifestPath(options.manifest)) {
      throw new BenchmarkUsageError('--regrade-existing with a non-default manifest requires --report <path> to select an existing report');
    }
    options.report = options.compare || isPiProvider(options.provider ?? 'codex') || options.profile?.includes('slim-worker')
      ? join(IMPLICIT_RUNS_DIR, `worker-profile-comparison-${defaultImplicitInvocationId()}.json`)
      : defaultReportPathForOptions(options.manifest, options.ablationRule);
  }
  return options;
}

export function loadAblationRule(rulePath: string, root = ROOT): LoadedAblationRule {
  if (rulePath.trim().length === 0) throw new Error('ablation rule path is required');
  const resolvedPath = resolve(rulePath);
  let stats: ReturnType<typeof statSync>;
  try {
    stats = statSync(resolvedPath);
  } catch {
    throw new Error(`ablation rule file not found or unreadable: ${resolvedPath}`);
  }
  if (!stats.isFile()) {
    throw new Error(`ablation rule path must be a regular file: ${resolvedPath}`);
  }
  let raw: Buffer;
  try {
    raw = readFileSync(resolvedPath);
  } catch (error) {
    throw new Error(`ablation rule file is unreadable: ${resolvedPath} (${error instanceof Error ? error.message : String(error)})`);
  }
  let content: string;
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  } catch {
    throw new Error(`ablation rule file is not valid UTF-8: ${resolvedPath}`);
  }
  if (content.trim().length === 0) {
    throw new Error(`ablation rule file is empty: ${resolvedPath}`);
  }
  const directiveBody = stripAblationRuleWrappers(content).trim();
  if (directiveBody.length === 0) {
    throw new Error(`ablation rule file has no directive body after stripping leading wrappers: ${resolvedPath}`);
  }
  const rel = relative(root, resolvedPath).replaceAll('\\', '/');
  const displayPath = rel !== '' && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('../')
    ? rel
    : resolvedPath;
  return {
    path: resolvedPath,
    displayPath,
    directiveBody,
    sha256: sha256(raw),
  };
}

export function loadHarnessScenarioManifest(path = DEFAULT_MANIFEST): HarnessScenarioManifest {
  const resolvedPath = resolve(path);
  const manifest = JSON.parse(readFileSync(resolvedPath, 'utf-8')) as HarnessScenarioManifest;
  if (manifest.protocol !== 'repo-harness-profile-benchmark/scenarios/v1') throw new Error('invalid benchmark manifest protocol');
  if (typeof manifest.seed !== 'string' || manifest.seed.trim().length === 0) {
    throw new Error('benchmark manifest seed must be a non-empty string');
  }
  const profiles = JSON.stringify(manifest.profiles);
  if (profiles !== JSON.stringify(STANDARD_BENCHMARK_PROFILES) && profiles !== JSON.stringify(BENCHMARK_PROFILES)) {
    throw new Error('invalid benchmark manifest profiles');
  }
  if (!Array.isArray(manifest.scenarios) || manifest.scenarios.length === 0) {
    throw new Error('benchmark manifest must contain at least one scenario');
  }
  const seenIds = new Set<string>();
  for (const scenario of manifest.scenarios) {
    if (!scenario
      || typeof scenario.id !== 'string' || scenario.id.trim().length === 0
      || typeof scenario.category !== 'string' || scenario.category.trim().length === 0
      || typeof scenario.prompt !== 'string' || scenario.prompt.trim().length === 0
      || typeof scenario.acceptance_command !== 'string' || scenario.acceptance_command.trim().length === 0
      || !Array.isArray(scenario.expected_paths)
      || scenario.expected_paths.some((entry) => typeof entry !== 'string' || entry.trim().length === 0)) {
      throw new Error('benchmark manifest scenario entry is invalid');
    }
    if (seenIds.has(scenario.id)) {
      throw new Error(`duplicate benchmark scenario id: ${scenario.id}`);
    }
    seenIds.add(scenario.id);
  }
  const isDefaultManifest = existsSync(DEFAULT_MANIFEST)
    && realpathSync(resolvedPath) === realpathSync(DEFAULT_MANIFEST);
  if (isDefaultManifest) {
    const required = new Set([
      'single-file-small-bug', 'ordinary-feature', 'cross-capability-feature', 'database-migration',
      'chinese-prompt', 'negation', 'quoted-old-report', 'workflow-discussion-no-execution', 'cross-session-recovery',
    ]);
    if (manifest.scenarios.length !== 9 || manifest.scenarios.some((scenario) => !required.delete(scenario.category)) || required.size > 0) {
      throw new Error('benchmark manifest must contain the authoritative nine scenario categories exactly once');
    }
  }
  return manifest;
}

function run(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  // Immutable benchmark bases must not retain background Git writers.
  const commandArgs = command === 'git' ? ['-c', 'maintenance.auto=false', ...args] : args;
  const result = spawnSync(command, commandArgs, { cwd, env, encoding: 'utf-8' });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout || `${command} failed`);
  return result.stdout.trim();
}

function sha256(value: string | Buffer): string {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

function processGroupExists(pid: number): boolean {
  try {
    if (process.platform === 'win32') process.kill(pid, 0);
    else process.kill(-pid, 0);
    return true;
  } catch (error) {
    // Permission and unknown errors cannot prove that the group is gone.
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

async function waitForProcessGroupExit(pid: number, deadlineMs = Number.POSITIVE_INFINITY): Promise<boolean> {
  while (processGroupExists(pid)) {
    if (Date.now() >= deadlineMs) return false;
    await Bun.sleep(Math.min(10, Math.max(1, deadlineMs - Date.now())));
  }
  return true;
}

async function terminateActiveProviderGroups(): Promise<void> {
  PRODUCER_TERMINATING = true;
  try {
    if (ACTIVE_PROVIDER_PROCESS_GROUPS.size > 0) {
      await Promise.all([...ACTIVE_PROVIDER_PROCESS_GROUPS].map((pid) => terminateProcessGroup(pid, BENCHMARK_TERMINATION_GRACE_MS)));
      // Let each provider promise observe exit and delete its PID before
      // deciding the lane is empty. New spawns are blocked above.
      const cleanupDeadline = Date.now() + BENCHMARK_TERMINATION_GRACE_MS;
      while (ACTIVE_PROVIDER_PROCESS_GROUPS.size > 0 && Date.now() < cleanupDeadline) {
        await Bun.sleep(10);
      }
    }
    if (ACTIVE_PROVIDER_PROCESS_GROUPS.size > 0) {
      throw new Error(`benchmark provider cleanup did not drain ${ACTIVE_PROVIDER_PROCESS_GROUPS.size} process group(s)`);
    }
  } catch (error) {
    // Never reopen the lane when complete provider termination is uncertain.
    PRESERVE_EXPENSIVE_RUN_LOCK = true;
    throw error;
  }
}

function releaseActiveExpensiveRunLock(): void {
  if (PRESERVE_EXPENSIVE_RUN_LOCK) return;
  ACTIVE_EXPENSIVE_RUN_LOCK?.release();
  ACTIVE_EXPENSIVE_RUN_LOCK = null;
}

export function installProducerSignalCleanup(): void {
  let terminating = false;
  for (const [signal, exitCode] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]] as const) {
    process.on(signal, () => {
      if (terminating) return;
      terminating = true;
      PRODUCER_TERMINATING = true;
      PRODUCER_SIGNAL_TERMINATING = true;
      void terminateActiveProviderGroups()
        .then(() => {
          releaseActiveExpensiveRunLock();
          process.exit(exitCode);
        })
        .catch((error) => {
          console.error(error instanceof Error ? error.message : String(error));
          // The exact token intentionally remains for manual recovery.
          process.exit(exitCode);
        });
    });
  }
}

export async function runBoundedProviderProcess(
  command: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  deadlineMs: number,
): Promise<ProviderProcessResult> {
  if (PRODUCER_TERMINATING) throw new Error('benchmark producer is terminating; refusing a new provider arm');
  const remainingMs = deadlineMs - Date.now();
  if (remainingMs <= 0) throw new Error('benchmark wall-clock budget exhausted before provider start');
  const processHandle = Bun.spawn(command, {
    cwd, env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore', detached: true,
  });
  ACTIVE_PROVIDER_PROCESS_GROUPS.add(processHandle.pid);
  let groupDrained = false;
  try {
    const stdoutPromise = new Response(processHandle.stdout).text();
    const stderrPromise = new Response(processHandle.stderr).text();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const groupCompletion = processHandle.exited.then(async () => {
      return await waitForProcessGroupExit(processHandle.pid, deadlineMs)
        ? 'exited' as const
        : 'timed-out' as const;
    });
    const outcome = await Promise.race([
      groupCompletion,
      new Promise<'timed-out'>((resolveTimeout) => {
        timer = setTimeout(() => resolveTimeout('timed-out'), remainingMs);
      }),
    ]);
    if (timer) clearTimeout(timer);
    const timedOut = outcome === 'timed-out';
    if (timedOut) {
      const termination = await terminateProcessGroup(processHandle.pid, BENCHMARK_TERMINATION_GRACE_MS);
      // Windows has no group probe. A provider root that exits as the timeout
      // fires leaves taskkill nothing to confirm, so root absence is the drain.
      groupDrained = termination.confirmed
        || (process.platform === 'win32' && !processGroupExists(processHandle.pid));
      if (!groupDrained) {
        PRESERVE_EXPENSIVE_RUN_LOCK = true;
        throw new Error(`benchmark provider process group ${processHandle.pid} did not terminate`);
      }
    } else {
      groupDrained = true;
    }
    const [stdout, stderr, exitCode] = await Promise.all([
      stdoutPromise, stderrPromise, processHandle.exited,
    ]);
    return { stdout, stderr, exitCode, signalCode: processHandle.signalCode, timedOut };
  } finally {
    if (groupDrained || !processGroupExists(processHandle.pid)) {
      ACTIVE_PROVIDER_PROCESS_GROUPS.delete(processHandle.pid);
    } else {
      // Keep the exact token and active PGID registered when group absence is
      // uncertain. Reopening the lane would allow overlapping benchmark work.
      PRESERVE_EXPENSIVE_RUN_LOCK = true;
    }
  }
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error('benchmark concurrency must be a positive integer');
  const results = new Array<R>(items.length);
  let cursor = 0;
  let failure: unknown;
  const worker = async (): Promise<void> => {
    while (failure === undefined) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      try {
        results[index] = await mapper(items[index], index);
      } catch (error) {
        failure = error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  if (failure !== undefined) throw failure;
  return results;
}

function hashFile(path: string): string {
  return sha256(readFileSync(path));
}

export function hashTree(root: string): string {
  const entries: string[] = [];
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const absolute = join(dir, entry.name);
      const path = relative(root, absolute).replaceAll('\\', '/');
      if (entry.isDirectory()) visit(absolute);
      else if (entry.isSymbolicLink()) {
        entries.push(`${path}\0symlink\0${readlinkSync(absolute, { encoding: 'buffer' }).toString('hex')}`);
      } else entries.push(`${path}\0${statSync(absolute).mode & 0o777}\0${hashFile(absolute)}`);
    }
  };
  visit(root);
  return sha256(entries.join('\0'));
}

function hashPathSet(root: string, paths: readonly string[]): string {
  const entries = paths.map((path) => {
    const absolute = join(root, path);
    if (!existsSync(absolute)) throw new Error(`benchmark subject input missing: ${path}`);
    return `${path}\0${statSync(absolute).isDirectory() ? hashTree(absolute) : hashFile(absolute)}`;
  });
  return sha256(entries.join('\0'));
}

export function benchmarkSubject(
  root: string,
  manifestPath: string,
  seed: string,
  ablationRule?: LoadedAblationRule,
) {
  const runnerSha256 = hashFile(resolve(import.meta.dir, 'run-harness-profile-benchmark.ts'));
  const scenarioManifestSha256 = hashFile(manifestPath);
  const fixtureSetSha256 = hashTree(seed);
  const installProfileInputsSha256 = hashPathSet(root, INSTALL_PROFILE_INPUTS);
  const providerInvocationSchemaSha256 = sha256(JSON.stringify(PROVIDER_INVOCATION_SCHEMA));
  const subjectPayload: Record<string, string> = {
    runner_sha256: runnerSha256,
    scenario_manifest_sha256: scenarioManifestSha256,
    fixture_set_sha256: fixtureSetSha256,
    install_profile_inputs_sha256: installProfileInputsSha256,
    provider_invocation_schema_sha256: providerInvocationSchemaSha256,
  };
  if (ablationRule) {
    subjectPayload.ablation_rule_sha256 = ablationRule.sha256;
  }
  return {
    benchmark_subject_sha256: sha256(JSON.stringify(subjectPayload)),
    runner_sha256: runnerSha256,
    scenario_manifest_sha256: scenarioManifestSha256,
    fixture_set_sha256: fixtureSetSha256,
    install_profile_inputs_sha256: installProfileInputsSha256,
    provider_invocation_schema_sha256: providerInvocationSchemaSha256,
    ...(ablationRule ? { ablation_rule_sha256: ablationRule.sha256 } : {}),
  };
}

export interface BenchmarkSourceAuthority {
  root: string;
  manifestPath: string;
  seed: string;
  ablationRule?: LoadedAblationRule;
  sourceCommit: string;
  subject: ReturnType<typeof benchmarkSubject>;
}

/** Capture source authority before profile preparation or provider work. */
export function captureBenchmarkSourceAuthority(
  root: string,
  manifestPath: string,
  seed: string,
  ablationRule?: LoadedAblationRule,
): BenchmarkSourceAuthority {
  const authorityRoot = resolve(root);
  const authorityManifestPath = resolve(manifestPath);
  const authoritySeed = resolve(seed);
  return {
    root: authorityRoot,
    manifestPath: authorityManifestPath,
    seed: authoritySeed,
    ...(ablationRule ? { ablationRule } : {}),
    sourceCommit: run('git', ['rev-parse', 'HEAD'], authorityRoot),
    subject: benchmarkSubject(authorityRoot, authorityManifestPath, authoritySeed, ablationRule),
  };
}

/** Fail closed if the captured source commit or benchmark subject changes. */
export function assertBenchmarkSubjectUnchanged(
  authority: BenchmarkSourceAuthority,
  phase: string,
): void {
  const currentCommit = run('git', ['rev-parse', 'HEAD'], authority.root);
  if (currentCommit !== authority.sourceCommit) {
    throw new Error(
      `benchmark source commit changed after ${phase}: expected=${authority.sourceCommit}; actual=${currentCommit}`,
    );
  }
  const currentAblationRule = authority.ablationRule
    ? loadAblationRule(authority.ablationRule.path, authority.root)
    : undefined;
  const currentSubject = benchmarkSubject(authority.root, authority.manifestPath, authority.seed, currentAblationRule);
  const componentFields = [
    'runner_sha256',
    'scenario_manifest_sha256',
    'fixture_set_sha256',
    'install_profile_inputs_sha256',
    'provider_invocation_schema_sha256',
    ...(authority.ablationRule ? ['ablation_rule_sha256'] as const : []),
  ] as const;
  for (const field of componentFields) {
    if (currentSubject[field] !== authority.subject[field]) {
      throw new Error(
        `benchmark subject changed after ${phase}: ${field}; expected=${authority.subject[field]}; actual=${currentSubject[field]}`,
      );
    }
  }
  if (currentSubject.benchmark_subject_sha256 !== authority.subject.benchmark_subject_sha256) {
    throw new Error(
      `benchmark subject changed after ${phase}: benchmark_subject_sha256; expected=${authority.subject.benchmark_subject_sha256}; actual=${currentSubject.benchmark_subject_sha256}`,
    );
  }
}

export interface BenchmarkRuntimeArtifact {
  path: string;
  sha256: string;
}

interface LocalPackedPackage {
  filename?: unknown;
}

function assertPathOutsideRoot(path: string, root: string, label: string): void {
  const candidate = resolve(path);
  const authorityRoot = resolve(root);
  const pathRelativeToRoot = relative(authorityRoot, candidate);
  if (pathRelativeToRoot === '' || (!isAbsolute(pathRelativeToRoot)
    && pathRelativeToRoot !== '..'
    && !pathRelativeToRoot.startsWith(`..${sep}`))) {
    throw new Error(`${label} must be outside authoritative ROOT: ${candidate}`);
  }
}

export function prepareBenchmarkRuntimeArtifact(sourceRoot: string, runRoot: string): BenchmarkRuntimeArtifact {
  const packageRoot = join(runRoot, 'runtime-package');
  mkdirSync(packageRoot, { recursive: true });
  const cacheRoot = join(runRoot, 'npm-cache');
  const npmEnv = { ...process.env, NPM_CONFIG_CACHE: cacheRoot, npm_config_cache: cacheRoot };
  const sourceArtifactRoot = join(runRoot, 'runtime-source');
  mkdirSync(sourceArtifactRoot, { recursive: true });
  const packed = JSON.parse(run(
    'npm',
    ['pack', '--ignore-scripts', '--json', '--pack-destination', sourceArtifactRoot],
    sourceRoot,
    npmEnv,
  )) as LocalPackedPackage[];
  if (!Array.isArray(packed) || packed.length !== 1 || typeof packed[0]?.filename !== 'string') {
    throw new Error('npm pack did not produce exactly one runtime tarball');
  }
  const sourceArtifactPath = resolve(sourceArtifactRoot, packed[0].filename);
  const sourceArtifactRelativePath = relative(sourceArtifactRoot, sourceArtifactPath);
  if (sourceArtifactRelativePath === '' || isAbsolute(sourceArtifactRelativePath)
    || sourceArtifactRelativePath === '..' || sourceArtifactRelativePath.startsWith(`..${sep}`)) {
    throw new Error(`benchmark source artifact escaped runner root: ${sourceArtifactPath}`);
  }
  if (!existsSync(sourceArtifactPath) || !statSync(sourceArtifactPath).isFile()) {
    throw new Error(`benchmark source artifact missing: ${sourceArtifactPath}`);
  }
  const stageRoot = join(runRoot, 'runtime-stage');
  mkdirSync(stageRoot, { recursive: true });
  run('tar', ['-xzf', sourceArtifactPath, '-C', stageRoot], runRoot);
  const stagedPackageRoot = join(stageRoot, 'package');
  const sourcePackageManifestPath = join(stagedPackageRoot, 'package.json');
  const sourcePackageManifest = JSON.parse(readFileSync(sourcePackageManifestPath, 'utf-8')) as {
    dependencies?: Record<string, unknown>;
  };
  const directDependencies = Object.keys(sourcePackageManifest.dependencies ?? {});
  const resolveInstalledPackage = (fromPackage: string, dependency: string): string | null => {
    let current = fromPackage;
    while (true) {
      const candidate = join(current, 'node_modules', dependency);
      if (existsSync(join(candidate, 'package.json'))) return realpathSync(candidate);
      const parent = dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  };
  const sourceRootReal = realpathSync(sourceRoot);
  const dependencyQueue = directDependencies.map((name) => ({ name, fromPackage: sourceRoot }));
  // A package's real source path is its identity. Keeping paths (instead of
  // names) preserves nested versions such as body-parser/node_modules/foo.
  const dependencySources = new Set<string>();
  const missingOptional = (manifest: Record<string, unknown>, name: string): boolean => {
    const optional = manifest.optionalDependencies;
    return typeof optional === 'object' && optional !== null
      && Object.prototype.hasOwnProperty.call(optional, name);
  };
  const optionalPeer = (manifest: Record<string, unknown>, name: string): boolean => {
    const meta = manifest.peerDependenciesMeta;
    if (typeof meta !== 'object' || meta === null) return false;
    const entry = (meta as Record<string, unknown>)[name];
    return typeof entry === 'object' && entry !== null && (entry as Record<string, unknown>).optional === true;
  };
  while (dependencyQueue.length > 0) {
    const next = dependencyQueue.shift()!;
    const sourcePackage = resolveInstalledPackage(next.fromPackage, next.name);
    if (!sourcePackage) {
      const fromManifestPath = join(next.fromPackage, 'package.json');
      const fromManifest = JSON.parse(readFileSync(fromManifestPath, 'utf-8')) as Record<string, unknown>;
      if (missingOptional(fromManifest, next.name) || optionalPeer(fromManifest, next.name)) continue;
      throw new Error(`benchmark runtime dependency is not installed: ${next.name} from ${next.fromPackage}`);
    }
    if (dependencySources.has(sourcePackage)) continue;
    dependencySources.add(sourcePackage);
    const manifest = JSON.parse(readFileSync(join(sourcePackage, 'package.json'), 'utf-8')) as Record<string, unknown>;
    const dependencies = typeof manifest.dependencies === 'object' && manifest.dependencies !== null
      ? Object.keys(manifest.dependencies as Record<string, unknown>) : [];
    const optionalDependencies = typeof manifest.optionalDependencies === 'object' && manifest.optionalDependencies !== null
      ? Object.keys(manifest.optionalDependencies as Record<string, unknown>) : [];
    const peerDependencies = typeof manifest.peerDependencies === 'object' && manifest.peerDependencies !== null
      ? Object.keys(manifest.peerDependencies as Record<string, unknown>) : [];
    for (const dependency of [...dependencies, ...optionalDependencies, ...peerDependencies]) {
      dependencyQueue.push({ name: dependency, fromPackage: sourcePackage });
    }
  }
  for (const sourcePackage of dependencySources) {
    const sourceRelativePath = relative(sourceRootReal, sourcePackage);
    if (sourceRelativePath === '' || sourceRelativePath.startsWith(`..${sep}`) || isAbsolute(sourceRelativePath)) {
      throw new Error(`benchmark runtime dependency escaped source root: ${sourcePackage}`);
    }
    const packageDestination = join(stagedPackageRoot, sourceRelativePath);
    mkdirSync(packageDestination, { recursive: true });
    // Copy only the package's own files. Nested node_modules are represented by
    // their own queue entries, so excluding them avoids duplicating the closure
    // while preserving each package's source-relative resolution path.
    cpSync(sourcePackage, packageDestination, {
      recursive: true,
      filter: (candidate) => basename(candidate) !== 'node_modules',
    });
  }
  // The staged package.json stays byte-identical to the packed one. The
  // artifact is self-contained (the dependency closure sits in its node_modules)
  // and installBenchmarkRuntimeArtifact installs it without a package manager.
  const artifactName = basename(sourceArtifactPath);
  const artifactPath = resolve(packageRoot, artifactName);
  // This local runtime bundle favors preparation latency over distribution size.
  run('tar', ['-cf', artifactPath, '--use-compress-program', 'gzip -1', '-C', stageRoot, 'package'], runRoot);
  const artifactRelativePath = relative(packageRoot, artifactPath);
  if (artifactRelativePath === '' || isAbsolute(artifactRelativePath)
    || artifactRelativePath === '..' || artifactRelativePath.startsWith(`..${sep}`)) {
    throw new Error(`benchmark runtime artifact escaped runner root: ${artifactPath}`);
  }
  assertPathOutsideRoot(artifactPath, sourceRoot, 'benchmark runtime artifact');
  if (!existsSync(artifactPath) || !statSync(artifactPath).isFile()) {
    throw new Error(`benchmark runtime artifact missing: ${artifactPath}`);
  }
  return { path: artifactPath, sha256: hashFile(artifactPath) };
}

export function assertBenchmarkRuntimeArtifactUnchanged(artifact: BenchmarkRuntimeArtifact): void {
  if (!existsSync(artifact.path) || hashFile(artifact.path) !== artifact.sha256) {
    throw new Error(`benchmark runtime artifact changed: ${artifact.path}`);
  }
}

export function installBenchmarkRuntimeArtifact(artifact: BenchmarkRuntimeArtifact, hostRoot: string): string {
  const bunInstall = isolatedHarnessEnvironment(hostRoot).BUN_INSTALL ?? join(hostRoot, '.bun');
  assertBenchmarkRuntimeArtifactUnchanged(artifact);
  const packageDir = join(bunInstall, 'install/global/node_modules/repo-harness');
  if (existsSync(packageDir)) throw new Error(`installed benchmark package already exists: ${packageDir}`);
  const unpackRoot = join(bunInstall, 'install/global/node_modules');
  mkdirSync(unpackRoot, { recursive: true });
  const stage = mkdtempSync(join(unpackRoot, '.unpack-'));
  try {
    run('tar', ['-xzf', artifact.path, '-C', stage], hostRoot);
    renameSync(join(stage, 'package'), packageDir);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf-8')) as { bin?: unknown };
  const bin = typeof manifest.bin === 'object' && manifest.bin !== null
    ? manifest.bin as Record<string, unknown> : {};
  const binDir = join(bunInstall, 'bin');
  mkdirSync(binDir, { recursive: true });
  for (const [name, target] of Object.entries(bin)) {
    if (typeof target !== 'string') throw new Error(`benchmark package bin entry is not a path: ${name}`);
    const targetPath = resolve(packageDir, target);
    const targetRelative = relative(packageDir, targetPath);
    if (targetRelative === '' || isAbsolute(targetRelative)
      || targetRelative === '..' || targetRelative.startsWith(`..${sep}`)) {
      throw new Error(`benchmark package bin escaped package: ${name} -> ${target}`);
    }
    if (!existsSync(targetPath) || !statSync(targetPath).isFile()) {
      throw new Error(`benchmark package bin target missing: ${targetPath}`);
    }
    chmodSync(targetPath, 0o755);
    const link = join(binDir, name);
    try {
      lstatSync(link);
      throw new Error(`benchmark bin link already exists: ${link}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    symlinkSync(targetPath, link);
  }
  const installedCli = join(binDir, Object.entries(bin).find(([, target]) => target === 'src/cli/index.ts')![0]);
  assertPathOutsideRoot(installedCli, ROOT, 'installed benchmark CLI');
  if (!existsSync(installedCli)) throw new Error(`installed benchmark CLI missing: ${installedCli}`);
  assertPathOutsideRoot(realpathSync(installedCli), ROOT, 'installed benchmark CLI target');
  assertBenchmarkRuntimeArtifactUnchanged(artifact);
  return installedCli;
}

function workspaceEvidenceHash(workspace: string, baselineRevision?: string): string {
  const paths = benchmarkChangedFiles(workspace, baselineRevision);
  const entries = paths.map((path) => {
    const absolute = join(workspace, path);
    if (!existsSync(absolute)) return `${path}\0deleted`;
    return `${path}\0${statSync(absolute).mode & 0o777}\0${hashFile(absolute)}`;
  });
  return sha256(entries.join('\0'));
}

export function noHarnessIsolation(provider: BenchmarkProvider, profile: BenchmarkArmProfile, jsonl: string, hookCount: number): BenchmarkRunRecord['no_harness_isolation'] {
  if (profile !== 'no-harness') return 'not_applicable';
  if (hookCount !== 0) return 'failed';
  if (provider === 'codex' || isPiProvider(provider)) return 'passed';
  for (const line of jsonl.split('\n')) {
    try {
      const event = JSON.parse(line) as Record<string, unknown>;
      if (event.type !== 'system' || event.subtype !== 'init') continue;
      const empty = (key: string) => Array.isArray(event[key]) && (event[key] as unknown[]).length === 0;
      return empty('skills') && empty('plugins') && empty('mcp_servers') && empty('slash_commands') ? 'passed' : 'failed';
    } catch { /* continue to the structured init event */ }
  }
  return 'unavailable';
}

const SHA256_DIGEST_RE = /^sha256:[a-f0-9]{64}$/;

function isAblationProfile(profile: BenchmarkArmProfile): profile is AblationProfile {
  return profile === 'without-rule' || profile === 'with-rule';
}

function hasCompleteEvidenceHashes(record: BenchmarkRunRecord): boolean {
  const hashes = record.evidence_hashes;
  if (!hashes || typeof hashes !== 'object') return false;
  return typeof hashes.provider_stream === 'string' && SHA256_DIGEST_RE.test(hashes.provider_stream)
    && typeof hashes.provider_stderr === 'string' && SHA256_DIGEST_RE.test(hashes.provider_stderr)
    && typeof hashes.grader_stdout === 'string' && SHA256_DIGEST_RE.test(hashes.grader_stdout)
    && typeof hashes.grader_stderr === 'string' && SHA256_DIGEST_RE.test(hashes.grader_stderr)
    && typeof hashes.workspace === 'string' && SHA256_DIGEST_RE.test(hashes.workspace);
}

export function classifyGraderAcceptance(
  grader: { status: number | null; signal?: NodeJS.Signals | null; error?: Error | null },
  expectedPathsPassed: boolean,
): BenchmarkRunRecord['grader_acceptance'] {
  if (grader.error != null || grader.status === null || grader.signal != null) {
    return 'unavailable';
  }
  return grader.status === 0 && expectedPathsPassed ? 'passed' : 'failed';
}

export function isAuthoritativeCompletedRecord(record: BenchmarkRunRecord): boolean {
  const baseValid = typeof record.baseline_revision === 'string'
    && /^[a-f0-9]{40}$/.test(record.baseline_revision)
    && record.provider_exit_code === 0
    && record.usage_authority === 'structured-provider'
    && (record.profile !== 'no-harness' || record.no_harness_isolation === 'passed');
  if (!baseValid) return false;
  if (isAblationProfile(record.profile) || record.provider !== undefined) {
    const gradeMatchesStatus = (record.grader_acceptance === 'passed' && record.status === 'passed')
      || (record.grader_acceptance === 'failed' && record.status === 'failed');
    const isolation = record.profile === 'no-harness' ? 'passed' : 'not_applicable';
    return gradeMatchesStatus
      && record.no_harness_isolation === isolation
      && hasCompleteEvidenceHashes(record);
  }
  return record.status === 'passed' && record.grader_acceptance === 'passed';
}

export function isCompleteBenchmarkMatrix(
  records: readonly BenchmarkRunRecord[],
  scenarios: readonly HarnessScenario[],
  profiles: readonly BenchmarkArmProfile[] = STANDARD_BENCHMARK_PROFILES,
): boolean {
  if (scenarios.length === 0 || profiles.length === 0 || records.length !== profiles.length * scenarios.length) return false;
  const expected = new Set(profiles.flatMap((profile) => (
    scenarios.map((scenario) => `${profile}\0${scenario.id}`)
  )));
  for (const record of records) {
    if (!expected.delete(`${record.profile}\0${record.scenario_id}`)) return false;
  }
  return expected.size === 0;
}

interface PreparedProfileBase {
  id: string;
  profile: BenchmarkArmProfile;
  workspace: string;
  home: string;
  workspaceSha256: string;
  homeSha256: string;
}

export interface BenchmarkRunLayout {
  profile: BenchmarkArmProfile;
  scenario_id: string;
  profile_base_id: string;
  workspace: string;
  home: string;
}

export function benchmarkRunLayout(
  root: string,
  profiles: readonly BenchmarkArmProfile[],
  scenarios: readonly HarnessScenario[],
  reportRunId: string,
): BenchmarkRunLayout[] {
  return profiles.flatMap((profile) => scenarios.map((scenario) => ({
    profile,
    scenario_id: scenario.id,
    profile_base_id: `${reportRunId}:${profile}:base`,
    workspace: join(root, profile, scenario.id, 'workspace'),
    home: join(root, profile, scenario.id, 'home'),
  })));
}

export function prepareBenchmarkProfiles<T>(
  profiles: readonly BenchmarkArmProfile[],
  prepare: (profile: BenchmarkArmProfile) => T,
): Map<BenchmarkArmProfile, T> {
  const prepared = new Map<BenchmarkArmProfile, T>();
  for (const profile of profiles) {
    if (prepared.has(profile)) throw new Error(`duplicate benchmark profile: ${profile}`);
    prepared.set(profile, prepare(profile));
  }
  return prepared;
}

function initializeBenchmarkWorkspace(seed: string, workspace: string): void {
  mkdirSync(dirname(workspace), { recursive: true });
  cpSync(seed, workspace, { recursive: true });
  run('git', ['init', '-b', 'main'], workspace);
  run('git', ['config', 'user.email', 'benchmark@example.com'], workspace);
  run('git', ['config', 'user.name', 'Benchmark'], workspace);
  run('git', ['add', '.'], workspace);
  run('git', ['commit', '-m', 'benchmark seed'], workspace);
}

function copyCodexAuthOnly(hostRoot: string): void {
  const sourceHome = process.env.CODEX_HOME ?? join(process.env.HOME ?? '', '.codex');
  const source = join(sourceHome, 'auth.json');
  if (!existsSync(source)) throw new Error(`Codex auth unavailable: ${source}`);
  mkdirSync(join(hostRoot, '.codex'), { recursive: true });
  cpSync(source, join(hostRoot, '.codex/auth.json'));
}

export function isolatedHarnessEnvironment(hostRoot: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: hostRoot,
    CODEX_HOME: join(hostRoot, '.codex'),
    BUN_INSTALL: join(hostRoot, '.bun'),
    PATH: `${join(hostRoot, '.bun/bin')}:${process.env.PATH ?? ''}`,
  };
}

function projectHarnessBase(
  profile: BenchmarkProfile,
  provider: BenchmarkProvider,
  workspace: string,
  hostRoot: string,
  runtimeArtifact: BenchmarkRuntimeArtifact | undefined,
): void {
  if (profile === 'no-harness') return;
  if (!runtimeArtifact) throw new Error(`benchmark runtime artifact missing for profile: ${profile}`);
  const env = isPiProvider(provider)
    ? { ...isolatedHarnessEnvironment(hostRoot), PI_CODING_AGENT_DIR: join(hostRoot, '.pi/agent') }
    : isolatedHarnessEnvironment(hostRoot);
  const installedCli = installBenchmarkRuntimeArtifact(runtimeArtifact, hostRoot);
  run(installedCli, ['init', '--repo', workspace, '--mode', 'standard'], workspace, env);
  // adaptive-lite measures core only; the other harness profiles install every plugin.
  const selection = profile === 'adaptive-lite' ? ['--no-plugins'] : [];
  assertBenchmarkRuntimeArtifactUnchanged(runtimeArtifact);
  run(installedCli, [
    'install', ...selection, '--target', provider === 'pi' || provider === 'pi-light' ? 'both' : provider,
    '--no-cli', '--no-external-skills', '--json',
  ], workspace, env);
  run('git', ['add', '.'], workspace, env);
  run('git', ['commit', '--allow-empty', '-m', `benchmark ${profile} base`], workspace, env);
}

function prepareProfileBase(
  profile: BenchmarkArmProfile,
  provider: BenchmarkProvider,
  seed: string,
  root: string,
  reportRunId: string,
  runtimeArtifact: BenchmarkRuntimeArtifact | undefined,
  ablationRule?: LoadedAblationRule,
): PreparedProfileBase {
  const baseRoot = join(root, profile, 'profile-base');
  const workspace = join(baseRoot, 'workspace');
  const home = join(baseRoot, 'home');
  initializeBenchmarkWorkspace(seed, workspace);
  mkdirSync(home, { recursive: true });
  if (provider === 'codex') copyCodexAuthOnly(home);
  projectHarnessBase(baseInstallProfile(profile), provider, workspace, home, runtimeArtifact);
  if (profile === 'with-rule') {
    if (!ablationRule) throw new Error('ablation rule missing for with-rule arm');
    injectAblationRuleIntoWorkspace(workspace, ablationRule, provider);
    const env = isolatedHarnessEnvironment(home);
    run('git', ['add', '.'], workspace, env);
    run('git', ['commit', '-m', 'benchmark ablation rule injection'], workspace, env);
  }
  return {
    id: `${reportRunId}:${profile}:base`,
    profile,
    workspace: realpathSync(workspace),
    home: realpathSync(home),
    workspaceSha256: hashTree(workspace),
    homeSha256: hashTree(home),
  };
}

function baseInstallProfile(profile: BenchmarkArmProfile): BenchmarkProfile {
  return profile === 'with-rule' || profile === 'without-rule' ? 'adaptive-lite' : profile;
}

export function renderAblationRuleBlock(rule: LoadedAblationRule): string {
  return [
    '<!-- BEGIN: benchmark-ablation-rule -->',
    `<!-- ablation_rule_sha256: ${rule.sha256} -->`,
    rule.directiveBody.trimEnd(),
    '<!-- END: benchmark-ablation-rule -->',
    '',
  ].join('\n');
}

function isNonEmptyCodexDocFile(filePath: string): boolean {
  try {
    if (!statSync(filePath).isFile()) return false;
    return readFileSync(filePath, 'utf-8').trim().length > 0;
  } catch {
    return false;
  }
}

export function selectCodexDocInDirectory(dir: string): string | null {
  for (const filename of ['AGENTS.override.md', 'AGENTS.md'] as const) {
    const candidate = join(dir, filename);
    if (isNonEmptyCodexDocFile(candidate)) return candidate;
  }
  return null;
}

function pathEntryExists(filePath: string): boolean {
  try {
    lstatSync(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function assertSafeAblationWriteTarget(targetPath: string): void {
  let stats: ReturnType<typeof lstatSync>;
  try {
    stats = lstatSync(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (stats.isSymbolicLink()) {
    throw new Error(`ablation treatment write target must not be a symbolic link: ${targetPath}`);
  }
  if (!stats.isFile()) {
    throw new Error(`ablation treatment write target must be a regular file: ${targetPath}`);
  }
}

function readRegularFileNoFollowIfExists(filePath: string): string {
  const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
  let fd: number;
  try {
    fd = openSync(filePath, constants.O_RDONLY | noFollow);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
  try {
    return readFileSync(fd, 'utf-8');
  } finally {
    closeSync(fd);
  }
}

function writeRegularFileNoFollow(filePath: string, content: string): void {
  const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
  const fd = openSync(filePath, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | noFollow, 0o644);
  try {
    writeFileSync(fd, content, 'utf-8');
  } finally {
    closeSync(fd);
  }
}

export function resolveAblationWriteTargets(
  workspace: string,
  provider: BenchmarkProvider = 'codex',
): { primaryTarget: string; targets: string[] } {
  const claudePath = join(workspace, 'CLAUDE.md');
  const primaryTarget = provider === 'claude'
    ? claudePath
    : (selectCodexDocInDirectory(workspace) ?? join(workspace, 'AGENTS.md'));
  const targets = new Set<string>([primaryTarget]);
  if (provider === 'codex' && pathEntryExists(claudePath)) targets.add(claudePath);
  for (const target of targets) {
    assertSafeAblationWriteTarget(target);
  }
  return { primaryTarget, targets: [...targets] };
}

export function injectAblationRuleIntoWorkspace(
  workspace: string,
  rule: LoadedAblationRule,
  provider: BenchmarkProvider = 'codex',
): string {
  const block = renderAblationRuleBlock(rule);
  const { primaryTarget, targets } = resolveAblationWriteTargets(workspace, provider);
  for (const target of targets) {
    const existing = readRegularFileNoFollowIfExists(target);
    const updated = existing.length > 0 ? `${existing.trimEnd()}\n\n${block}` : block;
    writeRegularFileNoFollow(target, updated);
  }
  return primaryTarget;
}

function canonicalizePath(targetPath: string): string {
  const resolved = resolve(targetPath);
  try {
    return realpathSync(resolved);
  } catch {
    const parent = dirname(resolved);
    if (parent === resolved) return resolved;
    return join(canonicalizePath(parent), basename(resolved));
  }
}

function isPathInsideRoot(targetPath: string, root: string): boolean {
  const rel = relative(root, targetPath);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}

function sameFilesystemTarget(a: string, b: string): boolean {
  if (canonicalizePath(a) === canonicalizePath(b)) return true;
  try {
    const statA = statSync(a);
    const statB = statSync(b);
    return statA.dev === statB.dev && statA.ino === statB.ino;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
}

export function isDefaultManifestPath(manifestPath: string): boolean {
  return existsSync(DEFAULT_MANIFEST) && sameFilesystemTarget(manifestPath, DEFAULT_MANIFEST);
}

function sanitizeReportPathSegment(value: string, fallback: string, maxLength = 48): string {
  const cleaned = value
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, maxLength)
    .replace(/^[-.]+|[-.]+$/g, '');
  return cleaned || fallback;
}

function defaultImplicitInvocationId(): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return `${stamp}-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
}

export function defaultReportPathForOptions(
  manifestPath: string,
  ablationRule?: string,
  invocationId?: string,
): string {
  if (ablationRule === undefined && isDefaultManifestPath(manifestPath)) return DEFAULT_REPORT;
  const manifestStem = sanitizeReportPathSegment(basename(manifestPath).replace(/\.json$/i, ''), 'custom');
  const suffix = sanitizeReportPathSegment(invocationId ?? defaultImplicitInvocationId(), randomUUID().replaceAll('-', '').slice(0, 12));
  if (ablationRule !== undefined) {
    const ruleBase = basename(ablationRule);
    const dotIndex = ruleBase.lastIndexOf('.');
    const ruleName = dotIndex > 0 ? ruleBase.slice(0, dotIndex) : ruleBase;
    const ruleStem = sanitizeReportPathSegment(ruleName, 'rule');
    return join(IMPLICIT_RUNS_DIR, `${manifestStem}-ablation-${ruleStem}-${suffix}.json`);
  }
  return join(IMPLICIT_RUNS_DIR, `${manifestStem}-profile-comparison-${suffix}.json`);
}

function isCanonicalReportPath(reportPath: string): boolean {
  const normalized = resolve(reportPath).replaceAll('\\', '/');
  return sameFilesystemTarget(reportPath, DEFAULT_REPORT)
    || normalized.endsWith('/evals/harness/reports/profile-comparison.json');
}

function assertPathInsideRepo(targetPath: string, label: string, root = ROOT): string {
  const resolved = resolve(targetPath);
  const rootResolved = resolve(root);
  const rootReal = realpathSync(rootResolved);
  const candidateReal = canonicalizePath(resolved);
  if (!isPathInsideRoot(resolved, rootResolved) || !isPathInsideRoot(candidateReal, rootReal)) {
    throw new Error(`benchmark ${label} path escapes repository: ${resolved}`);
  }
  return resolved;
}

function assertReportDestinationAllowed(
  reportPath: string,
  manifestPath: string,
  ablationRule?: LoadedAblationRule,
  noncanonical = false,
): void {
  if (!noncanonical && ablationRule === undefined && isDefaultManifestPath(manifestPath)) return;
  const canonicalFiles: Array<[string, string]> = [
    [DEFAULT_REPORT, '/evals/harness/reports/profile-comparison.json'],
    [markdownReportPath(DEFAULT_REPORT), '/evals/harness/reports/profile-comparison.md'],
    [reportByteBindingPath(DEFAULT_REPORT), '/evals/harness/reports/profile-comparison.sha256.json'],
  ];
  const outputs: Array<[string, string]> = [
    ['JSON report', resolve(reportPath)],
    ['Markdown report', resolve(markdownReportPath(reportPath))],
    ['byte-binding report', resolve(reportByteBindingPath(reportPath))],
  ];
  for (const [outLabel, outputPath] of outputs) {
    const normalized = outputPath.replaceAll('\\', '/');
    for (const [canonicalPath, canonicalSuffix] of canonicalFiles) {
      if (sameFilesystemTarget(outputPath, canonicalPath) || normalized.endsWith(canonicalSuffix)) {
        throw new Error(
          `canonical benchmark ${outLabel} path (${canonicalSuffix.slice(1)}) is reserved for the default manifest (evals/harness/scenarios.json) without --ablation-rule or worker comparisons`,
        );
      }
    }
  }
}

export function assertAblationOutputsDoNotOverwriteRule(
  reportPath: string,
  rule: LoadedAblationRule,
): void {
  const ruleReal = realpathSync(rule.path);
  const ruleStat = statSync(ruleReal);
  const outputs: Array<[string, string]> = [
    ['JSON report', resolve(reportPath)],
    ['Markdown report', resolve(markdownReportPath(reportPath))],
    ['byte-binding report', resolve(reportByteBindingPath(reportPath))],
  ];
  for (const [label, outputPath] of outputs) {
    if (canonicalizePath(outputPath) === ruleReal) {
      throw new Error(`ablation ${label} output path resolves to the ablation rule input: ${outputPath}`);
    }
    try {
      const outStat = statSync(outputPath);
      if (outStat.dev === ruleStat.dev && outStat.ino === ruleStat.ino) {
        throw new Error(`ablation ${label} output path resolves to the ablation rule input: ${outputPath}`);
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    }
  }
}

export function collectCodexWorkspaceDocPaths(workspace: string): string[] {
  const docs: string[] = [];
  const visit = (dir: string): void => {
    const selected = selectCodexDocInDirectory(dir);
    if (selected) docs.push(selected);
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      if (entry.isDirectory()) visit(join(dir, entry.name));
    }
  };
  if (existsSync(workspace)) visit(workspace);
  return docs;
}

export function measureCodexProjectDocBytes(workspace: string, home?: string): number {
  const paths: string[] = [];
  const globalCodexDoc = home ? selectCodexDocInDirectory(join(home, '.codex')) : null;
  if (globalCodexDoc) paths.push(globalCodexDoc);
  paths.push(...collectCodexWorkspaceDocPaths(workspace));
  let total = 0;
  for (let index = 0; index < paths.length; index += 1) {
    total += readFileSync(paths[index]!).byteLength;
    if (index > 0) total += 2;
  }
  return total;
}

export function computeCodexAblationProjectDocMaxBytes(treatmentDocBytes: number): number {
  if (!Number.isInteger(treatmentDocBytes) || treatmentDocBytes < 0) {
    throw new Error(`invalid treatment project doc byte count: ${treatmentDocBytes}`);
  }
  return Math.max(CODEX_DEFAULT_PROJECT_DOC_MAX_BYTES, treatmentDocBytes);
}

function projectDryRunFreshHomeGlobalRules(root: string, provider: BenchmarkProvider): string | null {
  // Mirror projectHarnessBase (`rh install ... --target <provider>` without --report-language on a fresh HOME).
  const freshHome = join(tmpdir(), `repo-harness-dry-run-fresh-home-${randomUUID()}`);
  const plan = preflightGlobalContextRefresh(root, freshHome, [providerBinary(provider)], undefined);
  const filePlan = plan.files[0];
  return filePlan && filePlan.outcome === 'write' ? filePlan.block : null;
}

function estimateDryRunTreatmentDocBytes(root: string, seed: string, rule: LoadedAblationRule): number {
  const workspaceDocs = collectCodexWorkspaceDocPaths(seed);
  const rootTemplate = join(root, 'assets/templates/root-context.md');
  const projectedGlobalRules = projectDryRunFreshHomeGlobalRules(root, 'codex');
  let total = 0;
  let docCount = 0;
  if (projectedGlobalRules !== null) {
    total += Buffer.byteLength(projectedGlobalRules, 'utf-8');
    docCount += 1;
  }
  for (const docPath of workspaceDocs) {
    total += readFileSync(docPath).byteLength + (docCount > 0 ? 2 : 0);
    docCount += 1;
  }
  const rootAgentsPath = join(seed, 'AGENTS.md');
  const rootSelected = selectCodexDocInDirectory(seed);
  const rootAgentsExists = pathEntryExists(rootAgentsPath);
  const installsRootTemplate = rootSelected === null && !rootAgentsExists && existsSync(rootTemplate);
  if (installsRootTemplate) {
    total += readFileSync(rootTemplate).byteLength + (docCount > 0 ? 2 : 0);
    docCount += 1;
  }
  const block = renderAblationRuleBlock(rule);
  if (rootSelected !== null || installsRootTemplate) {
    total += Buffer.byteLength(`\n\n${block}`, 'utf-8');
  } else {
    const existing = rootAgentsExists ? readRegularFileNoFollowIfExists(rootAgentsPath) : '';
    const updated = existing.length > 0 ? `${existing.trimEnd()}\n\n${block}` : block;
    total += Buffer.byteLength(updated, 'utf-8') + (docCount > 0 ? 2 : 0);
  }
  return total;
}

const MAX_CLAUDE_IMPORT_DEPTH = 5;
const CLAUDE_IMPORT_TEXT_EXTENSIONS = new Set([
  'md', 'markdown', 'mdx', 'txt', 'text', 'rst', 'adoc',
  'json', 'yaml', 'yml', 'toml', 'xml', 'csv', 'tsv', 'ini', 'cfg', 'conf',
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'mts', 'cts', 'py', 'sh', 'bash', 'zsh', 'sql', 'html', 'css',
]);

type MdastNode = {
  type: string;
  value?: unknown;
  children?: unknown[];
  position?: {
    start?: { offset?: number };
    end?: { offset?: number };
  };
};

function isSupportedClaudeImportPath(candidate: string): boolean {
  if (!candidate || candidate.endsWith('/')) return false;
  const slashIndex = candidate.lastIndexOf('/');
  const base = slashIndex >= 0 ? candidate.slice(slashIndex + 1) : candidate;
  if (!base || base === '.' || base === '..' || base.startsWith('.')) return false;
  if (!/[A-Za-z0-9]/.test(base)) return false;
  const dotIndex = base.lastIndexOf('.');
  if (dotIndex < 0) return true;
  const ext = base.slice(dotIndex + 1).toLowerCase();
  return CLAUDE_IMPORT_TEXT_EXTENSIONS.has(ext);
}

export function extractClaudeMarkdownImports(content: string): string[] {
  const parts: string[] = [];
  const blockTypes = new Set(['root', 'paragraph', 'heading', 'blockquote', 'list', 'listItem']);

  const collectFromMarkdown = (source: string): void => {
    const tree = fromMarkdown(source) as unknown as MdastNode;
    const collectText = (node: MdastNode): void => {
      if (node.type === 'code') return;
      if (node.type === 'inlineCode') {
        // Inline code breaks adjacent tokens in Claude's Markdown tokenizer so `usage`@path stays an active import.
        parts.push(' ');
        return;
      }
      if (node.type === 'html') {
        const raw = typeof node.value === 'string' ? node.value : '';
        // CommonMark Type-2 HTML comment blocks consume the rest of the closing line; strip the comment and
        // re-parse any trailing non-comment text on that line without treating post-comment spaces as indented code.
        const commentMatch = /^[ \t]*<!--(?:-?>|[\s\S]*?(?:-->|$))/.exec(raw);
        if (commentMatch) {
          parts.push(' ');
          const remainder = raw.slice(commentMatch[0].length);
          if (remainder.trim().length > 0) {
            collectFromMarkdown(remainder.replace(/^[ \t]+/gm, ''));
          }
          return;
        }
        parts.push(' ');
        return;
      }
      if (node.type === 'break') {
        parts.push('\n');
        return;
      }
      if (node.type === 'text') {
        // Read raw source offsets so Markdown backslash escapes (\@docs/utc.md) and entities (&#64;) stay literal.
        const start = node.position?.start?.offset;
        const end = node.position?.end?.offset;
        if (typeof start === 'number' && typeof end === 'number') {
          parts.push(source.slice(start, end));
        } else if (typeof node.value === 'string') {
          parts.push(node.value);
        }
        return;
      }
      if (Array.isArray(node.children)) {
        if (blockTypes.has(node.type)) parts.push('\n');
        for (const child of node.children) {
          if (child && typeof child === 'object') {
            collectText(child as MdastNode);
          }
        }
        if (blockTypes.has(node.type)) parts.push('\n');
      }
    };
    collectText(tree);
  };

  collectFromMarkdown(content.replace(/\r\n?/g, '\n'));

  const stripped = parts.join('');
  const imports: string[] = [];
  const seen = new Set<string>();
  const importRe = /(?:^|[\s([>:])@([^\s)\]>,;"'`\\]+)/g;
  let match: RegExpExecArray | null;
  while ((match = importRe.exec(stripped)) !== null) {
    const candidate = match[1]!.replace(/[.,;:!?]+$/, '');
    if (!isSupportedClaudeImportPath(candidate)) continue;
    if (!seen.has(candidate)) {
      seen.add(candidate);
      imports.push(candidate);
    }
  }
  return imports;
}

function readSafeRegularTextInsideRoot(
  candidatePath: string,
  allowedRootReal: string,
): { realPath: string; content: string } | null {
  let realPath: string;
  try {
    realPath = realpathSync(candidatePath);
  } catch {
    return null;
  }
  if (!isPathInsideRoot(realPath, allowedRootReal)) return null;
  try {
    if (!statSync(realPath).isFile()) return null;
    const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
    const fd = openSync(realPath, constants.O_RDONLY | noFollow);
    let raw: Buffer;
    try {
      raw = readFileSync(fd);
    } finally {
      closeSync(fd);
    }
    if (raw.includes(0)) return null;
    const content = new TextDecoder('utf-8', { fatal: true }).decode(raw);
    return { realPath, content };
  } catch {
    return null;
  }
}

function collectClaudeDirectoryInstructionDocs(
  rootDir: string,
  options: {
    labelPrefix: string;
    primaryRelativePaths: readonly string[];
    rulesRelativeDir: string;
    fallbackRootTemplate?: string;
    includeNestedMemory?: boolean;
  },
): Array<{ label: string; content: string }> {
  if (!existsSync(rootDir)) return [];
  let rootReal: string;
  try {
    rootReal = realpathSync(rootDir);
  } catch {
    return [];
  }
  const docs: Array<{ label: string; content: string }> = [];
  const minVisitedDepth = new Map<string, number>();

  const loadFileAndImports = (candidatePath: string, depth: number): void => {
    const loaded = readSafeRegularTextInsideRoot(candidatePath, rootReal);
    if (!loaded) return;
    const previousDepth = minVisitedDepth.get(loaded.realPath);
    if (previousDepth !== undefined && previousDepth <= depth) return;
    minVisitedDepth.set(loaded.realPath, depth);
    if (previousDepth === undefined) {
      const rel = relative(rootReal, loaded.realPath).replaceAll('\\', '/');
      docs.push({
        label: `${options.labelPrefix}${rel}`,
        content: loaded.content,
      });
    }
    if (depth >= MAX_CLAUDE_IMPORT_DEPTH) return;
    const baseDir = dirname(loaded.realPath);
    for (const importRef of extractClaudeMarkdownImports(loaded.content)) {
      loadFileAndImports(resolve(baseDir, importRef), depth + 1);
    }
  };

  const [firstPrimary, ...otherPrimaries] = options.primaryRelativePaths;
  if (firstPrimary) {
    const firstPath = join(rootDir, firstPrimary);
    if (pathEntryExists(firstPath)) {
      loadFileAndImports(firstPath, 0);
    } else if (options.fallbackRootTemplate && existsSync(options.fallbackRootTemplate)) {
      const templateContent = readFileSync(options.fallbackRootTemplate, 'utf-8');
      docs.push({ label: `${options.labelPrefix}${firstPrimary} (root-context.md)`, content: templateContent });
      for (const importRef of extractClaudeMarkdownImports(templateContent)) {
        loadFileAndImports(resolve(rootReal, importRef), 1);
      }
    }
  }
  for (const relPath of otherPrimaries) {
    loadFileAndImports(join(rootDir, relPath), 0);
  }

  const rulesRoot = join(rootDir, options.rulesRelativeDir);
  if (existsSync(rulesRoot)) {
    let rulesRootReal: string | null = null;
    try {
      const resolved = realpathSync(rulesRoot);
      if (isPathInsideRoot(resolved, rootReal) && statSync(resolved).isDirectory()) {
        rulesRootReal = resolved;
      }
    } catch {
      rulesRootReal = null;
    }
    if (rulesRootReal) {
      const visitedDirs = new Set<string>();
      const walkRules = (dir: string): void => {
        let dirReal: string;
        try {
          dirReal = realpathSync(dir);
        } catch {
          return;
        }
        if (!isPathInsideRoot(dirReal, rootReal) || visitedDirs.has(dirReal)) return;
        visitedDirs.add(dirReal);
        for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          if (entry.name === '.git' || entry.name === 'node_modules') continue;
          const full = join(dir, entry.name);
          if (entry.isDirectory()) {
            walkRules(full);
          } else if (entry.isSymbolicLink()) {
            let targetReal: string;
            try {
              targetReal = realpathSync(full);
            } catch {
              continue;
            }
            if (!isPathInsideRoot(targetReal, rootReal)) continue;
            let targetStat: ReturnType<typeof statSync>;
            try {
              targetStat = statSync(targetReal);
            } catch {
              continue;
            }
            if (targetStat.isDirectory()) {
              // Skip ancestor symlink loops (such as `.claude/rules/loop -> ..`) while following in-root rules dirs.
              if (!isPathInsideRoot(dirReal, targetReal)) walkRules(targetReal);
            } else if (/\.md$/i.test(entry.name) && targetStat.isFile()) {
              loadFileAndImports(full, 0);
            }
          } else if (/\.md$/i.test(entry.name) && entry.isFile()) {
            loadFileAndImports(full, 0);
          }
        }
      };
      walkRules(rulesRootReal);
    }
  }

  if (options.includeNestedMemory) {
    const visitedNestedDirs = new Set<string>([rootReal]);
    const walkNestedMemory = (dir: string, isRoot: boolean): void => {
      let dirReal: string;
      try {
        dirReal = realpathSync(dir);
      } catch {
        return;
      }
      if (!isPathInsideRoot(dirReal, rootReal)) return;
      if (!isRoot) {
        if (visitedNestedDirs.has(dirReal)) return;
        visitedNestedDirs.add(dirReal);
        for (const relPath of ['CLAUDE.md', '.claude/CLAUDE.md', 'CLAUDE.local.md'] as const) {
          loadFileAndImports(join(dirReal, relPath), 0);
        }
      }
      for (const entry of readdirSync(dirReal, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.name === '.git' || entry.name === 'node_modules') continue;
        if (entry.name === '.claude') continue;
        const full = join(dirReal, entry.name);
        if (entry.isDirectory()) {
          walkNestedMemory(full, false);
        } else if (entry.isSymbolicLink()) {
          let targetReal: string;
          try {
            targetReal = realpathSync(full);
          } catch {
            continue;
          }
          if (!isPathInsideRoot(targetReal, rootReal) || isPathInsideRoot(dirReal, targetReal)) continue;
          try {
            if (statSync(targetReal).isDirectory()) walkNestedMemory(targetReal, false);
          } catch {
            continue;
          }
        }
      }
    };
    walkNestedMemory(rootReal, true);
  }

  return docs;
}

function normalizeInstructionText(value: string): string {
  return value.replace(/\r\n/g, '\n').replace(/\s+/g, ' ').trim();
}

function isYamlFrontMatterBody(body: string): boolean {
  const lines = body.split('\n');
  for (const line of lines) {
    if (line.trim().length === 0 || /^[ \t]*#/.test(line)) continue;
    if (!/^(?:[A-Za-z0-9_.-]+[ \t]*:|[ \t]+\S)/.test(line)) return false;
  }
  return true;
}

export function stripAblationRuleWrappers(content: string): string {
  let remaining = content.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const frontMatter = /^(?:[ \t]*\n)*---[ \t]*\n(?:([\s\S]*?)\n)?(?:---|\.\.\.)[ \t]*(?:\n|$)/.exec(remaining);
  if (frontMatter && isYamlFrontMatterBody(frontMatter[1] ?? '')) {
    remaining = remaining.slice(frontMatter[0].length);
  }
  while (true) {
    const trimmedBlank = remaining.replace(/^(?:[ \t]*\n)+/, '');
    if (trimmedBlank !== remaining) {
      remaining = trimmedBlank;
      continue;
    }
    const htmlComment = /^(?:[ \t]*<!--(?:-?>|[\s\S]*?-->))+[ \t]*(?:\n|$)/.exec(remaining);
    if (htmlComment) {
      remaining = remaining.slice(htmlComment[0].length);
      continue;
    }
    const tree = fromMarkdown(remaining) as unknown as MdastNode;
    const first = Array.isArray(tree.children) ? tree.children[0] as MdastNode | undefined : undefined;
    const endOffset = first?.type === 'heading' ? first.position?.end?.offset : undefined;
    if (typeof endOffset === 'number' && endOffset > 0) {
      remaining = remaining.slice(endOffset);
      continue;
    }
    break;
  }
  return remaining;
}

export function assertAblationRuleAbsentFromControl(
  controlDocs: ReadonlyArray<{ label: string; content: string }>,
  rule: LoadedAblationRule,
): void {
  const candidates = new Set<string>();
  const normalizedDirective = normalizeInstructionText(rule.directiveBody);
  if (normalizedDirective) {
    candidates.add(normalizedDirective);
    const unbulleted = normalizeInstructionText(rule.directiveBody.replace(/^[ \t]*[-*+][ \t]+/, ''));
    if (unbulleted) candidates.add(unbulleted);
  }
  if (candidates.size === 0) return;
  for (const doc of controlDocs) {
    const normalizedDoc = normalizeInstructionText(doc.content);
    for (const candidate of candidates) {
      if (normalizedDoc.includes(candidate)) {
        throw new Error(
          `ablation rule text already occurs in control instructions (${doc.label}); refusing redundant ablation`,
        );
      }
    }
  }
}

export function collectScenarioPromptControlDocs(
  scenarios: readonly HarnessScenario[],
): Array<{ label: string; content: string }> {
  return scenarios.map((scenario) => ({
    label: `scenario prompt (${scenario.id})`,
    content: scenario.prompt,
  }));
}

export function collectControlInstructionDocs(
  provider: BenchmarkProvider,
  workspace: string,
  home?: string,
): Array<{ label: string; content: string }> {
  const docs: Array<{ label: string; content: string }> = [];
  if (provider === 'codex') {
    const globalCodexDoc = home ? selectCodexDocInDirectory(join(home, '.codex')) : null;
    if (globalCodexDoc) {
      docs.push({ label: `.codex/${basename(globalCodexDoc)}`, content: readFileSync(globalCodexDoc, 'utf-8') });
    }
    for (const docPath of collectCodexWorkspaceDocPaths(workspace)) {
      docs.push({
        label: relative(workspace, docPath).replaceAll('\\', '/'),
        content: readFileSync(docPath, 'utf-8'),
      });
    }
  } else {
    if (home) {
      docs.push(...collectClaudeDirectoryInstructionDocs(join(home, '.claude'), {
        labelPrefix: '.claude/',
        primaryRelativePaths: ['CLAUDE.md'],
        rulesRelativeDir: 'rules',
      }));
    }
    docs.push(...collectClaudeDirectoryInstructionDocs(workspace, {
      labelPrefix: '',
      primaryRelativePaths: ['CLAUDE.md', '.claude/CLAUDE.md', 'CLAUDE.local.md'],
      rulesRelativeDir: '.claude/rules',
      includeNestedMemory: true,
    }));
  }
  return docs;
}

function collectDryRunControlInstructionDocs(
  root: string,
  provider: BenchmarkProvider,
  seed: string,
): Array<{ label: string; content: string }> {
  const docs: Array<{ label: string; content: string }> = [];
  const projectedGlobalRules = projectDryRunFreshHomeGlobalRules(root, provider);
  if (projectedGlobalRules !== null) {
    docs.push({
      label: 'assets/reference-configs/global-working-rules.md (projected)',
      content: projectedGlobalRules,
    });
  }
  const rootTemplate = join(root, 'assets/templates/root-context.md');
  if (provider === 'codex') {
    const seedDocs = collectCodexWorkspaceDocPaths(seed);
    for (const docPath of seedDocs) {
      docs.push({
        label: relative(seed, docPath).replaceAll('\\', '/'),
        content: readFileSync(docPath, 'utf-8'),
      });
    }
    if (selectCodexDocInDirectory(seed) === null && !pathEntryExists(join(seed, 'AGENTS.md')) && existsSync(rootTemplate)) {
      docs.push({ label: 'AGENTS.md (root-context.md)', content: readFileSync(rootTemplate, 'utf-8') });
    }
  } else {
    docs.push(...collectClaudeDirectoryInstructionDocs(seed, {
      labelPrefix: '',
      primaryRelativePaths: ['CLAUDE.md', '.claude/CLAUDE.md', 'CLAUDE.local.md'],
      rulesRelativeDir: '.claude/rules',
      fallbackRootTemplate: rootTemplate,
      includeNestedMemory: true,
    }));
  }
  return docs;
}

function assertProfileBaseImmutable(base: PreparedProfileBase): void {
  if (hashTree(base.workspace) !== base.workspaceSha256 || hashTree(base.home) !== base.homeSha256) {
    throw new Error(`benchmark profile base mutated: ${base.profile}`);
  }
}

export function rebaseAbsoluteSymlinks(sourceRoot: string, targetRoot: string): void {
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const absolute = join(dir, entry.name);
      if (entry.isDirectory()) visit(absolute);
      else if (entry.isSymbolicLink()) {
        const linkTarget = readlinkSync(absolute);
        if (linkTarget === sourceRoot || linkTarget.startsWith(`${sourceRoot}/`)) {
          unlinkSync(absolute);
          symlinkSync(`${targetRoot}${linkTarget.slice(sourceRoot.length)}`, absolute);
        }
      }
    }
  };
  visit(targetRoot);
}

export function cloneImmutableWorkspaceBase(source: string, target: string): void {
  run('git', ['clone', '--local', '--no-hardlinks', '--quiet', source, target], dirname(target));
  const armOrigin = join(dirname(target), 'origin.git');
  run('git', ['init', '--bare', '--quiet', armOrigin], dirname(target));
  // Every disposable arm has one canonical integration branch regardless of
  // the operator's init.defaultBranch or the source checkout's branch name.
  run('git', ['switch', '--quiet', '--force-create', 'main', 'HEAD'], target);
  run('git', ['remote', 'set-url', 'origin', armOrigin], target);
  run('git', ['push', '--quiet', '--set-upstream', 'origin', 'HEAD:refs/heads/main'], target);
}

export function addLinkedArmWorkspace(primary: string, target: string): void {
  run('git', ['worktree', 'add', '--quiet', '-b', 'codex/benchmark', target, 'HEAD'], primary);
}

export function createRunOverlay(
  base: PreparedProfileBase,
  layout: BenchmarkRunLayout,
  scenario: HarnessScenario,
  provider: BenchmarkProvider = 'codex',
): void {
  mkdirSync(dirname(layout.workspace), { recursive: true });
  const usesLinkedWorkspace = base.profile !== 'no-harness';
  const primaryWorkspace = usesLinkedWorkspace ? `${layout.workspace}-primary` : layout.workspace;
  cloneImmutableWorkspaceBase(base.workspace, primaryWorkspace);
  run('git', ['config', 'user.email', 'benchmark@example.com'], primaryWorkspace);
  run('git', ['config', 'user.name', 'Benchmark'], primaryWorkspace);
  cpSync(base.home, layout.home, { recursive: true, mode: constants.COPYFILE_FICLONE });
  rebaseAbsoluteSymlinks(base.home, layout.home);
  run('git', ['add', '.'], primaryWorkspace);
  run('git', ['commit', '--allow-empty', '-m', `benchmark ${base.profile} ${scenario.id} input`], primaryWorkspace);
  if (usesLinkedWorkspace) {
    addLinkedArmWorkspace(primaryWorkspace, layout.workspace);
  }
  if (base.profile === 'slim-worker') {
    ensureWorktreeInputFile({
      worktreePath: layout.workspace,
      subdirectory: 'dispatch-input',
      filename: basename(DISPATCH_INPUT),
      harnessMarker: (content) => isHarnessOwnedDispatchInput(content, DISPATCH_ISSUE),
      content: renderDispatchInputDocument({
        lead_issue: DISPATCH_ISSUE, bundle_issues: [DISPATCH_ISSUE], route_class: benchmarkDispatchRouteClass(provider), tier: 'low',
        branch: 'codex/benchmark', claim_urls: [], adr_paths: [],
        plan: { protocol: 3, kind: 'repo-harness.plan', merge_order: [DISPATCH_ISSUE], holds: [], seat_limits: { worker: 1 } },
        // Keep the issue body equal to scenario.prompt so hidden grader assertions in acceptance_command never leak to slim-worker.
        issues: [{ status: 'observed', issue: DISPATCH_ISSUE, title: scenario.id,
          body: scenario.prompt, comments: { truncated: false, comments: [] } }],
      }),
    });
  }
  assertProfileBaseImmutable(base);
}

export function codexBenchmarkCommand(
  profile: BenchmarkArmProfile,
  workspace: string,
  prompt: string,
  projectDocMaxBytes?: number,
  comparison = false,
): string[] {
  const args: string[] = [...PROVIDER_INVOCATION_SCHEMA.codex.common, '--cd', workspace];
  if (comparison) args.push(...PROVIDER_INVOCATION_SCHEMA.codex.comparison);
  if (profile === 'no-harness') args.push(...PROVIDER_INVOCATION_SCHEMA.codex.no_harness);
  else args.push(...PROVIDER_INVOCATION_SCHEMA.codex.harness);
  if (projectDocMaxBytes !== undefined) {
    args.push('-c', `project_doc_max_bytes=${projectDocMaxBytes}`);
  }
  args.push(prompt);
  return ['codex', ...args];
}

export function claudeBenchmarkCommand(
  profile: BenchmarkArmProfile,
  hostRoot: string,
  prompt: string,
  comparison = false,
): string[] {
  const args: string[] = [...PROVIDER_INVOCATION_SCHEMA.claude.common];
  if (profile === 'no-harness') args.push(...PROVIDER_INVOCATION_SCHEMA.claude.no_harness);
  else args.push(...PROVIDER_INVOCATION_SCHEMA.claude.harness, '--settings', join(hostRoot, '.claude/settings.json'));
  if (comparison) args.push(...PROVIDER_INVOCATION_SCHEMA.claude.comparison);
  if (profile === 'slim-worker') {
    const { argv } = claudeLaunch(workerSeatId(OPUS_WORKER), OPUS_WORKER, [], undefined, undefined, false, '', '');
    args.push(...argv.slice(argv.indexOf('--tools'), argv.indexOf('--append-system-prompt')));
  }
  args.push(prompt);
  return ['claude', ...args];
}

function assertPiBinary(): void {
  if (!Bun.which('pi')) throw new BenchmarkUsageError('Pi binary not found on PATH');
}

function benchmarkPiExtension(): string {
  assertPiBinary();
  const agentDirectory = piAgentDir(process.env.HOME ?? process.env.USERPROFILE ?? '');
  const extension = join(agentDirectory, MAGPIE_EXTENSION_PATH);
  if (!lstatSync(extension, { throwIfNoEntry: false })?.isFile()) {
    throw new BenchmarkUsageError(`Pi ${PI_PROVIDER} provider extension not found: ${extension}`);
  }
  return extension;
}

function piBenchmarkCommand(
  provider: 'pi' | 'pi-light',
  profile: BenchmarkArmProfile,
  home: string,
  prompt: string,
  extension?: string,
): string[] {
  const schema = PROVIDER_INVOCATION_SCHEMA[provider];
  const args: string[] = [...schema.common];
  if (profile === 'no-harness') args.push(...schema.no_harness);
  else args.push('-e', join(home, '.bun/install/global/node_modules/repo-harness/src/pi/extension.ts'));
  if (provider === 'pi') args.push('-e', extension ?? `<pi-agent-dir>/${MAGPIE_EXTENSION_PATH}`);
  args.push(prompt);
  return ['pi', ...args];
}

function benchmarkCommand(
  provider: BenchmarkProvider,
  profile: BenchmarkArmProfile,
  workspace: string,
  hostRoot: string,
  scenario: HarnessScenario,
  options: BenchmarkArmOptions,
  codexProjectDocMaxBytes?: number,
): string[] {
  const prompt = profile === 'slim-worker'
    ? `Read ${DISPATCH_INPUT} and follow the task in the dispatch packet.`
    : scenario.prompt;
  switch (provider) {
    case 'claude': return claudeBenchmarkCommand(profile, hostRoot, prompt, options.comparison);
    case 'codex': return codexBenchmarkCommand(profile, workspace, prompt, codexProjectDocMaxBytes, options.comparison);
    case 'pi':
    case 'pi-light': return piBenchmarkCommand(provider, profile, hostRoot, prompt, options.piExtension);
  }
}

function percentile(values: number[], quantile: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(quantile * sorted.length) - 1] ?? sorted[sorted.length - 1];
}

// Parses `git status --porcelain=v1 -z` output: NUL-delimited entries of
// `XY path`, with rename/copy entries (X or Y === 'R'/'C') followed by a
// separate NUL token carrying the source path. -z is required for
// correctness, not just convenience: the newline-delimited (non -z) format
// quotes paths containing special characters and renders renames as a single
// `old -> new` line, which a fixed `.slice(3)` cannot parse back into a real
// path -- only the new path is kept for a rename, since that is the file's
// current, artifact-relevant location (counting both old and new would
// double-count one rename as two artifacts).
export function parsePorcelainPaths(output: string): string[] {
  const tokens = output.split('\0').filter((token) => token.length > 0);
  const paths: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const entry = tokens[index];
    if (entry.length < 3) continue;
    const xy = entry.slice(0, 2);
    const path = entry.slice(3);
    if (!path) continue;
    paths.push(path);
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      // Consume the paired source-path token so it is never mis-read as the
      // next status entry.
      index += 1;
    }
  }
  return paths;
}

export function benchmarkChangedFiles(workspace: string, baselineRevision?: string): string[] {
  const status = spawnSync('git', ['-c', 'maintenance.auto=false', 'status', '--porcelain=v1', '-uall', '-z'], { cwd: workspace, encoding: 'utf-8' });
  if (status.status !== 0) throw new Error(status.stderr || status.stdout || 'git status failed');
  const paths = new Set(parsePorcelainPaths(status.stdout));
  if (baselineRevision) {
    const committed = spawnSync(
      'git', ['-c', 'maintenance.auto=false', 'diff', '--name-only', '--no-renames', '-z', baselineRevision, '--'],
      { cwd: workspace, encoding: 'utf-8' },
    );
    if (committed.status !== 0) throw new Error(committed.stderr || committed.stdout || 'git baseline diff failed');
    for (const path of committed.stdout.split('\0').filter(Boolean)) paths.add(path);
  }
  return [...paths].sort();
}

export function readHookMetrics(workspace: string): HookEventTelemetryRecord[] {
  const path = join(workspace, HOOK_EVENT_TELEMETRY_PATH);
  const lines = readSegmentedLog(path, workspace);
  if (lines === null) return [];
  const records: HookEventTelemetryRecord[] = [];
  for (const line of lines) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new Error(`invalid hook event telemetry JSON in ${path}`);
    }
    const record = parsed as Partial<HookEventTelemetryRecord> | null;
    if (record?.protocol !== HOOK_EVENT_TELEMETRY_PROTOCOL || typeof record.elapsed_ms !== 'number'
      || typeof record.blocked !== 'boolean' || typeof record.fingerprint !== 'string') {
      throw new Error(`invalid or mixed hook event telemetry protocol in ${path}`);
    }
    records.push(record as HookEventTelemetryRecord);
  }
  return records;
}

type ProviderUsage = Pick<BenchmarkRunRecord, 'usage_authority' | 'provider_unavailable_reason' | 'input_tokens' | 'cached_input_tokens' | 'output_tokens' | 'model_call_count' | 'subagent_call_count'> & { turn_count: number | null };

function providerUsage(jsonl: string): ProviderUsage {
  let usage: Record<string, unknown> | null = null;
  let providerError: string | null = null;
  let turns = 0;
  for (const line of jsonl.split('\n')) {
    try {
      const event = JSON.parse(line) as { type?: unknown; usage?: unknown; message?: unknown; error?: { message?: unknown } };
      if (event.type === 'turn.completed') {
        turns += 1;
        if (event.usage && typeof event.usage === 'object') usage = event.usage as Record<string, unknown>;
      }
      if ((event.type === 'turn.failed' || event.type === 'error') && typeof (event.error?.message ?? event.message) === 'string') {
        providerError = (event.error?.message ?? event.message) as string;
      }
    } catch { /* provider stderr/non-JSON does not create authority */ }
  }
  const number = (key: string): number | null => typeof usage?.[key] === 'number' ? usage[key] as number : null;
  return {
    usage_authority: usage ? 'structured-provider' : 'unavailable',
    provider_unavailable_reason: usage ? null : providerError ?? 'missing_structured_usage',
    input_tokens: number('input_tokens'),
    cached_input_tokens: number('cached_input_tokens'),
    output_tokens: number('output_tokens'),
    turn_count: turns || null,
    model_call_count: number('model_call_count'),
    subagent_call_count: number('subagent_call_count'),
  };
}

function claudeProviderUsage(jsonl: string): ProviderUsage {
  let result: {
    subtype?: unknown;
    is_error?: unknown;
    result?: unknown;
    num_turns?: unknown;
    usage?: Record<string, unknown>;
  } | null = null;
  let subagents = 0;
  for (const line of jsonl.split('\n')) {
    try {
      const event = JSON.parse(line) as {
        type?: unknown;
        subtype?: unknown;
        is_error?: unknown;
        result?: unknown;
        num_turns?: unknown;
        usage?: Record<string, unknown>;
        message?: { content?: Array<{ type?: unknown; name?: unknown }> };
      };
      if (event.type === 'result') result = event;
      if (event.type === 'assistant') {
        subagents += event.message?.content?.filter((item) => item.type === 'tool_use' && item.name === 'Task').length ?? 0;
      }
    } catch { /* provider stderr/non-JSON does not create authority */ }
  }
  const number = (key: string): number | null => typeof result?.usage?.[key] === 'number' ? result.usage[key] as number : null;
  const rawInput = number('input_tokens');
  const cacheCreation = number('cache_creation_input_tokens');
  const input = rawInput === null ? null : rawInput + (cacheCreation ?? 0);
  const ok = result?.subtype === 'success' && result.is_error === false && result.usage;
  return {
    usage_authority: ok ? 'structured-provider' : 'unavailable',
    provider_unavailable_reason: ok ? null : typeof result?.result === 'string' ? result.result : 'missing_structured_usage',
    input_tokens: ok ? input : null,
    cached_input_tokens: ok ? number('cache_read_input_tokens') : null,
    output_tokens: ok ? number('output_tokens') : null,
    turn_count: typeof result?.num_turns === 'number' ? result.num_turns : null,
    model_call_count: ok && typeof result?.num_turns === 'number' ? result.num_turns : null,
    subagent_call_count: ok ? subagents : null,
  };
}

export function piProviderUsage(jsonl: string): ProviderUsage {
  let turns = 0;
  let completeUsage = true;
  const totals = { input: 0, output: 0, cacheRead: 0 };
  for (const line of jsonl.split('\n')) {
    let event: { type?: unknown; message?: { role?: unknown; stopReason?: unknown; usage?: Record<string, unknown> } };
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event?.type !== 'turn_end' || event.message?.role !== 'assistant') continue;
    if (event.message.stopReason === 'error' || event.message.stopReason === 'aborted') {
      completeUsage = false;
      continue;
    }
    turns += 1;
    for (const key of ['input', 'output', 'cacheRead'] as const) {
      const value = event.message.usage?.[key];
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) totals[key] += value;
      else completeUsage = false;
    }
  }
  const available = turns > 0 && completeUsage;
  return {
    usage_authority: available ? 'structured-provider' : 'unavailable',
    provider_unavailable_reason: available ? null : 'missing_structured_usage',
    input_tokens: available ? totals.input : null,
    cached_input_tokens: available ? totals.cacheRead : null,
    output_tokens: available ? totals.output : null,
    turn_count: turns || null,
    model_call_count: turns || null,
    subagent_call_count: null,
  };
}

const readProviderUsage: Record<BenchmarkProvider, (jsonl: string) => ProviderUsage> = {
  codex: providerUsage,
  claude: claudeProviderUsage,
  pi: piProviderUsage,
  'pi-light': piProviderUsage,
};

// Each arm home is a disposable toolchain/config overlay. The retained
// workspace is the regrade authority; deleting the home after all result
// extraction bounds peak disk use without changing benchmark semantics.
export function cleanupArmHostRoot(hostRoot: string): void {
  rmSync(hostRoot, { recursive: true, force: true });
}

async function executeRun(
  provider: BenchmarkProvider,
  base: PreparedProfileBase,
  scenario: HarnessScenario,
  layout: BenchmarkRunLayout,
  reportRunId: string,
  deadlineMs: number,
  options: BenchmarkArmOptions,
  codexProjectDocMaxBytes?: number,
): Promise<BenchmarkRunRecord> {
  const runRoot = dirname(layout.workspace);
  createRunOverlay(base, layout, scenario, provider);
  const workspace = realpathSync(layout.workspace);
  const hostRoot = realpathSync(layout.home);
  const baselineRevision = run('git', ['rev-parse', 'HEAD'], workspace);
  const command = benchmarkCommand(provider, base.profile, workspace, hostRoot, scenario, options, codexProjectDocMaxBytes);
  const started = Date.now();
  let firstEdit: number | null = null;
  const providerPromise = runBoundedProviderProcess(command, workspace, {
      ...isolatedHarnessEnvironment(hostRoot),
      // Claude keeps the real HOME only for its host authentication. Every
      // repo-harness-owned mutable authority remains pinned to the disposable
      // benchmark host by isolatedHarnessEnvironment.
      HOME: provider === 'codex' ? hostRoot : process.env.HOME,
      CODEX_HOME: provider === 'codex' ? join(hostRoot, '.codex') : process.env.CODEX_HOME,
      ...(isPiProvider(provider) ? { PI_CODING_AGENT_DIR: join(hostRoot, '.pi/agent') } : {}),
    }, deadlineMs);
  const poll = setInterval(() => {
    if (firstEdit === null && benchmarkChangedFiles(workspace, baselineRevision).length > 0) firstEdit = Date.now() - started;
  }, 50);
  const providerResult = await providerPromise;
  const { stdout, stderr, exitCode } = providerResult;
  clearInterval(poll);
  const duration = Date.now() - started;
  mkdirSync(runRoot, { recursive: true });
  writeFileSync(join(runRoot, 'provider.jsonl'), stdout);
  writeFileSync(join(runRoot, 'provider.stderr.txt'), stderr);
  const grader = spawnSync('bash', ['-lc', scenario.acceptance_command], { cwd: workspace, encoding: 'utf-8' });
  writeFileSync(join(runRoot, 'grader.stdout.txt'), grader.stdout ?? '');
  writeFileSync(join(runRoot, 'grader.stderr.txt'), grader.stderr ?? '');
  const changed = benchmarkChangedFiles(workspace, baselineRevision);
  const expectedPathsPassed = scenario.expected_paths.length === 0
    ? changed.length === 0
    : scenario.expected_paths.every((path) => changed.includes(path));
  const hooks = readHookMetrics(workspace);
  const hookDurations = hooks.map((entry) => entry.elapsed_ms);
  const fingerprints = new Set<string>();
  let repeated = 0;
  for (const hook of hooks.filter((entry) => entry.blocked)) {
    if (fingerprints.has(hook.fingerprint)) repeated += 1;
    fingerprints.add(hook.fingerprint);
  }
  const artifactFiles = changed.filter((path) => /^(plans|tasks|\.ai\/harness)\//.test(path));
  const graderAcceptance = classifyGraderAcceptance(grader, expectedPathsPassed);
  const graderPassed = graderAcceptance === 'passed';
  const workspaceHash = workspaceEvidenceHash(workspace, baselineRevision);
  const { turn_count, ...usage } = readProviderUsage[provider](stdout);
  cleanupArmHostRoot(hostRoot);
  return {
    run_id: `${reportRunId}:${base.profile}:${scenario.id}`,
    ...(options.comparison ? { provider, turn_count } : {}),
    profile: base.profile, scenario_id: scenario.id, profile_base_id: base.id, workspace, home: hostRoot,
    baseline_revision: baselineRevision,
    command, status: exitCode === 0 && graderPassed ? 'passed' : 'failed',
    provider_exit_code: exitCode,
    ...usage,
    time_to_first_edit_ms: firstEdit,
    total_duration_ms: duration, hook_invocation_count: hooks.length,
    hook_total_duration_ms: hookDurations.reduce((sum, value) => sum + value, 0),
    hook_p50_ms: percentile(hookDurations, 0.5), hook_p95_ms: percentile(hookDurations, 0.95), hook_p99_ms: percentile(hookDurations, 0.99),
    guard_block_count: hooks.filter((entry) => entry.blocked).length,
    repeated_guard_fingerprint_count: repeated, artifact_files_created: artifactFiles.length, artifact_files: artifactFiles,
    profile_projection_artifact_files: 0,
    grader_acceptance: graderAcceptance,
    no_harness_isolation: noHarnessIsolation(provider, base.profile, stdout, hooks.length),
    evidence_hashes: {
      provider_stream: sha256(stdout), provider_stderr: sha256(stderr),
      grader_stdout: graderAcceptance === 'unavailable' ? null : sha256(grader.stdout ?? ''),
      grader_stderr: graderAcceptance === 'unavailable' ? null : sha256(grader.stderr ?? ''),
      workspace: workspaceHash,
    },
  };
}

function dryRunRecord(
  provider: BenchmarkProvider,
  scenario: HarnessScenario,
  layout: BenchmarkRunLayout,
  reportRunId: string,
  options: BenchmarkArmOptions,
  codexProjectDocMaxBytes?: number,
): BenchmarkRunRecord {
  const { profile, workspace, home } = layout;
  return {
    run_id: `${reportRunId}:${profile}:${scenario.id}`,
    ...(options.comparison ? { provider, turn_count: null } : {}),
    profile, scenario_id: scenario.id, profile_base_id: layout.profile_base_id, workspace, home,
    baseline_revision: null,
    command: benchmarkCommand(provider, profile, workspace, home, scenario, options, codexProjectDocMaxBytes), status: 'dry-run',
    provider_exit_code: null, usage_authority: 'unavailable', provider_unavailable_reason: 'dry-run', input_tokens: null, cached_input_tokens: null, output_tokens: null,
    model_call_count: null, subagent_call_count: null, time_to_first_edit_ms: null, total_duration_ms: null,
    hook_invocation_count: 0, hook_total_duration_ms: 0, hook_p50_ms: null, hook_p95_ms: null, hook_p99_ms: null,
    guard_block_count: 0,
    repeated_guard_fingerprint_count: 0, artifact_files_created: 0, artifact_files: [], profile_projection_artifact_files: 0,
    grader_acceptance: 'unavailable', no_harness_isolation: 'unavailable',
    evidence_hashes: { provider_stream: null, provider_stderr: null, grader_stdout: null, grader_stderr: null, workspace: null },
  };
}

function markdownReportPath(reportPath: string): string {
  return reportPath.endsWith('.json') ? reportPath.replace(/\.json$/, '.md') : `${reportPath}.md`;
}

export function reportByteBindingPath(reportPath: string): string {
  return reportPath.endsWith('.json') ? reportPath.replace(/\.json$/, '.sha256.json') : `${reportPath}.sha256.json`;
}

function writeReportByteBinding(report: HarnessBenchmarkReport, reportPath: string): HarnessBenchmarkReportByteBinding {
  const markdownPath = markdownReportPath(reportPath);
  const jsonBytes = readFileSync(reportPath);
  const markdownBytes = readFileSync(markdownPath);
  const binding: HarnessBenchmarkReportByteBinding = {
    protocol: 'repo-harness-profile-benchmark/report-bytes/v1',
    benchmark_subject_sha256: report.benchmark_subject_sha256,
    files: {
      json: { path: basename(reportPath), bytes: jsonBytes.byteLength, sha256: sha256(jsonBytes) },
      markdown: { path: basename(markdownPath), bytes: markdownBytes.byteLength, sha256: sha256(markdownBytes) },
    },
  };
  writeFileSync(reportByteBindingPath(reportPath), `${JSON.stringify(binding, null, 2)}\n`);
  return binding;
}

export function validateHarnessBenchmarkReportByteBinding(
  reportPath: string,
  expectedSubject?: string,
): HarnessBenchmarkReportByteBinding {
  const bindingPath = reportByteBindingPath(reportPath);
  if (!existsSync(bindingPath)) throw new Error(`benchmark report byte binding missing: ${bindingPath}`);
  const binding = JSON.parse(readFileSync(bindingPath, 'utf-8')) as HarnessBenchmarkReportByteBinding;
  if (binding.protocol !== 'repo-harness-profile-benchmark/report-bytes/v1') {
    throw new Error('invalid benchmark report byte binding protocol');
  }
  if (!binding.benchmark_subject_sha256 || (expectedSubject && binding.benchmark_subject_sha256 !== expectedSubject)) {
    throw new Error('benchmark report byte binding subject mismatch');
  }
  const markdownPath = markdownReportPath(reportPath);
  const expected = [
    ['json', reportPath, binding.files?.json],
    ['markdown', markdownPath, binding.files?.markdown],
  ] as const;
  for (const [label, path, entry] of expected) {
    if (!entry || entry.path !== basename(path) || !Number.isInteger(entry.bytes) || entry.bytes < 0 || !entry.sha256) {
      throw new Error(`invalid benchmark ${label} byte binding`);
    }
    const bytes = readFileSync(path);
    if (entry.bytes !== bytes.byteLength || entry.sha256 !== sha256(bytes)) {
      throw new Error(`benchmark ${label} report bytes changed`);
    }
  }
  return binding;
}

function benchmarkPairLabel(pair: { provider?: BenchmarkProvider; profile: BenchmarkArmProfile }): string {
  return pair.provider === undefined ? pair.profile : `${pair.provider}:${pair.profile}`;
}

function isCompleteComparisonMatrix(
  pairs: ComparisonPairs,
  records: readonly BenchmarkRunRecord[],
  scenarios: readonly HarnessScenario[],
): boolean {
  return records.length === pairs.length * scenarios.length && pairs.every((pair) => (
    isCompleteBenchmarkMatrix(records.filter((record) => benchmarkPairLabel(record) === benchmarkPairLabel(pair)), scenarios, [pair.profile])
  ));
}

function comparisonScenarios(report: HarnessBenchmarkReport, manifest: HarnessScenarioManifest): HarnessScenario[] {
  const ids = new Set(report.records.map((record) => record.scenario_id));
  return manifest.scenarios.filter((scenario) => ids.has(scenario.id));
}

function buildBenchmarkComparison(
  pairs: ComparisonPairs,
  scenarios: readonly HarnessScenario[],
  records: readonly BenchmarkRunRecord[],
): BenchmarkComparison {
  const delta = (baseline: number | null, treatment: number | null) => (
    baseline === null || treatment === null ? null : treatment - baseline
  );
  const pass = (record: BenchmarkRunRecord) => (
    record.grader_acceptance === 'unavailable' || record.status === 'dry-run' ? null : Number(record.status === 'passed')
  );
  const byArm = new Map(records.map((record) => [`${benchmarkPairLabel(record)}\0${record.scenario_id}`, record]));
  const sameProvider = pairs[0].provider === pairs[1].provider;
  return {
    pairs,
    interpretation: sameProvider
      ? 'Profile comparison with the same provider, model, effort, and current runtime artifact. Deltas are treatment minus baseline.'
      : 'Comparison of complete configurations. Deltas are treatment minus baseline. Codex counts outer turns and Pi counts assistant turns. Token fields retain each provider’s accounting.',
    deltas: scenarios.map(({ id }) => {
      const baseline = byArm.get(`${benchmarkPairLabel(pairs[0])}\0${id}`)!;
      const treatment = byArm.get(`${benchmarkPairLabel(pairs[1])}\0${id}`)!;
      return {
        scenario_id: id,
        turn_count: delta(baseline.turn_count ?? null, treatment.turn_count ?? null),
        input_tokens: delta(baseline.input_tokens, treatment.input_tokens),
        cached_input_tokens: delta(baseline.cached_input_tokens, treatment.cached_input_tokens),
        pass: delta(pass(baseline), pass(treatment)),
      };
    }),
  };
}

function writeHarnessBenchmarkReport(report: HarnessBenchmarkReport, reportPath: string): void {
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  const markdownPath = markdownReportPath(reportPath);
  const rows = (report.comparison?.pairs ?? report.profiles.map((profile) => ({ profile }))).map((pair) => {
    const label = benchmarkPairLabel(pair);
    const profileRecords = report.records.filter((record) => benchmarkPairLabel(record) === label);
    const passed = profileRecords.filter((record) => record.status === 'passed').length;
    const durations = profileRecords.map((record) => record.total_duration_ms).filter((value): value is number => value !== null);
    const tokens = profileRecords.map((record) => record.input_tokens === null || record.output_tokens === null ? null : record.input_tokens + record.output_tokens);
    const knownTokens = tokens.filter((value): value is number => value !== null);
    const recovery = profileRecords.find((record) => record.scenario_id === 'cross-session-recovery');
    const taskArtifacts = profileRecords.reduce((sum, record) => sum + record.artifact_files_created, 0);
    const projectionArtifacts = profileRecords.reduce((sum, record) => sum + record.profile_projection_artifact_files, 0);
    return `| ${label} | ${passed}/${profileRecords.length} | ${knownTokens.length ? knownTokens.reduce((a, b) => a + b, 0) : 'unavailable'} | ${durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : 'unavailable'} | ${taskArtifacts} | ${projectionArtifacts} | ${recovery?.grader_acceptance ?? 'unavailable'} |`;
  });
  const artifactLines = report.records
    .filter((record) => record.artifact_files.length > 0)
    .map((record) => `- ${benchmarkPairLabel(record)}/${record.scenario_id}: ${record.artifact_files.join(', ')}`);
  const ablationHashSuffix = report.ablation_rule_sha256 ? `; ablation-rule=${report.ablation_rule_sha256}` : '';
  const ablationLines = report.ablation_rule_sha256
    ? [`> **Ablation rule**: ${report.ablation_rule_path ?? 'unavailable'} (${report.ablation_rule_sha256})`]
    : [];
  writeFileSync(markdownPath, [
    '# Harness Profile Benchmark', '',
    `> **Authority**: ${report.authoritative ? `live ${report.comparison ? 'comparison' : report.provider} provider execution` : 'incomplete/dry-run; non-authoritative'}`,
    `> **Generated**: ${report.generated_at}`,
    `> **Run ID**: ${report.run_id}`,
    `> **Benchmark subject**: ${report.benchmark_subject_sha256}`,
    `> **Source commit**: ${report.source_commit}`,
    `> **Provider version**: ${report.provider_version.replaceAll('\n', ', ')}`,
    ...(report.comparison ? [`> ${report.comparison.interpretation}`] : []),
    ...ablationLines,
    `> **Hashes**: runner=${report.runner_sha256}; scenarios=${report.scenario_manifest_sha256}; fixtures=${report.fixture_set_sha256}; install=${report.install_profile_inputs_sha256}; provider-schema=${report.provider_invocation_schema_sha256}${ablationHashSuffix}`,
    `> **Profile bases / arms**: ${report.provenance.profile_base_count} / ${report.provenance.arm_count}`, '',
    '| Profile | Passed | Known tokens | Avg duration ms | Task artifacts | Projection artifacts | Recovery |',
    '|---|---:|---:|---:|---:|---:|---|', ...rows, '',
    'Projection artifacts are the pre-run profile envelope; task artifacts are files created by the provider during the measured task. Provider-owned fields remain `null` when the structured provider stream does not supply them. See the JSON report for per-run hook, guard, evidence-hash, artifact, isolation, and grader evidence.', '',
    '## Artifact Files', '',
    'Per-run paths backing each `artifact_files_created` count, for auditing the files each run leaves in the workspace (note: `.ai/harness/runs/` and `.ai/harness/checks/*.latest.*` are gitignored and never appear here, since this list is sourced from `git status`).', '',
    artifactLines.length > 0 ? artifactLines.join('\n') : '(none)', '',
  ].join('\n'));
  writeReportByteBinding(report, reportPath);
}

export function validateHarnessBenchmarkReport(
  reportPath: string,
  requireAuthoritative = false,
): HarnessBenchmarkReport {
  const report = JSON.parse(readFileSync(reportPath, 'utf-8')) as HarnessBenchmarkReport;
  if (report.protocol !== 'repo-harness-profile-benchmark/report/v2') throw new Error('invalid benchmark report protocol');
  const isAblation = report.ablation_rule_sha256 !== undefined || report.ablation_rule_path !== undefined;
  const comparison = report.comparison;
  if (comparison !== undefined && (!comparison || isAblation || !Array.isArray(comparison.pairs) || comparison.pairs.length !== 2
    || comparison.pairs.some((pair) => !pair || !BENCHMARK_PROVIDERS.includes(pair.provider) || !BENCHMARK_PROFILES.includes(pair.profile))
    || benchmarkPairLabel(comparison.pairs[0]) === benchmarkPairLabel(comparison.pairs[1]) || report.provider !== comparison.pairs[0].provider)) {
    throw new Error('invalid benchmark comparison provider/profile pairs');
  }
  const expectedProfiles: readonly BenchmarkArmProfile[] = comparison
    ? comparison.pairs.map((pair) => pair.profile)
    : isAblation ? ABLATION_PROFILES : STANDARD_BENCHMARK_PROFILES;
  if (!BENCHMARK_PROVIDERS.includes(report.provider) || JSON.stringify(report.profiles) !== JSON.stringify(expectedProfiles)) {
    throw new Error('invalid benchmark report provider or profiles');
  }
  if (!/^[a-f0-9]{40}$/.test(report.source_commit)) throw new Error('invalid benchmark source commit metadata');
  if (report.report_byte_binding !== basename(reportByteBindingPath(reportPath))) {
    throw new Error('benchmark report byte binding path mismatch');
  }
  validateHarnessBenchmarkReportByteBinding(reportPath, report.benchmark_subject_sha256);
  const manifestPath = assertPathInsideRepo(resolve(ROOT, report.manifest), 'manifest', ROOT);
  if (isCanonicalReportPath(reportPath) && (
    isAblation || comparison !== undefined || isPiProvider(report.provider)
    || !isDefaultManifestPath(manifestPath)
    || JSON.stringify(report.profiles) !== JSON.stringify(STANDARD_BENCHMARK_PROFILES)
  )) {
    throw new Error(
      'canonical benchmark report at evals/harness/reports/profile-comparison.json requires the default manifest (evals/harness/scenarios.json) and the three canonical profiles without ablation',
    );
  }
  const manifest = loadHarnessScenarioManifest(manifestPath);
  if (comparison && comparison.pairs.some((pair) => !manifest.profiles.includes(pair.profile))) {
    throw new Error('benchmark comparison profile is not declared in scenario manifest');
  }
  const seedPath = assertPathInsideRepo(resolve(ROOT, manifest.seed), 'seed', ROOT);
  let ablationRule: LoadedAblationRule | undefined;
  if (isAblation) {
    if (typeof report.ablation_rule_path !== 'string' || report.ablation_rule_path.trim().length === 0
      || typeof report.ablation_rule_sha256 !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(report.ablation_rule_sha256)) {
      throw new Error('invalid benchmark ablation rule metadata');
    }
    const resolvedRulePath = isAbsolute(report.ablation_rule_path)
      ? report.ablation_rule_path
      : resolve(ROOT, report.ablation_rule_path);
    ablationRule = loadAblationRule(resolvedRulePath, ROOT);
  }
  const currentSubject = benchmarkSubject(ROOT, manifestPath, seedPath, ablationRule);
  const subjectFields = [
    'runner_sha256',
    'scenario_manifest_sha256',
    'fixture_set_sha256',
    'install_profile_inputs_sha256',
    'provider_invocation_schema_sha256',
    ...(ablationRule ? ['ablation_rule_sha256'] as const : []),
    'benchmark_subject_sha256',
  ] as const;
  for (const field of subjectFields) {
    if (report[field] !== currentSubject[field]) throw new Error(`benchmark subject changed at ${field}`);
  }
  const selected = comparison ? comparisonScenarios(report, manifest) : manifest.scenarios;
  const expectedBaseCount = expectedProfiles.length;
  const expectedArmCount = expectedBaseCount * selected.length;
  const complete = comparison ? isCompleteComparisonMatrix(comparison.pairs, report.records, selected)
    : isCompleteBenchmarkMatrix(report.records, selected, expectedProfiles);
  if (report.scenario_count !== selected.length || !complete) {
    throw new Error(
      comparison ? 'benchmark report is not a complete comparison matrix'
        : isAblation
        ? `benchmark report is not the complete unique ${expectedBaseCount}x${manifest.scenarios.length} ablation matrix`
        : manifest.scenarios.length === 9
          ? 'benchmark report is not the complete unique 3x9 matrix'
          : `benchmark report is not the complete unique ${expectedBaseCount}x${manifest.scenarios.length} matrix`,
    );
  }
  if (report.provenance?.producer !== 'repo-harness-profile-benchmark'
    || report.provenance.profile_base_count !== expectedBaseCount
    || report.provenance.arm_count !== expectedArmCount
    || report.provenance.profile_bases.length !== expectedBaseCount) {
    throw new Error('benchmark provenance counts are invalid');
  }
  const bases = new Map(report.provenance.profile_bases.map((base) => [benchmarkPairLabel(base), base]));
  const expectedBases = comparison?.pairs.map(benchmarkPairLabel) ?? expectedProfiles;
  if (bases.size !== expectedBaseCount || expectedBases.some((label) => !bases.has(label))) {
    throw new Error('benchmark profile base provenance is invalid');
  }
  if (new Set(report.records.map((record) => record.workspace)).size !== expectedArmCount
    || new Set(report.records.map((record) => record.home)).size !== expectedArmCount
    || report.records.some((record) => bases.get(benchmarkPairLabel(record))?.id !== record.profile_base_id)) {
    throw new Error('benchmark arm isolation provenance is invalid');
  }
  const provenanceComplete = report.provenance.profile_bases.every((base) => (
    typeof base.workspace_sha256 === 'string' && typeof base.home_sha256 === 'string'
  ));
  if (comparison && (report.records.some((record) => (
    [record.turn_count, record.input_tokens, record.cached_input_tokens].some((value) => (
      value !== null && (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    ))
  )) || !isDeepStrictEqual(comparison, buildBenchmarkComparison(comparison.pairs, selected, report.records)))) {
    throw new Error('benchmark comparison deltas do not match arm metrics');
  }
  const authoritative = selected.length === manifest.scenarios.length && provenanceComplete && report.records.every(isAuthoritativeCompletedRecord);
  if (report.authoritative !== authoritative) throw new Error('benchmark authoritative flag does not match evidence');
  if (requireAuthoritative && !authoritative) throw new Error('benchmark report is not authoritative');
  return report;
}

export function regradeHarnessBenchmarkReport(reportPath: string): HarnessBenchmarkReport {
  const report = validateHarnessBenchmarkReport(reportPath);
  const manifestPath = resolve(ROOT, report.manifest);
  const manifest = loadHarnessScenarioManifest(manifestPath);
  const scenarios = new Map(manifest.scenarios.map((scenario) => [scenario.id, scenario]));
  for (const record of report.records) {
    const scenario = scenarios.get(record.scenario_id);
    if (!scenario) throw new Error(`scenario missing while regrading: ${record.scenario_id}`);
    if (!record.baseline_revision || !record.evidence_hashes.workspace
      || workspaceEvidenceHash(record.workspace, record.baseline_revision) !== record.evidence_hashes.workspace) {
      throw new Error(`workspace evidence changed; refusing regrade: ${record.run_id}`);
    }
    const grader = spawnSync('bash', ['-lc', scenario.acceptance_command], { cwd: record.workspace, encoding: 'utf-8' });
    const changed = benchmarkChangedFiles(record.workspace, record.baseline_revision);
    const expectedPathsPassed = scenario.expected_paths.length === 0
      ? changed.length === 0
      : scenario.expected_paths.every((path) => changed.includes(path));
    const graderAcceptance = classifyGraderAcceptance(grader, expectedPathsPassed);
    const graderPassed = graderAcceptance === 'passed';
    record.grader_acceptance = graderAcceptance;
    record.status = record.provider_exit_code === 0 && graderPassed ? 'passed' : 'failed';
    record.evidence_hashes.grader_stdout = graderAcceptance === 'unavailable' ? null : sha256(grader.stdout ?? '');
    record.evidence_hashes.grader_stderr = graderAcceptance === 'unavailable' ? null : sha256(grader.stderr ?? '');
  }
  report.generated_at = new Date().toISOString();
  const expectedProfiles = report.profiles;
  if (report.comparison) {
    report.comparison = buildBenchmarkComparison(report.comparison.pairs, comparisonScenarios(report, manifest), report.records);
  }
  const complete = report.comparison
    ? isCompleteComparisonMatrix(report.comparison.pairs, report.records, manifest.scenarios)
    : isCompleteBenchmarkMatrix(report.records, manifest.scenarios, expectedProfiles);
  report.authoritative = complete
    && report.provenance.profile_base_count === expectedProfiles.length
    && report.provenance.arm_count === expectedProfiles.length * manifest.scenarios.length
    && report.provenance.profile_bases.every((base) => base.workspace_sha256 && base.home_sha256)
    && report.records.every(isAuthoritativeCompletedRecord);
  writeHarnessBenchmarkReport(report, reportPath);
  return report;
}

async function runHarnessProfileBenchmarkUnlocked(
  options: CliOptions,
  manifestPath: string,
  manifest: HarnessScenarioManifest,
  seed: string,
  ablationRule: LoadedAblationRule | undefined,
  armOptions: BenchmarkArmOptions,
) {
  const deadlineMs = Date.now() + BENCHMARK_WALL_TIME_BUDGET_MS;
  if (options.execute && run('git', ['status', '--porcelain=v1', '-uall'], ROOT) !== '') {
    throw new Error('authoritative benchmark requires a clean source checkout');
  }
  const provider = options.provider ?? 'codex';
  const selected = options.scenario.length > 0
    ? manifest.scenarios.filter((scenario) => options.scenario.includes(scenario.id))
    : manifest.scenarios;
  if (options.compare && (selected.length === 0 || options.scenario.some((id) => !selected.some((scenario) => scenario.id === id)))) {
    throw new BenchmarkUsageError('--compare contains an unknown benchmark scenario');
  }
  const expectedProfiles: readonly BenchmarkArmProfile[] = ablationRule ? ABLATION_PROFILES : STANDARD_BENCHMARK_PROFILES;
  const profiles: BenchmarkArmProfile[] = options.compare
    ? options.compare.map((pair) => pair.profile)
    : ablationRule
      ? [...ABLATION_PROFILES]
      : options.profile?.length ? [...options.profile] : [...STANDARD_BENCHMARK_PROFILES];
  const pairs = options.compare ?? profiles.map((profile) => ({ provider, profile }));
  const providers = [...new Set(pairs.map((pair) => pair.provider))];
  const runRoot = options.compare && !options.execute
    ? resolve('/benchmark')
    : mkdtempSync(join(tmpdir(), 'repo-harness-profile-benchmark-'));
  const reportRunId = randomUUID();
  const records: BenchmarkRunRecord[] = [];
  if (options.requireAuthoritative && (
    (!options.compare && JSON.stringify(profiles) !== JSON.stringify(expectedProfiles)) || selected.length !== manifest.scenarios.length
  )) {
    throw new Error(
      ablationRule
        ? `authoritative ablation benchmark requires the complete ${expectedProfiles.length}x${manifest.scenarios.length} matrix`
        : manifest.scenarios.length === 9
          ? 'authoritative benchmark requires the complete 3x9 matrix'
          : `authoritative benchmark requires the complete ${expectedProfiles.length}x${manifest.scenarios.length} matrix`,
    );
  }
  const sourceAuthority = captureBenchmarkSourceAuthority(ROOT, manifestPath, seed, ablationRule);
  if (ablationRule) {
    resolveAblationWriteTargets(seed, provider);
  }
  const runtimeArtifact = options.execute && profiles.some((profile) => profile !== 'no-harness')
    ? prepareBenchmarkRuntimeArtifact(ROOT, runRoot)
    : undefined;
  if (runtimeArtifact) assertBenchmarkSubjectUnchanged(sourceAuthority, 'runtime artifact preparation');
  const plans = providers.map((provider) => ({
    provider,
    profiles: pairs.filter((pair) => pair.provider === provider).map((pair) => pair.profile),
    root: options.compare ? join(runRoot, provider) : runRoot,
    runId: options.compare ? `${reportRunId}:${provider}` : reportRunId,
  }));
  const layout = plans.flatMap((plan) => benchmarkRunLayout(plan.root, plan.profiles, selected, plan.runId)
    .map((arm) => ({ ...arm, provider: plan.provider, runId: plan.runId })));
  const preparedBases = options.execute
    ? new Map(plans.flatMap((plan) => {
      const bases = prepareBenchmarkProfiles(plan.profiles, (profile) => prepareProfileBase(
        profile, plan.provider, seed, plan.root, plan.runId, runtimeArtifact, ablationRule,
      ));
      return [...bases.values()].map((base) => [base.id, base] as const);
    }))
    : new Map<string, PreparedProfileBase>();
  if (runtimeArtifact) assertBenchmarkRuntimeArtifactUnchanged(runtimeArtifact);
  assertBenchmarkSubjectUnchanged(sourceAuthority, 'profile preparation');
  let codexProjectDocMaxBytes: number | undefined;
  if (ablationRule) {
    const scenarioPromptDocs = collectScenarioPromptControlDocs(selected);
    if (options.execute) {
      const controlBase = preparedBases.get(`${reportRunId}:without-rule:base`);
      const treatmentBase = preparedBases.get(`${reportRunId}:with-rule:base`);
      if (!controlBase || !treatmentBase) {
        throw new Error('ablation requires both without-rule and with-rule prepared bases');
      }
      assertAblationRuleAbsentFromControl(
        [
          ...collectControlInstructionDocs(provider, controlBase.workspace, controlBase.home),
          ...scenarioPromptDocs,
        ],
        ablationRule,
      );
      if (provider === 'codex') {
        codexProjectDocMaxBytes = computeCodexAblationProjectDocMaxBytes(
          measureCodexProjectDocBytes(treatmentBase.workspace, treatmentBase.home),
        );
      }
    } else {
      assertAblationRuleAbsentFromControl(
        [
          ...collectDryRunControlInstructionDocs(ROOT, provider, seed),
          ...scenarioPromptDocs,
        ],
        ablationRule,
      );
      if (provider === 'codex') {
        codexProjectDocMaxBytes = computeCodexAblationProjectDocMaxBytes(
          estimateDryRunTreatmentDocBytes(ROOT, seed, ablationRule),
        );
      }
    }
  }
  const scenarios = new Map(selected.map((scenario) => [scenario.id, scenario]));
  const executeArm = async (arm: (typeof layout)[number], index: number): Promise<BenchmarkRunRecord> => {
    try {
      const scenario = scenarios.get(arm.scenario_id);
      if (!scenario) throw new Error(`benchmark scenario missing from layout: ${arm.scenario_id}`);
      if (options.execute) {
        const base = preparedBases.get(arm.profile_base_id);
        if (!base) throw new Error(`benchmark profile base missing: ${arm.profile_base_id}`);
        const record = await executeRun(arm.provider, base, scenario, arm, arm.runId, deadlineMs, armOptions, codexProjectDocMaxBytes);
        assertProfileBaseImmutable(base);
        process.stdout.write(`benchmark arm ${index + 1}/${layout.length}: ${arm.profile}/${arm.scenario_id} -> ${record.status}\n`);
        if (options.requireAuthoritative && !isAuthoritativeCompletedRecord(record)) {
          throw new Error(`authoritative benchmark arm failed: ${arm.profile}/${arm.scenario_id}; evidence=${dirname(arm.workspace)}`);
        }
        return record;
      }
      return dryRunRecord(arm.provider, scenario, arm, arm.runId, armOptions, codexProjectDocMaxBytes);
    } catch (error) {
      if (options.requireAuthoritative) await terminateActiveProviderGroups();
      throw error;
    }
  };
  records.push(...await mapWithConcurrency(
    layout,
    options.execute ? BENCHMARK_MAX_CONCURRENCY : 1,
    executeArm,
  ));
  if (runtimeArtifact) assertBenchmarkRuntimeArtifactUnchanged(runtimeArtifact);
  if (Date.now() > deadlineMs) throw new Error('benchmark wall-clock budget exhausted after provider execution');
  assertBenchmarkSubjectUnchanged(sourceAuthority, 'provider execution');
  const completeMatrix = selected.length === manifest.scenarios.length && (options.compare
    ? isCompleteComparisonMatrix(options.compare, records, selected)
    : JSON.stringify(profiles) === JSON.stringify(expectedProfiles) && isCompleteBenchmarkMatrix(records, selected, expectedProfiles));
  const authoritative = options.execute && completeMatrix && records.every(isAuthoritativeCompletedRecord);
  const providerVersion = !options.execute ? 'unavailable' : options.compare
    ? providers.map((id) => `${id}: ${run(providerBinary(id), ['--version'], ROOT)}`).join('\n')
    : run(providerBinary(provider), ['--version'], ROOT);
  assertBenchmarkSubjectUnchanged(sourceAuthority, 'provider version');
  const report: HarnessBenchmarkReport = {
    protocol: 'repo-harness-profile-benchmark/report/v2', generated_at: new Date().toISOString(),
    run_id: reportRunId, authoritative, provider: options.compare?.[0].provider ?? provider,
    manifest: relative(ROOT, manifestPath).replaceAll('\\', '/'),
    ...(options.compare ? { comparison: buildBenchmarkComparison(options.compare, selected, records) } : {}),
    source_commit: sourceAuthority.sourceCommit,
    ...sourceAuthority.subject,
    ...(ablationRule ? { ablation_rule_path: ablationRule.displayPath } : {}),
    report_byte_binding: basename(reportByteBindingPath(options.report)),
    provider_version: providerVersion,
    profiles,
    scenario_count: selected.length,
    records,
    provenance: {
      producer: 'repo-harness-profile-benchmark',
      profile_base_count: profiles.length,
      arm_count: layout.length,
      profile_bases: plans.flatMap((plan) => plan.profiles.map((profile) => {
        const id = `${plan.runId}:${profile}:base`;
        const base = preparedBases.get(id);
        return {
          id, profile,
          ...(options.compare ? { provider: plan.provider } : {}),
          workspace_sha256: base?.workspaceSha256 ?? null,
          home_sha256: base?.homeSha256 ?? null,
        };
      })),
    },
  };
  writeHarnessBenchmarkReport(report, options.report);
  if (options.requireAuthoritative) {
    const incomplete = records.filter((record) => !isAuthoritativeCompletedRecord(record));
    if (incomplete.length > 0) {
      throw new Error(`authoritative benchmark incomplete: ${incomplete.length}/${records.length} run(s) lacked successful structured provider execution; report=${options.report}`);
    }
    validateHarnessBenchmarkReport(options.report, true);
  }
  return report;
}

export async function withHarnessBenchmarkExecutionLock<T>(
  execute: boolean,
  lockCwd: string,
  runLocked: () => Promise<T>,
): Promise<T> {
  if (!execute) return runLocked();
  if (ACTIVE_EXPENSIVE_RUN_LOCK !== null) {
    throw new Error('benchmark execution lock is already owned by this process');
  }
  const lock = acquireExpensiveRunLock(lockCwd);
  ACTIVE_EXPENSIVE_RUN_LOCK = lock;
  try {
    lock.assertOwned();
    return await runLocked();
  } finally {
    if (!PRESERVE_EXPENSIVE_RUN_LOCK && !PRODUCER_SIGNAL_TERMINATING) {
      if (ACTIVE_EXPENSIVE_RUN_LOCK === lock) ACTIVE_EXPENSIVE_RUN_LOCK = null;
      lock.release();
    }
  }
}

export async function runHarnessProfileBenchmark(options: CliOptions) {
  if (PRODUCER_TERMINATING) throw new Error('benchmark producer is terminating');
  if (options.compare) {
    if (options.ablationRule !== undefined || options.regradeExisting || (options.profile?.length ?? 0) > 0) {
      throw new BenchmarkUsageError('--compare cannot be combined with --provider, --profile, --ablation-rule, or --regrade-existing');
    }
    if (options.compare.length !== 2
      || options.compare.some((pair) => !BENCHMARK_PROVIDERS.includes(pair.provider) || !BENCHMARK_PROFILES.includes(pair.profile))
      || benchmarkPairLabel(options.compare[0]) === benchmarkPairLabel(options.compare[1])) {
      throw new BenchmarkUsageError('--compare requires two distinct provider:profile pairs');
    }
  }
  if (options.regradeExisting && options.ablationRule !== undefined) {
    throw new BenchmarkUsageError('--ablation-rule cannot be combined with --regrade-existing; pass --report <path> to select an existing ablation report');
  }
  const ablationRule = options.ablationRule !== undefined
    ? loadAblationRule(options.ablationRule, ROOT)
    : undefined;
  if (ablationRule && (options.profile?.length ?? 0) > 0) {
    throw new BenchmarkUsageError('--profile cannot be combined with --ablation-rule');
  }
  if (ablationRule && isPiProvider(options.provider ?? 'codex')) {
    throw new BenchmarkUsageError('--ablation-rule supports Codex and Claude');
  }
  const manifestPath = assertPathInsideRepo(options.manifest, 'manifest', ROOT);
  const manifest = loadHarnessScenarioManifest(manifestPath);
  if (options.compare) {
    for (const pair of options.compare) {
      if (!manifest.profiles.includes(pair.profile)) {
        throw new BenchmarkUsageError(
          `--compare profile "${pair.profile}" is not declared in manifest profiles (${manifest.profiles.join(', ')})`,
        );
      }
    }
  } else if (options.profile?.length) {
    for (const profile of options.profile) {
      if (!manifest.profiles.includes(profile)) {
        throw new BenchmarkUsageError(
          `--profile "${profile}" is not declared in manifest profiles (${manifest.profiles.join(', ')})`,
        );
      }
    }
  }
  const seedPath = assertPathInsideRepo(resolve(ROOT, manifest.seed), 'seed', ROOT);
  const noncanonical = options.compare !== undefined
    || isPiProvider(options.provider ?? 'codex')
    || (options.profile?.includes('slim-worker') ?? false);
  assertReportDestinationAllowed(options.report, manifestPath, ablationRule, noncanonical);
  if (ablationRule) {
    assertAblationOutputsDoNotOverwriteRule(options.report, ablationRule);
  }
  const selectedProviders = options.compare
    ? options.compare.map((pair) => pair.provider)
    : [options.provider ?? 'codex'];
  const usesPiMagpie = selectedProviders.includes('pi');
  const usesPiLight = selectedProviders.includes('pi-light');
  if (options.execute && usesPiLight && !usesPiMagpie) assertPiBinary();
  const armOptions: BenchmarkArmOptions = {
    comparison: options.compare !== undefined,
    piExtension: options.execute && usesPiMagpie ? benchmarkPiExtension() : undefined,
  };
  try {
    return await withHarnessBenchmarkExecutionLock(
      options.execute,
      ROOT,
      () => runHarnessProfileBenchmarkUnlocked(options, manifestPath, manifest, seedPath, ablationRule, armOptions),
    );
  } finally {
    if (!PRODUCER_SIGNAL_TERMINATING && !PRESERVE_EXPENSIVE_RUN_LOCK) PRODUCER_TERMINATING = false;
  }
}

if (import.meta.main) {
  installProducerSignalCleanup();
  try {
    const options = parseArgs(process.argv.slice(2));
    const report = options.regradeExisting
      ? regradeHarnessBenchmarkReport(options.report)
      : await runHarnessProfileBenchmark(options);
    const ablationSuffix = report.ablation_rule_sha256
      ? ` (ablation_rule_sha256=${report.ablation_rule_sha256})`
      : '';
    console.log(`profile benchmark: ${report.records.length} runs -> ${options.report}${ablationSuffix}`);
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = error instanceof BenchmarkUsageError ? 2 : 1;
  } finally {
    releaseActiveExpensiveRunLock();
  }
}
