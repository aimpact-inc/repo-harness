/**
 * `rh security scan` -- read-only checks for identifiable RH-owned
 * hook projections, not native-harness security. It reports findings only; it never mutates host
 * or repo config.
 * `rh security review` -- records findings that the owner reviewed. It changes
 * only `security.reviewed_findings` in `~/.repo-harness/config.json`.
 */

import { FileSyntaxError, parseJsonText } from '../../core/evidence/file-syntax';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isRecord } from '../../core/evidence/is-record';
import { renderJsonObjectUpdate } from '../../core/evidence/json-object-update';
import { sha256Prefixed } from '../../core/evidence/sha256';
import type {
  ScannedFileKind, SecurityFinding, SecurityReviewedExceptionSource, SecurityReviewedFinding, SecurityScannedFile, SecurityScanReport, SecurityStatus,
} from '../../core/security/scan-report';
import { POLICY_ABSENT, isPolicyObject, policyValue } from '../../core/workflow/policy-schema';
import { GlobalConfigurationError, mutateGlobalConfiguration, readGlobalConfiguration } from '../../effects/configuration/global-configuration';
import { readWorkflowPolicyFile } from '../../effects/state/policy-file';
import { buildAntigravityHooks, buildManagedHooks, type HookEntry, type HookHost } from '../installer/managed-entries';
import { antigravityHookCommands } from '../installer/targets/antigravity';
import { ANTIGRAVITY_HOOK_SELECTOR, checkAntigravityPath } from '../../effects/host-config/gate';
import { isRepoHarnessManagedHookCommand } from '../../core/adoption/managed-hook-config';
import { gitToplevel } from '../../effects/git/runner';

export interface SecurityScanOptions {
  cwd?: string;
  home?: string;
}

interface HookCommand {
  type?: string;
  command?: unknown;
}

interface HookConfig {
  hooks?: Record<string, HookEntry[]>;
}

interface SecurityReviewedException {
  filePath: string;
  ruleId: string;
  reason: string;
  group?: string;
  command?: string;
  commandSha256?: string;
  reviewedAt?: string;
  reviewedBy?: string;
}

interface LoadedSecurityReviewedException extends SecurityReviewedException {
  normalizedFilePath: string;
  source: SecurityReviewedExceptionSource;
}

function homeDir(): string {
  return process.env.HOME ?? process.env.USERPROFILE ?? os.homedir();
}

function resolveRepoRoot(cwd: string): string {
  return gitToplevel(cwd) ?? cwd;
}

function readJson(filePath: string): unknown {
  return parseJsonText(fs.readFileSync(filePath, 'utf-8'), filePath);
}

function sanitizeGroupName(name: string): string {
  return /^[A-Za-z0-9._-]{1,64}$/u.test(name) ? name : '(redacted-group)';
}

function normalizeConfigPath(value: string, repoRoot: string, home: string): string {
  if (value === '~') return path.resolve(home);
  if (value.startsWith('~/')) return path.resolve(home, value.slice(2));
  if (path.isAbsolute(value)) return path.resolve(value);
  return path.resolve(repoRoot, value);
}

/** The `~/` form of a path under HOME. The environment chat shows and compares the configuration in this form. */
function homeForm(filePath: string, home: string): string {
  const relative = path.relative(home, filePath);
  return relative === '' || relative.startsWith('..') || path.isAbsolute(relative) ? filePath : `~/${relative.split(path.sep).join('/')}`;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function reviewedExceptionEntries(raw: unknown): unknown[] {
  if (!isRecord(raw)) return [];
  const security = isRecord(raw.security) ? raw.security : undefined;
  if (!security) return [];
  const entries = security.reviewed_findings;
  return Array.isArray(entries) ? entries : [];
}

function repoPolicyReviewedEntries(repoRoot: string): unknown[] {
  const policy = readWorkflowPolicyFile(repoRoot);
  const security = policy.rootIsObject ? policyValue(policy, 'security') : POLICY_ABSENT;
  const entries = isPolicyObject(security) ? policyValue(policy, 'security.reviewed_findings') : POLICY_ABSENT;
  return Array.isArray(entries) ? entries : [];
}

function loadReviewedExceptions(repoRoot: string, home: string): LoadedSecurityReviewedException[] {
  const userConfig = path.join(home, '.repo-harness', 'config.json');
  const sources: Array<{ read: () => unknown[]; source: SecurityReviewedExceptionSource }> = [
    { read: () => repoPolicyReviewedEntries(repoRoot), source: 'repo-policy' },
    { read: () => fs.existsSync(userConfig) ? reviewedExceptionEntries(readJson(userConfig)) : [], source: 'user-config' },
  ];
  const exceptions: LoadedSecurityReviewedException[] = [];
  for (const source of sources) {
    let entries: unknown[];
    try {
      entries = source.read();
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!isRecord(entry)) continue;
      const filePath = asString(entry.filePath);
      const ruleId = asString(entry.ruleId);
      const reason = asString(entry.reason);
      if (!filePath || !ruleId || !reason) continue;
      const command = asString(entry.command);
      const commandSha256 = asString(entry.commandSha256);
      const group = asString(entry.group);
      if (entry.commandSha256 !== undefined && commandSha256 === undefined) continue;
      if (entry.group !== undefined && group === undefined) continue;
      const reviewedAt = asString(entry.reviewedAt);
      const reviewedBy = asString(entry.reviewedBy);
      exceptions.push({
        filePath,
        ruleId,
        reason,
        ...(group ? { group } : {}),
        ...(command ? { command } : {}),
        ...(commandSha256 ? { commandSha256 } : {}),
        ...(reviewedAt ? { reviewedAt } : {}),
        ...(reviewedBy ? { reviewedBy } : {}),
        normalizedFilePath: normalizeConfigPath(filePath, repoRoot, home),
        source: source.source,
      });
    }
  }
  return exceptions;
}

function hookBlocks(config: HookConfig): Array<{ event: string; hook: HookCommand }> {
  const out: Array<{ event: string; hook: HookCommand }> = [];
  for (const [event, blocks] of Object.entries(config.hooks ?? {})) {
    if (!Array.isArray(blocks)) continue;
    for (const block of blocks) {
      const commands = Array.isArray(block?.hooks) ? block.hooks : [];
      for (const hook of commands) out.push({ event, hook });
    }
  }
  return out;
}

/**
 * Exact commands the installer writes for a host. The managed marker inside a
 * command only names its owner; any text can repeat it, so it never exempts.
 */
function generatedHookCommands(host: HookHost | 'antigravity'): ReadonlySet<string> | Error {
  try {
    const commands = host === 'antigravity'
      ? antigravityHookCommands(buildAntigravityHooks(process.env)).map(({ command }) => command)
      : Object.values(buildManagedHooks(host)).flat().flatMap((entry) => entry.hooks.map((hook) => hook.command));
    return new Set(commands);
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

function scanHookConfig(
  findings: SecurityFinding[],
  filePath: string,
  host: HookHost | 'antigravity',
  hostLabel: string,
  project: boolean,
): void {
  if (!fs.existsSync(filePath)) return;

  const antigravity = host === 'antigravity';
  let parsed: unknown;
  try {
    if (antigravity) checkAntigravityPath(filePath);
    parsed = readJson(filePath);
  } catch {
    // No parsed RH ownership evidence. Native configuration errors belong to
    // its native host, not an RH security verdict.
    return;
  }

  const commands = antigravity
    ? Object.entries(isRecord(parsed) ? parsed : {}).flatMap(([name, definition]) =>
      antigravityHookCommands(definition).filter(hook => name === ANTIGRAVITY_HOOK_SELECTOR || isRepoHarnessManagedHookCommand(hook.command))
        .map(hook => ({ ...hook, group: sanitizeGroupName(name) })))
    : hookBlocks(parsed as HookConfig).filter(({ hook }) => isRepoHarnessManagedHookCommand(hook?.command))
      .map(({ event, hook }) => ({ event, command: hook.command, group: undefined }));
  if (commands.length === 0) return;
  const generated = generatedHookCommands(host);
  if (generated instanceof Error) {
    findings.push({
      filePath, ruleId: 'managed-hook-runtime-unavailable', severity: 'fail',
      summary: `${hostLabel} RH-owned hook commands cannot be verified`,
      recommendation: generated.message,
    });
  }
  for (const { event, command, group } of commands) {
    if (typeof command !== 'string' || !command) continue;
    if (!project && !(generated instanceof Error) && generated.has(command) && (!antigravity || group === ANTIGRAVITY_HOOK_SELECTOR)) continue;
    const label = `${hostLabel} ${event} hook${group ? ` (group ${group})` : ''}`;
    findings.push({
      filePath,
      ruleId: project ? 'retired-project-rh-hook' : 'rh-hook-differs',
      severity: 'warn',
      summary: project ? `${label} is an RH artifact at a retired project location` : `${label} differs from the current RH hook projection`,
      recommendation: 'Compare this RH artifact with the current installer projection; native hooks are outside this report.',
      ...(group ? { group } : {}),
      command,
      commandSha256: sha256Prefixed(command),
    });
  }
}

function matchingReviewedException(
  finding: SecurityFinding,
  exceptions: LoadedSecurityReviewedException[],
): LoadedSecurityReviewedException | undefined {
  if (finding.severity !== 'warn') return undefined;
  const findingFilePath = path.resolve(finding.filePath);
  return exceptions.find((entry) => {
    if (entry.normalizedFilePath !== findingFilePath) return false;
    if (entry.ruleId !== finding.ruleId) return false;
    if (entry.group !== undefined && entry.group !== finding.group) return false;
    if (entry.commandSha256 !== undefined) return entry.commandSha256 === finding.commandSha256;
    return entry.command === finding.command;
  });
}

function applyReviewedExceptions(
  findings: SecurityFinding[],
  exceptions: LoadedSecurityReviewedException[],
): { findings: SecurityFinding[]; reviewedFindings: SecurityReviewedFinding[] } {
  const activeFindings: SecurityFinding[] = [];
  const reviewedFindings: SecurityReviewedFinding[] = [];
  for (const finding of findings) {
    const reviewed = matchingReviewedException(finding, exceptions);
    if (!reviewed) {
      activeFindings.push(finding);
      continue;
    }
    reviewedFindings.push({
      ...finding,
      reviewed: {
        reason: reviewed.reason,
        source: reviewed.source,
        ...(reviewed.reviewedAt ? { reviewedAt: reviewed.reviewedAt } : {}),
        ...(reviewed.reviewedBy ? { reviewedBy: reviewed.reviewedBy } : {}),
      },
    });
  }
  return { findings: activeFindings, reviewedFindings };
}

function reportStatus(findings: SecurityFinding[]): SecurityStatus {
  if (findings.some((finding) => finding.severity === 'fail' || finding.severity === 'high')) return 'fail';
  if (findings.length > 0) return 'warn';
  return 'ok';
}

export function runSecurityScan(opts: SecurityScanOptions = {}): SecurityScanReport {
  const cwd = opts.cwd ?? process.cwd();
  const home = opts.home ?? homeDir();
  const repoRoot = resolveRepoRoot(cwd);
  const scannedFiles: SecurityScannedFile[] = [
    { filePath: path.join(home, '.claude', 'settings.json'), kind: 'claude-hooks' as ScannedFileKind, exists: false },
    { filePath: path.join(home, '.codex', 'hooks.json'), kind: 'codex-hooks' as ScannedFileKind, exists: false },
    { filePath: path.join(repoRoot, '.claude', 'settings.json'), kind: 'claude-hooks' as ScannedFileKind, exists: false },
    { filePath: path.join(repoRoot, '.codex', 'hooks.json'), kind: 'codex-hooks' as ScannedFileKind, exists: false },
    { filePath: path.join(home, '.gemini', 'config', 'hooks.json'), kind: 'antigravity-hooks' as ScannedFileKind, exists: false },
    { filePath: path.join(repoRoot, '.agents', 'hooks.json'), kind: 'antigravity-hooks' as ScannedFileKind, exists: false },
  ].map((entry) => ({ ...entry, exists: fs.existsSync(entry.filePath) }));

  const findings: SecurityFinding[] = [];
  scanHookConfig(findings, scannedFiles[0].filePath, 'claude', 'Claude user-level', false);
  scanHookConfig(findings, scannedFiles[1].filePath, 'codex', 'Codex user-level', false);
  scanHookConfig(findings, scannedFiles[2].filePath, 'claude', 'Claude', true);
  scanHookConfig(findings, scannedFiles[3].filePath, 'codex', 'Codex', true);
  scanHookConfig(findings, scannedFiles[4].filePath, 'antigravity', 'Antigravity user-level', false);
  scanHookConfig(findings, scannedFiles[5].filePath, 'antigravity', 'Antigravity workspace', true);

  const reviewedExceptions = loadReviewedExceptions(repoRoot, home);
  const applied = applyReviewedExceptions(findings, reviewedExceptions);
  // Reports for Antigravity use the digest to identify the command without exposing its text.
  const antigravityFiles = new Set([scannedFiles[4].filePath, scannedFiles[5].filePath]);
  const omitAntigravityCommand = <T extends SecurityFinding>(finding: T): T => {
    if (!antigravityFiles.has(finding.filePath)) return finding;
    const report = { ...finding };
    delete report.command;
    return report;
  };
  return {
    status: reportStatus(applied.findings),
    findings: applied.findings.map(omitAntigravityCommand),
    reviewedFindings: applied.reviewedFindings.map(omitAntigravityCommand),
    scannedFiles,
  };
}

export type SecurityReviewErrorCode =
  | 'review_file_invalid'
  | 'finding_not_active'
  | 'finding_not_reviewable'
  | GlobalConfigurationError['code'];

export class SecurityReviewError extends Error {
  constructor(readonly code: SecurityReviewErrorCode, message: string) {
    super(message);
    this.name = 'SecurityReviewError';
  }
}

export interface SecurityReviewEntry {
  filePath: string;
  ruleId: string;
  group?: string;
  commandSha256: string;
  reason: string;
}

export interface SecurityReviewOptions extends SecurityScanOptions {
  file: string;
  expectedRevision?: string;
  dryRun?: boolean;
}

export interface SecurityReviewResult {
  dry_run: boolean;
  recorded: SecurityReviewEntry[];
  /** The active findings that stay after these entries. */
  remaining_findings: number;
  config_revision: string;
}

const REVIEW_ENTRY_KEYS: ReadonlySet<string> = new Set(['filePath', 'ruleId', 'group', 'commandSha256', 'reason']);

function readReviewEntries(file: string): SecurityReviewEntry[] {
  const invalid = (message: string) => new SecurityReviewError('review_file_invalid', message);
  let value: unknown;
  try {
    value = readJson(file);
  } catch (error) {
    throw invalid(error instanceof FileSyntaxError ? 'The review file is not valid JSON.' : 'Could not read the review file.');
  }
  if (!Array.isArray(value) || value.length === 0) throw invalid('The review file must be a JSON array with one or more entries.');
  return value.map((entry: unknown, index) => {
    if (!isRecord(entry) || Object.keys(entry).some((key) => !REVIEW_ENTRY_KEYS.has(key))) {
      throw invalid(`Entry ${index} must be an object with only filePath, ruleId, group, commandSha256 and reason.`);
    }
    const [filePath, ruleId, commandSha256, reason, group] = [entry.filePath, entry.ruleId, entry.commandSha256, entry.reason, entry.group].map(asString);
    if (!filePath || !ruleId || !commandSha256 || !reason || (entry.group !== undefined && !group)) {
      throw invalid(`Entry ${index} needs a text in filePath, ruleId, commandSha256 and reason.`);
    }
    return { filePath, ruleId, ...(group ? { group } : {}), commandSha256, reason };
  });
}

/** Adds the entries to the user-level exceptions and keeps every other setting. */
function withReviewedEntries(config: Record<string, unknown>, entries: readonly SecurityReviewEntry[], reviewedAt: string): Record<string, unknown> {
  const security = config.security ?? {};
  const present = isRecord(security) ? security.reviewed_findings ?? [] : null;
  if (!isRecord(security) || !Array.isArray(present)) {
    throw new SecurityReviewError('config_invalid', 'security.reviewed_findings in the repo-harness configuration is not a list. Nothing was changed.');
  }
  return { ...config, security: { ...security, reviewed_findings: [...present, ...entries.map((entry) => ({ ...entry, reviewedAt }))] } };
}

/**
 * Records active findings as reviewed. Each entry must name an active `warn`
 * finding by its command digest, so an entry cannot cover a later command or a
 * finding that the scan does not let the owner except.
 */
export function recordReviewedFindings(options: SecurityReviewOptions, now: Date = new Date()): SecurityReviewResult {
  const cwd = options.cwd ?? process.cwd();
  const home = options.home ?? homeDir();
  const repoRoot = resolveRepoRoot(cwd);
  const env = { ...process.env, HOME: home };
  const entries = readReviewEntries(options.file);
  const active = runSecurityScan({ cwd, home }).findings;
  const covered = new Set<SecurityFinding>();
  const recorded: SecurityReviewEntry[] = [];
  for (const [index, entry] of entries.entries()) {
    const filePath = normalizeConfigPath(entry.filePath, repoRoot, home);
    const matches = active.filter((finding) => path.resolve(finding.filePath) === filePath && finding.ruleId === entry.ruleId
      && finding.group === entry.group && finding.commandSha256 === entry.commandSha256);
    if (matches.length === 0) throw new SecurityReviewError('finding_not_active', `Entry ${index} does not match an active finding. Run rh security scan --json again.`);
    if (matches.some((finding) => finding.severity !== 'warn')) {
      throw new SecurityReviewError('finding_not_reviewable', `Entry ${index} names a finding above warn. Correct the command instead.`);
    }
    for (const finding of matches) covered.add(finding);
    recorded.push({ ...entry, filePath: homeForm(filePath, path.resolve(home)) });
  }
  const result = { recorded, remaining_findings: active.length - covered.size };
  try {
    if (options.dryRun === true) {
      let document: ReturnType<typeof readGlobalConfiguration>;
      try { document = readGlobalConfiguration(env); } catch (error) {
        if (error instanceof GlobalConfigurationError) throw error;
        throw new SecurityReviewError('config_invalid', 'The repo-harness configuration file is not a valid JSON object.');
      }
      const { config, revision } = document;
      if (options.expectedRevision !== undefined && options.expectedRevision !== revision) {
        throw new SecurityReviewError('revision_conflict', 'The configuration changed after it was read.');
      }
      withReviewedEntries(config, recorded, now.toISOString());
      return { dry_run: true, ...result, config_revision: revision };
    }
    const written = mutateGlobalConfiguration(env, (config) => ({ config: withReviewedEntries(config, recorded, now.toISOString()), value: undefined }),
      { expectedRevision: options.expectedRevision, render: renderJsonObjectUpdate });
    return { dry_run: false, ...result, config_revision: written.revision };
  } catch (error) {
    if (error instanceof GlobalConfigurationError) throw new SecurityReviewError(error.code, error.message);
    throw error;
  }
}

export function formatSecurityScan(report: SecurityScanReport, asJson = false): string {
  if (asJson) return JSON.stringify(report, null, 2);
  const lines: string[] = [];
  lines.push(`Security config: ${report.status}`);
  lines.push(`Scanned files: ${report.scannedFiles.length}`);
  if (report.findings.length === 0) {
    lines.push(report.reviewedFindings.length > 0 ? 'No active findings.' : 'No findings.');
  }
  for (const finding of report.findings) {
    lines.push(`- [${finding.severity}] ${finding.ruleId}: ${finding.summary}`);
    lines.push(`  ${finding.filePath}`);
    lines.push(`  ${finding.recommendation}`);
  }
  if (report.reviewedFindings.length > 0) {
    lines.push('Reviewed exceptions:');
  }
  for (const finding of report.reviewedFindings) {
    lines.push(`- [reviewed] ${finding.ruleId}: ${finding.summary}`);
    lines.push(`  ${finding.filePath}`);
    lines.push(`  reason: ${finding.reviewed.reason}`);
  }
  return lines.join('\n');
}
