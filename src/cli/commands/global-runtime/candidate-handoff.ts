import { bunGlobalPackageRoot } from "../../installer/skill-projection";
import { existsSync } from "fs";
import { join } from "path";
import type { InstallTargetSpec } from "../install";
import { CANDIDATE_RECONCILIATION_PROTOCOL, CLOUD_MAINTENANCE_HANDOFF_ENV, STAGED_SKILLS_HANDOFF_ENV, assertReceiptSelection, candidatePackageIdentity, encodeCandidateRequest, parseCandidateReceipt, type CandidateReconciliationRequest } from '../candidate-reconciliation';
import { appendOutput, runProcess, withStepName } from './shared';
import type { GlobalRuntimeOptions, GlobalRuntimeResult, GlobalRuntimeStep } from './types';

export const CANDIDATE_RECONCILE_STEP = 'reconcile installed candidate runtime';
export function reconcileWithInstalledCandidate(
  opts: GlobalRuntimeOptions,
  cwd: string,
  bunExecutable: string,
  env: NodeJS.ProcessEnv,
  target: InstallTargetSpec,
): GlobalRuntimeStep {
  const handoff = opts.candidateHandoff;
  if (!handoff) {
    return {
      step: CANDIDATE_RECONCILE_STEP,
      status: 'failed',
      detail: 'candidate reconciliation requires an active parent runtime transaction',
    };
  }
  const candidateRoot = bunGlobalPackageRoot(env);
  if (candidateRoot === null) {
    return { step: CANDIDATE_RECONCILE_STEP, status: 'failed', detail: 'unable to resolve candidate package root' };
  }
  let candidate;
  try {
    candidate = candidatePackageIdentity(candidateRoot);
  } catch (error) {
    return {
      step: CANDIDATE_RECONCILE_STEP,
      status: 'failed',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  const requested = opts.installSpec?.startsWith('repo-harness@') ? opts.installSpec.slice('repo-harness@'.length) : null;
  if (requested && requested !== 'latest' && requested !== 'next' && candidate.version !== requested) {
    return {
      step: CANDIDATE_RECONCILE_STEP,
      status: 'failed',
      detail: `repo-harness version mismatch: expected ${requested}, got ${candidate.version}`,
    };
  }
  const candidateEntrypoint = join(candidate.root, 'src', 'cli', 'index.ts');
  if (!existsSync(candidateEntrypoint)) {
    return {
      step: CANDIDATE_RECONCILE_STEP,
      status: 'failed',
      detail: `candidate entrypoint is missing: ${candidateEntrypoint}`,
    };
  }
  const request: CandidateReconciliationRequest = {
    protocol: CANDIDATE_RECONCILIATION_PROTOCOL,
    transaction_id: handoff.transactionId,
    transaction_backup_root: handoff.transactionBackupRoot,
    parent_token: handoff.parentToken,
    candidate,
    cwd,
    target,
    sync_skill: opts.syncSkill !== false,
    host_adapters: opts.profile !== 'cloud' && opts.hostAdapters !== false,
    external_skills: opts.externalSkills === true,
    obsidian_skills: opts.obsidianSkills === true,
    // Protocol 3 wire field; retired at the next protocol bump.
    codegraph: false,
    report_language: opts.reportLanguage,
    ...(opts.overrides?.length ? { overrides: opts.overrides } : {}),
  };
  const child = runProcess(
    bunExecutable,
    [candidateEntrypoint, '__reconcile-installed-runtime', '--request', encodeCandidateRequest(request)],
    cwd,
    {
      ...env,
      REPO_HARNESS_RUNTIME_RECONCILIATION_PARENT: '1',
      REPO_HARNESS_RUNTIME_RECONCILIATION_TOKEN: handoff.parentToken,
      // Protocol 3 candidates can ignore the optional default-update intent.
      [STAGED_SKILLS_HANDOFF_ENV]: opts.externalSkills === undefined ? handoff.transactionId : undefined,
      // Older protocol 3 candidates reject extra request fields. They can run
      // the host-adapters-off refresh without consuming the maintenance intent.
      [CLOUD_MAINTENANCE_HANDOFF_ENV]: opts.profile === 'cloud' && opts.hostAdapters !== false ? handoff.transactionId : undefined,
    },
  );
  if (child.status === 'failed') return withStepName(child, CANDIDATE_RECONCILE_STEP, `candidate=${candidate.version}`);
  try {
    const receipt = parseCandidateReceipt(child.stdout ?? '');
    if (
      receipt.transaction_id !== handoff.transactionId
      || receipt.candidate_package_root !== candidate.root
      || receipt.candidate_version !== candidate.version
      || receipt.candidate_package_digest !== candidate.package_digest
      || receipt.selected_target !== target
    ) {
      throw new Error('candidate receipt binding mismatch');
    }
    const completeRequired = request.sync_skill && request.host_adapters;
    if (completeRequired && receipt.reconciliation_scope !== 'complete') {
      throw new Error('candidate receipt is partial while full reconciliation was requested');
    }
    if (receipt.reconciliation_scope === 'complete' && receipt.ownership_manifest_digest === null) {
      throw new Error('candidate receipt omitted the ownership ledger digest');
    }
    if (opts.profile === 'cloud' && Object.keys(receipt.adapter_projection_digests).length !== 0) {
      throw new Error('candidate installed hook adapters on the cloud profile');
    }
    assertReceiptSelection(request.overrides, receipt);
    return {
      step: CANDIDATE_RECONCILE_STEP,
      status: 'ok',
      detail: appendOutput(`candidate=${receipt.candidate_version}; scope=${receipt.reconciliation_scope}; receipt=${receipt.route_registry_digest}`, child.stderr),
      stderr: child.stderr,
    };
  } catch (error) {
    return {
      step: CANDIDATE_RECONCILE_STEP,
      status: 'failed',
      detail: error instanceof Error ? error.message : String(error),
      stdout: child.stdout,
      stderr: child.stderr,
    };
  }
}
/** True when the installed candidate process ran the host writes and committed its own install state. */
export function reconciledByCandidate(result: Pick<GlobalRuntimeResult, 'steps'>): boolean {
  return result.steps.some((step) => step.step === CANDIDATE_RECONCILE_STEP);
}
