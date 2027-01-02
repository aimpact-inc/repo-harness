import { HC_LOCAL_ADDRESS } from '../../core/terminal/hc-address';

export type HcLabels = Readonly<Record<string, string>>;

/** The repo-harness label keys; the only source for every surface that writes or filters hc labels. */
export const RH_LABEL = {
  role: 'repo-harness.role',
  task: 'repo-harness.task',
  request: 'repo-harness.request',
  repository: 'repo-harness.repository',
  harness: 'repo-harness.harness',
  notify: 'repo-harness.notify',
  /** Seat labels, written at seat launch (#1473) and read by the board (#1505). */
  seat: 'repo-harness.seat',
  issue: 'repo-harness.issue',
  pr: 'repo-harness.pr',
  agyReview: 'repo-harness.agy-review',
  parent: 'repo-harness.parent',
  /** The pid of the launch shell of a review seat. `exec` keeps it for the agent, and a program that a person starts later has another. */
  agentPid: 'repo-harness.agent-pid',
  /** The owner decision URL that lifted the Claude quota reservation for one seat launch (#2769). */
  ownerException: 'repo-harness.owner-exception',
  /** A resident repo-harness program that is not a seat (#1509). */
  service: 'repo-harness.service',
  /** The registry id of the checkout that a Code shell belongs to. Two checkouts can have one GitHub repository. */
  checkout: 'repo-harness.checkout',
} as const;

/** The keys that Herdr.app writes on a terminal that it shows in a pane: its space, its tab, and the `space / tab` text. hc projects `where` as a top-level field only in `ls`. */
export const HERDR_APP_LABEL = { space: 'herdr.space', tab: 'herdr.tab', where: 'where' } as const;

/** `repo-harness.role` values. A surface that needs a new role adds it here. */
export const RH_ROLE = {
  notifyRelay: 'notify-relay', taskSession: 'task-session',
} as const;

/** Terminals that carry this pair send blocked and done notices through the relay. */
export const RH_NOTIFY_LABELS: HcLabels = { [RH_LABEL.notify]: 'on' };
export const RH_NOTIFY_RELAY = { name: 'rh-notify-relay', labels: { [RH_LABEL.role]: RH_ROLE.notifyRelay } } as const;
/** The terminals of the attention watcher (#1509) carry this pair, with the repository and parent labels of their board. */
export const RH_ATTENTION_SERVICE_LABELS: HcLabels = { [RH_LABEL.service]: 'attention' };

/** The shells that a person opens in Code for one registered checkout. No seat, board or mailbox read selects them. */
export const codeShellLabels = (checkout: string): HcLabels => ({ [RH_LABEL.service]: 'shell', [RH_LABEL.checkout]: checkout });

export const codeToolShellLabels = (checkout: string): HcLabels => ({ [RH_LABEL.service]: 'tool-shell', [RH_LABEL.checkout]: checkout });

const RH_PREFIX = 'repo-harness.';
const RH_KEYS: ReadonlySet<string> = new Set(Object.values(RH_LABEL));
const RH_ROLES: ReadonlySet<string> = new Set(Object.values(RH_ROLE));
const RH_SERVICES: ReadonlySet<string> = new Set(['attention', 'shell', 'tool-shell']);
const LABEL_KEY = /^[a-z][a-z0-9._-]{0,63}$/;
const LABEL_VALUE = /^[\x21-\x7e][\x20-\x7e]{0,255}$/;

/** True when `value` has hc's terminal address shape on this core. */
export function isHcAddress(value: string): boolean {
  return HC_LOCAL_ADDRESS.test(value);
}

/** True when `labels` carries at least one recognized repo-harness label key. */
export function hasRepoHarnessLabel(labels: HcLabels): boolean {
  return Object.keys(labels).some(key => RH_KEYS.has(key));
}

export type HcLabelValidationResult =
  | { readonly ok: true; readonly entries: readonly (readonly [string, string])[] }
  | { readonly ok: false; readonly detail: string };

/** Every labeled write and filter carries a repo-harness key, so repo-harness never touches unlabeled terminals. */
export function validateRepoHarnessLabels(labels: HcLabels): HcLabelValidationResult {
  const entries = Object.entries(labels);
  if (!entries.some(([key]) => key.startsWith(RH_PREFIX))) {
    return { ok: false, detail: 'at least one repo-harness label is required' };
  }
  for (const [key, value] of entries) {
    if (!LABEL_KEY.test(key) || typeof value !== 'string' || !LABEL_VALUE.test(value)) {
      return { ok: false, detail: `invalid label ${JSON.stringify(key)}` };
    }
    if (key.startsWith(RH_PREFIX) && !RH_KEYS.has(key)) {
      return { ok: false, detail: `unknown repo-harness label ${JSON.stringify(key)}` };
    }
    if (key === RH_LABEL.role && !RH_ROLES.has(value)) {
      return { ok: false, detail: `unknown repo-harness role ${JSON.stringify(value)}` };
    }
    if (key === RH_LABEL.notify && value !== 'on') {
      return { ok: false, detail: `${RH_LABEL.notify} must be on` };
    }
    if (key === RH_LABEL.service && !RH_SERVICES.has(value)) {
      return { ok: false, detail: `unknown repo-harness service ${JSON.stringify(value)}` };
    }
  }
  return { ok: true, entries };
}
