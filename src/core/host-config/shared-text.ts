/**
 * Repository text files that rh and the user both write. A user can own one
 * before init (then rh never records it) or add project facts to one that rh
 * made. A restore takes out only the lines that rh added.
 */
const SHARED_TEXT_FILES: ReadonlySet<string> = new Set(['CLAUDE.md', 'AGENTS.md', 'GEMINI.md', '.gitignore']);

export const isSharedTextFile = (name: string): boolean => SHARED_TEXT_FILES.has(name);

const lines = (text: string): string[] => text.split(/(?<=\n)/u);

/** For each line of `whole`, whether it is a line of `part` in order; null when `part` is not all there. */
function matchInOrder(part: readonly string[], whole: readonly string[]): boolean[] | null {
  let next = 0;
  const matched = whole.map((line) => next < part.length && line === part[next] && (next += 1) > 0);
  return next === part.length ? matched : null;
}

/**
 * `current` without the lines that rh added to `before` to make `written`, or
 * null when that is not certain: the user changed or removed a line of
 * `written`, or added no text. Lines of `before` and of the user keep their
 * bytes and order.
 */
export function withoutWrittenText(before: string, written: string, current: string): string | null {
  const kept = before === '' ? [] : lines(before);
  const writtenLines = lines(written);
  const original = matchInOrder(kept, writtenLines);
  const inCurrent = matchInOrder(writtenLines, lines(current));
  if (original === null || inCurrent === null) return null;
  let index = 0;
  let added = '';
  const result = lines(current).filter((line, at) => {
    if (inCurrent[at]) return original[index++];
    added += line;
    return true;
  }).join('');
  return added.trim() === '' ? null : result;
}
