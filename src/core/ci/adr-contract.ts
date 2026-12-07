/**
 * The `AdrContract` rule: enforces the in-force ADR contract on `docs/adr/*.md`
 * and `.archcontext/manifest.yaml`. Pure core module (no I/O).
 */
import { RULES } from './rules';

export const ADR_CONTRACT_RESULT_SCHEMA = 'repo-harness/adr-contract-result/v1' as const;

const ADR_SCHEMA_VERSION = 'archcontext.adr/v1';
const ADR_PREFIX = 'docs/adr/';
const MANIFEST_PATH = '.archcontext/manifest.yaml';
const DECIDED_AT_PATTERN = /^\d{4}-\d{2}-\d{2}(?:T\S+)?$/u;
const PROSE_STATUS_PATTERN = /^(?:[-*+]\s+|>\s*)?(?:\*\*Status\*\*|Status|\*\*状态\*\*|状态)\s*[:：]/iu;
const STACKED_AMENDMENT_PATTERN = /^#{1,6}\s+Amendments?\b/iu;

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
  readonly base_manifest_text: string | null;
  readonly known_node_ids: ReadonlySet<string> | null;
  readonly base_known_node_ids: ReadonlySet<string> | null;
  readonly enforce_all?: boolean;
}

interface ParsedFrontmatter {
  readonly data: Record<string, unknown> | null;
  readonly keyLines: ReadonlyMap<string, number>;
  readonly bodyStartIndex: number | null;
}

function normalizeNewlines(text: string): string {
  const withoutBom = text.startsWith('\uFEFF') ? text.slice(1) : text;
  return withoutBom.replace(/\r\n/g, '\n');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSingleLineNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !/[\r\n]/.test(value);
}

function firstErrorLine(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message.split('\n')[0]!.trim();
  }
  return 'parse error';
}

function extractTopLevelKey(line: string): string | null {
  if (line.length === 0 || line[0] === ' ' || line[0] === '\t' || line[0] === '#') return null;
  const unquoted = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:/.exec(line);
  if (unquoted) return unquoted[1]!;
  const quoted = /^(?:"([^"\\]+)"|'([^']+)')\s*:/.exec(line);
  if (quoted) return quoted[1] ?? quoted[2] ?? null;
  return null;
}

/** Detect YAML anchor (`&name`) or alias (`*name`) tokens outside quotes and comments. */
function hasYamlAnchorOrAlias(line: string): boolean {
  let quote: "'" | '"' | null = null;
  let atNodeStart = true;

  for (let index = 0; index < line.length; index += 1) {
    const ch = line[index]!;
    if (quote === "'") {
      if (ch === "'") {
        if (line[index + 1] === "'") index += 1;
        else quote = null;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') index += 1;
      else if (ch === '"') quote = null;
      continue;
    }
    if (ch === '#' && (index === 0 || line[index - 1] === ' ' || line[index - 1] === '\t')) {
      return false;
    }
    if (ch === ' ' || ch === '\t') {
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      atNodeStart = false;
      continue;
    }
    if (atNodeStart && (ch === '&' || ch === '*')) {
      const next = line[index + 1];
      if (next !== undefined && !/[\s[\]{},]/.test(next)) {
        return true;
      }
    }
    if (ch === '[' || ch === ',' || ch === '{') {
      atNodeStart = true;
      continue;
    }
    if (ch === ':') {
      const next = line[index + 1];
      if (next === undefined || next === ' ' || next === '\t') {
        atNodeStart = true;
        continue;
      }
    }
    if (ch === '-' && atNodeStart) {
      const next = line[index + 1];
      if (next === undefined || next === ' ' || next === '\t') {
        atNodeStart = true;
        continue;
      }
    }
    atNodeStart = false;
  }
  return false;
}

function parseFrontmatter(path: string, lines: readonly string[], findings: AdrContractFinding[]): ParsedFrontmatter {
  const keyLines = new Map<string, number>();
  if (lines.length === 0 || !/^--- *$/.test(lines[0]!)) {
    findings.push({
      path,
      line: 1,
      field: 'frontmatter',
      problem: 'missing YAML frontmatter opening "---" at line 1',
      fix: 'start the ADR with a YAML frontmatter block delimited by "---" containing schemaVersion, title, decidedAt and appliesTo',
    });
    return { data: null, keyLines, bodyStartIndex: 0 };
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
    return { data: null, keyLines, bodyStartIndex: null };
  }

  const frontmatterLines = lines.slice(1, closeIndex);
  // Pre-check duplicate top-level keys (Bun.YAML.parse keeps the last) and anchors/aliases.
  for (let index = 0; index < frontmatterLines.length; index += 1) {
    const lineNo = index + 2;
    const line = frontmatterLines[index]!;
    const key = extractTopLevelKey(line);
    if (key !== null) {
      if (keyLines.has(key)) {
        findings.push({
          path,
          line: lineNo,
          field: key,
          problem: `duplicate frontmatter key "${key}"`,
          fix: `keep only one "${key}" entry in frontmatter`,
        });
      } else {
        keyLines.set(key, lineNo);
      }
    }
    if (hasYamlAnchorOrAlias(line)) {
      findings.push({
        path,
        line: lineNo,
        field: 'frontmatter',
        problem: 'YAML anchors and aliases are forbidden in ADR frontmatter',
        fix: 'write literal scalar or list values without anchors (&) or aliases (*)',
      });
    }
  }

  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(frontmatterLines.join('\n'));
  } catch (error) {
    findings.push({
      path,
      line: 1,
      field: 'frontmatter',
      problem: `invalid YAML frontmatter: ${firstErrorLine(error)}`,
      fix: 'fix the YAML syntax in the frontmatter block (quote values containing ":" or special YAML tokens)',
    });
    return { data: null, keyLines, bodyStartIndex: closeIndex + 1 };
  }

  if (!isPlainRecord(parsed)) {
    findings.push({
      path,
      line: 1,
      field: 'frontmatter',
      problem: 'YAML frontmatter must decode to a key-value mapping',
      fix: 'define schemaVersion, title, decidedAt and appliesTo as top-level YAML keys',
    });
    return { data: null, keyLines, bodyStartIndex: closeIndex + 1 };
  }

  return { data: parsed, keyLines, bodyStartIndex: closeIndex + 1 };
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
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(normalized);
  } catch (error) {
    return { ok: false, line: 1, problem: `manifest is not valid YAML: ${firstErrorLine(error)}` };
  }

  if (!isPlainRecord(parsed)) {
    return { ok: false, line: 1, problem: 'manifest must be a YAML mapping' };
  }

  const content = isPlainRecord(parsed.content) ? parsed.content : undefined;
  const decisions = content?.decisions;
  if (decisions === 'docs/adr') return { ok: true };

  const lines = normalized.split('\n');
  const decisionsLine = lines.findIndex((line) => /^\s*(?:"decisions"|'decisions'|decisions)\s*:/.test(line));
  const contentLine = lines.findIndex((line) => /^\s*(?:"content"|'content'|content)\s*:/.test(line));
  const line = decisionsLine >= 0 ? decisionsLine + 1 : contentLine >= 0 ? contentLine + 1 : 1;
  const problem = decisions === undefined
    ? 'content.decisions is missing from .archcontext/manifest.yaml'
    : `content.decisions is ${JSON.stringify(decisions)} instead of "docs/adr"`;
  return { ok: false, line, problem };
}

/** Extract the `id` field from an `.archcontext/model/nodes/*.yaml` (YAML or JSON) document. */
export function extractArchNodeId(text: string): string | null {
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(normalizeNewlines(text));
  } catch {
    return null;
  }
  if (!isPlainRecord(parsed)) return null;
  return isSingleLineNonEmptyString(parsed.id) ? parsed.id.trim() : null;
}

function derivedAdrId(path: string, parsed: ParsedFrontmatter): string {
  if (parsed.data !== null && isSingleLineNonEmptyString(parsed.data.id)) {
    return parsed.data.id.trim();
  }
  if (path.startsWith(ADR_PREFIX) && path.endsWith('.md')) {
    return path.slice(ADR_PREFIX.length, -3);
  }
  return path;
}

function validateAdrTree(
  adrs: ReadonlyMap<string, string>,
  manifestText: string | null,
  knownNodeIds: ReadonlySet<string> | null,
): AdrContractFinding[] {
  const sortedPaths = [...adrs.keys()].sort();
  const parsedByPath = new Map<string, ParsedFrontmatter>();
  const linesByPath = new Map<string, readonly string[]>();
  const findings: AdrContractFinding[] = [];

  for (const path of sortedPaths) {
    const lines = normalizeNewlines(adrs.get(path)!).split('\n');
    linesByPath.set(path, lines);
    parsedByPath.set(path, parseFrontmatter(path, lines, findings));
  }

  const idsByPath = new Map<string, string>();
  for (const path of sortedPaths) {
    idsByPath.set(path, derivedAdrId(path, parsedByPath.get(path)!));
  }

  for (const path of sortedPaths) {
    const parsed = parsedByPath.get(path)!;
    const lines = linesByPath.get(path)!;
    const data = parsed.data;

    if (data !== null) {
      // (a) schemaVersion
      const hasSchemaVersion = Object.hasOwn(data, 'schemaVersion');
      if (!hasSchemaVersion || data.schemaVersion !== ADR_SCHEMA_VERSION) {
        findings.push({
          path,
          line: parsed.keyLines.get('schemaVersion') ?? 1,
          field: 'schemaVersion',
          problem: !hasSchemaVersion
            ? `missing required frontmatter field "schemaVersion" (expected "${ADR_SCHEMA_VERSION}")`
            : `schemaVersion must equal "${ADR_SCHEMA_VERSION}"`,
          fix: `set "schemaVersion: ${ADR_SCHEMA_VERSION}" in frontmatter`,
        });
      }

      // (b) title
      if (!isSingleLineNonEmptyString(data.title)) {
        findings.push({
          path,
          line: parsed.keyLines.get('title') ?? 1,
          field: 'title',
          problem: 'title must be a non-empty single-line string',
          fix: 'set a non-empty single-line "title" in frontmatter',
        });
      }

      // (c) decidedAt / legacy date
      const hasDate = Object.hasOwn(data, 'date');
      if (hasDate) {
        findings.push({
          path,
          line: parsed.keyLines.get('date') ?? 1,
          field: 'date',
          problem: 'frontmatter field "date" is forbidden; use "decidedAt"',
          fix: 'rename "date" to "decidedAt" using YYYY-MM-DD or ISO-8601 format',
        });
      }
      const hasDecidedAt = Object.hasOwn(data, 'decidedAt');
      if (!hasDecidedAt) {
        if (!hasDate) {
          findings.push({
            path,
            line: 1,
            field: 'decidedAt',
            problem: 'missing required frontmatter field "decidedAt"',
            fix: 'add "decidedAt: YYYY-MM-DD" to frontmatter',
          });
        }
      } else if (typeof data.decidedAt !== 'string' || !DECIDED_AT_PATTERN.test(data.decidedAt)) {
        findings.push({
          path,
          line: parsed.keyLines.get('decidedAt') ?? 1,
          field: 'decidedAt',
          problem: 'decidedAt must match YYYY-MM-DD or YYYY-MM-DDT<time>',
          fix: 'format "decidedAt" as YYYY-MM-DD (or an ISO-8601 timestamp)',
        });
      }

      // (d) appliesTo
      const appliesToLine = parsed.keyLines.get('appliesTo') ?? 1;
      if (!Array.isArray(data.appliesTo) || data.appliesTo.length === 0) {
        findings.push({
          path,
          line: appliesToLine,
          field: 'appliesTo',
          problem: 'appliesTo must be a non-empty list of architecture node IDs',
          fix: 'list one or more valid architecture node IDs under "appliesTo"',
        });
      } else {
        const seenIds = new Set<string>();
        for (const item of data.appliesTo) {
          if (!isSingleLineNonEmptyString(item)) {
            findings.push({
              path,
              line: appliesToLine,
              field: 'appliesTo',
              problem: 'appliesTo entries must be non-empty single-line node IDs',
              fix: 'replace the empty entry with a valid architecture node ID',
            });
            continue;
          }
          if (seenIds.has(item)) {
            findings.push({
              path,
              line: appliesToLine,
              field: 'appliesTo',
              problem: `duplicate node ID "${item}" in appliesTo`,
              fix: `remove the duplicate "${item}" entry from appliesTo`,
            });
            continue;
          }
          seenIds.add(item);
          if (knownNodeIds !== null && !knownNodeIds.has(item)) {
            findings.push({
              path,
              line: appliesToLine,
              field: 'appliesTo',
              problem: `unknown architecture node ID "${item}"`,
              fix: 'reference an existing node ID declared in .archcontext/model/nodes/*.yaml',
            });
          }
        }
      }

      // (e) forbidden status
      if (Object.hasOwn(data, 'status')) {
        findings.push({
          path,
          line: parsed.keyLines.get('status') ?? 1,
          field: 'status',
          problem: 'frontmatter status is forbidden; presence on HEAD marks the ADR in force',
          fix: 'keep unapproved proposals in the issue or open PR, and remove status from frontmatter',
        });
      }

      // (f) supersedes
      if (Object.hasOwn(data, 'supersedes')) {
        const supersedesLine = parsed.keyLines.get('supersedes') ?? 1;
        if (!Array.isArray(data.supersedes)) {
          findings.push({
            path,
            line: supersedesLine,
            field: 'supersedes',
            problem: 'supersedes must be a list of ADR IDs',
            fix: 'write supersedes as a YAML list of non-empty single-line ADR IDs',
          });
        } else {
          for (const item of data.supersedes) {
            if (!isSingleLineNonEmptyString(item)) {
              findings.push({
                path,
                line: supersedesLine,
                field: 'supersedes',
                problem: 'supersedes entries must be non-empty single-line ADR IDs',
                fix: 'remove the empty entry or specify a valid ADR ID',
              });
              continue;
            }
            for (const otherPath of sortedPaths) {
              if (otherPath === path) continue;
              const otherId = idsByPath.get(otherPath)!;
              if (otherId === item || otherId.startsWith(`${item}-`)) {
                findings.push({
                  path,
                  line: supersedesLine,
                  field: 'supersedes',
                  problem: `supersedes "${item}" while ${otherPath} is still present in docs/adr/`,
                  fix: 'git rm the superseded ADR file in the same PR, or replace obsolete clauses in place',
                });
              }
            }
          }
        }
      }
    }

    if (parsed.bodyStartIndex !== null) {
      scanBody(path, lines, parsed.bodyStartIndex, findings);
    }
  }

  if (manifestText !== null && adrs.size > 0) {
    const manifestCheck = checkManifestDecisions(manifestText);
    if (!manifestCheck.ok) {
      findings.push({
        path: MANIFEST_PATH,
        line: manifestCheck.line,
        field: 'content.decisions',
        problem: manifestCheck.problem,
        fix: 'run rh arch manifest plan --id <id> --decisions docs/adr and rh arch apply',
      });
    }
  }

  return findings;
}

function findingKey(finding: AdrContractFinding): string {
  return `${finding.path}\0${finding.field}\0${finding.problem}`;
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

  // If the base had architecture model nodes and head deleted all of them, keep an empty set
  // so existing appliesTo references fail closed instead of skipping node validation.
  const effectiveHeadNodeIds = input.known_node_ids ?? (input.base_known_node_ids !== null ? new Set<string>() : null);
  const headFindings = validateAdrTree(input.head_adrs, input.manifest_text, effectiveHeadNodeIds);

  if (input.head_adrs.size > 0 && input.manifest_text === null && input.base_manifest_text !== null) {
    headFindings.push({
      path: MANIFEST_PATH,
      line: 1,
      field: 'content.decisions',
      problem: '.archcontext/manifest.yaml was removed while docs/adr/ records remain',
      fix: 'restore .archcontext/manifest.yaml with content.decisions: "docs/adr"',
    });
  }

  const baseFindingKeys = input.enforce_all === true
    ? new Set<string>()
    : new Set(validateAdrTree(input.base_adrs, input.base_manifest_text, input.base_known_node_ids).map(findingKey));

  const manifestRelevantChanged = [...input.changed_paths].some(
    (changed) => changed === MANIFEST_PATH
      || (changed.startsWith(ADR_PREFIX) && changed.endsWith('.md') && input.head_adrs.has(changed)),
  );

  const findings: AdrContractFinding[] = [];
  const carried: AdrContractFinding[] = [];
  for (const finding of headFindings) {
    const isCarried = input.enforce_all !== true
      && !input.changed_paths.has(finding.path)
      && !(finding.path === MANIFEST_PATH && manifestRelevantChanged)
      && baseFindingKeys.has(findingKey(finding));
    if (isCarried) carried.push(finding);
    else findings.push(finding);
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
