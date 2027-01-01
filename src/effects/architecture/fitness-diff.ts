// Effects layer for `rh arch snapshot-diff` and `rh arch fitness`.
// Resolves Git refs, loads YAML/JSON policies and architecture-measure reports,
// reads NativeContextExportV2 snapshots via readArchitectureNativeContext,
// and delegates all diff and fitness evaluation to the pure core module.

import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type { NativeContextExportV2 } from 'archctx-contracts';
import {
  archVerifyExitCode,
  diffArchitectureSnapshots,
  evaluateArchitectureFitness,
  FitnessError,
  formatArchitectureFitnessText,
  formatArchitectureSnapshotDiffText,
  parseArchitectureMeasureReport,
  parseFitnessPolicy,
  STANDARD_FITNESS_POLICY,
  type ArchitectureMeasureFactsV1,
  type ArchitectureSnapshotDiffV1,
  type FitnessPolicyV1,
} from '../../core/architecture/arch-verify';
import type { ArchctxProviderOptions } from '../../core/architecture/contracts';
import { ArchctxClientError, type NativeContextSource } from '../../core/architecture/projection';
import { gitSpawnSync } from '../git/runner';
import { readArchitectureNativeContext } from './architecture-read';

export const DEFAULT_FITNESS_POLICY_PATH = '.ai/harness/fitness.yaml';

export interface SnapshotDiffEffectOptions {
  readonly base?: string;
  readonly head?: string;
  readonly worktree?: boolean;
  readonly json?: boolean;
}

export interface FitnessCheckEffectOptions {
  readonly policy?: string;
  readonly preset?: string;
  readonly measure?: string;
  readonly base?: string;
  readonly ref?: string;
  readonly worktree?: boolean;
  readonly json?: boolean;
}

export type ArchitectureFitnessEffectResult =
  | { readonly ok: true; readonly exitCode: 0 | 1 | 2; readonly document: string }
  | { readonly ok: false; readonly exitCode: 2; readonly error: string };

function resolveGitRoot(cwd: string): string | null {
  const result = gitSpawnSync(['-C', cwd, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  const root = result.status === 0 ? result.stdout.trim() : '';
  return root === '' ? null : root;
}

function resolveCommitSha(repoRoot: string, ref: string): string | null {
  if (!ref || /[\x00-\x20]/.test(ref)) return null;
  const result = gitSpawnSync(
    ['-C', repoRoot, 'rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`],
    { encoding: 'utf8' },
  );
  const sha = result.status === 0 ? result.stdout.trim() : '';
  return /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha) ? sha : null;
}

function readContextResult(
  repoRoot: string,
  source: NativeContextSource,
  errorPrefix: string,
  providerOptions: ArchctxProviderOptions,
): { readonly ok: true; readonly context: NativeContextExportV2 } | { readonly ok: false; readonly error: string } {
  try {
    return { ok: true, context: readArchitectureNativeContext(repoRoot, source, providerOptions) };
  } catch (error) {
    if (error instanceof ArchctxClientError) {
      return { ok: false, error: `${error.code}: ${error.providerMessage}` };
    }
    return { ok: false, error: `${errorPrefix}: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function loadPolicyFile(filePath: string): { readonly ok: true; readonly policy: FitnessPolicyV1 } | { readonly ok: false; readonly error: string } {
  let rawText: string;
  try {
    rawText = readFileSync(filePath, 'utf8');
  } catch (error) {
    return { ok: false, error: `fitness_policy_unreadable: ${filePath}: ${error instanceof Error ? error.message : String(error)}` };
  }
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(rawText);
  } catch (error) {
    return { ok: false, error: `fitness_policy_parse_failed: ${filePath}: ${error instanceof Error ? error.message : String(error)}` };
  }
  try {
    return { ok: true, policy: parseFitnessPolicy(parsed) };
  } catch (error) {
    if (error instanceof FitnessError) return { ok: false, error: error.message };
    return { ok: false, error: `fitness_policy_invalid: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function loadMeasureFile(filePath: string): { readonly ok: true; readonly measure: ArchitectureMeasureFactsV1 } | { readonly ok: false; readonly error: string } {
  let rawText: string;
  try {
    rawText = readFileSync(filePath, 'utf8');
  } catch (error) {
    return { ok: false, error: `fitness_measure_unreadable: ${filePath}: ${error instanceof Error ? error.message : String(error)}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    return { ok: false, error: `fitness_measure_invalid: ${filePath}: ${error instanceof Error ? error.message : String(error)}` };
  }
  try {
    return { ok: true, measure: parseArchitectureMeasureReport(parsed) };
  } catch (error) {
    if (error instanceof FitnessError) return { ok: false, error: error.message };
    return { ok: false, error: `fitness_measure_invalid: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** Runs `rh arch snapshot-diff` against a baseline ref and target ref or worktree. */
export function runSnapshotDiffEffect(
  cwd: string,
  options: SnapshotDiffEffectOptions,
  providerOptions: ArchctxProviderOptions = {},
): ArchitectureFitnessEffectResult {
  if (options.base === undefined || options.base.trim() === '') {
    return { ok: false, exitCode: 2, error: 'snapshot_diff_usage: --base <ref> is required' };
  }
  if (options.head !== undefined && options.worktree === true) {
    return { ok: false, exitCode: 2, error: 'snapshot_diff_option_invalid: --head and --worktree cannot be used together' };
  }
  const repoRoot = resolveGitRoot(cwd);
  if (repoRoot === null) {
    return { ok: false, exitCode: 2, error: 'snapshot_diff_usage: not inside a Git worktree' };
  }

  const baseSha = resolveCommitSha(repoRoot, options.base);
  if (baseSha === null) {
    return { ok: false, exitCode: 2, error: `snapshot_diff_ref_invalid: ${options.base}` };
  }

  let targetSource: NativeContextSource;
  if (options.worktree === true) {
    targetSource = { kind: 'worktree' };
  } else {
    const headRef = options.head ?? 'HEAD';
    const headSha = resolveCommitSha(repoRoot, headRef);
    if (headSha === null) {
      return { ok: false, exitCode: 2, error: `snapshot_diff_ref_invalid: ${headRef}` };
    }
    targetSource = { kind: 'ref', commit: headSha };
  }

  const baselineRead = readContextResult(repoRoot, { kind: 'ref', commit: baseSha }, 'snapshot_diff_read_failed', providerOptions);
  if (!baselineRead.ok) return { ok: false, exitCode: 2, error: baselineRead.error };

  const targetRead = readContextResult(repoRoot, targetSource, 'snapshot_diff_read_failed', providerOptions);
  if (!targetRead.ok) return { ok: false, exitCode: 2, error: targetRead.error };

  const diff = diffArchitectureSnapshots(baselineRead.context, targetRead.context);
  const document = options.json ? `${JSON.stringify(diff, null, 2)}\n` : formatArchitectureSnapshotDiffText(diff);
  return { ok: true, exitCode: 0, document };
}

/** Runs `rh arch fitness` against a declarative fitness policy and target ref or worktree. */
export function runFitnessCheckEffect(
  cwd: string,
  options: FitnessCheckEffectOptions,
  providerOptions: ArchctxProviderOptions = {},
): ArchitectureFitnessEffectResult {
  if (options.policy !== undefined && options.preset !== undefined) {
    return { ok: false, exitCode: 2, error: 'fitness_option_invalid: --policy and --preset cannot be used together' };
  }
  if (options.ref !== undefined && options.worktree === true) {
    return { ok: false, exitCode: 2, error: 'fitness_option_invalid: --ref and --worktree cannot be used together' };
  }
  const repoRoot = resolveGitRoot(cwd);
  if (repoRoot === null) {
    return { ok: false, exitCode: 2, error: 'fitness_usage: not inside a Git worktree' };
  }

  let policy: FitnessPolicyV1;
  let policySource: string;
  if (options.policy !== undefined) {
    if (options.policy.trim() === '') {
      return { ok: false, exitCode: 2, error: 'fitness_option_invalid: --policy path must not be empty' };
    }
    const policyPath = isAbsolute(options.policy) ? options.policy : resolve(cwd, options.policy);
    const loaded = loadPolicyFile(policyPath);
    if (!loaded.ok) return { ok: false, exitCode: 2, error: loaded.error };
    policy = loaded.policy;
    policySource = options.policy;
  } else if (options.preset !== undefined) {
    if (options.preset !== 'standard') {
      return { ok: false, exitCode: 2, error: `fitness_preset_unknown: unknown preset "${options.preset}" (supported: standard)` };
    }
    policy = STANDARD_FITNESS_POLICY;
    policySource = 'preset:standard';
  } else {
    const defaultPolicyPath = resolve(repoRoot, DEFAULT_FITNESS_POLICY_PATH);
    if (!existsSync(defaultPolicyPath)) {
      return {
        ok: false,
        exitCode: 2,
        error: `fitness_policy_missing: no policy found at ${DEFAULT_FITNESS_POLICY_PATH}; pass --policy <file> or --preset standard`,
      };
    }
    const loaded = loadPolicyFile(defaultPolicyPath);
    if (!loaded.ok) return { ok: false, exitCode: 2, error: loaded.error };
    policy = loaded.policy;
    policySource = DEFAULT_FITNESS_POLICY_PATH;
  }

  let measure: ArchitectureMeasureFactsV1 | undefined;
  if (options.measure !== undefined) {
    if (options.measure.trim() === '') {
      return { ok: false, exitCode: 2, error: 'fitness_option_invalid: --measure path must not be empty' };
    }
    const measurePath = isAbsolute(options.measure) ? options.measure : resolve(cwd, options.measure);
    const loaded = loadMeasureFile(measurePath);
    if (!loaded.ok) return { ok: false, exitCode: 2, error: loaded.error };
    measure = loaded.measure;
  }

  let targetSource: NativeContextSource;
  if (options.worktree === true) {
    targetSource = { kind: 'worktree' };
  } else {
    const targetRef = options.ref ?? 'HEAD';
    const targetSha = resolveCommitSha(repoRoot, targetRef);
    if (targetSha === null) {
      return { ok: false, exitCode: 2, error: `fitness_ref_invalid: ${targetRef}` };
    }
    targetSource = { kind: 'ref', commit: targetSha };
  }

  let baseSha: string | null = null;
  if (options.base !== undefined) {
    if (options.base.trim() === '') {
      return { ok: false, exitCode: 2, error: 'fitness_option_invalid: --base ref must not be empty' };
    }
    baseSha = resolveCommitSha(repoRoot, options.base);
    if (baseSha === null) {
      return { ok: false, exitCode: 2, error: `fitness_ref_invalid: ${options.base}` };
    }
  }

  const targetRead = readContextResult(repoRoot, targetSource, 'fitness_read_failed', providerOptions);
  if (!targetRead.ok) return { ok: false, exitCode: 2, error: targetRead.error };

  let diff: ArchitectureSnapshotDiffV1 | undefined;
  if (baseSha !== null) {
    const baselineRead = readContextResult(repoRoot, { kind: 'ref', commit: baseSha }, 'fitness_read_failed', providerOptions);
    if (!baselineRead.ok) return { ok: false, exitCode: 2, error: baselineRead.error };
    diff = diffArchitectureSnapshots(baselineRead.context, targetRead.context);
  }

  let report;
  try {
    report = evaluateArchitectureFitness({
      context: targetRead.context,
      policy,
      policySource,
      measure,
      diff,
    });
  } catch (error) {
    if (error instanceof FitnessError) {
      return { ok: false, exitCode: 2, error: `${error.code}: ${error.message}` };
    }
    throw error;
  }
  const document = options.json ? `${JSON.stringify(report, null, 2)}\n` : formatArchitectureFitnessText(report);
  return { ok: true, exitCode: archVerifyExitCode(report.verdict), document };
}
