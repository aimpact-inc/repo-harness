/**
 * Pure core definitions, shell-command lexers, and report formatters for the
 * repo-harness `StateBoundaries` rule (zero Node/Bun I/O imports).
 */
import type { CodeBoundariesConfig } from './code-boundaries';
import { RULES } from './rules';

export const STATE_BOUNDARIES_RESULT_SCHEMA = 'repo-harness.rule-result.state-boundaries/v1' as const;

export const CORE_ROOTS = ['src/core'] as const;
export const INTRA_LAYER_ROOTS = ['src/cli', 'src/core', 'src/effects'] as const;
export const TIER_ROOTS = ['src', 'scripts'] as const;
export const HARNESS_TIERS: ReadonlySet<string> = new Set(['core', 'plugin', 'composition']);
export const HARNESS_CONTRACTS: ReadonlySet<string> = new Set(['Host', 'Event', 'Review', 'Surface', 'Check']);

// Keyed by "<dir> <-> <dir>" in sorted order; each value states why the cycle remains.
// Remove an entry when its cycle is gone; the checker reports a stale entry.
export const INTRA_LAYER_CYCLE_ALLOWANCES: Readonly<Record<string, string>> = {};

// Loads the Pi SDK selected on PATH at runtime.
export const RUNTIME_SDK_LOADS: Readonly<Record<string, string>> = {
  'src/effects/pi-capability-child.ts':
    "import(pathToFileURL(join(process.argv[2]!, 'dist/config.js')).href)",
  'src/effects/pi-model-child.ts':
    "import(pathToFileURL(join(root, 'dist/index.js')).href)",
};

export const CAPABILITY_SOURCE = 'src/core/capabilities/registry.ts';
export const CAPABILITY_SCRIPT = 'scripts/capability-resolver.ts';
export const CAPABILITY_PROJECTION = 'assets/templates/helpers/capability-resolver.ts';
export const STATE_SNAPSHOT_ADAPTER = 'src/cli/hook/state-snapshot.ts';
export const BOSS_WRITE_RUN_SOURCE = 'src/effects/operator/write-run.ts';
export const BOSS_ADVISOR_ROUTE_SOURCE = 'src/effects/operator/advisor-seat-route.ts';
export const RETIRED_ADAPTER_PATHS = [
  'src/cli/hook/workflow-profile.ts',
  'src/operator-web',
  'packages/operator-web',
] as const;

export const REPO_HARNESS_CODE_BOUNDARIES_CONFIG: CodeBoundariesConfig = {
  enabled: true,
  pure_roots: ['src/core'],
  forbid_imports: [
    { from: 'src/core', to: 'src/cli', fix: 'keep src/core free of CLI adapter dependencies' },
    { from: 'src/core', to: 'src/effects', fix: 'inject effect ports instead of importing src/effects from src/core' },
    { from: 'src/core', to: 'commander', fix: 'keep CLI framework imports in src/cli' },
    { from: 'src/core', to: '@modelcontextprotocol/sdk', fix: 'keep MCP SDK imports out of src/core' },
    { from: 'src/effects', to: 'src/cli', fix: 'keep src/effects free of CLI adapter dependencies' },
    { from: 'src', to: 'scripts', fix: 'keep runtime code under src/ independent of scripts/' },
  ],
  no_intra_layer_cycles: ['src/cli', 'src/core', 'src/effects'],
  retired_paths: [...RETIRED_ADAPTER_PATHS],
};

export const CANONICAL_SYMBOL_OWNERS: Readonly<Record<string, string>> = {
  WorkflowProfile: 'src/core/workflow/profile.ts',
  WorkflowOperationKind: 'src/core/workflow/profile.ts',
  WorkflowProfileInput: 'src/core/workflow/profile.ts',
  WorkflowProfileSignals: 'src/core/workflow/profile.ts',
  WorkflowProfileResolution: 'src/core/workflow/profile.ts',
  WorkflowProfileError: 'src/core/workflow/profile.ts',
  WorkflowProfileResult: 'src/core/workflow/profile.ts',
  StrictRiskCategory: 'src/core/workflow/profile.ts',
  resolveWorkflowProfile: 'src/core/workflow/profile.ts',
  CAPABILITY_REGISTRY_VERSION: CAPABILITY_SOURCE,
  ContractFiles: CAPABILITY_SOURCE,
  Capability: CAPABILITY_SOURCE,
  CapabilityRegistry: CAPABILITY_SOURCE,
  CapabilityRegistryDiagnosticCode: CAPABILITY_SOURCE,
  CapabilityRegistryDiagnostic: CAPABILITY_SOURCE,
  CapabilityRegistryResolution: CAPABILITY_SOURCE,
  CapabilityPathMatch: CAPABILITY_SOURCE,
  CapabilityPathMatchResult: CAPABILITY_SOURCE,
  CapabilityPathResolution: CAPABILITY_SOURCE,
  normalizeCapabilityPath: CAPABILITY_SOURCE,
  validateCapabilityRegistryValue: CAPABILITY_SOURCE,
  parseCapabilityRegistry: CAPABILITY_SOURCE,
  matchCapabilityPath: CAPABILITY_SOURCE,
  resolveCapabilityPaths: CAPABILITY_SOURCE,
  CAPABILITY_SOURCE_MODES: CAPABILITY_SOURCE,
  CapabilitySourceMode: CAPABILITY_SOURCE,
  ArchcontextPathOwner: CAPABILITY_SOURCE,
  architectureModulePathFor: CAPABILITY_SOURCE,
  capabilityPathResolutionFromArchcontextOwners: CAPABILITY_SOURCE,
  stripWrappingQuotes: 'src/core/state/artifact-parsers.ts',
  markdownHeader: 'src/core/state/artifact-parsers.ts',
  markdownBullet: 'src/core/state/artifact-parsers.ts',
  markdownSection: 'src/core/state/artifact-parsers.ts',
  markdownSectionHeader: 'src/core/state/artifact-parsers.ts',
  parseAllowedPaths: 'src/core/state/artifact-parsers.ts',
  firstOpenTask: 'src/core/state/artifact-parsers.ts',
  parseIsoOrLocalTimestamp: 'src/core/state/artifact-parsers.ts',
  planStatusFromText: 'src/core/state/artifact-parsers.ts',
  planSlugFromPath: 'src/core/state/artifact-parsers.ts',
  artifactStemFromPlan: 'src/core/state/artifact-parsers.ts',
  evidenceContractComplete: 'src/core/state/artifact-parsers.ts',
  EffectiveStateV2: 'src/core/state/types.ts',
  EffectiveState: 'src/core/state/types.ts',
  EffectiveStateInputs: 'src/core/state/project-effective-state.ts',
  projectEffectiveState: 'src/core/state/project-effective-state.ts',
} as const;

export const REQUIRED_CAPABILITY_IMPORTS: ReadonlySet<string> = new Set([
  'matchCapabilityPath',
  'normalizeCapabilityPath',
  'parseCapabilityRegistry',
]);

export const FORBIDDEN_CORE_MODULES = [
  'fs',
  'path',
  'child_process',
  'process',
  'commander',
  '@modelcontextprotocol/sdk',
] as const;

export const PROCESS_EXECUTION_CALLS: ReadonlySet<string> = new Set([
  'Bun.$',
  'Bun.spawn',
  'Bun.spawnSync',
  'Deno.Command',
  '$',
  'exec',
  'execFile',
  'execFileSync',
  'execSync',
  'fork',
  'process.abort',
  'process.chdir',
  'process.exit',
  'process.kill',
  'spawn',
  'spawnSync',
]);

export type HostCliName = 'agy' | 'codex' | 'claude' | 'pi' | 'hc' | 'herdr-app';
export const HOST_CLI_NAMES: ReadonlySet<HostCliName> = new Set(['agy', 'codex', 'claude', 'pi', 'hc', 'herdr-app']);
export const HOST_CLI_OWNERS: Readonly<Record<HostCliName, string>> = {
  hc: 'src/effects/terminal/herdr-core.ts',
  'herdr-app': 'src/effects/terminal/herdr-core.ts',
  pi: 'src/effects/pi-host-probe.ts',
  agy: 'src/effects/board/seats-catalog.ts',
  codex: 'src/effects/board/seats-catalog.ts',
  claude: 'src/effects/board/seats-catalog.ts',
};
export const HOST_CLI_LAUNCHER_OWNERS: ReadonlySet<string> = new Set([
  'src/effects/terminal/herdr-core.ts',
  'src/effects/terminal/herdr-connect.ts',
  'src/effects/pi-host-probe.ts',
  'src/effects/board/quota.ts',
  'src/effects/board/seats-catalog.ts',
  'src/cli/commands/seats-runtime.ts',
]);
export const CHILD_PROCESS_SPECIFIERS: ReadonlySet<string> = new Set(['child_process', 'node:child_process']);
export const CHILD_PROCESS_SPAWN_FUNCS: ReadonlySet<string> = new Set([
  'spawn',
  'spawnSync',
  'execFile',
  'execFileSync',
  'exec',
  'execSync',
]);
export const LAUNCH_TARGET_PROPS: ReadonlySet<string> = new Set(['command', 'path', 'entryPath']);
export const isHostCliSourceFile = (name: string): boolean => /\.(?:[cm]?[jt]s|[jt]sx)$/.test(name) && !/\.d\.[cm]?ts$/.test(name);

export const CLI_AUTHORITY_NAME = /^(?:(?:calculate|compute|derive|parse|validate|match|resolve).*WorkflowProfile|(?:parse|validate|match|resolve).*Capability(?:Registry|Path|Paths)|(?:extract|parse).*(?:AllowedPaths|ArtifactAuthority|WorkflowArtifact)|(?:get|parse|resolve).*PlanStatus|artifactStemFromPlan(?:Path)?|evidenceContractComplete|markdown(?:Header|Bullet|Section|SectionHeader)|firstOpenTask|parseIsoOrLocalTimestamp)$/i;
export const SNAPSHOT_AUTHORITY_NAME = /(?:markdown|allowedpaths|parseiso|firstopentask|state(?:lock|cache|version)|git(?:common|dir|head|rev|status)|readfilesync|writefilesync|renameSync|spawnSync|execSync)/i;
export const SNAPSHOT_FORBIDDEN_IMPORT = /(?:artifact-parsers|workflow\/profile|capabilities\/registry|state-lock|git-state-version-store|collect-state-inputs)/;

export interface StateBoundaryViolation {
  readonly code: string;
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly message: string;
}

export interface StateBoundaryCheckResult {
  readonly ok: boolean;
  readonly filesChecked: number;
  readonly violations: readonly StateBoundaryViolation[];
}

export interface StateBoundariesErrorDetail {
  readonly code: string;
  readonly message: string;
}

export interface StateBoundariesResult {
  readonly schema: typeof STATE_BOUNDARIES_RESULT_SCHEMA;
  readonly rule: typeof RULES.StateBoundaries.id;
  readonly status: 'pass' | 'violation' | 'error';
  readonly checked_files: number | null;
  readonly violations: readonly StateBoundaryViolation[];
  readonly error: StateBoundariesErrorDetail | null;
}

export function stateBoundaryViolation(
  code: string,
  file: string,
  message: string,
  line = 1,
  column = 1,
): StateBoundaryViolation {
  return { code, file, line, column, message };
}

export function sortedStateBoundaryViolations(violations: readonly StateBoundaryViolation[]): StateBoundaryViolation[] {
  return [...violations].sort((left, right) =>
    left.file.localeCompare(right.file) ||
    left.line - right.line ||
    left.column - right.column ||
    left.code.localeCompare(right.code) ||
    left.message.localeCompare(right.message));
}

export function forbiddenCoreModule(specifier: string): string | null {
  const normalized = specifier.startsWith('node:') ? specifier.slice('node:'.length) : specifier;
  return FORBIDDEN_CORE_MODULES.find(
    (candidate) => normalized === candidate || normalized.startsWith(`${candidate}/`),
  ) ?? null;
}

export type ShellDialect = 'posix' | 'cmd' | 'both';
const POSIX_KW = new Set(['if', 'then', 'elif', 'else', 'do', 'while', 'until', '!', '{']);
const POSIX_SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'ksh', 'mksh', 'csh', 'tcsh', 'fish']);
const exeStem = (raw: string): string => (raw.trim().split(/[\\/]/).at(-1) ?? '').replace(/\.(?:exe|cmd|bat|com)$/i, '').toLowerCase();
export const shellDialectFromPath = (raw: string): ShellDialect => {
  const s = exeStem(raw);
  return POSIX_SHELLS.has(s) ? 'posix' : s === 'cmd' ? 'cmd' : 'both';
};

export function hostCliFromExecutableText(raw: string, stripQuotes: 'both' | 'none' = 'both'): HostCliName | null {
  const trimmed = stripQuotes === 'both' ? raw.trim().replace(/^["']|["']$/g, '') : raw.trim();
  const stem = trimmed === '' ? '' : exeStem(trimmed);
  return HOST_CLI_NAMES.has(stem as HostCliName) ? (stem as HostCliName) : null;
}

const isPosixBoundary = (ch: string): boolean => ch === ' ' || ch === '\t' || ch === '<' || ch === '>' || ch === '(' || ch === ')';

export function splitUnquotedPosixCommands(raw: string): { readonly commands: string[]; readonly substitutions: string[] } {
  const commands: string[] = [];
  const substitutions: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let inWord = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      cur += ch;
      continue;
    }
    if (ch === '$' && raw[i + 1] === '(' && raw[i + 2] !== '(') {
      let depth = 1;
      let j = i + 2;
      let sq: '"' | "'" | null = null;
      let iw = false;
      for (; j < raw.length && depth > 0; j += 1) {
        const c = raw[j]!;
        if (sq === "'") { if (c === "'") sq = null; continue; }
        if (c === '\\' && j + 1 < raw.length) { j += 1; iw = true; continue; }
        if (sq === '"') { if (c === '"') sq = null; continue; }
        if (c === '"' || c === "'") { sq = c; iw = true; continue; }
        if (c === '#' && !iw) { while (j + 1 < raw.length && raw[j + 1] !== '\n') j += 1; continue; }
        if (c === '(' || c === ')') { depth += c === '(' ? 1 : -1; iw = false; }
        else iw = !(isPosixBoundary(c) || c === ';' || c === '&' || c === '|' || c === '\n');
      }
      if (depth === 0) {
        substitutions.push(raw.slice(i + 2, j - 1));
        cur += raw.slice(i, j);
        inWord = true;
        i = j - 1;
        continue;
      }
    }
    if (ch === '`') {
      let sub = '';
      let j = i + 1;
      for (; j < raw.length && raw[j] !== '`'; j += 1) {
        if (raw[j] === '\\' && j + 1 < raw.length && (raw[j + 1] === '`' || raw[j + 1] === '\\' || raw[j + 1] === '$' || (quote === '"' && raw[j + 1] === '"'))) sub += raw[++j]!;
        else sub += raw[j]!;
      }
      if (j < raw.length) {
        substitutions.push(sub);
        cur += raw.slice(i, j + 1);
        inWord = true;
        i = j;
        continue;
      }
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < raw.length) { cur += ch + raw[++i]!; continue; }
      if (ch === '"') quote = null;
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; inWord = true; cur += ch; continue; }
    if (ch === '\\' && i + 1 < raw.length) { if (raw[i + 1] === '\n') { i += 1; continue; } inWord = true; cur += ch + raw[++i]!; continue; }
    if (ch === '#' && !inWord) { while (i + 1 < raw.length && raw[i + 1] !== '\n') i += 1; continue; }
    if ((ch === '&' && (raw[i - 1] === '>' || raw[i - 1] === '<' || raw[i + 1] === '>')) || (ch === '|' && raw[i - 1] === '>')) {
      inWord = false;
      cur += ch;
      continue;
    }
    if (ch === ';' || ch === '&' || ch === '|' || ch === '\n') {
      if (cur.replace(/^[ \t]+|[ \t]+$/g, '') !== '') commands.push(cur);
      cur = '';
      inWord = false;
      continue;
    }
    inWord = !isPosixBoundary(ch);
    cur += ch;
  }
  if (cur.replace(/^[ \t]+|[ \t]+$/g, '') !== '') commands.push(cur);
  return { commands, substitutions };
}

function readPosixWord(str: string, start: number): { readonly raw: string; readonly value: string; readonly quoted: boolean; readonly next: number } {
  let value = '';
  let quote: '"' | "'" | null = null;
  let quoted = false;
  let i = start;
  for (; i < str.length; i += 1) {
    const ch = str[i]!;
    if (quote !== null) {
      if (ch === '\\' && quote === '"' && i + 1 < str.length && '"`$\\'.includes(str[i + 1]!)) { value += str[++i]!; continue; }
      if (ch === '\\' && quote === '"' && str[i + 1] === '\n') { i += 1; continue; }
      if (ch === quote) { quote = null; continue; }
      value += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; quoted = true; continue; }
    if (ch === '\\' && i + 1 < str.length) { if (str[i + 1] === '\n') { i += 1; continue; } quoted = true; value += str[++i]!; continue; }
    if (isPosixBoundary(ch) || ch === ';' || ch === '&' || ch === '|' || ch === '\n') break;
    value += ch;
  }
  return { raw: str.slice(start, i), value, quoted, next: i };
}

export function hostCliFromPosixCommand(raw: string, depth = 0): HostCliName | null {
  if (depth > 4) return null;
  const { commands, substitutions } = splitUnquotedPosixCommands(raw);
  for (const sub of substitutions) {
    const cli = hostCliFromPosixCommand(sub, depth + 1);
    if (cli) return cli;
  }
  for (const seg of commands) {
    let pos = 0;
    const skip = (re: RegExp) => { const m = re.exec(seg.slice(pos)); if (m) pos += m[0].length; };
    while (pos < seg.length) {
      skip(/^[ \t(]+/);
      const redir = /^(?:[0-9]*(?:<<-|<<<|<<|>>|<&|>&|<>|>\||<|>)|&>>|&>)/.exec(seg.slice(pos));
      if (redir) { pos += redir[0].length; skip(/^[ \t]*/); pos = readPosixWord(seg, pos).next; continue; }
      const w = readPosixWord(seg, pos);
      if (w.next === pos) break;
      pos = w.next;
      if (!w.quoted && (POSIX_KW.has(w.value) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w.raw))) continue;
      if (!w.quoted && (w.value === 'exec' || w.value === 'command' || w.value === 'env' || w.value === 'nohup' || w.value === 'time')) {
        let queryOnly = false;
        while (pos < seg.length) {
          skip(/^[ \t]+/);
          const saved = pos;
          const opt = readPosixWord(seg, pos);
          if (opt.next === pos || opt.quoted || !opt.value.startsWith('-') || opt.value === '-') { pos = saved; break; }
          pos = opt.next;
          if (opt.value === '--') break;
          if (w.value === 'command' && /[vV]/.test(opt.value)) { queryOnly = true; break; }
          if ((w.value === 'exec' && opt.value === '-a') || (w.value === 'env' && (opt.value === '-u' || opt.value === '-C'))) {
            skip(/^[ \t]+/);
            pos = readPosixWord(seg, pos).next;
          }
        }
        if (queryOnly) break;
        continue;
      }
      const cli = hostCliFromExecutableText(w.value, 'none');
      if (cli) return cli;
      break;
    }
  }
  return null;
}

export function splitUnquotedCmdCommands(raw: string): string[] {
  const commands: string[] = [];
  let cur = '';
  let inQuote = false;
  const flush = () => {
    if (cur.replace(/^[ \t\r]+|[ \t\r]+$/g, '') !== '') commands.push(cur);
    cur = '';
  };
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === '"') { inQuote = !inQuote; cur += ch; continue; }
    if (inQuote) { cur += ch; continue; }
    if (ch === '^' && i + 1 < raw.length) { cur += ch + raw[++i]!; continue; }
    if (/^[ \t\r(@]*$/.test(cur) && /^rem(?=[ \t\r\n]|$)/i.test(raw.slice(i))) { while (i + 1 < raw.length && raw[i + 1] !== '\n') i += 1; continue; }
    if (ch === '&' && (raw[i - 1] === '>' || raw[i - 1] === '<')) { cur += ch; continue; }
    if (ch === '&' || ch === '|' || ch === '\n' || (ch === ')' && /^[ \t\r]+else(?=[ \t\r(\n]|$)/i.test(raw.slice(i + 1)))) { flush(); continue; }
    cur += ch;
  }
  flush();
  return commands;
}

function readCmdWord(str: string, start: number): { readonly value: string; readonly quoted: boolean; readonly next: number } {
  let value = '';
  let inQuote = false;
  let quoted = false;
  let i = start;
  for (; i < str.length; i += 1) {
    const ch = str[i]!;
    if (ch === '"') { inQuote = !inQuote; quoted = true; continue; }
    if (inQuote) { value += ch; continue; }
    if (ch === '^' && i + 1 < str.length) { value += str[++i]!; continue; }
    if (/[ \t\r\n&|<>()=,;]/.test(ch)) break;
    value += ch;
  }
  return { value, quoted, next: i };
}

export function hostCliFromCmdCommand(raw: string): HostCliName | null {
  for (const seg of splitUnquotedCmdCommands(raw)) {
    let pos = 0;
    const skip = (re: RegExp) => { const m = re.exec(seg.slice(pos)); if (m) pos += m[0].length; };
    while (pos < seg.length) {
      skip(/^[ \t\r(@]+/);
      const redir = /^[0-9]*(?:>>|<&|>&|<|>)/.exec(seg.slice(pos));
      if (redir) { pos += redir[0].length; skip(/^[ \t]*/); pos = readCmdWord(seg, pos).next; continue; }
      const w = readCmdWord(seg, pos);
      if (w.next === pos) break;
      pos = w.next;
      const lower = w.value.toLowerCase();
      if (!w.quoted && (lower === 'call' || lower === 'else')) continue;
      if (!w.quoted && lower === 'if') {
        skip(/^[ \t]+/); skip(/^\/i(?=[ \t]|$)[ \t]*/i); skip(/^not(?=[ \t]|$)[ \t]*/i);
        const cond = readCmdWord(seg, pos);
        pos = cond.next;
        if (/^(?:exist|defined|errorlevel|cmdextversion)$/i.test(cond.value)) {
          skip(/^[ \t]+/);
          pos = readCmdWord(seg, pos).next;
        } else if (!cond.value.includes('==')) {
          skip(/^[ \t]+/);
          const cmp = /^(?:==|(?:equ|neq|lss|leq|gtr|geq)(?=[ \t]|$))/i.exec(seg.slice(pos));
          if (cmp) { pos += cmp[0].length; skip(/^[ \t]+/); pos = readCmdWord(seg, pos).next; }
        }
        continue;
      }
      const cli = hostCliFromExecutableText(w.value, 'none');
      if (cli) return cli;
      break;
    }
  }
  return null;
}

export const hostCliFromShellCommand = (raw: string, dialect: ShellDialect = 'both'): HostCliName | null =>
  dialect === 'posix' ? hostCliFromPosixCommand(raw) : dialect === 'cmd' ? hostCliFromCmdCommand(raw) : hostCliFromPosixCommand(raw) ?? hostCliFromCmdCommand(raw);

export function stateBoundariesError(message: string, code = 'state_boundaries_error'): StateBoundariesResult {
  return {
    schema: STATE_BOUNDARIES_RESULT_SCHEMA,
    rule: RULES.StateBoundaries.id,
    status: 'error',
    checked_files: null,
    violations: [],
    error: { code, message },
  };
}

export function toStateBoundariesResult(check: StateBoundaryCheckResult): StateBoundariesResult {
  return {
    schema: STATE_BOUNDARIES_RESULT_SCHEMA,
    rule: RULES.StateBoundaries.id,
    status: check.ok ? 'pass' : 'violation',
    checked_files: check.filesChecked,
    violations: check.violations,
    error: null,
  };
}

export function describeStateBoundaries(result: StateBoundariesResult): string[] {
  if (result.status === 'error') {
    return [`[state-boundaries] error (${result.error?.code ?? 'error'}): ${result.error?.message ?? 'unknown error'}`];
  }
  if (result.status === 'pass') {
    return [`[state-boundaries] OK: ${result.checked_files} TypeScript files checked; canonical helper projection verified`];
  }
  const lines = result.violations.map(
    (item) => `[state-boundaries] ${item.code} ${item.file}:${item.line}:${item.column} ${item.message}`,
  );
  lines.push(`[state-boundaries] failed: ${result.violations.length} violation(s)`);
  return lines;
}

const escapeMd = (text: string): string =>
  text.replace(/[\\|`<>]/gu, (ch) => ch === '\\' ? '\\\\' : ch === '|' ? '\\|' : ch === '`' ? '\\`' : ch === '<' ? '&lt;' : '&gt;');

export function renderStateBoundariesSummary(result: StateBoundariesResult): string {
  if (result.status === 'error') {
    return `### StateBoundaries: not checked (error ${escapeMd(result.error?.code ?? 'error')})\n\n${escapeMd(result.error?.message ?? '')}\n`;
  }
  if (result.status === 'pass') {
    return `### StateBoundaries: pass\n\nChecked ${result.checked_files} source file(s), 0 violations.\n`;
  }
  const rows = result.violations.map((item) =>
    `| ${escapeMd(item.code)} | ${escapeMd(`${item.file}:${item.line}:${item.column}`)} | ${escapeMd(item.message)} |`);
  return [
    '### StateBoundaries: violation',
    '',
    `Checked ${result.checked_files} source file(s), ${result.violations.length} violation(s).`,
    '',
    '| Code | Location | Message |',
    '| --- | --- | --- |',
    ...rows,
    '',
    ...(RULES.StateBoundaries.repair ? [RULES.StateBoundaries.repair, ''] : []),
  ].join('\n');
}

export type TierOwner =
  | { readonly kind: 'owned'; readonly nodeId: string; readonly capabilityId: string; readonly candidates: readonly string[] }
  | { readonly kind: 'unowned' }
  | { readonly kind: 'ambiguous'; readonly candidates: readonly string[] };

export interface NodeTier {
  readonly tier: string;
  readonly contract: string | null;
}

export interface TierCheckResolution {
  readonly tiers: ReadonlyMap<string, NodeTier>;
  readonly owners: ReadonlyMap<string, TierOwner>;
  readonly modelViolations: readonly StateBoundaryViolation[];
}

export type TierCheckAuthority = (
  repoRoot: string,
  endpoints: readonly string[],
) => Promise<TierCheckResolution>;

