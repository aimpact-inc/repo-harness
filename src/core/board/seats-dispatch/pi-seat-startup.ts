import { HC_LOCAL_ADDRESS } from '../../terminal/hc-address';
import { seatConfigField, type SeatId } from '../seats-settings';

/** Maximum time to observe initial startup of a newly placed labeled Pi seat. */
export const PI_SEAT_STARTUP_TIMEOUT_MS = 10_000;
/** Poll interval between `hcGet` reads while waiting for initial Pi seat startup. */
export const PI_SEAT_STARTUP_POLL_MS = 100;

export type PiSeatStartupResult = 'started' | 'exited' | 'unknown';
export type PiSeatStartupObservationResult = 'started' | 'exited' | 'pending';

export interface WaitingShellForeground {
  readonly name: string;
  readonly argv: readonly string[];
}

export interface PiSeatExpectedLabels {
  readonly repository: string;
  readonly seat: string;
  readonly issue?: string;
  readonly pr?: string;
}

export interface PiSeatObservedLabels {
  readonly repository?: string;
  readonly seat?: string;
  readonly issue?: string;
  readonly pr?: string;
}

export interface PiSeatTerminalObservation {
  readonly state: 'live' | 'finished';
  readonly labels: PiSeatObservedLabels;
  readonly status: { readonly app?: string } | null;
  readonly foreground: WaitingShellForeground | null;
}

const WAITING_SHELLS: ReadonlySet<string> = new Set(['sh', 'zsh', 'bash', 'dash', 'ksh', 'ash']);
const INTERACTIVE_SHELL_ARG = /^(?:-[il]+|--login|--interactive)$/u;

function shellBasename(value: string): string {
  const trimmed = value.replace(/[/\\]+$/u, '');
  const slash = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  const name = slash === -1 ? trimmed : trimmed.slice(slash + 1);
  return name.replace(/^-/u, '');
}

/**
 * True when the foreground process is an interactive or login shell waiting at a prompt
 * (only interactive/login options such as `-li`; a command wrapper such as `-lic` is false).
 */
export function isWaitingShellForeground(foreground: WaitingShellForeground | null): boolean {
  if (foreground === null) return false;
  const command = foreground.argv[0];
  if (command === undefined) return false;
  if (!WAITING_SHELLS.has(shellBasename(command)) || !WAITING_SHELLS.has(shellBasename(foreground.name))) return false;
  return foreground.argv.slice(1).every(arg => INTERACTIVE_SHELL_ARG.test(arg));
}

/** Local `t<n>` terminal address from a placement result, or null when missing, remote or invalid. */
export function placedTerminalAddress(placement: Readonly<Record<string, unknown>> | void): string | null {
  const value = placement?.terminal;
  return typeof value === 'string' && HC_LOCAL_ADDRESS.test(value) ? value : null;
}

export function expectedPiSeatLabelsMatch(
  observed: PiSeatObservedLabels,
  expected: PiSeatExpectedLabels,
): boolean {
  return observed.repository === expected.repository
    && observed.seat === expected.seat
    && observed.issue === expected.issue
    && observed.pr === expected.pr;
}

/**
 * Classify one `hcGet` snapshot of a newly placed labeled Pi terminal:
 * - `'exited'`: expected labels match and either `state === 'finished'` or `state === 'live' && status === null && isWaitingShellForeground(foreground)`.
 * - `'started'`: expected labels match, `state === 'live'`, and `status?.app === 'pi'`.
 * - `'pending'`: neither outcome is clear yet.
 */
export function classifyPiSeatStartup(
  terminal: PiSeatTerminalObservation,
  expected: PiSeatExpectedLabels,
): PiSeatStartupObservationResult {
  if (!expectedPiSeatLabelsMatch(terminal.labels, expected)) return 'pending';
  if (terminal.state === 'finished') return 'exited';
  if (terminal.status?.app === 'pi') return 'started';
  if (terminal.status === null && isWaitingShellForeground(terminal.foreground)) return 'exited';
  return 'pending';
}

/**
 * Structured error message for a labeled Pi seat that exited right after launch.
 * Never includes model values, task text or terminal screen text.
 */
export function piSeatStartupFailedMessage(input: {
  readonly seat: SeatId;
  readonly modelSeat?: SeatId;
  readonly terminal: string;
  readonly keep?: string;
}): string {
  const modelField = seatConfigField(input.modelSeat ?? input.seat, 'model');
  const kept = input.keep === undefined ? '' : ` ${input.keep}`;
  return `The ${input.seat} Pi seat exited right after launch in terminal ${input.terminal}. Check ${modelField}.${kept} Read \`hc read ${input.terminal}\`, close the pane, release the claim or marker if there is one, then retry.`;
}
