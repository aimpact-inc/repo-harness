import {
  CODEX_SEAT_STARTUP_POLL_MS,
  CODEX_SEAT_STARTUP_TIMEOUT_MS,
  CODEX_TRUST_CONFIRM_SETTLE_TIMEOUT_MS,
  CODEX_TRUST_DIALOG_RECORD_ID,
  CODEX_TRUST_KEYS_TIMEOUT_MS,
  classifyCodexRestrictedStartup,
  hasCodexUntrustedProjectOverride,
  isCodexTrustDialogRecord,
  type CodexRestrictedStartupResult,
} from '../../../core/board/seats-dispatch/codex-seat-startup';
import {
  expectedPiSeatLabelsMatch,
  isWaitingShellForeground,
  placedTerminalAddress,
  type PiSeatExpectedLabels,
  type PiSeatObservedLabels,
} from '../../../core/board/seats-dispatch/pi-seat-startup';
import {
  HERDR_CORE_TIMEOUT_MS,
  HerdrCoreError,
  hcGet,
  hcKeys,
  type HcTerminal,
  type HerdrCoreOptions,
} from '../../terminal/herdr-core';
import { RH_LABEL } from '../../terminal/herdr-labels';

export interface CodexSeatStartupOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly settleTimeoutMs?: number;
  readonly keysTimeoutMs?: number;
  readonly pollMs?: number;
  readonly now?: () => number;
  readonly wait?: (ms: number) => Promise<void>;
  readonly readTerminal?: (address: string, options: HerdrCoreOptions) => HcTerminal;
  readonly sendKeys?: (address: string, keys: readonly string[], options: HerdrCoreOptions) => { readonly turn: number };
}

export interface CodexSeatStartupCheckResult {
  readonly status: CodexRestrictedStartupResult;
  readonly terminal: string | null;
}

function observedLabelsOf(terminal: HcTerminal): PiSeatObservedLabels {
  return {
    repository: terminal.labels[RH_LABEL.repository],
    seat: terminal.labels[RH_LABEL.seat],
    issue: terminal.labels[RH_LABEL.issue],
    pr: terminal.labels[RH_LABEL.pr],
  };
}

/**
 * Confirm Codex's interactive restricted-folder startup screen (`Open restricted`) through Herdr's
 * structured OSC 7501 `records['startup/trust']` signal without reading or matching terminal text.
 *
 * Fails closed: returns `'skipped'` with zero `hc` calls unless `argv` explicitly pairs `--cd <cwd>`
 * with `-c projects={"<cwd>"={trust_level="untrusted"}}` (preventing confirmation of a normal
 * `Trust and continue` prompt). Sends at most one `enter` key.
 */
export async function confirmCodexRestrictedFolderStartup(
  input: {
    readonly placement: Readonly<Record<string, unknown>> | void;
    readonly argv: readonly string[];
    readonly expected: PiSeatExpectedLabels;
  },
  options: CodexSeatStartupOptions = {},
): Promise<CodexSeatStartupCheckResult> {
  if (!hasCodexUntrustedProjectOverride(input.argv)) return { status: 'skipped', terminal: null };
  const terminalAddress = placedTerminalAddress(input.placement);
  if (terminalAddress === null) return { status: 'unknown', terminal: null };

  const timeoutMs = options.timeoutMs ?? CODEX_SEAT_STARTUP_TIMEOUT_MS;
  const settleTimeoutMs = options.settleTimeoutMs ?? CODEX_TRUST_CONFIRM_SETTLE_TIMEOUT_MS;
  const keysTimeoutMs = options.keysTimeoutMs ?? CODEX_TRUST_KEYS_TIMEOUT_MS;
  const pollMs = options.pollMs ?? CODEX_SEAT_STARTUP_POLL_MS;
  const now = options.now ?? (() => performance.now());
  const wait = options.wait ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const readTerminal = options.readTerminal ?? hcGet;
  const sendKeys = options.sendKeys ?? hcKeys;

  const readOnce = (deadline: number): { readonly terminal: HcTerminal | null; readonly abort: CodexRestrictedStartupResult | null } => {
    const remaining = Math.floor(deadline - now());
    if (remaining < 1) return { terminal: null, abort: 'timeout' };
    const readTimeoutMs = Math.min(HERDR_CORE_TIMEOUT_MS, remaining);
    const hcOptions: HerdrCoreOptions = options.env === undefined ? { timeoutMs: readTimeoutMs } : { env: options.env, timeoutMs: readTimeoutMs };
    try {
      return { terminal: readTerminal(terminalAddress, hcOptions), abort: null };
    } catch (error) {
      if (error instanceof HerdrCoreError) {
        if (error.reason === 'unowned') return { terminal: null, abort: null };
        return { terminal: null, abort: 'unknown' };
      }
      throw error;
    }
  };

  // Phase 1: wait for `records['startup/trust']`, early root Codex readiness, or exit.
  const waitDeadline = now() + timeoutMs;
  for (;;) {
    const { terminal, abort } = readOnce(waitDeadline);
    if (abort !== null) return { status: abort, terminal: terminalAddress };
    if (terminal !== null) {
      const outcome = classifyCodexRestrictedStartup({
        state: terminal.state,
        status: terminal.status,
        records: terminal.records,
        foreground: terminal.foreground,
        labels: observedLabelsOf(terminal),
      }, input.expected);
      if (outcome === 'ready') return { status: 'ready', terminal: terminalAddress };
      if (outcome === 'exited') return { status: 'exited', terminal: terminalAddress };
      if (outcome === 'trust_prompt') break;
    }
    const left = waitDeadline - now();
    if (left < 1) return { status: 'timeout', terminal: terminalAddress };
    await wait(Math.min(pollMs, left));
  }

  // Phase 2: Codex emits `startup/trust` only after draining buffered pre-screen input; send one Enter.
  const keysOptions: HerdrCoreOptions = options.env === undefined ? { timeoutMs: keysTimeoutMs } : { env: options.env, timeoutMs: keysTimeoutMs };
  try {
    sendKeys(terminalAddress, ['enter'], keysOptions);
  } catch (error) {
    if (error instanceof HerdrCoreError) {
      if (error.reason === 'failed' && error.kind === 'finished') {
        return { status: 'exited', terminal: terminalAddress };
      }
      return { status: 'unknown', terminal: terminalAddress };
    }
    throw error;
  }

  // Phase 3: confirm `startup/trust` clears without ever sending a second key press.
  const settleDeadline = now() + settleTimeoutMs;
  for (;;) {
    const { terminal, abort } = readOnce(settleDeadline);
    if (abort !== null) return { status: abort, terminal: terminalAddress };
    if (terminal !== null && expectedPiSeatLabelsMatch(observedLabelsOf(terminal), input.expected)) {
      if (terminal.state === 'finished') return { status: 'exited', terminal: terminalAddress };
      if (!isCodexTrustDialogRecord(terminal.records?.[CODEX_TRUST_DIALOG_RECORD_ID])) {
        if (terminal.status === null && isWaitingShellForeground(terminal.foreground)) {
          return { status: 'exited', terminal: terminalAddress };
        }
        return { status: 'confirmed', terminal: terminalAddress };
      }
    }
    const left = settleDeadline - now();
    if (left < 1) return { status: 'timeout', terminal: terminalAddress };
    await wait(Math.min(pollMs, left));
  }
}
