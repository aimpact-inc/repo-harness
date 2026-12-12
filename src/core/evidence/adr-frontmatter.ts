import { isRecord } from './is-record';

export interface AdrContractFinding {
  readonly path: string;
  readonly line: number;
  readonly field: string;
  readonly problem: string;
  readonly fix: string;
}

export interface ParsedFrontmatter {
  readonly data: Record<string, unknown> | null;
  readonly keyLines: ReadonlyMap<string, number>;
  readonly bodyStartIndex: number | null;
}

export function normalizeNewlines(text: string): string {
  const withoutBom = text.startsWith('\uFEFF') ? text.slice(1) : text;
  return withoutBom.replace(/\r\n/g, '\n');
}

export function isSingleLineNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !/[\r\n]/.test(value);
}

export function firstErrorLine(error: unknown): string {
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

export function parseFrontmatter(path: string, lines: readonly string[], findings: AdrContractFinding[]): ParsedFrontmatter {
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

  if (!isRecord(parsed)) {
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

/** Runtime readers omit metadata when the contract parser rejects the header. */
export function readAdrFrontmatter(text: string): Record<string, unknown> | null {
  const findings: AdrContractFinding[] = [];
  const { data } = parseFrontmatter('', normalizeNewlines(text).split('\n'), findings);
  return findings.length ? null : data;
}
