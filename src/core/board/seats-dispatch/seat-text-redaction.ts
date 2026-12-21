import { hasUnredactedSecret, KEY_BEGIN, KEY_END, replaceSecrets } from '../../security/secret-patterns';

// A marker walks only its own header, so the search stays linear on a line of any length.
const BEGIN_MARKER = new RegExp(KEY_BEGIN, 'gu');
const END_MARKER = new RegExp(KEY_END, 'gu');

/** The positions of the first and the last marker on one line; -1 when the line has none. */
function markers(line: string, marker: RegExp): { readonly first: number; readonly last: number } {
  let first = -1, last = -1;
  for (const match of line.matchAll(marker)) {
    if (first < 0) first = match.index;
    last = match.index;
  }
  return { first, last };
}

/**
 * One linear pass that marks every line of a private key block: BEGIN through
 * END, BEGIN to the last line when no END follows, and the first line to END
 * when no BEGIN precedes it, because the window or the hc read cut the block.
 * An open block keeps its earliest BEGIN, so a second BEGIN never releases the
 * lines before it.
 */
export function privateKeyLines(lines: readonly string[]): readonly boolean[] {
  const marked = lines.map(() => false);
  const mark = (from: number, to: number) => { for (let at = from; at <= to; at += 1) marked[at] = true; };
  let open: number | null = null;
  lines.forEach((line, at) => {
    const begin = markers(line, BEGIN_MARKER), end = markers(line, END_MARKER);
    if (end.last >= 0) {
      // An END closes the open block; with none open, an END before every BEGIN of its line closes a block that began above the window.
      mark(open ?? (begin.first < 0 || end.first < begin.first ? 0 : at), at);
      open = null;
    }
    // A BEGIN after the last END of its line leaves a block open.
    if (begin.last > end.last) open ??= at;
  });
  if (open !== null) mark(open, lines.length - 1);
  return marked;
}

/**
 * A line longer than this, before or after redaction, is withheld, never cut: a cut could leave a secret fragment
 * that no rule matches. No rule runs on a longer line.
 */
export const SEAT_TEXT_LINE_MAX_CHARS = 1000;
/** The one text of a withheld line. */
export const SEAT_TEXT_LINE_WITHHELD = '[line withheld]';
/** The longest seat status message that leaves the server. */
export const SEAT_STATUS_MESSAGE_MAX_CHARS = 200;

/** The lines of one seat text: every private key block withheld, then each other line redacted. */
export function redactSeatTextLines(text: string): readonly string[] {
  const lines = text.split('\n');
  const keys = privateKeyLines(lines);
  return lines.map((line, at) => {
    if (keys[at] || line.length > SEAT_TEXT_LINE_MAX_CHARS) return SEAT_TEXT_LINE_WITHHELD;
    const redacted = replaceSecrets(line);
    return redacted.length > SEAT_TEXT_LINE_MAX_CHARS || hasUnredactedSecret(redacted) ? SEAT_TEXT_LINE_WITHHELD : redacted;
  });
}

/**
 * hc `status.msg` as one line: the redaction runs on the whole message, and the cut runs on its result, so no secret
 * fragment can remain. The last check covers text that only the join or the cut makes match a rule.
 */
export function seatStatusMessage(message: string | null): string | null {
  if (message === null) return null;
  const line = redactSeatTextLines(message).join(' ').replace(/\s+/gu, ' ').trim().slice(0, SEAT_STATUS_MESSAGE_MAX_CHARS);
  if (line === '') return null;
  return hasUnredactedSecret(line) ? SEAT_TEXT_LINE_WITHHELD : line;
}

/** A seat status message that may leave the server: null is no message. */
export const isSeatStatusMessage = (value: unknown): value is string | null => value === null
  || (typeof value === 'string' && value.length <= SEAT_STATUS_MESSAGE_MAX_CHARS && !value.includes('\n') && !hasUnredactedSecret(value));
