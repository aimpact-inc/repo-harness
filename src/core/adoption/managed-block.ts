import type { AppendManagedBlockOperation, ManagedBlockMarker } from "./operations";

export const GITIGNORE_MANAGED_BLOCK_MARKER = "repo-harness generated-runtime";

export const LEGACY_GITIGNORE_MANAGED_MARKERS: readonly ManagedBlockMarker[] = [
  {
    begin: "# BEGIN: claude-runtime-temp (managed by repo-harness)",
    end: "# END: claude-runtime-temp",
  },
];

export function managedBlockMarker(marker: string): ManagedBlockMarker {
  return {
    begin: `# BEGIN: ${marker}`,
    end: `# END: ${marker}`,
  };
}

export function renderManagedBlock(operation: AppendManagedBlockOperation): string {
  const marker = managedBlockMarker(operation.marker);
  return [marker.begin, operation.content.trimEnd(), marker.end].join("\n");
}

type BlockMarkers = Pick<AppendManagedBlockOperation, "marker" | "legacyMarkers" | "path">;

function allMarkers(operation: BlockMarkers): readonly ManagedBlockMarker[] {
  return [managedBlockMarker(operation.marker), ...(operation.legacyMarkers ?? [])];
}

export type MarkedBlockLayout =
  | { readonly kind: 'none' }
  | { readonly kind: 'unbalanced' }
  /** `end` is the offset after the END marker. */
  | { readonly kind: 'balanced'; readonly start: number; readonly end: number };

function occurrences(haystack: string, needle: string): number[] {
  const found: number[] = [];
  for (let index = haystack.indexOf(needle); index !== -1; index = haystack.indexOf(needle, index + needle.length)) found.push(index);
  return found;
}

/**
 * Git ignore text is read by line, so each ignore marker must be a
 * whole line: text before or after a marker on its line is the user's, and a
 * removal of the block would join it to another rule (#3080).
 */
function isWholeLine(content: string, at: number, length: number): boolean {
  const after = content.slice(at + length, at + length + 2);
  return (at === 0 || content[at - 1] === '\n') && (after === '' || after.startsWith('\n') || after === '\r\n');
}

export function markerPairLayout(content: string, { begin, end }: { begin: string; end: string }, wholeLine: boolean): MarkedBlockLayout {
  const begins = occurrences(content, begin);
  const ends = occurrences(content, end);
  if (begins.length === 0 && ends.length === 0) return { kind: 'none' };
  const [start, stop] = [begins[0] ?? -1, ends[0] ?? -1];
  if (begins.length !== 1 || ends.length !== 1 || stop < start) return { kind: 'unbalanced' };
  if (wholeLine && !(isWholeLine(content, start, begin.length) && isWholeLine(content, stop, end.length))) return { kind: 'unbalanced' };
  return { kind: 'balanced', start, end: stop + end.length };
}

export function eolOf(content: string): string {
  return content.includes('\r\n') ? '\r\n' : '\n';
}

/**
 * The block goes right after the last byte that is not CR or LF, behind two
 * line endings; a file with no such byte gets the block and one line ending at
 * the start. The final-newline state does not change, and `removeMarkedBlock`
 * takes out exactly these bytes. `block` has no final line ending.
 */
export function insertMarkedBlock(content: string, block: string) {
  const eol = eolOf(content);
  const text = block.replace(/\r?\n/g, eol);
  const at = content.replace(/[\r\n]+$/, '').length;
  return { at, removed: '', inserted: at === 0 ? `${text}${eol}` : `${eol}${eol}${text}` };
}

export type ManagedBlockRange =
  | { readonly kind: "none" }
  | { readonly kind: "unbalanced"; readonly error: string }
  | { readonly kind: "balanced"; readonly start: number; readonly end: number; readonly block: string };

/** Current and legacy marker pairs share one boundary. Mixed pairs cannot select a range. */
export function managedBlockRange(existing: string, operation: BlockMarkers): ManagedBlockRange {
  let range: ManagedBlockRange = { kind: "none" };
  for (const marker of allMarkers(operation)) {
    const pair = markerPairLayout(existing, marker, true);
    if (pair.kind === "none") continue;
    if (pair.kind === "unbalanced" || range.kind !== "none") {
      const error = !existing.includes(marker.end) ? `managed block is missing end marker: ${marker.end}`
        : `unbalanced repo-harness markers in ${operation.path}; preserving the file`;
      return { kind: "unbalanced", error };
    }
    range = { ...pair, block: existing.slice(pair.start, pair.end).replaceAll("\r\n", "\n") };
  }
  return range;
}

export function projectIgnoreBlock(content: string) {
  return managedBlockRange(content, { marker: GITIGNORE_MANAGED_BLOCK_MARKER, legacyMarkers: LEGACY_GITIGNORE_MANAGED_MARKERS, path: ".gitignore" });
}

export interface ManagedBlockUpdate {
  readonly ok: boolean;
  readonly changed: boolean;
  /** Original block text that requires a whole-file recovery copy before replacement. */
  readonly editedBlock?: string;
  readonly content?: string;
  readonly error?: string;
}

export function upsertManagedBlock(
  existing: string,
  operation: AppendManagedBlockOperation,
  isManaged: (block: string) => boolean,
): ManagedBlockUpdate {
  const block = renderManagedBlock(operation).replaceAll("\r\n", "\n");
  const range = managedBlockRange(existing, operation);
  if (range.kind === "unbalanced") return { ok: false, changed: false, error: range.error };
  if (range.kind === "none") {
    const edit = insertMarkedBlock(existing, block);
    return { ok: true, changed: true, content: existing.slice(0, edit.at) + edit.inserted + existing.slice(edit.at) };
  }
  if (range.block === block) return { ok: true, changed: false, content: existing };
  const replacement = block.replaceAll("\n", eolOf(existing));
  return {
    ok: true, changed: true,
    content: existing.slice(0, range.start) + replacement + existing.slice(range.end),
    ...(!isManaged(range.block) && { editedBlock: range.block }),
  };
}
