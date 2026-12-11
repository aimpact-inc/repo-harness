import { sha256Hex } from '../../../core/evidence/sha256';
import { GeneralRepoAccessError } from './authority';
import { BINARY_PROBE_BYTES } from './constants';

export function writeContentBuffer(args: Record<string, unknown>): { raw: Buffer; encoding: 'utf-8' | 'base64' } {
  if (typeof args.content !== 'string') {
    throw new GeneralRepoAccessError('INVALID_RANGE', 'content must be a string');
  }
  const encoding = args.encoding === 'base64' ? 'base64' : args.encoding === undefined || args.encoding === 'utf-8' ? 'utf-8' : null;
  if (!encoding) throw new GeneralRepoAccessError('INVALID_RANGE', 'encoding must be utf-8 or base64');
  return { raw: Buffer.from(args.content, encoding), encoding };
}

export function assertTextPatchable(raw: Buffer, path: string): string {
  if (raw.subarray(0, BINARY_PROBE_BYTES).includes(0)) {
    throw new GeneralRepoAccessError('BINARY_CONTENT', 'apply_patch requires text content', { path });
  }
  return raw.toString('utf-8');
}

function findOccurrences(text: string, needle: string): number[] {
  const matches: number[] = [];
  let index = text.indexOf(needle);
  while (index >= 0) {
    matches.push(index);
    index = text.indexOf(needle, index + Math.max(needle.length, 1));
  }
  return matches;
}

function replaceTextAt(text: string, start: number, oldText: string, newText: string): string {
  return `${text.slice(0, start)}${newText}${text.slice(start + oldText.length)}`;
}

function patchOccurrenceArg(value: unknown, matchCount: number, editIndex: number): number {
  if (value === undefined) {
    if (matchCount !== 1) {
      throw new GeneralRepoAccessError('REVISION_CONFLICT', 'patch edit precondition is ambiguous or missing', {
        edit_index: editIndex,
        match_count: matchCount,
      });
    }
    return 1;
  }
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new GeneralRepoAccessError('INVALID_RANGE', 'edit occurrence must be a positive integer', { edit_index: editIndex });
  }
  if (parsed > matchCount) {
    throw new GeneralRepoAccessError('REVISION_CONFLICT', 'patch edit occurrence does not exist', {
      edit_index: editIndex,
      occurrence: parsed,
      match_count: matchCount,
    });
  }
  return parsed;
}

function applyStructuredPatchEdits(beforeText: string, edits: unknown): { text: string; applied: Array<Record<string, unknown>>; format: 'structured_edits' } {
  if (!Array.isArray(edits) || edits.length === 0) {
    throw new GeneralRepoAccessError('INVALID_RANGE', 'edits must be a non-empty array');
  }
  let text = beforeText;
  const applied: Array<Record<string, unknown>> = [];
  for (let index = 0; index < edits.length; index += 1) {
    const editIndex = index + 1;
    const edit = edits[index];
    if (typeof edit !== 'object' || edit === null || Array.isArray(edit)) {
      throw new GeneralRepoAccessError('INVALID_RANGE', 'each edit must be an object', { edit_index: editIndex });
    }
    const raw = edit as Record<string, unknown>;
    if (typeof raw.old_text !== 'string' || raw.old_text.length === 0 || typeof raw.new_text !== 'string') {
      throw new GeneralRepoAccessError('INVALID_RANGE', 'each edit requires non-empty old_text and string new_text', { edit_index: editIndex });
    }
    const matches = findOccurrences(text, raw.old_text);
    const occurrence = patchOccurrenceArg(raw.occurrence, matches.length, editIndex);
    const start = matches[occurrence - 1];
    if (start === undefined) {
      throw new GeneralRepoAccessError('REVISION_CONFLICT', 'patch edit precondition does not match', { edit_index: editIndex });
    }
    text = replaceTextAt(text, start, raw.old_text, raw.new_text);
    applied.push({
      edit_index: editIndex,
      mode: 'old_text',
      occurrence,
      old_sha256: sha256Hex(raw.old_text),
      new_sha256: sha256Hex(raw.new_text),
      bytes_before: Buffer.byteLength(raw.old_text, 'utf-8'),
      bytes_after: Buffer.byteLength(raw.new_text, 'utf-8'),
    });
  }
  return { text, applied, format: 'structured_edits' };
}

function lineStartOffset(text: string, lineNumber: number): number {
  if (lineNumber <= 1) return 0;
  let offset = 0;
  let currentLine = 1;
  while (currentLine < lineNumber) {
    const next = text.indexOf('\n', offset);
    if (next < 0) return text.length;
    offset = next + 1;
    currentLine += 1;
  }
  return offset;
}

function applyUnifiedDiffPatch(beforeText: string, diff: unknown): { text: string; applied: Array<Record<string, unknown>>; format: 'unified_diff' } {
  if (typeof diff !== 'string' || diff.trim().length === 0) {
    throw new GeneralRepoAccessError('INVALID_RANGE', 'unified_diff must be a non-empty string');
  }
  const lines = diff.replace(/\r\n/g, '\n').split('\n');
  let text = beforeText;
  let lineDelta = 0;
  const applied: Array<Record<string, unknown>> = [];
  let cursor = 0;
  while (cursor < lines.length) {
    const header = lines[cursor] ?? '';
    if (!header || header.startsWith('--- ') || header.startsWith('+++ ')) {
      cursor += 1;
      continue;
    }
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(header);
    if (!match) {
      throw new GeneralRepoAccessError('INVALID_RANGE', 'unified_diff contains an unsupported line', { line: cursor + 1 });
    }
    const oldStart = Number(match[1]);
    const oldLines: string[] = [];
    const newLines: string[] = [];
    cursor += 1;
    while (cursor < lines.length && !(lines[cursor] ?? '').startsWith('@@ ')) {
      const line = lines[cursor] ?? '';
      if (line.startsWith('--- ') || line.startsWith('+++ ')) break;
      if (line.startsWith('\\ No newline at end of file')) {
        cursor += 1;
        continue;
      }
      if (line.startsWith(' ')) {
        oldLines.push(line.slice(1));
        newLines.push(line.slice(1));
      } else if (line.startsWith('-')) {
        oldLines.push(line.slice(1));
      } else if (line.startsWith('+')) {
        newLines.push(line.slice(1));
      } else if (line === '' && cursor === lines.length - 1) {
        cursor += 1;
        break;
      } else {
        throw new GeneralRepoAccessError('INVALID_RANGE', 'unified_diff hunk contains an unsupported line', { line: cursor + 1 });
      }
      cursor += 1;
    }
    if (oldLines.length === 0) {
      throw new GeneralRepoAccessError('INVALID_RANGE', 'unified_diff pure insertion hunks require surrounding context');
    }
    const oldBlock = oldLines.join('\n');
    const newBlock = newLines.join('\n');
    const expectedOffset = lineStartOffset(text, oldStart + lineDelta);
    if (!text.startsWith(oldBlock, expectedOffset)) {
      throw new GeneralRepoAccessError('REVISION_CONFLICT', 'unified_diff hunk precondition does not match', {
        hunk_index: applied.length + 1,
        old_start: oldStart,
      });
    }
    text = replaceTextAt(text, expectedOffset, oldBlock, newBlock);
    lineDelta += newLines.length - oldLines.length;
    applied.push({
      hunk_index: applied.length + 1,
      old_start: oldStart,
      old_lines: oldLines.length,
      new_lines: newLines.length,
      old_sha256: sha256Hex(oldBlock),
      new_sha256: sha256Hex(newBlock),
    });
  }
  if (applied.length === 0) {
    throw new GeneralRepoAccessError('INVALID_RANGE', 'unified_diff contains no hunks');
  }
  return { text, applied, format: 'unified_diff' };
}

export function applyPatchContent(beforeText: string, args: Record<string, unknown>): { raw: Buffer; format: 'structured_edits' | 'unified_diff'; applied: Array<Record<string, unknown>> } {
  const hasEdits = args.edits !== undefined;
  const hasUnifiedDiff = args.unified_diff !== undefined;
  if (hasEdits === hasUnifiedDiff) {
    throw new GeneralRepoAccessError('INVALID_RANGE', 'provide exactly one of edits or unified_diff');
  }
  const patched = hasEdits ? applyStructuredPatchEdits(beforeText, args.edits) : applyUnifiedDiffPatch(beforeText, args.unified_diff);
  if (patched.text === beforeText) {
    throw new GeneralRepoAccessError('REVISION_CONFLICT', 'patch produced no content change');
  }
  return { raw: Buffer.from(patched.text, 'utf-8'), format: patched.format, applied: patched.applied };
}
