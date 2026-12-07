import { FileSyntaxError, parseTomlText } from '../evidence/file-syntax';
import { isDeepStrictEqual } from 'node:util';
import { HostConfigError, type FragmentEdit, type HostConfigStrategy, type TextRange } from './types';

/** The `~/.codex/config.toml` fragments that rh writes, each with its one owner (#2841). */
export const CODEX_CONFIG_FRAGMENTS = {
  default_mode_request_user_input: 'core',
} as const;
export type CodexConfigSelector = keyof typeof CODEX_CONFIG_FRAGMENTS;

export function isCodexConfigSelector(selector: string): selector is CodexConfigSelector {
  return Object.hasOwn(CODEX_CONFIG_FRAGMENTS, selector);
}

type TomlTable = Record<string, unknown>;

function preserving(selector: string, detail: string): HostConfigError {
  return new HostConfigError('host_config_invalid_state', `${detail} for ${selector}; preserving configuration`);
}

/**
 * The fragment text has no path, so a syntax failure is a path-free
 * FileSyntaxError. It stays a SyntaxError: the host-config gate keeps every
 * fragment of a file whose strategy throws a HostConfigError, but an
 * unparseable file must stop the revert.
 */
function parseToml(content: string): TomlTable {
  return parseTomlText(content, null);
}

/** The TOML parse error names no file, so the caller that read the file adds its path and the remedy. */
export function namingTomlFile(path: string, error: unknown): unknown {
  if (!(error instanceof SyntaxError)) return error;
  const syntax = new FileSyntaxError(path, 'TOML');
  return new HostConfigError('host_config_unparseable_target', `${syntax.message}. Fix the TOML in that file, then run the command again`, { cause: syntax });
}

/** The parsed value at the selector, and the parsed file without it. */
function split(content: string, selector: CodexConfigSelector): { value: unknown; rest: TomlTable } {
  const rest = parseToml(content);
  const value = rest[selector];
  delete rest[selector];
  return { value, rest };
}

const SPELLING: Record<CodexConfigSelector, string> = {
  default_mode_request_user_input: 'one default_mode_request_user_input = <value> line before the first table',
};

/**
 * The text span of one selector: the root-table key line before the first
 * table header. The span must be the only spelling of the selector: removing
 * it must remove exactly that value from the parsed file, so text inside
 * strings or arrays never matches.
 */
function span(content: string, selector: CodexConfigSelector): TextRange | null {
  const { value, rest } = split(content, selector);
  if (value === undefined) return null;
  const pattern = /^default_mode_request_user_input\s*=.*(?:\r?\n|$)/gm;
  // The key belongs to the root table; a profile table may use the same key.
  const tableStart = content.search(/^[ \t]*\[/m);
  const source = tableStart === -1 ? content : content.slice(0, tableStart);
  const matches = [...source.matchAll(pattern)];
  if (matches.length !== 1) throw new HostConfigError('host_config_invalid_state', `unsupported TOML spelling for ${selector}; preserving configuration. Write it as ${SPELLING[selector]}, then run the command again`);
  const start = matches[0]!.index!;
  const end = start + matches[0]![0].length;
  const range = { start, end };
  if (!isDeepStrictEqual(parseToml(content.slice(0, range.start) + content.slice(range.end)), rest)) throw preserving(selector, 'ambiguous TOML fragment');
  return range;
}

function selectorOf(selector: string): CodexConfigSelector {
  if (!isCodexConfigSelector(selector)) throw new HostConfigError('host_config_invalid_state', `not a Codex configuration selector: ${selector}`);
  return selector;
}

/** The parsed value at the selector, or undefined when the file does not set it. */
export function codexConfigValue(content: string, selector: CodexConfigSelector): unknown {
  return split(content, selector).value;
}

/** The selector's text in the file, or null when the file does not set it. */
export function codexConfigFragment(content: string, selector: CodexConfigSelector): string | null {
  const range = span(content, selector);
  return range ? content.slice(range.start, range.end) : null;
}

/**
 * Edits one selector of `~/.codex/config.toml`. The value is the whole
 * fragment text; '' removes the fragment. A new root key goes first, before
 * any table. The inserted text has the span's boundary, so a later lookup
 * finds exactly the text that rh recorded.
 */
export const tomlFragment: HostConfigStrategy<string> = {
  locate: (content, selector) => span(content, selectorOf(selector)),
  apply(content, selector, value): FragmentEdit {
    const name = selectorOf(selector);
    const range = span(content, name);
    const removed = range ? content.slice(range.start, range.end) : '';
    const edit = range
      ? { at: range.start, removed, inserted: value }
      : { at: 0, removed: '', inserted: value };
    const next = content.slice(0, edit.at) + edit.inserted + content.slice(edit.at + edit.removed.length);
    try { parseToml(next); } catch (error) { throw new HostConfigError('host_config_invalid_state', `the ${selector} edit does not give valid TOML; preserving configuration`, { cause: error }); }
    return edit;
  },
};
