import { eolOf, insertMarkedBlock, markerPairLayout, type MarkedBlockLayout } from '../adoption/managed-block';
import { HostConfigError, type FragmentEdit, type HostConfigStrategy, type TextRange } from './types';

export { insertMarkedBlock, type MarkedBlockLayout } from '../adoption/managed-block';

/** The owner of each host Markdown block and the Git exclude block. */
const HOST_RULES_FRAGMENTS = {
  'global-working-rules': 'core',
  'harness-workflow': 'core',
} as const;
export const HOST_RULES_SELECTORS = Object.keys(HOST_RULES_FRAGMENTS) as readonly (keyof typeof HOST_RULES_FRAGMENTS)[];
export const MARKED_BLOCK_FRAGMENTS = { ...HOST_RULES_FRAGMENTS, 'runtime-state': 'core' } as const;
export type MarkedBlockSelector = keyof typeof MARKED_BLOCK_FRAGMENTS;

export function isMarkedBlockSelector(selector: string): selector is MarkedBlockSelector {
  return Object.hasOwn(MARKED_BLOCK_FRAGMENTS, selector);
}

export function markedBlockMarkers(selector: string): { readonly begin: string; readonly end: string } {
  // Git ignore text has `#` comments only.
  if (selector === 'runtime-state') return { begin: `# BEGIN: repo-harness ${selector}`, end: `# END: repo-harness ${selector}` };
  return { begin: `<!-- BEGIN: repo-harness ${selector} -->`, end: `<!-- END: repo-harness ${selector} -->` };
}

/** One BEGIN and one END marker, in that order, make a block; any other marker set is unbalanced. */
export function markedBlockLayout(content: string, selector: string): MarkedBlockLayout {
  const range = markerPairLayout(content, markedBlockMarkers(selector), selector === 'runtime-state');
  if (range.kind !== 'balanced') return range;
  // A nested or crossing pair cannot be changed without also changing a different selector.
  for (const other of Object.keys(MARKED_BLOCK_FRAGMENTS)) {
    if (other === selector) continue;
    const sibling = markerPairLayout(content, markedBlockMarkers(other), other === 'runtime-state');
    if (sibling.kind === 'unbalanced' || (sibling.kind === 'balanced' && sibling.start < range.end && range.start < sibling.end)) {
      return { kind: 'unbalanced' };
    }
  }
  return range;
}

function locate(content: string, selector: string): TextRange | null {
  const layout = markedBlockLayout(content, selector);
  if (layout.kind === 'unbalanced') throw new HostConfigError('host_config_invalid_state', `unbalanced repo-harness ${selector} markers; preserving the file`);
  return layout.kind === 'balanced' ? { start: layout.start, end: layout.end } : null;
}

/** Remove the block and the separators added by insertMarkedBlock. */
export function removeMarkedBlock(content: string, selector: string): FragmentEdit {
  const range = locate(content, selector);
  if (!range) return { at: 0, removed: '', inserted: '' };
  // When the first of two host blocks goes first, the second moves to
  // byte zero. It needs the same single final newline as a sole block.
  if (range.start === 0 && selector !== 'runtime-state') {
    const separator = eolOf(content).repeat(2);
    const next = range.end + separator.length;
    if (content.startsWith(separator, range.end) && HOST_RULES_SELECTORS.some(other =>
      other !== selector && content.startsWith(markedBlockMarkers(other).begin, next))) {
      return { at: 0, removed: content.slice(0, next), inserted: '' };
    }
  }
  return removeBlockRange(content, range);
}

export function removeBlockRange(content: string, range: TextRange): FragmentEdit {
  const eol = eolOf(content);
  if (range.start === 0) {
    const end = content.startsWith(eol, range.end) ? range.end + eol.length : range.end;
    return { at: 0, removed: content.slice(0, end), inserted: '' };
  }
  // Undo the two separators inserted by rh. A lone newline belongs to the preceding user line.
  const separator = eol + eol;
  if (content.slice(0, range.start).endsWith(separator)) {
    const at = range.start - separator.length;
    return { at, removed: content.slice(at, range.end), inserted: '' };
  }
  const end = content[range.start - 1] === '\n' && content.startsWith(eol, range.end) ? range.end + eol.length : range.end;
  return { at: range.start, removed: content.slice(range.start, end), inserted: '' };
}

/** The edit that sets the block to `block`: in place when the file has one, else by `insertMarkedBlock`. */
function apply(content: string, selector: string, block: string): FragmentEdit {
  const range = locate(content, selector);
  if (!range) return insertMarkedBlock(content, block);
  return { at: range.start, removed: content.slice(range.start, range.end), inserted: block.replace(/\r?\n/g, eolOf(content)) };
}

export function markedBlockDocumentIsEmpty(content: string): boolean {
  return content.trim() === '';
}

/** A marked block in a host file. The fragment is the text from BEGIN to the end of END. */
export const markedBlock: HostConfigStrategy<string> = { locate, apply };
