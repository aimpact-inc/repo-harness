import {
  expectedPiSeatLabelsMatch,
  isWaitingShellForeground,
  type PiSeatExpectedLabels,
  type PiSeatObservedLabels,
  type WaitingShellForeground,
} from './pi-seat-startup';

/** OSC 7501 child record id emitted by Codex during its startup folder-trust screen (`StartupDialog::Trust`). */
export const CODEX_TRUST_DIALOG_RECORD_ID = 'startup/trust';
/** Maximum time to wait for Codex's startup trust dialog or ready status after placement. */
export const CODEX_SEAT_STARTUP_TIMEOUT_MS = 15_000;
/** Poll interval between `hcGet` reads while observing Codex startup. */
export const CODEX_SEAT_STARTUP_POLL_MS = 100;
/** Maximum time to wait for `startup/trust` to clear after sending one Enter key. */
export const CODEX_TRUST_CONFIRM_SETTLE_TIMEOUT_MS = 10_000;
/** Timeout for the `hc keys` call itself (`hc keys` waits ~3 s of terminal quiet before sending). */
export const CODEX_TRUST_KEYS_TIMEOUT_MS = 10_000;

export type CodexRestrictedStartupResult = 'skipped' | 'confirmed' | 'ready' | 'exited' | 'timeout' | 'unknown';
export type CodexRestrictedStartupObservation = 'trust_prompt' | 'ready' | 'exited' | 'pending';

export interface CodexStatusRecord {
  readonly state: string;
  readonly app?: string;
  readonly kind?: string | null;
}

export interface CodexSeatTerminalObservation {
  readonly state: 'live' | 'finished';
  readonly labels: PiSeatObservedLabels;
  readonly status: CodexStatusRecord | null;
  readonly records?: Readonly<Record<string, CodexStatusRecord>>;
  readonly foreground: WaitingShellForeground | null;
}

const LOGIN_SHELLS: ReadonlySet<string> = new Set(['sh', 'zsh', 'bash']);
const CODEX_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-m', '--model',
  '-s', '--sandbox',
  '-p', '--profile',
  '-a', '--ask-for-approval',
  '-i', '--image',
  '--add-dir',
  '--enable', '--disable',
  '--remote', '--remote-auth-token-env',
  '--local-provider',
  '--env',
]);

function executableBasename(value: string): string {
  const slash = Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\'));
  return slash === -1 ? value : value.slice(slash + 1);
}

function unwrapCodexArgv(argv: readonly string[]): readonly string[] | null {
  let index = 0;
  if (
    index + 4 <= argv.length
    && LOGIN_SHELLS.has(executableBasename(argv[index]!))
    && argv[index + 1] === '-lic'
  ) {
    index += 4;
  }
  if (
    index + 3 <= argv.length
    && argv[index] === '/bin/sh'
    && argv[index + 1] === '-c'
    && argv[index + 2]!.includes('seats label')
  ) {
    const script = argv[index + 2]!;
    if (script.includes('_rh_exec')) {
      if (script.includes('shift 3 && _rh_exec "$@"') && index + 7 <= argv.length) index += 7;
      else if (script.includes('shift 2 && _rh_exec "$@"') && index + 6 <= argv.length) index += 6;
      else return null;
    } else if (script.includes('shift 3 && exec "$@"') && index + 7 <= argv.length) index += 7;
    else if (script.includes('shift 2 && exec "$@"') && index + 6 <= argv.length) index += 6;
    else return null;
  }
  if (
    index + 3 <= argv.length
    && executableBasename(argv[index]!) === 'sandbox-exec'
    && argv[index + 1] === '-f'
  ) {
    index += 3;
  } else if (index < argv.length && executableBasename(argv[index]!) === 'bwrap') {
    const separator = argv.indexOf('--', index + 1);
    if (separator === -1) return null;
    index = separator + 1;
  }
  if (index < argv.length && (argv[index] === 'env' || argv[index] === '/usr/bin/env')) {
    index += 1;
    while (index < argv.length) {
      const token = argv[index]!;
      if (token === '-u') {
        if (index + 1 >= argv.length) return null;
        index += 2;
      } else if (token === '--') {
        index += 1;
        break;
      } else if (!token.startsWith('-') && token.includes('=')) {
        index += 1;
      } else {
        break;
      }
    }
  }
  if (index >= argv.length) return null;
  const command = argv[index]!;
  if (command !== 'codex' && !command.endsWith('/codex')) return null;
  return argv.slice(index + 1);
}

/**
 * True only when the launched Codex command explicitly pairs `--cd <cwd>` with a single
 * `-c projects={"<cwd>"={trust_level="untrusted"}}` override and no `--trust` flag.
 * Stops at `--` so prompt text never satisfies the check.
 */
export function hasCodexUntrustedProjectOverride(argv: readonly string[]): boolean {
  const args = unwrapCodexArgv(argv);
  if (args === null) return false;
  let cdPath: string | null = null;
  const configOverrides: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (token === '--') break;
    if (token === '--trust') return false;
    if (token === '--cd' || token === '-C') {
      const next = args[index + 1];
      if (next === undefined || next.length === 0) return false;
      if (cdPath !== null && cdPath !== next) return false;
      cdPath = next;
      index += 1;
      continue;
    }
    if (token.startsWith('--cd=')) {
      const next = token.slice('--cd='.length);
      if (next.length === 0) return false;
      if (cdPath !== null && cdPath !== next) return false;
      cdPath = next;
      continue;
    }
    if (token === '-c' || token === '--config') {
      const next = args[index + 1];
      if (next === undefined) return false;
      configOverrides.push(next);
      index += 1;
      continue;
    }
    if (token.startsWith('--config=')) {
      configOverrides.push(token.slice('--config='.length));
      continue;
    }
    if (CODEX_VALUE_FLAGS.has(token)) {
      if (index + 1 >= args.length) return false;
      index += 1;
    }
  }
  if (cdPath === null || cdPath.length === 0) return false;
  const projectOverrides = configOverrides.filter(entry => entry.startsWith('projects=') || entry.startsWith('projects.'));
  const expected = `projects={${JSON.stringify(cdPath)}={trust_level="untrusted"}}`;
  return projectOverrides.length === 1 && projectOverrides[0] === expected;
}

/** True when an OSC 7501 record reports Codex's startup folder-trust permission dialog. */
export function isCodexTrustDialogRecord(record: CodexStatusRecord | undefined): boolean {
  return record !== undefined && record.app === 'codex' && record.state === 'blocked' && record.kind === 'permission';
}

/**
 * Classify one `hcGet` snapshot of a newly placed Codex review seat launched with an untrusted project override:
 * - `'trust_prompt'`: expected labels match, terminal is live, `records['startup/trust']` is the only blocked dialog, and foreground is not a waiting shell.
 * - `'ready'`: expected labels match, terminal is live, `startup/trust` is absent, and Codex reported root status.
 * - `'exited'`: expected labels match and either the terminal finished or dropped back to a waiting login shell.
 * - `'pending'`: startup has not reached a terminal or dialog state yet.
 */
export function classifyCodexRestrictedStartup(
  terminal: CodexSeatTerminalObservation,
  expected: PiSeatExpectedLabels,
): CodexRestrictedStartupObservation {
  if (!expectedPiSeatLabelsMatch(terminal.labels, expected)) return 'pending';
  if (terminal.state === 'finished') return 'exited';
  const hasTrustPrompt = isCodexTrustDialogRecord(terminal.records?.[CODEX_TRUST_DIALOG_RECORD_ID]);
  if (hasTrustPrompt) {
    const hasOtherBlockedRecord = terminal.records !== undefined && Object.entries(terminal.records)
      .some(([id, record]) => id !== CODEX_TRUST_DIALOG_RECORD_ID && record.state === 'blocked');
    if (hasOtherBlockedRecord || terminal.status?.state === 'blocked' || isWaitingShellForeground(terminal.foreground)) {
      return 'pending';
    }
    return 'trust_prompt';
  }
  if (terminal.status?.app === 'codex') return 'ready';
  if (terminal.status === null && isWaitingShellForeground(terminal.foreground)) return 'exited';
  return 'pending';
}
