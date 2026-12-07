import { FileSyntaxError, parseTomlText } from '../evidence/file-syntax';
import { isDeepStrictEqual } from 'node:util';
import { HostConfigError, type FragmentEdit, type HostConfigStrategy, type TextRange } from './types';

/** The `~/.codex/config.toml` fragments that rh writes, each with its one owner (#2841). */
export const CODEX_CONFIG_FRAGMENTS = {
  default_mode_request_user_input: 'core',
} as const;
export type CodexConfigSelector = keyof typeof CODEX_CONFIG_FRAGMENTS;

/** Historical selectors retained read/remove-only so config restore and uninstall can inspect and revert legacy ledger records. */
type ReadableCodexConfigSelector = CodexConfigSelector | 'mcp_servers.codegraph';

export function isCodexConfigSelector(selector: string): selector is CodexConfigSelector {
  return Object.hasOwn(CODEX_CONFIG_FRAGMENTS, selector);
}

function isReadableCodexConfigSelector(selector: string): selector is ReadableCodexConfigSelector {
  return isCodexConfigSelector(selector) || selector === 'mcp_servers.codegraph';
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
function split(content: string, selector: ReadableCodexConfigSelector): { value: unknown; rest: TomlTable } {
  const rest = parseToml(content);
  if (selector === 'default_mode_request_user_input') {
    const value = rest[selector];
    delete rest[selector];
    return { value, rest };
  }
  const servers = rest.mcp_servers as TomlTable | undefined;
  const value = servers?.codegraph;
  if (servers) {
    delete servers.codegraph;
    if (Object.keys(servers).length === 0) delete rest.mcp_servers;
  }
  return { value, rest };
}

const SPELLING: Record<ReadableCodexConfigSelector, string> = {
  default_mode_request_user_input: 'one default_mode_request_user_input = <value> line before the first table',
  'mcp_servers.codegraph': 'one [mcp_servers.codegraph] table under its own header line',
};

/**
 * The text span of one selector: the root-table key line, or the historical
 * `[mcp_servers.codegraph]` table up to the next table header. A table that
 * ends the file without a final line break also owns the line break before
 * its header, matching the pair that earlier rh releases appended. The span
 * must be the only spelling of the selector: removing it must remove exactly
 * that value from the parsed file, so text inside strings or arrays never
 * matches.
 */
function span(content: string, selector: ReadableCodexConfigSelector): TextRange | null {
  const { value, rest } = split(content, selector);
  if (value === undefined) return null;
  const rootKey = selector === 'default_mode_request_user_input';
  const pattern = rootKey
    ? /^default_mode_request_user_input\s*=.*(?:\r?\n|$)/gm
    : /^[ \t]*\[mcp_servers\.codegraph\][^\S\r\n]*(?:\r?\n|$)[\s\S]*?(?=^\s*\[|(?![\s\S]))/gm;
  // The key belongs to the root table; a profile table may use the same key.
  const tableStart = rootKey ? content.search(/^[ \t]*\[/m) : -1;
  const source = tableStart === -1 ? content : content.slice(0, tableStart);
  const matches = [...source.matchAll(pattern)];
  if (matches.length !== 1) throw new HostConfigError('host_config_invalid_state', `unsupported TOML spelling for ${selector}; preserving configuration. Write it as ${SPELLING[selector]}, then run the command again`);
  let start = matches[0]!.index!;
  const end = start + matches[0]![0].length;
  if (!rootKey && end === content.length && !content.endsWith('\n') && content[start - 1] === '\n') start -= content[start - 2] === '\r' ? 2 : 1;
  const range = { start, end };
  if (!isDeepStrictEqual(parseToml(content.slice(0, range.start) + content.slice(range.end)), rest)) throw preserving(selector, 'ambiguous TOML fragment');
  return range;
}

function readableSelectorOf(selector: string): ReadableCodexConfigSelector {
  if (!isReadableCodexConfigSelector(selector)) throw new HostConfigError('host_config_invalid_state', `not a Codex configuration selector: ${selector}`);
  return selector;
}

/** The parsed value at the selector, or undefined when the file does not set it. */
export function codexConfigValue(content: string, selector: CodexConfigSelector): unknown {
  return split(content, selector).value;
}

/** The selector's text in the file, or null when the file does not set it. */
export function codexConfigFragment(content: string, selector: ReadableCodexConfigSelector): string | null {
  const range = span(content, selector);
  return range ? content.slice(range.start, range.end) : null;
}

/**
 * Edits one selector of `~/.codex/config.toml`. The value is the whole
 * fragment text; '' removes the fragment. A new root key goes first, before
 * any table. Historical selectors support locate and removal (`value === ''`)
 * only so config restore and uninstall can release or revert legacy records
 * without allowing new writes.
 */
export const tomlFragment: HostConfigStrategy<string> = {
  locate: (content, selector) => span(content, readableSelectorOf(selector)),
  apply(content, selector, value): FragmentEdit {
    const name = readableSelectorOf(selector);
    if (!isCodexConfigSelector(name) && value !== '') {
      throw new HostConfigError('host_config_invalid_state', `not a writable Codex configuration selector: ${selector}`);
    }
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
