/**
 * The `AdrContract` rule: enforces the in-force ADR contract on `docs/adr/*.md`
 * and `.archcontext/manifest.yaml`. Pure core module (no I/O, Bun/Node identical).
 */
import { RULES } from './rules';

export const ADR_CONTRACT_RESULT_SCHEMA = 'repo-harness/adr-contract-result/v1' as const;

const ADR_SCHEMA_VERSION = 'archcontext.adr/v1';
const ADR_PREFIX = 'docs/adr/';
const MANIFEST_PATH = '.archcontext/manifest.yaml';
const DECIDED_AT_PATTERN = /^\d{4}-\d{2}-\d{2}(?:T\S+)?$/u;
const PROSE_STATUS_PATTERN = /^(?:[-*+]\s+|>\s*)?(?:\*\*Status\*\*|Status|\*\*状态\*\*|状态)\s*[:：]/iu;
const STACKED_AMENDMENT_PATTERN = /^#{1,6}\s+Amendments?\b/iu;
const BLOCK_SCALAR_PATTERN = /^[|>][+-]?[1-9]?$/;

export interface AdrContractFinding {
  readonly path: string;
  readonly line: number;
  readonly field: string;
  readonly problem: string;
  readonly fix: string;
}

export interface AdrContractBound {
  readonly head_sha: string | null;
  readonly diff_start: string | null;
}

export interface AdrContractErrorDetail {
  readonly code: string;
  readonly message: string;
}

export type AdrContractResult =
  | {
    readonly schema: typeof ADR_CONTRACT_RESULT_SCHEMA;
    readonly state: 'pass';
    readonly bound: { readonly head_sha: string; readonly diff_start: string };
    readonly checked_files: number;
    readonly findings: readonly AdrContractFinding[];
    readonly carried: readonly AdrContractFinding[];
    readonly error: null;
  }
  | {
    readonly schema: typeof ADR_CONTRACT_RESULT_SCHEMA;
    readonly state: 'skipped';
    readonly bound: { readonly head_sha: string; readonly diff_start: string };
    readonly checked_files: 0;
    readonly findings: readonly AdrContractFinding[];
    readonly carried: readonly AdrContractFinding[];
    readonly error: null;
  }
  | {
    readonly schema: typeof ADR_CONTRACT_RESULT_SCHEMA;
    readonly state: 'violation';
    readonly bound: { readonly head_sha: string; readonly diff_start: string };
    readonly checked_files: number;
    readonly findings: readonly AdrContractFinding[];
    readonly carried: readonly AdrContractFinding[];
    readonly error: null;
  }
  | {
    readonly schema: typeof ADR_CONTRACT_RESULT_SCHEMA;
    readonly state: 'error';
    readonly bound: AdrContractBound;
    readonly checked_files: null;
    readonly findings: readonly AdrContractFinding[];
    readonly carried: readonly AdrContractFinding[];
    readonly error: AdrContractErrorDetail;
  };

export interface AdrContractEvaluationInput {
  readonly head_sha: string;
  readonly diff_start: string;
  readonly head_adrs: ReadonlyMap<string, string>;
  readonly base_adrs: ReadonlyMap<string, string>;
  readonly changed_paths: ReadonlySet<string>;
  readonly manifest_text: string | null;
  readonly known_node_ids: ReadonlySet<string> | null;
  readonly enforce_all?: boolean;
}

type ParsedScalarResult =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly problem: string; readonly fix: string };

type ParsedListItem = { readonly value: string; readonly line: number };

type ParsedField =
  | { readonly kind: 'scalar'; readonly line: number; readonly value: string }
  | { readonly kind: 'empty'; readonly line: number }
  | { readonly kind: 'list'; readonly line: number; readonly items: readonly ParsedListItem[] };

interface ParsedFrontmatter {
  readonly fields: ReadonlyMap<string, ParsedField>;
  readonly bodyStartIndex: number | null;
  readonly hasFrontmatter: boolean;
}

function normalizeNewlines(text: string): string {
  const withoutBom = text.startsWith('\uFEFF') ? text.slice(1) : text;
  return withoutBom.replace(/\r\n/g, '\n');
}

function stripInlineComment(raw: string): string {
  for (let index = 0; index < raw.length; index += 1) {
    if (raw[index] === '#' && (index === 0 || raw[index - 1] === ' ')) {
      return raw.slice(0, index).trimEnd();
    }
  }
  return raw.trimEnd();
}

function parseSingleQuotedScalar(raw: string): ParsedScalarResult {
  let out = '';
  let index = 1;
  while (index < raw.length) {
    const ch = raw[index]!;
    if (ch === "'") {
      if (raw[index + 1] === "'") {
        out += "'";
        index += 2;
        continue;
      }
      const tail = raw.slice(index + 1).trim();
      if (tail !== '' && !tail.startsWith('#')) {
        return {
          ok: false,
          problem: 'unexpected characters after closing single quote',
          fix: 'quote the entire value cleanly with no trailing tokens',
        };
      }
      return { ok: true, value: out };
    }
    out += ch;
    index += 1;
  }
  return {
    ok: false,
    problem: 'unterminated single-quoted YAML scalar',
    fix: 'close the single-quoted string on the same line',
  };
}

function parseDoubleQuotedScalar(raw: string): ParsedScalarResult {
  let out = '';
  let index = 1;
  while (index < raw.length) {
    const ch = raw[index]!;
    if (ch === '\\') {
      if (index + 1 >= raw.length) {
        return {
          ok: false,
          problem: 'unterminated escape sequence in double-quoted YAML scalar',
          fix: 'complete the escape sequence and close the double-quoted string',
        };
      }
      const next = raw[index + 1]!;
      if (next === '"' || next === '\\' || next === '/') out += next;
      else if (next === 'n') out += '\n';
      else if (next === 'r') out += '\r';
      else if (next === 't') out += '\t';
      else {
        return {
          ok: false,
          problem: `unsupported escape sequence "\\${next}" in double-quoted YAML scalar`,
          fix: 'use a plain or standard escaped single-line string',
        };
      }
      index += 2;
      continue;
    }
    if (ch === '"') {
      const tail = raw.slice(index + 1).trim();
      if (tail !== '' && !tail.startsWith('#')) {
        return {
          ok: false,
          problem: 'unexpected characters after closing double quote',
          fix: 'quote the entire value cleanly with no trailing tokens',
        };
      }
      return { ok: true, value: out };
    }
    out += ch;
    index += 1;
  }
  return {
    ok: false,
    problem: 'unterminated double-quoted YAML scalar',
    fix: 'close the double-quoted string on the same line',
  };
}

function parseScalar(rawInput: string): ParsedScalarResult {
  const trimmed = rawInput.trim();
  if (trimmed === '') return { ok: true, value: '' };
  if (trimmed.startsWith('&') || trimmed.startsWith('*')) {
    return {
      ok: false,
      problem: 'YAML anchors and aliases are forbidden in ADR frontmatter',
      fix: 'write literal scalar or list values without anchors (&) or aliases (*)',
    };
  }
  if (trimmed.startsWith('!')) {
    return {
      ok: false,
      problem: 'YAML tags are forbidden in ADR frontmatter',
      fix: 'write plain or quoted scalar values without YAML tags',
    };
  }
  if (trimmed.startsWith('{')) {
    return {
      ok: false,
      problem: 'inline YAML mappings are not supported in ADR frontmatter',
      fix: 'use single-line scalar values or string lists',
    };
  }
  if (trimmed.startsWith("'")) return parseSingleQuotedScalar(trimmed);
  if (trimmed.startsWith('"')) return parseDoubleQuotedScalar(trimmed);
  const value = stripInlineComment(trimmed).trim();
  if (BLOCK_SCALAR_PATTERN.test(value)) {
    return {
      ok: false,
      problem: 'multi-line block scalars are forbidden in ADR frontmatter',
      fix: 'write a single-line scalar value',
    };
  }
  return { ok: true, value };
}

function parseInlineList(
  rawInput: string,
  line: number,
): { readonly ok: true; readonly items: readonly ParsedListItem[] } | { readonly ok: false; readonly problem: string; readonly fix: string } {
  const trimmed = rawInput.trim();
  // Locate matching closing `]` outside quotes.
  let closeIndex = -1;
  let quote: "'" | '"' | null = null;
  for (let index = 1; index < trimmed.length; index += 1) {
    const ch = trimmed[index]!;
    if (quote === "'") {
      if (ch === "'") {
        if (trimmed[index + 1] === "'") index += 1;
        else quote = null;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') index += 1;
      else if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '[' || ch === '{') {
      return {
        ok: false,
        problem: 'nested collections are not allowed in inline YAML lists',
        fix: 'use a flat list of single-line strings',
      };
    }
    if (ch === ']') {
      closeIndex = index;
      break;
    }
  }
  if (closeIndex < 0) {
    return {
      ok: false,
      problem: 'unclosed inline YAML list (missing "]")',
      fix: 'close the inline YAML list with "]" on the same line',
    };
  }
  const tail = trimmed.slice(closeIndex + 1).trim();
  if (tail !== '' && !tail.startsWith('#')) {
    return {
      ok: false,
      problem: 'unexpected characters after closing "]" in inline YAML list',
      fix: 'remove trailing tokens after the closing "]"',
    };
  }
  const inner = trimmed.slice(1, closeIndex).trim();
  if (inner === '') return { ok: true, items: [] };

  const segments: string[] = [];
  let start = 0;
  quote = null;
  for (let index = 0; index < inner.length; index += 1) {
    const ch = inner[index]!;
    if (quote === "'") {
      if (ch === "'") {
        if (inner[index + 1] === "'") index += 1;
        else quote = null;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') index += 1;
      else if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === ',') {
      segments.push(inner.slice(start, index));
      start = index + 1;
    }
  }
  segments.push(inner.slice(start));

  const items: ParsedListItem[] = [];
  for (const segment of segments) {
    const itemTrimmed = segment.trim();
    if (itemTrimmed === '') {
      return {
        ok: false,
        problem: 'empty element in inline YAML list',
        fix: 'remove empty entries or trailing commas from the list',
      };
    }
    const parsed = parseScalar(itemTrimmed);
    if (!parsed.ok) return parsed;
    items.push({ value: parsed.value, line });
  }
  return { ok: true, items };
}

function isSingleLineNonEmpty(value: string): boolean {
  return value.trim().length > 0 && !/[\r\n]/.test(value);
}

function parseFrontmatter(path: string, lines: readonly string[], findings: AdrContractFinding[]): ParsedFrontmatter {
  const empty = new Map<string, ParsedField>();
  if (lines.length === 0 || !/^--- *$/.test(lines[0]!)) {
    findings.push({
      path,
      line: 1,
      field: 'frontmatter',
      problem: 'missing YAML frontmatter opening "---" at line 1',
      fix: 'start the ADR with a YAML frontmatter block delimited by "---" containing schemaVersion, title, decidedAt and appliesTo',
    });
    return { fields: empty, bodyStartIndex: 0, hasFrontmatter: false };
  }

  let closeIndex = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (/^--- *$/.test(lines[index]!)) {
      closeIndex = index;
      break;
    }
  }
  if (closeIndex < 0) {
    findings.push({
      path,
      line: 1,
      field: 'frontmatter',
      problem: 'unclosed YAML frontmatter block (missing closing "---")',
      fix: 'close the YAML frontmatter block with a "---" line',
    });
    return { fields: empty, bodyStartIndex: null, hasFrontmatter: false };
  }

  const fields = new Map<string, ParsedField>();
  let activeBlockKey: string | null = null;
  let activeBlockItems: ParsedListItem[] = [];
  let activeBlockIndent: number | null = null;
  let activeBlockKeyLine = 0;

  const flushBlock = () => {
    if (activeBlockKey !== null) {
      if (activeBlockItems.length > 0) {
        fields.set(activeBlockKey, { kind: 'list', line: activeBlockKeyLine, items: activeBlockItems });
      }
      activeBlockKey = null;
      activeBlockItems = [];
      activeBlockIndent = null;
      activeBlockKeyLine = 0;
    }
  };

  for (let index = 1; index < closeIndex; index += 1) {
    const lineNo = index + 1;
    const line = lines[index]!;
    if (line.includes('\t')) {
      findings.push({
        path,
        line: lineNo,
        field: 'frontmatter',
        problem: 'tab character is forbidden in YAML frontmatter',
        fix: 'replace tabs with spaces in YAML frontmatter',
      });
      continue;
    }
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;

    if (line.startsWith(' ')) {
      if (activeBlockKey === null) {
        findings.push({
          path,
          line: lineNo,
          field: 'frontmatter',
          problem: 'unexpected indented line in YAML frontmatter',
          fix: 'align top-level keys at column 1 and indent list items only under a list key',
        });
        continue;
      }
      const itemMatch = /^( +)-(?: (.*)|)$/.exec(line);
      if (!itemMatch) {
        findings.push({
          path,
          line: lineNo,
          field: activeBlockKey,
          problem: `malformed list item under "${activeBlockKey}"`,
          fix: `write each "${activeBlockKey}" item as "  - <value>"`,
        });
        continue;
      }
      const indent = itemMatch[1]!.length;
      if (activeBlockIndent === null) activeBlockIndent = indent;
      else if (indent !== activeBlockIndent) {
        findings.push({
          path,
          line: lineNo,
          field: activeBlockKey,
          problem: `inconsistent indentation in "${activeBlockKey}" list`,
          fix: `align every list item under "${activeBlockKey}" to the same indentation`,
        });
        continue;
      }
      const parsedItem = parseScalar(itemMatch[2] ?? '');
      if (!parsedItem.ok) {
        findings.push({ path, line: lineNo, field: activeBlockKey, problem: parsedItem.problem, fix: parsedItem.fix });
        continue;
      }
      activeBlockItems.push({ value: parsedItem.value, line: lineNo });
      continue;
    }

    flushBlock();

    const keyMatch = /^([A-Za-z_][A-Za-z0-9_-]*):(?: (.*)|)$/.exec(line);
    if (!keyMatch) {
      findings.push({
        path,
        line: lineNo,
        field: 'frontmatter',
        problem: `malformed YAML frontmatter line "${trimmed.slice(0, 80)}"`,
        fix: 'write each frontmatter entry as "key: value" or a block list of "- item" lines',
      });
      continue;
    }
    const key = keyMatch[1]!;
    const rawRest = (keyMatch[2] ?? '').trim();
    if (fields.has(key)) {
      findings.push({
        path,
        line: lineNo,
        field: key,
        problem: `duplicate frontmatter key "${key}"`,
        fix: `keep only one "${key}" entry in frontmatter`,
      });
      continue;
    }

    if (rawRest === '' || rawRest.startsWith('#')) {
      fields.set(key, { kind: 'empty', line: lineNo });
      activeBlockKey = key;
      activeBlockKeyLine = lineNo;
      activeBlockItems = [];
      activeBlockIndent = null;
      continue;
    }

    if (rawRest.startsWith('[')) {
      const parsedList = parseInlineList(rawRest, lineNo);
      if (!parsedList.ok) {
        findings.push({ path, line: lineNo, field: key, problem: parsedList.problem, fix: parsedList.fix });
        fields.set(key, { kind: 'empty', line: lineNo });
        continue;
      }
      fields.set(key, { kind: 'list', line: lineNo, items: parsedList.items });
      continue;
    }

    const parsedScalar = parseScalar(rawRest);
    if (!parsedScalar.ok) {
      findings.push({ path, line: lineNo, field: key, problem: parsedScalar.problem, fix: parsedScalar.fix });
      fields.set(key, { kind: 'empty', line: lineNo });
      continue;
    }
    fields.set(key, { kind: 'scalar', line: lineNo, value: parsedScalar.value });
  }

  flushBlock();
  return { fields, bodyStartIndex: closeIndex + 1, hasFrontmatter: true };
}

function scanBody(path: string, lines: readonly string[], startIndex: number, findings: AdrContractFinding[]): void {
  let fenceChar: '`' | '~' | null = null;
  let fenceLength = 0;

  for (let index = startIndex; index < lines.length; index += 1) {
    const line = lines[index]!;
    const lineNo = index + 1;

    if (fenceChar !== null) {
      const closePattern = fenceChar === '`' ? /^ {0,3}(`{3,})[ \t]*$/ : /^ {0,3}(~{3,})[ \t]*$/;
      const closeMatch = closePattern.exec(line);
      if (closeMatch && closeMatch[1]!.length >= fenceLength) {
        fenceChar = null;
        fenceLength = 0;
      }
      continue;
    }

    const openMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (openMatch) {
      const marker = openMatch[1]!;
      const rest = openMatch[2]!;
      if (marker[0] === '~' || !rest.includes('`')) {
        fenceChar = marker[0] as '`' | '~';
        fenceLength = marker.length;
        continue;
      }
    }

    if (PROSE_STATUS_PATTERN.test(line)) {
      findings.push({
        path,
        line: lineNo,
        field: 'Status',
        problem: 'prose status metadata is forbidden in docs/adr/',
        fix: 'delete the status line; presence on HEAD marks the ADR active',
      });
    }
    if (STACKED_AMENDMENT_PATTERN.test(line)) {
      findings.push({
        path,
        line: lineNo,
        field: 'Amendment',
        problem: 'stacked Amendment heading leaves retired clauses in active context',
        fix: 'rewrite the active contract in place and record dropped approaches briefly under "## Retired Options"',
      });
    }
  }
}

function checkManifestDecisions(manifestText: string): { readonly ok: true } | { readonly ok: false; readonly line: number; readonly problem: string } {
  const normalized = normalizeNewlines(manifestText);
  const lines = normalized.split('\n');
  const trimmedStart = normalized.trimStart();

  if (trimmedStart.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(normalized);
    } catch {
      return { ok: false, line: 1, problem: 'manifest is not valid JSON' };
    }
    const content = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>).content
      : undefined;
    const decisions = typeof content === 'object' && content !== null && !Array.isArray(content)
      ? (content as Record<string, unknown>).decisions
      : undefined;
    if (decisions === 'docs/adr') return { ok: true };
    const decisionsLine = lines.findIndex((line) => /"decisions"\s*:/.test(line));
    const contentLine = lines.findIndex((line) => /"content"\s*:/.test(line));
    const line = decisionsLine >= 0 ? decisionsLine + 1 : contentLine >= 0 ? contentLine + 1 : 1;
    const problem = decisions === undefined
      ? 'content.decisions is missing from .archcontext/manifest.yaml'
      : `content.decisions is ${JSON.stringify(decisions)} instead of "docs/adr"`;
    return { ok: false, line, problem };
  }

  let inContent = false;
  let contentLine = 1;
  let contentIndent: number | null = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;

    if (!inContent) {
      if (indent === 0 && /^content\s*:(?:\s*#.*|\s*)$/.test(line)) {
        inContent = true;
        contentLine = index + 1;
        contentIndent = null;
      }
      continue;
    }

    if (indent === 0) break;
    if (contentIndent === null) contentIndent = indent;
    if (indent !== contentIndent) continue;

    const match = /^decisions\s*:(.*)$/.exec(trimmed);
    if (!match) continue;
    const parsedValue = parseScalar(match[1] ?? '');
    if (parsedValue.ok && parsedValue.value === 'docs/adr') return { ok: true };
    const actual = parsedValue.ok ? JSON.stringify(parsedValue.value) : trimmed;
    return {
      ok: false,
      line: index + 1,
      problem: `content.decisions is ${actual} instead of "docs/adr"`,
    };
  }

  return {
    ok: false,
    line: contentLine,
    problem: 'content.decisions is missing from .archcontext/manifest.yaml',
  };
}

/** Extract the `id` field from an `.archcontext/model/nodes/*.yaml` (YAML or JSON) document. */
export function extractArchNodeId(text: string): string | null {
  const normalized = normalizeNewlines(text);
  if (normalized.trimStart().startsWith('{')) {
    try {
      const parsed = JSON.parse(normalized) as Record<string, unknown>;
      return typeof parsed?.id === 'string' && isSingleLineNonEmpty(parsed.id) ? parsed.id.trim() : null;
    } catch {
      return null;
    }
  }
  for (const line of normalized.split('\n')) {
    const match = /^id\s*:\s*(.+)$/.exec(line);
    if (!match) continue;
    const parsed = parseScalar(match[1]!);
    return parsed.ok && isSingleLineNonEmpty(parsed.value) ? parsed.value.trim() : null;
  }
  return null;
}

function derivedAdrId(path: string, parsed: ParsedFrontmatter): string {
  const idField = parsed.fields.get('id');
  if (idField?.kind === 'scalar' && isSingleLineNonEmpty(idField.value)) {
    return idField.value.trim();
  }
  if (path.startsWith(ADR_PREFIX) && path.endsWith('.md')) {
    return path.slice(ADR_PREFIX.length, -3);
  }
  return path;
}

export function evaluateAdrContract(input: AdrContractEvaluationInput): AdrContractResult {
  const bound = { head_sha: input.head_sha, diff_start: input.diff_start };
  if (input.head_adrs.size === 0 && input.base_adrs.size === 0) {
    return {
      schema: ADR_CONTRACT_RESULT_SCHEMA,
      state: 'skipped',
      bound,
      checked_files: 0,
      findings: [],
      carried: [],
      error: null,
    };
  }

  const sortedPaths = [...input.head_adrs.keys()].sort();
  const parsedByPath = new Map<string, ParsedFrontmatter>();
  const linesByPath = new Map<string, readonly string[]>();
  const allFindings: AdrContractFinding[] = [];

  for (const path of sortedPaths) {
    const lines = normalizeNewlines(input.head_adrs.get(path)!).split('\n');
    linesByPath.set(path, lines);
    const parsed = parseFrontmatter(path, lines, allFindings);
    parsedByPath.set(path, parsed);
  }

  const idsByPath = new Map<string, string>();
  for (const path of sortedPaths) {
    idsByPath.set(path, derivedAdrId(path, parsedByPath.get(path)!));
  }

  for (const path of sortedPaths) {
    const parsed = parsedByPath.get(path)!;
    const lines = linesByPath.get(path)!;

    if (parsed.hasFrontmatter) {
      // (a) schemaVersion
      const schemaVersion = parsed.fields.get('schemaVersion');
      if (!schemaVersion || schemaVersion.kind !== 'scalar' || schemaVersion.value !== ADR_SCHEMA_VERSION) {
        allFindings.push({
          path,
          line: schemaVersion?.line ?? 1,
          field: 'schemaVersion',
          problem: schemaVersion === undefined
            ? `missing required frontmatter field "schemaVersion" (expected "${ADR_SCHEMA_VERSION}")`
            : `schemaVersion must equal "${ADR_SCHEMA_VERSION}"`,
          fix: `set "schemaVersion: ${ADR_SCHEMA_VERSION}" in frontmatter`,
        });
      }

      // (b) title
      const title = parsed.fields.get('title');
      if (!title || title.kind !== 'scalar' || !isSingleLineNonEmpty(title.value)) {
        allFindings.push({
          path,
          line: title?.line ?? 1,
          field: 'title',
          problem: 'title must be a non-empty single-line string',
          fix: 'set a non-empty single-line "title" in frontmatter',
        });
      }

      // (c) decidedAt / legacy date
      const dateField = parsed.fields.get('date');
      if (dateField !== undefined) {
        allFindings.push({
          path,
          line: dateField.line,
          field: 'date',
          problem: 'frontmatter field "date" is forbidden; use "decidedAt"',
          fix: 'rename "date" to "decidedAt" using YYYY-MM-DD or ISO-8601 format',
        });
      }
      const decidedAt = parsed.fields.get('decidedAt');
      if (decidedAt === undefined) {
        if (dateField === undefined) {
          allFindings.push({
            path,
            line: 1,
            field: 'decidedAt',
            problem: 'missing required frontmatter field "decidedAt"',
            fix: 'add "decidedAt: YYYY-MM-DD" to frontmatter',
          });
        }
      } else if (decidedAt.kind !== 'scalar' || !DECIDED_AT_PATTERN.test(decidedAt.value)) {
        allFindings.push({
          path,
          line: decidedAt.line,
          field: 'decidedAt',
          problem: 'decidedAt must match YYYY-MM-DD or YYYY-MM-DDT<time>',
          fix: 'format "decidedAt" as YYYY-MM-DD (or an ISO-8601 timestamp)',
        });
      }

      // (d) appliesTo
      const appliesTo = parsed.fields.get('appliesTo');
      if (!appliesTo || appliesTo.kind !== 'list' || appliesTo.items.length === 0) {
        allFindings.push({
          path,
          line: appliesTo?.line ?? 1,
          field: 'appliesTo',
          problem: 'appliesTo must be a non-empty list of architecture node IDs',
          fix: 'list one or more valid architecture node IDs under "appliesTo"',
        });
      } else {
        const seenIds = new Set<string>();
        for (const item of appliesTo.items) {
          if (!isSingleLineNonEmpty(item.value)) {
            allFindings.push({
              path,
              line: item.line,
              field: 'appliesTo',
              problem: 'appliesTo entries must be non-empty single-line node IDs',
              fix: 'replace the empty entry with a valid architecture node ID',
            });
            continue;
          }
          if (seenIds.has(item.value)) {
            allFindings.push({
              path,
              line: item.line,
              field: 'appliesTo',
              problem: `duplicate node ID "${item.value}" in appliesTo`,
              fix: `remove the duplicate "${item.value}" entry from appliesTo`,
            });
            continue;
          }
          seenIds.add(item.value);
          if (input.known_node_ids !== null && !input.known_node_ids.has(item.value)) {
            allFindings.push({
              path,
              line: item.line,
              field: 'appliesTo',
              problem: `unknown architecture node ID "${item.value}"`,
              fix: 'reference an existing node ID declared in .archcontext/model/nodes/*.yaml',
            });
          }
        }
      }

      // (e) forbidden status
      const statusField = parsed.fields.get('status');
      if (statusField !== undefined) {
        allFindings.push({
          path,
          line: statusField.line,
          field: 'status',
          problem: 'frontmatter status is forbidden; presence on HEAD marks the ADR in force',
          fix: 'keep unapproved proposals in the issue or open PR, and remove status from frontmatter',
        });
      }

      // (f) supersedes
      const supersedes = parsed.fields.get('supersedes');
      if (supersedes !== undefined) {
        if (supersedes.kind !== 'list') {
          allFindings.push({
            path,
            line: supersedes.line,
            field: 'supersedes',
            problem: 'supersedes must be a list of ADR IDs',
            fix: 'write supersedes as a YAML list of non-empty single-line ADR IDs',
          });
        } else {
          for (const item of supersedes.items) {
            if (!isSingleLineNonEmpty(item.value)) {
              allFindings.push({
                path,
                line: item.line,
                field: 'supersedes',
                problem: 'supersedes entries must be non-empty single-line ADR IDs',
                fix: 'remove the empty entry or specify a valid ADR ID',
              });
              continue;
            }
            const supId = item.value;
            for (const otherPath of sortedPaths) {
              if (otherPath === path) continue;
              const otherId = idsByPath.get(otherPath)!;
              if (otherId === supId || otherId.startsWith(`${supId}-`)) {
                allFindings.push({
                  path,
                  line: item.line,
                  field: 'supersedes',
                  problem: `supersedes "${supId}" while ${otherPath} is still present in docs/adr/`,
                  fix: 'git rm the superseded ADR file in the same PR, or replace obsolete clauses in place',
                });
              }
            }
          }
        }
      }
    }

    if (parsed.bodyStartIndex !== null) {
      scanBody(path, lines, parsed.bodyStartIndex, allFindings);
    }
  }

  if (input.manifest_text !== null && input.head_adrs.size > 0) {
    const manifestCheck = checkManifestDecisions(input.manifest_text);
    if (!manifestCheck.ok) {
      allFindings.push({
        path: MANIFEST_PATH,
        line: manifestCheck.line,
        field: 'content.decisions',
        problem: manifestCheck.problem,
        fix: 'run rh arch manifest plan --id <id> --decisions docs/adr and rh arch apply',
      });
    }
  }

  const manifestRelevantChanged = [...input.changed_paths].some(
    (changed) => changed === MANIFEST_PATH
      || (changed.startsWith(ADR_PREFIX) && changed.endsWith('.md') && input.head_adrs.has(changed)),
  );

  const findings: AdrContractFinding[] = [];
  const carried: AdrContractFinding[] = [];
  for (const finding of allFindings) {
    const blocking = input.enforce_all === true
      || input.changed_paths.has(finding.path)
      || (finding.path === MANIFEST_PATH && manifestRelevantChanged);
    if (blocking) findings.push(finding);
    else carried.push(finding);
  }

  return {
    schema: ADR_CONTRACT_RESULT_SCHEMA,
    state: findings.length > 0 ? 'violation' : 'pass',
    bound,
    checked_files: input.head_adrs.size,
    findings,
    carried,
    error: null,
  };
}

export function adrContractError(
  bound: AdrContractBound,
  code: string,
  message: string,
): AdrContractResult {
  return {
    schema: ADR_CONTRACT_RESULT_SCHEMA,
    state: 'error',
    bound,
    checked_files: null,
    findings: [],
    carried: [],
    error: { code, message },
  };
}

function fenced(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}text\n${text}\n${fence}`;
}

export function describeAdrContract(result: AdrContractResult): string[] {
  if (result.state === 'error') {
    return [`[adr] AdrContract: error (${result.error.code}). ${result.error.message}`];
  }
  const where = `merge-base ${result.bound.diff_start.slice(0, 12)}`;
  if (result.state === 'skipped') {
    return [`[adr] AdrContract: skipped. Neither the candidate tree nor ${where} has docs/adr/*.md.`];
  }
  const lines = [
    `[adr] AdrContract: ${result.state}. ${result.checked_files} files, ${result.findings.length} findings, ${result.carried.length} carried, against ${where}.`,
  ];
  for (const finding of result.findings) {
    lines.push(`[adr] ${finding.path}:${finding.line}: ${finding.field} ${finding.problem}. Fix: ${finding.fix}.`);
  }
  for (const finding of result.carried) {
    lines.push(`[adr] Carried from base, not changed here: ${finding.path}:${finding.line}: ${finding.field} ${finding.problem}.`);
  }
  if (result.state === 'violation' && RULES.AdrContract.repair) {
    lines.push(`[adr] ${RULES.AdrContract.repair}`);
  }
  return lines;
}

export function renderAdrContractSummary(result: AdrContractResult): string {
  if (result.state === 'error') {
    return `### AdrContract: not checked (error ${result.error.code})\n\n${fenced(result.error.message)}\n`;
  }
  if (result.state === 'skipped') {
    return '### AdrContract: skipped\n\nNo ADR files found under `docs/adr/`.\n';
  }
  if (result.state === 'pass') {
    return [
      '### AdrContract: pass',
      '',
      `Checked ${result.checked_files} ADR file(s), 0 blocking findings, ${result.carried.length} carried base finding(s). Head \`${result.bound.head_sha}\`, diff start \`${result.bound.diff_start}\`.`,
      '',
    ].join('\n');
  }
  const rows = result.findings.map((finding) =>
    `| \`${finding.path}:${finding.line}\` | \`${finding.field}\` | ${finding.problem.replace(/\|/g, '\\|')} | ${finding.fix.replace(/\|/g, '\\|')} |`,
  );
  return [
    '### AdrContract: violation',
    '',
    `Checked ${result.checked_files} ADR file(s), ${result.findings.length} blocking finding(s), ${result.carried.length} carried base finding(s). Head \`${result.bound.head_sha}\`, diff start \`${result.bound.diff_start}\`.`,
    '',
    '| Location | Field | Problem | Fix |',
    '| --- | --- | --- | --- |',
    ...rows,
    '',
    ...(RULES.AdrContract.repair ? [RULES.AdrContract.repair, ''] : []),
  ].join('\n');
}
