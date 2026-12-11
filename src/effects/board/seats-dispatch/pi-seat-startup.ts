import {
  PI_SEAT_STARTUP_POLL_MS,
  PI_SEAT_STARTUP_TIMEOUT_MS,
  classifyPiSeatStartup,
  placedTerminalAddress,
  type PiSeatExpectedLabels,
  type PiSeatStartupResult,
} from '../../../core/board/seats-dispatch/pi-seat-startup';
import { HERDR_CORE_TIMEOUT_MS, HerdrCoreError, hcGet, hcRead, type HcReadResult, type HcTerminal, type HerdrCoreOptions } from '../../terminal/herdr-core';
import { RH_LABEL } from '../../terminal/herdr-labels';

export interface PiSeatStartupOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly pollMs?: number;
  readonly now?: () => number;
  readonly wait?: (ms: number) => Promise<void>;
  readonly readTerminal?: (address: string, options: HerdrCoreOptions) => HcTerminal;
  readonly readOutput?: (address: string, lines: number, options: HerdrCoreOptions) => HcReadResult;
}

/** Match the startup diagnostic for the exact provider. The terminal text stays private. */
export function piExitedWithUnknownProvider(terminal: string, model: string | null, options: PiSeatStartupOptions = {}): boolean {
  const provider = model?.split('/', 1)[0];
  if (provider === undefined) return false;
  try {
    const output = (options.readOutput ?? hcRead)(terminal, 0, { env: options.env });
    return output.text.split(/\r?\n/u).some(line => line.trim() === `Error: Unknown provider "${provider}"`);
  } catch (error) {
    if (error instanceof HerdrCoreError) return false;
    throw error;
  }
}

export interface PiSeatStartupCheckResult {
  readonly status: PiSeatStartupResult;
  readonly terminal: string | null;
}

/**
 * Observe a newly placed labeled Pi seat through `hcGet` only, up to 10 s.
 * Retries `unowned` (before `rh seats label` finishes) and unclear snapshots until the limit;
 * returns `'unknown'` at once for missing/remote addresses or any other `HerdrCoreError`.
 * Never closes, kills, removes, writes to or reads screen output from any terminal.
 */
export async function waitForPiSeatStartup(
  input: {
    readonly placement: Readonly<Record<string, unknown>> | void;
    readonly expected: PiSeatExpectedLabels;
  },
  options: PiSeatStartupOptions = {},
): Promise<PiSeatStartupCheckResult> {
  const terminalAddress = placedTerminalAddress(input.placement);
  if (terminalAddress === null) return { status: 'unknown', terminal: null };

  const timeoutMs = options.timeoutMs ?? PI_SEAT_STARTUP_TIMEOUT_MS;
  const pollMs = options.pollMs ?? PI_SEAT_STARTUP_POLL_MS;
  const now = options.now ?? (() => performance.now());
  const wait = options.wait ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const readTerminal = options.readTerminal ?? hcGet;
  const deadline = now() + timeoutMs;

  for (;;) {
    const remaining = Math.floor(deadline - now());
    if (remaining < 1) return { status: 'unknown', terminal: terminalAddress };
    const readTimeoutMs = Math.min(HERDR_CORE_TIMEOUT_MS, remaining);
    const hcOptions: HerdrCoreOptions = options.env === undefined ? { timeoutMs: readTimeoutMs } : { env: options.env, timeoutMs: readTimeoutMs };
    let terminal: HcTerminal | null = null;
    try {
      terminal = readTerminal(terminalAddress, hcOptions);
    } catch (error) {
      if (error instanceof HerdrCoreError) {
        if (error.reason !== 'unowned') return { status: 'unknown', terminal: terminalAddress };
      } else {
        throw error;
      }
    }
    if (terminal !== null) {
      const outcome = classifyPiSeatStartup({
        state: terminal.state,
        status: terminal.status,
        foreground: terminal.foreground,
        labels: {
          repository: terminal.labels[RH_LABEL.repository],
          seat: terminal.labels[RH_LABEL.seat],
          issue: terminal.labels[RH_LABEL.issue],
          pr: terminal.labels[RH_LABEL.pr],
        },
      }, input.expected);
      if (outcome !== 'pending') return { status: outcome, terminal: terminalAddress };
    }
    const left = deadline - now();
    if (left < 1) return { status: 'unknown', terminal: terminalAddress };
    await wait(Math.min(pollMs, left));
  }
}
