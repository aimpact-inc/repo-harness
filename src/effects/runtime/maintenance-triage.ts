import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { gitSpawnSync } from '../git/runner';

const LEDGER_PATH = 'tasks/lessons.md';
const USAGE_TEXT = 'Usage: maintenance-triage [--json | --entries <ledger file>]\n';
const GIT_SHOW_MAX_BUFFER = 64 * 1024 * 1024;

const DATE_LINE = /^- Date:/;
const FIELD_LINE = /^- [A-Z][A-Za-z ]*:([ \t\r\v\f]|$)/;
const CONTINUATION_LINE = /^[ \t\r\v\f]+[^ \t\r\v\f]/;
const LIST_MARKER_LINE = /^[ \t\r\v\f]*([-*+]|[0-9]+[.)])([ \t\r\v\f]|$)/;
const LEADING_WS = /^[ \t\r\v\f]+/;
const TRAILING_WS = /[ \t\r\v\f]+$/;
const SEEN_PATTERN = /^[1-9][0-9]*×$/;
const PR_REF_IN_SUBJECT = /\(#([0-9]+)\)/;

/** One parsed ledger entry: `line` is its `- Date:` line, `owned` every 1-based line it holds. */
export interface LedgerEntry {
  readonly line: number;
  readonly fields: Readonly<Record<string, string>>;
  readonly owned: readonly number[];
}

export interface MaintenanceTriageJudgmentTheme {
  readonly theme: string;
  readonly name: string | null;
  readonly seen: number;
  readonly promoted: string | null;
}

export interface MaintenanceTriageTheme {
  readonly key: string;
  readonly theme: string;
  readonly name: string | null;
  readonly seen: number;
  readonly prevention_rule: string;
  readonly why: string;
  readonly correction_sources: readonly string[];
  readonly enforced_by: string;
  readonly promoted: string | null;
  readonly lines: readonly number[];
}

export interface MaintenanceTriageFieldError {
  readonly line: number;
  readonly theme: string;
  readonly field: string;
  readonly value: string;
  readonly fix: string;
}

export interface MaintenanceTriageEvidenceError {
  readonly theme: string;
  readonly trigger: string;
}

export interface MaintenanceTriageReport {
  readonly judgment: readonly MaintenanceTriageJudgmentTheme[] | null;
  readonly themes: readonly MaintenanceTriageTheme[] | null;
  readonly field_errors: readonly MaintenanceTriageFieldError[];
  readonly evidence_errors: readonly MaintenanceTriageEvidenceError[];
}

export interface MaintenanceTriageGitResult {
  readonly status: number | null;
  readonly stdout: string;
}

export type MaintenanceTriageGitRunner = (args: readonly string[]) => MaintenanceTriageGitResult;

export interface MaintenanceTriageOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly gitBin?: string;
  readonly timeoutMs?: number;
  readonly runGit?: MaintenanceTriageGitRunner;
  /** Applied to each JSON string value before serialization and to plain-text output, so JSON output stays valid. */
  readonly redact?: (value: string) => string;
}

export interface MaintenanceTriageCliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export class MaintenanceTriageTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`maintenance-triage timed out after ${timeoutMs}ms`);
    this.name = 'MaintenanceTriageTimeoutError';
  }
}

/**
 * The one ledger parser. Each entry starts at `- Date:` and owns its Date line,
 * its first-seen `- <Field>: <value>` lines, and indented non-list continuation
 * lines. Repeated fields and other lines stay unowned; the parsed entries are
 * used for advisory maintenance triage and rule proposals.
 */
export function parseLedgerEntries(text: string): LedgerEntry[] {
  const entries: LedgerEntry[] = [];
  let start = 0;
  let current = '';
  let fields: Record<string, string> = Object.create(null);
  let owned: number[] = [];

  const emit = (): void => {
    if (start === 0) return;
    entries.push({ line: start, fields: { ...fields }, owned });
    fields = Object.create(null);
    owned = [];
    start = 0;
    current = '';
  };

  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index++) {
    const lineNumber = index + 1;
    const line = lines[index]!.replace(/\r/g, '');
    if (DATE_LINE.test(line)) {
      emit();
      start = lineNumber;
      owned = [lineNumber];
      fields.Date = line.slice('- Date:'.length).replace(LEADING_WS, '').replace(TRAILING_WS, '');
      current = 'Date';
      continue;
    }
    if (start === 0) continue;
    if (FIELD_LINE.test(line)) {
      const colon = line.indexOf(':');
      const name = line.slice(2, colon);
      if (Object.hasOwn(fields, name)) {
        current = '';
        continue;
      }
      fields[name] = line.slice(colon + 1).replace(LEADING_WS, '').replace(TRAILING_WS, '');
      owned.push(lineNumber);
      current = name;
      continue;
    }
    if (current !== '' && CONTINUATION_LINE.test(line) && !LIST_MARKER_LINE.test(line)) {
      const trimmed = line.replace(LEADING_WS, '').replace(TRAILING_WS, '');
      fields[current] = `${fields[current]} ${trimmed}`;
      owned.push(lineNumber);
      continue;
    }
    current = '';
  }
  emit();
  return entries;
}

function entryField(entry: LedgerEntry, name: string): string {
  return entry.fields[name] ?? '';
}

function normalizeRef(ref: string): string {
  const cleaned = ref.toLowerCase().replace(/^[ \t\r\n\v\f#]+|[ \t\r\n\v\f]+$/g, '');
  return /^[0-9a-f]{8,40}$/.test(cleaned) ? cleaned.slice(0, 8) : cleaned;
}

function splitRefs(value: string): string[] {
  return value
    .split(',')
    .map((item) => item.replace(/^[ \t\r\n\v\f]+|[ \t\r\n\v\f]+$/g, ''))
    .filter((item) => item.length > 0);
}

function compareLex(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function countEntryStarts(text: string): number {
  let count = 0;
  for (const line of text.split('\n')) {
    if (line.startsWith('- Date: ')) count++;
  }
  return count;
}

function createGitRunner(options: MaintenanceTriageOptions): MaintenanceTriageGitRunner {
  if (options.runGit) return options.runGit;
  const cwd = options.cwd ?? process.cwd();
  const timeoutMs = options.timeoutMs;
  const deadlineMs = timeoutMs === undefined ? undefined : Date.now() + timeoutMs;
  return (args) => {
    const remainingMs = deadlineMs === undefined ? undefined : deadlineMs - Date.now();
    if (remainingMs !== undefined && remainingMs <= 0) {
      throw new MaintenanceTriageTimeoutError(timeoutMs!);
    }
    const result = gitSpawnSync(args, {
      cwd,
      env: options.env,
      gitBin: options.gitBin,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: GIT_SHOW_MAX_BUFFER,
      timeout: remainingMs,
    });
    const error = result.error as NodeJS.ErrnoException | undefined;
    if (error?.code === 'ETIMEDOUT') {
      throw new MaintenanceTriageTimeoutError(timeoutMs ?? 0);
    }
    if (error) return { status: null, stdout: '' };
    return { status: result.status, stdout: result.stdout ?? '' };
  };
}

/**
 * List commits in ledger history that reduced the entry count (consolidations).
 * Outside a Git checkout the list is empty and the check cannot fail.
 */
export function readConsolidationRefs(runGit: MaintenanceTriageGitRunner): string[] {
  const inGit = runGit(['rev-parse', '--git-dir']);
  if (inGit.status !== 0) return [];
  const log = runGit(['--no-pager', 'log', '--format=%H%x09%s', '--', LEDGER_PATH]);
  if (log.status !== 0 || !log.stdout) return [];

  const refs: string[] = [];
  for (const rawLine of log.stdout.split(/\r?\n/)) {
    if (!rawLine) continue;
    const tab = rawLine.indexOf('\t');
    const sha = tab < 0 ? rawLine : rawLine.slice(0, tab);
    const subject = tab < 0 ? '' : rawLine.slice(tab + 1);
    if (!sha) continue;
    const beforeResult = runGit(['show', `${sha}^:${LEDGER_PATH}`]);
    const before = beforeResult.status === 0 ? countEntryStarts(beforeResult.stdout) : 0;
    if (before === 0) continue;
    const afterResult = runGit(['show', `${sha}:${LEDGER_PATH}`]);
    const after = afterResult.status === 0 ? countEntryStarts(afterResult.stdout) : 0;
    if (before <= after) continue;
    refs.push(sha.slice(0, 8));
    const match = PR_REF_IN_SUBJECT.exec(subject);
    if (match?.[1]) refs.push(`#${match[1]}`);
  }
  return refs;
}

/**
 * Compute the maintenance triage report from parsed ledger entries and
 * consolidation commit refs. `Seen` is cumulative so the latest entry carries
 * the current count and enforcement; `Promoted` keeps the last recorded value.
 */
export function buildMaintenanceTriageReport(
  entries: readonly LedgerEntry[],
  consolidationRefs: readonly string[],
): MaintenanceTriageReport {
  const field_errors: MaintenanceTriageFieldError[] = [];
  for (const entry of entries) {
    const theme = entryField(entry, 'Mistake pattern');
    const checks: readonly [string, boolean, string][] = [
      ['Mistake pattern', theme !== '', 'add the stable theme key'],
      ['Seen', SEEN_PATTERN.test(entryField(entry, 'Seen')), 'write the cumulative event count of the theme as <N>×'],
      ['Enforced by', entryField(entry, 'Enforced by') !== '', 'name the file that fails when the mistake comes back, or write judgment'],
    ];
    for (const [field, ok, fix] of checks) {
      if (!ok) {
        field_errors.push({ line: entry.line, theme, field, value: entryField(entry, field), fix });
      }
    }
  }

  const consolidations = new Set(consolidationRefs.map(normalizeRef));
  const evidence_errors: MaintenanceTriageEvidenceError[] = [];
  for (const entry of entries) {
    const trigger = entryField(entry, 'Triggered by correction');
    const refs = splitRefs(trigger);
    if (refs.length > 0 && refs.every((ref) => consolidations.has(normalizeRef(ref)))) {
      evidence_errors.push({ theme: entryField(entry, 'Mistake pattern'), trigger });
    }
  }

  if (field_errors.length > 0) {
    return { judgment: null, themes: null, field_errors, evidence_errors };
  }

  type ThemeAcc = {
    name: string | null;
    prevention_rule: string;
    why: string;
    correction_sources: Set<string>;
    seen: number;
    enforced_by: string;
    promoted: string | null;
    lines: number[];
  };

  const acc = new Map<string, ThemeAcc>();
  for (const entry of entries) {
    const key = entryField(entry, 'Mistake pattern');
    const existing = acc.get(key);
    const sources = existing ? new Set(existing.correction_sources) : new Set<string>();
    for (const ref of splitRefs(entryField(entry, 'Triggered by correction'))) {
      sources.add(ref);
    }
    const name = entryField(entry, 'Name');
    const promoted = entryField(entry, 'Promoted');
    const seen = Number(entryField(entry, 'Seen').slice(0, -1));
    acc.set(key, {
      name: name === '' ? null : name,
      prevention_rule: entryField(entry, 'Prevention rule'),
      why: entryField(entry, 'Why'),
      correction_sources: sources,
      seen,
      enforced_by: entryField(entry, 'Enforced by'),
      promoted: promoted !== '' ? promoted : (existing?.promoted ?? null),
      lines: [...(existing?.lines ?? []), entry.line],
    });
  }

  const judgment: MaintenanceTriageJudgmentTheme[] = [];
  for (const [key, value] of acc) {
    if (value.seen >= 3 && value.enforced_by === 'judgment') {
      judgment.push({ theme: key, name: value.name, seen: value.seen, promoted: value.promoted });
    }
  }

  const themes: MaintenanceTriageTheme[] = [...acc.entries()]
    .sort(([left], [right]) => compareLex(left, right))
    .map(([key, value]) => ({
      key,
      theme: key,
      name: value.name,
      seen: value.seen,
      prevention_rule: value.prevention_rule,
      why: value.why,
      correction_sources: [...value.correction_sources].sort(compareLex),
      enforced_by: value.enforced_by,
      promoted: value.promoted,
      lines: value.lines,
    }));

  return { judgment, themes, field_errors, evidence_errors };
}

export function formatMaintenanceTriageText(report: MaintenanceTriageReport): string {
  const lines: string[] = [];
  if (report.judgment === null) {
    lines.push('[Maintenance] Judgment themes are not computed until the field errors are fixed.');
  } else {
    lines.push('[Maintenance] Themes enforced by judgment at Seen 3× or more:');
    for (const item of report.judgment) {
      const promotion = item.promoted ? `Promoted: ${item.promoted}` : 'not promoted';
      lines.push(`- ${item.theme} (Seen ${item.seen}×, ${promotion})`);
    }
  }
  if (report.field_errors.length > 0) {
    lines.push('[Maintenance] Entries with a missing or malformed field:');
    for (const error of report.field_errors) {
      lines.push(`- ${LEDGER_PATH}:${error.line} ${error.theme}: ${error.field} "${error.value}"; ${error.fix}`);
    }
  }
  if (report.evidence_errors.length > 0) {
    lines.push('[Maintenance] Entries whose only Triggered by correction is a consolidation commit:');
    for (const error of report.evidence_errors) {
      lines.push(`- ${error.theme}: ${error.trigger}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Run the maintenance-triage CLI interface in-process without spawning bash, awk, or jq. */
export function runMaintenanceTriageCli(
  args: readonly string[] = [],
  options: MaintenanceTriageOptions = {},
): MaintenanceTriageCliResult {
  const redact = options.redact;
  const text = (value: string): string => (redact ? redact(value) : value);
  const json = (value: unknown): string => `${JSON.stringify(
    value,
    redact ? (_key, item: unknown) => (typeof item === 'string' ? redact(item) : item) : undefined,
  )}\n`;
  let outputMode: 'text' | 'json' | 'entries' = 'text';
  let entriesFile = '';

  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === '--json') {
      outputMode = 'json';
    } else if (arg === '--entries') {
      if (index + 1 >= args.length) {
        return { exitCode: 1, stdout: '', stderr: USAGE_TEXT };
      }
      outputMode = 'entries';
      entriesFile = args[++index]!;
    } else if (arg === '--help' || arg === '-h') {
      return { exitCode: 0, stdout: USAGE_TEXT, stderr: '' };
    } else {
      return { exitCode: 1, stdout: USAGE_TEXT, stderr: text(`Unknown argument: ${arg}\n`) };
    }
  }

  const cwd = options.cwd ?? process.cwd();

  if (outputMode === 'entries') {
    const target = resolve(cwd, entriesFile);
    if (!isRegularFile(target)) {
      return { exitCode: 1, stdout: '', stderr: text(`[Maintenance] Ledger file not found: ${entriesFile}\n`) };
    }
    const entries = parseLedgerEntries(readFileSync(target, 'utf8'));
    return { exitCode: 0, stdout: json(entries), stderr: '' };
  }

  const ledgerPath = resolve(cwd, LEDGER_PATH);
  if (!isRegularFile(ledgerPath)) {
    const stdout = outputMode === 'json'
      ? '{"judgment":[],"themes":[],"field_errors":[],"evidence_errors":[]}\n'
      : '[Maintenance] No tasks/lessons.md found.\n';
    return { exitCode: 0, stdout, stderr: '' };
  }

  const entries = parseLedgerEntries(readFileSync(ledgerPath, 'utf8'));
  const consolidationRefs = readConsolidationRefs(createGitRunner(options));
  const report = buildMaintenanceTriageReport(entries, consolidationRefs);
  const errorCount = report.field_errors.length + report.evidence_errors.length;
  const stdout = outputMode === 'json'
    ? json(report)
    : text(formatMaintenanceTriageText(report));

  return { exitCode: errorCount === 0 ? 0 : 1, stdout, stderr: '' };
}
