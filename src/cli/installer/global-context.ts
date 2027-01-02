/**
 * The reporting language belongs to Global Working Rules. Both host blocks
 * share one file transaction, but each has its own marker range and record.
 * Text outside those ranges belongs to the user.
 */

import { accessSync, constants, lstatSync, readFileSync, statSync, type Stats } from 'fs';
import { join } from 'path';
import { HostConfigError, type FragmentEdit, type FragmentRecord, type HostConfigStrategy } from '../../core/host-config/types';
import { REPORTING_LANGUAGES, REPORTING_PRESETS, type ReportingPreset } from '../../core/host-config/reporting-languages';
import { HOST_RULES_SELECTORS, markedBlock, markedBlockLayout, markedBlockMarkers, removeMarkedBlock, MARKED_BLOCK_FRAGMENTS } from '../../core/host-config/marked-block';
import {
  AntigravityHooksPathError,
  openHostConfigGate,
  planFileRevert,
  piGlobalRulesPathAt,
  piRulesPrecedenceConflict,
  resolveUserConfigFile,
  type HostConfigAdoption,
  type HostConfigFileChange,
  type HostConfigGate,
  type HostConfigRevertEntry,
} from '../../effects/host-config/gate';
import { blockRecovery } from '../../effects/host-config/block-recovery';
import { hostConfigPaths } from '../../effects/host-config/store';
import { isReleasedGlobalRulesBlock } from '../../effects/upgrade/released-values';

export const GLOBAL_RULES_SELECTOR = 'global-working-rules';
export const WORKFLOW_SELECTOR = 'harness-workflow';
type HostSelector = typeof HOST_RULES_SELECTORS[number];
export const { begin: GLOBAL_RULES_BEGIN, end: GLOBAL_RULES_END } = markedBlockMarkers(GLOBAL_RULES_SELECTOR);
const GLOBAL_RULES_SELF_NOTE =
  '<!-- repo-harness manages this block; sync overwrites edits inside the markers. Keep personal rules outside the markers. -->';
const REPORTING_LANGUAGE_PREFIX = '<!-- repo-harness reporting-language: ';
const REPORTING_LANGUAGE_SUFFIX = ' -->';
const COMPLETION_SUMMARY_LABEL_EN = 'Next cut';
const COMPLETION_SUMMARY_LABEL_ZH = '下一刀';
const DEFAULT_REPORTING_INSTRUCTION = "Use the user's language for reports; keep technical terms in English.";

export type ReportingLanguagePreset = ReportingPreset | 'custom';
const REPORTING_LANGUAGE_PRESETS: readonly ReportingLanguagePreset[] = [...REPORTING_PRESETS, 'custom'];

/** The `--report-language` values. A custom sentence comes only from interactive init. */
export type ReportLanguageFlag = ReportingPreset;
export const REPORT_LANGUAGE_FLAG_VALUES: readonly ReportLanguageFlag[] = REPORTING_PRESETS;

export interface ReportingLanguage {
  readonly preset: ReportingLanguagePreset;
  readonly instruction: string;
}

const GLOBAL_RUNTIME_CONTEXT_HOSTS = ['claude', 'codex', 'pi'] as const;
type RuntimeGlobalContextHost = typeof GLOBAL_RUNTIME_CONTEXT_HOSTS[number];
export type GlobalContextHost = RuntimeGlobalContextHost | 'antigravity';

export function globalRuntimeContextHosts(target: 'codex' | 'claude' | 'both', piSelected: boolean): readonly RuntimeGlobalContextHost[] {
  if (target !== 'both') return [target];
  return piSelected ? GLOBAL_RUNTIME_CONTEXT_HOSTS : GLOBAL_RUNTIME_CONTEXT_HOSTS.filter(host => host !== 'pi');
}

/** One state per file. Only a managed block with recorded inputs syncs without a flag. */
export type GlobalContextState =
  | 'missing-file'
  | 'no-rules'
  | 'unbalanced'
  | 'managed-stale'
  | 'managed-current';

export const GLOBAL_RULES_FLAG_HINT = 'run `rh update --report-language follow|zh-CN|en`';
export const GLOBAL_RULES_UNBALANCED = 'unbalanced repo-harness markers; repair the markers manually, then re-run';

export function languageInstruction(preset: ReportingLanguagePreset, custom?: string): string {
  if (preset === 'custom') return custom?.trim() || DEFAULT_REPORTING_INSTRUCTION;
  const language = REPORTING_LANGUAGES.find(({ id }) => id === preset);
  return language === undefined ? DEFAULT_REPORTING_INSTRUCTION : `Use ${language.english} to report to user.`;
}

export function reportLanguageFromFlag(flag: ReportLanguageFlag): ReportingLanguage {
  return { preset: flag, instruction: languageInstruction(flag) };
}

export function parseReportLanguageFlag(value: string): ReportLanguageFlag {
  if (!REPORT_LANGUAGE_FLAG_VALUES.includes(value as ReportLanguageFlag)) {
    throw new Error(`invalid --report-language ${value}; expected ${REPORT_LANGUAGE_FLAG_VALUES.join('|')}`);
  }
  return value as ReportLanguageFlag;
}

export function globalContextPath(home: string, host: GlobalContextHost): string {
  if (host === 'codex') return join(home, '.codex', 'AGENTS.md');
  if (host === 'claude') return join(home, '.claude', 'CLAUDE.md');
  if (host === 'pi') return piGlobalRulesPathAt(home);
  return join(home, '.gemini', 'config', 'AGENTS.md');
}

function readGlobalRulesTemplate(sourceRoot: string): string {
  const file = join(sourceRoot, 'docs', 'reference-configs', 'global-working-rules.md');
  const raw = readFileSync(file, 'utf-8').replace(/\r\n/g, '\n');
  const match = raw.match(/```md\n([\s\S]*?)\n```/);
  return match?.[1] ?? raw;
}

/**
 * The completion-summary label is the one phrase in the managed block that a
 * Chinese-reporting user reads as a literal section title, so it is rendered in
 * the reporting language while the rest of the template stays English.
 */
function renderCompletionSummaryLabel(template: string, preset: ReportingLanguagePreset): string {
  if (preset !== 'zh-CN' && preset !== 'zh-TW') return template;
  return template.replaceAll(COMPLETION_SUMMARY_LABEL_EN, COMPLETION_SUMMARY_LABEL_ZH);
}

/** JSON in an HTML comment; `>` is escaped so the value cannot end the comment. */
function encodeReportingLanguage(language: ReportingLanguage): string {
  const json = JSON.stringify({ preset: language.preset, instruction: language.instruction }).replaceAll('>', '\\u003e');
  return `${REPORTING_LANGUAGE_PREFIX}${json}${REPORTING_LANGUAGE_SUFFIX}`;
}

/** Returns null for any header that is absent or does not validate. It never guesses. */
function decodeReportingLanguage(line: string | undefined): ReportingLanguage | null {
  if (!line?.startsWith(REPORTING_LANGUAGE_PREFIX) || !line.endsWith(REPORTING_LANGUAGE_SUFFIX)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line.slice(REPORTING_LANGUAGE_PREFIX.length, line.length - REPORTING_LANGUAGE_SUFFIX.length));
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (Object.keys(record).length !== 2) return null;
  const { preset, instruction } = record;
  if (typeof preset !== 'string' || !REPORTING_LANGUAGE_PRESETS.includes(preset as ReportingLanguagePreset)) return null;
  if (typeof instruction !== 'string') return null;
  // A preset instruction must equal its fixed sentence; a custom one must be a
  // trimmed, non-empty sentence. languageInstruction states both rules.
  if (instruction !== languageInstruction(preset as ReportingLanguagePreset, instruction)) return null;
  return { preset: preset as ReportingLanguagePreset, instruction };
}

export function renderGlobalRulesBlock(sourceRoot: string, language: ReportingLanguage): string {
  // Write only inputs that decodeReportingLanguage accepts, so a block that
  // repo-harness writes can always be refreshed later.
  if (language.instruction !== languageInstruction(language.preset, language.instruction)) {
    throw new Error(`reporting-language instruction does not match preset ${language.preset}: ${language.instruction}`);
  }
  const template = readGlobalRulesTemplate(sourceRoot);
  const rendered = renderCompletionSummaryLabel(template, language.preset).replace(
    /^- Use the user's language for reports; keep technical terms in English\.$/m,
    () => `- ${language.instruction}`,
  );
  return [
    GLOBAL_RULES_BEGIN,
    GLOBAL_RULES_SELF_NOTE,
    encodeReportingLanguage(language),
    rendered.trim(),
    GLOBAL_RULES_END,
    '',
  ].join('\n');
}

export function renderHarnessWorkflowBlock(sourceRoot: string): string {
  const file = join(sourceRoot, 'docs', 'reference-configs', 'harness-workflow.md');
  const template = readFileSync(file, 'utf8').replaceAll('\r\n', '\n').match(/^```md\n([\s\S]*?)\n```$/m)?.[1];
  if (!template?.trim()) throw new Error(`${file} needs a nonempty md fence`);
  const { begin, end } = markedBlockMarkers(WORKFLOW_SELECTOR);
  return [begin, GLOBAL_RULES_SELF_NOTE, template, end, ''].join('\n');
}

export type ManagedBlockStatus = 'written' | 'blocked-unbalanced';
export interface MergedManagedBlock {
  readonly content: string;
  readonly status: ManagedBlockStatus;
  readonly editedBlock?: true;
}

/** The note can change between releases. A single valid language line supplies the render inputs. */
function blockLanguage(block: string): ReportingLanguage | null {
  const headers = block.split(/\r?\n/).filter(line => line.startsWith(REPORTING_LANGUAGE_PREFIX));
  return headers.length === 1 ? decodeReportingLanguage(headers[0]) : null;
}

function managedBlockProved(block: string, sourceRoot: string): boolean {
  const language = blockLanguage(block);
  // The released fingerprints need no template, so a released block is proved even when the template is unreadable.
  if (isReleasedGlobalRulesBlock(block, language?.preset === 'custom' ? language.instruction : null)) return true;
  return language !== null && block === renderGlobalRulesBlock(sourceRoot, language).trimEnd();
}

/** The ledger's text of rh's block in one file; null when the ledger has no record of it. */
export type GlobalRulesRecord = string | null;

/** Refresh only the explicit managed marker range; preserve all user prose. */
export function mergeManagedBlock(current: string, renderedBlock: string, sourceRoot: string, recorded: GlobalRulesRecord = null): MergedManagedBlock {
  const eol = current.includes('\r\n') ? '\r\n' : '\n';
  const block = eol === '\n' ? renderedBlock : renderedBlock.replace(/\r?\n/g, eol);
  const layout = markedBlockLayout(current, GLOBAL_RULES_SELECTOR);
  if (layout.kind === 'unbalanced' || markedBlockLayout(current, WORKFLOW_SELECTOR).kind === 'unbalanced') {
    return { content: current, status: 'blocked-unbalanced' };
  }
  const raw = layout.kind === 'balanced' ? current.slice(layout.start, layout.end) : null;
  const editedBlock = raw !== null && raw !== block.trimEnd() && (recorded !== null ? raw !== recorded
    : !managedBlockProved(raw.replaceAll('\r\n', '\n'), sourceRoot));
  const edit = markedBlock.apply(current, GLOBAL_RULES_SELECTOR, block.trimEnd());
  return { content: applyEdit(current, edit), status: 'written', ...(editedBlock && { editedBlock: true }) };
}

function applyEdit(content: string, edit: FragmentEdit): string {
  return content.slice(0, edit.at) + edit.inserted + content.slice(edit.at + edit.removed.length);
}

interface HostBlocks extends MergedManagedBlock {
  readonly rules: string;
  readonly workflow: string;
  readonly editedSelectors: readonly HostSelector[];
}

type HostRecords = Partial<Record<HostSelector, string>>;

export function globalContextRecords(records: readonly FragmentRecord[]): HostRecords {
  return Object.fromEntries(records.map(record => [record.selector, record.inserted]));
}

function mergeHostBlocks(current: string, sourceRoot: string, language: ReportingLanguage, recorded: HostRecords): HostBlocks {
  const rules = renderGlobalRulesBlock(sourceRoot, language);
  const workflow = renderHarnessWorkflowBlock(sourceRoot).trimEnd();
  const merged = mergeManagedBlock(current, rules, sourceRoot, recorded[GLOBAL_RULES_SELECTOR]);
  const edit = markedBlock.apply(merged.content, WORKFLOW_SELECTOR, workflow);
  const editedSelectors: HostSelector[] = merged.editedBlock ? [GLOBAL_RULES_SELECTOR] : [];
  if (edit.removed && edit.removed !== edit.inserted && edit.removed !== recorded[WORKFLOW_SELECTOR]) {
    editedSelectors.push(WORKFLOW_SELECTOR);
  }
  return { ...merged, content: applyEdit(merged.content, edit), rules, workflow, editedSelectors };
}

export interface GlobalContextInspection {
  readonly state: GlobalContextState;
  readonly language: ReportingLanguage | null;
  readonly missing: readonly HostSelector[];
  readonly synced: HostBlocks | null;
}

export function inspectGlobalContext(content: string | null, sourceRoot: string, recorded: HostRecords = {}): GlobalContextInspection {
  const text = content ?? '';
  const layout = markedBlockLayout(text, GLOBAL_RULES_SELECTOR);
  const workflow = markedBlockLayout(text, WORKFLOW_SELECTOR);
  const missing: HostSelector[] = [];
  if (layout.kind === 'none') missing.push(GLOBAL_RULES_SELECTOR);
  if (workflow.kind === 'none') missing.push(WORKFLOW_SELECTOR);
  const unsynced = (state: GlobalContextState): GlobalContextInspection => ({ state, language: null, missing, synced: null });
  if (content === null) return unsynced('missing-file');
  if (layout.kind === 'unbalanced' || workflow.kind === 'unbalanced') return unsynced('unbalanced');
  if (layout.kind === 'none') return unsynced('no-rules');
  const language = blockLanguage(content.slice(layout.start, layout.end)) ?? blockLanguage(recorded[GLOBAL_RULES_SELECTOR] ?? '');
  if (!language) return unsynced('managed-stale');
  const synced = mergeHostBlocks(content, sourceRoot, language, recorded);
  return { state: synced.content === content ? 'managed-current' : 'managed-stale', language, missing, synced };
}

export interface GlobalContextFilePlan {
  readonly path: string;
  readonly state: GlobalContextState | 'unreadable' | 'conflict';
  readonly outcome: 'write' | 'unchanged' | 'skipped';
  readonly current: string | null;
  readonly recorded: HostRecords;
  /** The recorded input, before applying a flag or inheriting a language. */
  readonly language: ReportingLanguage | null;
  readonly synced: HostBlocks | null;
  readonly detail: string;
}

export function formatGlobalContextWrite(path: string, current: string | null, merged: MergedManagedBlock): string {
  if (merged.content === current) return `unchanged:${path}`;
  return `${current === null ? 'created' : current.includes(GLOBAL_RULES_BEGIN) ? 'updated' : 'appended'}:${path}`;
}

export const GLOBAL_RULES_EDITED = 'the managed block differs from every released block; sync copies the file to the vault and overwrites edits inside the markers. Keep personal rules outside the markers';

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * True for a readable regular file, false for a missing one; the user's links
 * are followed (#2841 Part B). Throws for any other entry, so a FIFO or
 * special file is never opened for reading.
 */
function readableGlobalContextFile(path: string): boolean {
  const stat = statSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isFile()) throw new Error('not a regular file');
  accessSync(path, constants.R_OK);
  return true;
}

function readGlobalContextFile(path: string): string | null {
  return readableGlobalContextFile(path) ? readFileSync(path, 'utf-8') : null;
}

/**
 * The host transaction backs up a rules path only when the copy cannot fail:
 * a missing path, a symlink (copied verbatim), or a readable regular file.
 * Any other path is left out of the backup, and the plan never writes it.
 */
export function globalContextBackupEligible(path: string): boolean {
  try {
    const stat = lstatOrNull(path);
    if (stat === null || stat.isSymbolicLink()) return true;
    return readableGlobalContextFile(path);
  } catch {
    return false;
  }
}

/** The gate reads its ledger under HOME; the rules writers know only HOME. */
function rulesGate(home: string): HostConfigGate {
  return openHostConfigGate({ env: { ...process.env, HOME: home } });
}

function syncedFile(file: GlobalContextFilePlan, synced: HostBlocks): GlobalContextFilePlan {
  return { ...file, synced, outcome: synced.content === file.current ? 'unchanged' : 'write',
    detail: formatGlobalContextWrite(file.path, file.current, synced) };
}

/** A valid host header wins over the flag. The caller supplies a language for a selected Pi update only. */
export function planGlobalContextFile(
  path: string,
  home: string,
  sourceRoot: string,
  flag: ReportLanguageFlag | undefined,
  inherited?: ReportingLanguage | null,
): GlobalContextFilePlan {
  const skipped = (state: GlobalContextFilePlan['state'], current: string | null, detail: string): GlobalContextFilePlan => (
    { path, state, outcome: 'skipped', current, recorded: {}, language: null, synced: null, detail }
  );
  const env = { ...process.env, HOME: home };
  let current: string | null;
  let recorded: HostRecords;
  try {
    const target = resolveUserConfigFile(env, path);
    if (path === piGlobalRulesPathAt(home)) {
      const conflict = piRulesPrecedenceConflict(target);
      if (conflict !== null) return skipped('conflict', null, `skipped-pi-context:${conflict}`);
    }
    current = readGlobalContextFile(path);
    recorded = globalContextRecords(rulesGate(home).recorded(path));
  } catch (error) {
    if (error instanceof AntigravityHooksPathError) throw error;
    return skipped('unreadable', null, `skipped-unreadable:${path} (${(error as Error).message}; make it a readable regular file to enable managed sync)`);
  }
  try {
    const { state, language, synced } = inspectGlobalContext(current, sourceRoot, recorded);
    if (state === 'unbalanced') return skipped(state, current, `skipped-unbalanced:${path} (${GLOBAL_RULES_UNBALANCED})`);
    const file = { ...skipped(state, current, ''), recorded, language };
    if (synced) return syncedFile(file, synced);
    const selected = flag ? reportLanguageFromFlag(flag) : inherited;
    if (selected) return syncedFile(file, mergeHostBlocks(current ?? '', sourceRoot, selected, recorded));
    if (inherited === undefined && state === 'managed-stale') {
      return { ...file, detail: `skipped-language:${path} (no readable reporting language in the block or ledger; ${GLOBAL_RULES_FLAG_HINT})` };
    }

    return { ...file, detail: `skipped-not-opted-in:${path} (not opted in; ${GLOBAL_RULES_FLAG_HINT} to install the rules)` };
  } catch (error) {
    return skipped('unreadable', current, `skipped-template:${path} (cannot render the host rules: ${(error as Error).message}; reinstall repo-harness)`);
  }
}

export interface GlobalContextRefreshPlan {
  /** The package whose template and released values prove an unrecorded block. */
  readonly sourceRoot: string;
  readonly files: readonly GlobalContextFilePlan[];
}

/** Read-only. It runs before any host write and plans each selected file. */
export function preflightGlobalContextRefresh(
  sourceRoot: string,
  home: string,
  hosts: readonly GlobalContextHost[],
  flag: ReportLanguageFlag | undefined,
  update = false,
): GlobalContextRefreshPlan {
  const plans = new Map<GlobalContextHost, GlobalContextFilePlan>();
  const plan = (host: GlobalContextHost, inherited?: ReportingLanguage | null) =>
    plans.set(host, planGlobalContextFile(globalContextPath(home, host), home, sourceRoot, flag, inherited));
  for (const host of hosts) if (host !== 'pi') plan(host);
  if (hosts.includes('pi')) {
    const inherited = update ? plans.get('claude')?.language ?? plans.get('codex')?.language ?? null : undefined;
    plan('pi', inherited);
  }
  return { sourceRoot, files: hosts.map(host => plans.get(host)!) };
}

/** Explicit owner change: recorded presets do not override this request. */
export function setReportingLanguage(
  home: string,
  sourceRoot: string,
  hosts: readonly GlobalContextHost[],
  preset: ReportLanguageFlag,
): GlobalContextRefresh & { readonly changed_hosts: readonly GlobalContextHost[] } {
  const plan = preflightGlobalContextRefresh(sourceRoot, home, hosts, preset);
  const refused = plan.files.find(file => file.outcome === 'skipped');
  if (refused) return { status: 'skipped', detail: refused.detail, changed_hosts: [] };
  const language = reportLanguageFromFlag(preset);
  const files = plan.files.map(file => syncedFile(file, mergeHostBlocks(file.current ?? '', sourceRoot, language, file.recorded)));
  const result = applyGlobalContextRefresh({ sourceRoot, files }, home);
  return { ...result, changed_hosts: result.status === 'ok' ? hosts.filter((_, index) => files[index]!.outcome === 'write') : [] };
}

export interface GlobalContextRefresh {
  readonly status: 'ok' | 'skipped' | 'failed';
  readonly detail: string;
}

/**
 * The gate's strategy for the rules block. `locate` is the shared marked-block
 * boundary, so the ledger records the block text that a revert compares.
 * `apply` makes the `mergeManagedBlock` decision on the bytes that the gate
 * read and returns one edit: a plain refresh replaces exactly the old block,
 * so the edit removes the recorded text. A file that changed after preflight needs a new plan.
 */
function globalRulesStrategy(sourceRoot: string, file: GlobalContextFilePlan): HostConfigStrategy<string> {
  return {
    locate: markedBlock.locate,
    apply(content, selector, block) {
      if (content !== (file.current ?? '')) throw new HostConfigError('host_config_target_changed', `the ${selector} file changed after preflight; re-run`);
      const merged = mergeManagedBlock(content, block, sourceRoot, file.recorded[GLOBAL_RULES_SELECTOR]);
      if (merged.status !== 'written') throw new HostConfigError('host_config_target_changed', `the ${selector} block changed after preflight; re-run`);
      const old = markedBlockLayout(content, selector);
      let prefix = 0;
      const shorter = Math.min(content.length, merged.content.length);
      while (prefix < shorter && content[prefix] === merged.content[prefix]) prefix += 1;
      let suffix = 0;
      while (suffix < shorter - prefix && content[content.length - 1 - suffix] === merged.content[merged.content.length - 1 - suffix]) suffix += 1;
      if (old.kind === 'balanced') {
        prefix = Math.min(prefix, old.start);
        suffix = Math.min(suffix, content.length - old.end);
      }
      return { at: prefix, removed: content.slice(prefix, content.length - suffix), inserted: merged.content.slice(prefix, merged.content.length - suffix) };
    },
  };
}

/**
 * Builds the HostConfigFileChange for one planned Global Working Rules file.
 * Dry-run preview and apply share this operation model.
 */
export function globalContextFileChange(
  file: GlobalContextFilePlan,
  sourceRoot: string,
): HostConfigFileChange | null {
  const { synced } = file;
  if (file.outcome !== 'write' || !synced) return null;
  return {
    path: file.path,
    backup: 'overrides-only',
    editedSelectors: synced.editedSelectors,
    fragments: HOST_RULES_SELECTORS.map(selector => ({
      owner: MARKED_BLOCK_FRAGMENTS[selector],
      selector,
      kind: markedBlockLayout(file.current ?? '', selector).kind === 'balanced' ? 'refresh' : 'add',
      strategy: selector === GLOBAL_RULES_SELECTOR ? globalRulesStrategy(sourceRoot, file) : markedBlock,
      value: selector === GLOBAL_RULES_SELECTOR ? synced.rules : synced.workflow,
    })),
  };
}

/**
 * Writes the preflight plan through the host-config gate. rh's own add and
 * refresh keep no whole-file copy (`overrides-only`, owner C1 on #2849). Two host paths that name one file are
 * written once. Status is ok only when every file is current or written,
 * skipped when a file was not synced, and failed only for an error here.
 */
export function applyGlobalContextRefresh(plan: GlobalContextRefreshPlan, home: string): GlobalContextRefresh {
  const details: string[] = [];
  let failed = false;
  const skipped = plan.files.some((file) => file.outcome === 'skipped');
  const env = { ...process.env, HOME: home };
  const gate = rulesGate(home);
  const paths = hostConfigPaths(env);
  const written = new Map<string, string>();
  for (const file of plan.files) {
    if (file.outcome !== 'write') {
      details.push(file.detail);
      continue;
    }
    try {
      const target = resolveUserConfigFile(env, file.path, paths);
      const first = written.get(target);
      if (first !== undefined) {
        details.push(`${file.detail} (same file as ${first})`);
        continue;
      }
      written.set(target, file.path);
      // The write detail describes the preflight bytes; other bytes need a new plan.
      if (readGlobalContextFile(file.path) !== file.current) {
        failed = true;
        details.push(`failed:${file.path} (changed after preflight; re-run)`);
        continue;
      }
      adoptGlobalRulesBlock(gate, file.path, plan.sourceRoot);
      const result = gate.apply([globalContextFileChange(file, plan.sourceRoot)!]);
      details.push(...(result.notices ?? [file.detail]));
    } catch (error) {
      if (error instanceof AntigravityHooksPathError) throw error;
      failed = true;
      details.push(`failed:${file.path} (${(error as Error).message})`);
    }
  }
  return { status: failed ? 'failed' : skipped ? 'skipped' : 'ok', detail: details.join(', ') };
}

/**
 * Released pre-ledger rules and the current workflow can prove their own
 * bytes. For uninstall, an empty inserted value permits recovery and removal
 * of an edited block without asserting that rh wrote its text.
 */
export function planGlobalRulesAdoption(content: string | null, sourceRoot: string, uninstall = false): HostConfigAdoption | null {
  if (content === null) return null;
  const fragments: HostConfigAdoption['fragments'][number][] = [];
  let rest = content;
  let externalChange = false;
  for (const selector of HOST_RULES_SELECTORS) {
    const layout = markedBlockLayout(content, selector);
    if (layout.kind === 'unbalanced') return null;
    if (layout.kind === 'none') continue;
    const inserted = content.slice(layout.start, layout.end);
    const normalized = inserted.replaceAll('\r\n', '\n');
    const proved = selector === GLOBAL_RULES_SELECTOR
      ? managedBlockProved(normalized, sourceRoot)
      : normalized === renderHarnessWorkflowBlock(sourceRoot).trimEnd();
    if (!proved && !uninstall) continue;
    externalChange ||= !proved;
    fragments.push({ owner: MARKED_BLOCK_FRAGMENTS[selector], selector, kind: 'add',
      inserted: proved ? inserted : '', ...(proved && { preimage: inserted }) });
    rest = applyEdit(rest, removeMarkedBlock(rest, selector));
  }
  if (!fragments.length) return null;
  return { kind: !externalChange && rest === '' ? 'created' : 'text_block', backup: null, fragments, externalChange };
}

/** Adopts the block of one rules file that the ledger does not hold yet; a recorded file keeps its record. */
function adoptGlobalRulesBlock(gate: HostConfigGate, path: string, sourceRoot: string): void {
  const adoption = planGlobalRulesAdoption(readGlobalContextFile(path), sourceRoot);
  if (adoption) gate.adopt(path, adoption);
}

/** What uninstall does with a rules file that the ledger does not hold. */
export type UnrecordedGlobalRules =
  | { readonly kind: 'none' }
  | { readonly kind: 'adopt'; readonly adoption: HostConfigAdoption }
  | { readonly kind: 'preserved'; readonly reason: string };

export function inspectUnrecordedGlobalRules(path: string, sourceRoot: string): UnrecordedGlobalRules {
  const content = readGlobalContextFile(path);
  if (content === null) return { kind: 'none' };
  if (HOST_RULES_SELECTORS.some(selector => markedBlockLayout(content, selector).kind === 'unbalanced')) {
    return { kind: 'preserved', reason: 'unbalanced managed global rules; preserved' };
  }
  const adoption = planGlobalRulesAdoption(content, sourceRoot, true);
  return adoption ? { kind: 'adopt', adoption } : { kind: 'none' };
}

/** The revert of an adoption that a dry run has not written: the same plan as `revert` after the migration. */
export function previewGlobalRulesAdoptedRevert(path: string, adoption: HostConfigAdoption, env: NodeJS.ProcessEnv): HostConfigRevertEntry {
  const bytes = readFileSync(path);
  const records = adoption.fragments.map((fragment) => ({ file: path, ...fragment }));
  const { entry } = planFileRevert({
    path, kind: adoption.kind ?? 'text_block', hasBackup: false, externalChange: adoption.externalChange,
    committed: true, existed: true, bytes, backup: () => { throw new Error('an adopted rules file has no backup'); }, own: records, all: records, filtered: false,
  });
  const edited = records.filter(record => record.inserted === '').map(record => record.selector);
  return edited.length ? { ...entry, recovery: blockRecovery(hostConfigPaths(env), bytes, edited) } : entry;
}
