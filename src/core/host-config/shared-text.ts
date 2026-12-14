/**
 * Repository text files that rh and the user both write. A user can own one
 * before init (then rh never records it) or add project facts to one that rh
 * made. A restore takes out only the lines that rh added.
 */
const SHARED_TEXT_FILES: ReadonlySet<string> = new Set(['CLAUDE.md', 'AGENTS.md', 'GEMINI.md', '.gitignore']);

export const isSharedTextFile = (name: string): boolean => SHARED_TEXT_FILES.has(name);

const lines = (text: string): string[] => text.split(/(?<=\n)/u);

/** The lines of `whole` that `part` takes in order, each at the first place that fits; null when `part` is not all there. */
function firstFit(part: readonly string[], whole: readonly string[]): boolean[] | null {
  let next = 0;
  const taken = whole.map((line) => next < part.length && line === part[next] && (next += 1) > 0);
  return next === part.length ? taken : null;
}

/**
 * The only way in which `part` lies in order in `whole`, or null. The first
 * and the last fit are the two ends of all fits, so equal ends prove that
 * there is one. With two fits, rh cannot know which of two equal lines is the
 * user's, and the wrong one moves user text.
 */
function onlyFit(part: readonly string[], whole: readonly string[]): boolean[] | null {
  const first = firstFit(part, whole);
  const last = firstFit([...part].reverse(), [...whole].reverse())?.reverse();
  return first !== null && last !== undefined && first.every((taken, at) => taken === last[at]) ? first : null;
}

/**
 * `current` without the lines that rh added to `before` to make `written`, or
 * null when that is not certain: a line of `written` is changed, gone or not
 * the only fit, or the user added no text. Lines of `before` and of the user
 * keep their content and order. The caller decodes bytes as `latin1`, so each
 * byte stays itself in any encoding.
 */
export function withoutWrittenText(before: string, written: string, current: string): string | null {
  const kept = before === '' ? [] : lines(before);
  const writtenLines = lines(written);
  const currentLines = lines(current);
  // rh appends its block to a `.gitignore`, and the block can repeat a line of the user.
  const original = written.startsWith(before) && (before === '' || before.endsWith('\n'))
    ? writtenLines.map((_, at) => at < kept.length) : onlyFit(kept, writtenLines);
  const inCurrent = onlyFit(writtenLines, currentLines);
  if (original === null || inCurrent === null) return null;
  let index = 0;
  let added = '';
  const result = currentLines.filter((line, at) => {
    if (inCurrent[at]) return original[index++];
    added += line;
    return true;
  }).join('');
  return added.trim() === '' ? null : result;
}
