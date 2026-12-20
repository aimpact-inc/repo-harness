#!/usr/bin/env bun
/**
 * Gate: every inline-code `rh ...` span in the tracked skills and root
 * documents names a command and options that the commander tree registers.
 * The tree comes from buildProgram(), so no second command list exists.
 */
import { execFileSync } from "child_process";
import { readFileSync } from "fs";
import { resolve } from "path";
import { isDeepStrictEqual } from "node:util";
import type { Command, Option } from "commander";
import { allowsUnknownOptions, collectCommandManifest, effectiveOptions, implicitHelpCommand, type ManifestCommand } from "../src/cli/commands/commands";
import { formatBbsMatch } from "../src/cli/commands/board/bbs";
import { renderBoardCosign, type BoardCosignAnswerV1 } from "../src/cli/commands/board/cosign";
import { renderBoardJudgment } from "../src/cli/commands/board/judgment";
import { undeclaredCommandPaths } from "../src/cli/installer/command-environment";
import { archctxRefusal } from "../src/core/architecture/projection";
import { bbsContext, createBbsJournal, decodeBbsContext, decodeBbsMatch, formatBbsContext } from "../src/core/board/bbs";
import { MAX_RECORDS, MAX_SUGGESTIONS, MAX_TAGS } from "../src/core/board/bbs/contract";
import { MAX_TAG_LENGTH } from "../src/core/board/bbs/tags";
import { isRecord } from "../src/core/evidence/is-record";
import { buildProgram } from "../src/cli/index";

const SCANNED = [
  /^assets\/skills\/.+\.md$/,
  /^assets\/skill-commands\/.+\.md$/,
  /^assets\/reference-configs\/.+\.md$/,
  /^docs\/reference-configs\/.+\.md$/,
  /^docs\/(?:usage|bot-onboarding|control-bot-boundary|kanban-runtime-status)\.md$/,
  /^docs\/architecture\/overview\.md$/,
  /^docs\/design\/.+\.md$/,
  /^\.claude\/.+\.md$/,
  /^references\/.+\.md$/,
  /^README[^/]*\.md$/,
  /^SKILL\.md$/,
  /^AGENTS\.md$/,
  /^CLAUDE\.md$/,
];
const SHELL_FENCES = new Set(["", "sh", "bash", "zsh", "shell"]);
const PATH_END = /[<[|$…]/;
const FLAG = /^[[(]*(--?[A-Za-z][\w-]*)/;

function findChild(command: Command, name: string): Command | undefined {
  return command.commands.find(child => child.name() === name || child.aliases().includes(name));
}

/** The flag one span token names and whether it carries an inline `=value`, or undefined when not a flag. */
function parseFlagToken(token: string): { readonly flag: string; readonly hasInlineValue: boolean } | undefined {
  const match = FLAG.exec(token);
  if (!match) return undefined;
  return { flag: match[1]!, hasInlineValue: token[match[0].length] === "=" };
}

/** A declared option takes the next token as its value unless the value is inline (`--flag=value`). */
function takesValue(option: Option | undefined, hasInlineValue: boolean): boolean {
  return option !== undefined && (option.required || option.optional) && !hasInlineValue;
}

/** The option a flag token names, in the chain or in any command below the last chain command (Commander passes an unmatched option down to the subcommand). */
function findOption(chain: readonly Command[], flag: string): Option | undefined {
  const matches = (option: Option) => option.long === flag || option.short === flag;
  const own = effectiveOptions(chain).find(matches);
  if (own) return own;
  const search = (command: Command): Option | undefined =>
    command.options.find(matches) ?? command.commands.map(search).find(found => found !== undefined);
  return search(chain[chain.length - 1]);
}

/**
 * The target an implicit help command reads: the first operand of this command. Commander collects the
 * operands with the options the chain declares and stops the list at a flag it does not know, so an
 * unknown flag before the target leaves the command no target, and no target is no error.
 */
function helpTarget(chain: readonly Command[], tokens: readonly string[], start: number): string | undefined {
  const declared = effectiveOptions(chain);
  let optionsEnded = false;
  for (let index = start; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!optionsEnded && token === "--") {
      optionsEnded = true;
      continue;
    }
    const parsedFlag = optionsEnded ? undefined : parseFlagToken(token);
    if (parsedFlag === undefined) return token;
    const option = declared.find(candidate => candidate.long === parsedFlag.flag || candidate.short === parsedFlag.flag);
    if (option === undefined) return undefined;
    if (takesValue(option, parsedFlag.hasInlineValue) && index + 1 < tokens.length && !tokens[index + 1].startsWith("-")) index += 1;
  }
  return undefined;
}

function isBuiltinFlag(chain: readonly Command[], flag: string): boolean {
  if (flag === "--help" || flag === "-h") return true;
  return chain.length === 1 && (flag === "--version" || flag === "-V");
}

/** Findings for one span (the text after the opening backtick), without file position. */
export function checkSpan(root: Command, span: string): string[] {
  const tokens = span.trim().split(/\s+/).slice(1);
  const chain: Command[] = [root];
  const pathTokens: string[] = [];
  const flags: string[] = [];
  const inlineValueFlags = new Set<string>();
  let pathOpen = true;
  let optionsEnded = false;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === "--") {
      optionsEnded = true;
      continue;
    }
    const parsedFlag = optionsEnded ? undefined : parseFlagToken(token);
    if (parsedFlag !== undefined) {
      flags.push(parsedFlag.flag);
      if (parsedFlag.hasInlineValue) inlineValueFlags.add(parsedFlag.flag);
      if (takesValue(findOption(chain, parsedFlag.flag), parsedFlag.hasInlineValue) && index + 1 < tokens.length && !tokens[index + 1].startsWith("-")) index += 1;
      continue;
    }
    if (!pathOpen) continue;
    if (PATH_END.test(token)) {
      pathOpen = false;
      continue;
    }
    const current = chain[chain.length - 1];
    const child = findChild(current, token);
    if (child) {
      chain.push(child);
      pathTokens.push(token);
      continue;
    }
    // `rh <path> help [<command>]` is Commander's implicit help command. Validate any options collected before `help` instead of discarding them.
    if (implicitHelpCommand(current)?.name() === token) {
      const target = helpTarget(chain, tokens, index + 1);
      if (target === undefined || PATH_END.test(target) || findChild(current, target) !== undefined) break;
      return [`unknown command "rh ${[...pathTokens, token, target].join(" ")}"`];
    }
    if (current.commands.length > 0 && current.registeredArguments.length === 0) {
      return [`unknown command "rh ${[...pathTokens, token].join(" ")}"`];
    }
    // `rh arch` and `rh arch projection` start archctx for an unregistered token; the disposition table decides whether it starts.
    if (pathTokens[0] === "arch" && current.commands.length > 0) {
      const refusal = archctxRefusal([...pathTokens.slice(1), ...tokens.slice(index)]);
      if (refusal !== null) return [`${refusal} in "rh ${[...pathTokens, token].join(" ")}"`];
    }
    pathOpen = false;
  }
  if (allowsUnknownOptions(chain[chain.length - 1])) return [];
  const path = chain.slice(1).map(command => command.name()).join(" ");
  const target = `"rh${path === "" ? "" : ` ${path}`}"`;
  const declared = effectiveOptions(chain);
  const findings: string[] = [];
  for (const flag of new Set(flags)) {
    const option = declared.find(candidate => candidate.long === flag || candidate.short === flag);
    if (option === undefined && !isBuiltinFlag(chain, flag)) {
      findings.push(`unknown option "${flag}" for ${target}`);
    } else if (inlineValueFlags.has(flag) && !option?.required && !option?.optional) {
      findings.push(`option "${flag}" takes no value for ${target}`);
    }
  }
  return findings;
}

/** Strips an unquoted shell `# ...` comment from a fenced command line. */
function stripShellComment(line: string): string {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < line.length) i += 1;
      else if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]!))) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line;
}

/**
 * Strips leading shell `NAME=VALUE` assignments (supporting concatenated bare, `'...'`, `"..."` segments and `\` escapes,
 * while rejecting unclosed quotes and unquoted shell control operators) and returns the `rh ...` command if invoked.
 */
function extractRhInvocation(raw: string): string | undefined {
  let rest = raw.trimStart();
  while (true) {
    const nameMatch = /^[A-Za-z_][A-Za-z0-9_]*=/.exec(rest);
    if (!nameMatch) break;
    let i = nameMatch[0].length;
    while (i < rest.length && !/\s/.test(rest[i]!)) {
      const ch = rest[i]!;
      if (/[;|&<>()]/.test(ch)) return undefined;
      if (ch === "'") {
        const close = rest.indexOf("'", i + 1);
        if (close === -1) return undefined;
        i = close + 1;
        continue;
      }
      if (ch === '"') {
        i += 1;
        while (i < rest.length && rest[i] !== '"') {
          if (rest[i] === "\\") {
            if (i + 1 >= rest.length) return undefined;
            i += 2;
          } else {
            i += 1;
          }
        }
        if (i >= rest.length) return undefined;
        i += 1;
        continue;
      }
      if (ch === "\\") {
        if (i + 1 >= rest.length) return undefined;
        i += 2;
        continue;
      }
      i += 1;
    }
    if (i >= rest.length || !/\s/.test(rest[i]!)) return undefined;
    rest = rest.slice(i).trimStart();
  }
  return /^rh\s/.test(rest) ? rest : undefined;
}

/** `file:line: finding` lines for one document. */
export function checkDocument(root: Command, file: string, text: string): string[] {
  const findings: string[] = [];
  let fenced = false;
  let fenceLang = "";
  let inGeneratedBlock = false;
  text.split("\n").forEach((line, index) => {
    if (/<!--\s*BEGIN (?:ARCHCONTEXT|CAPABILITY CONTEXT)/.test(line)) {
      inGeneratedBlock = true;
      return;
    }
    if (/<!--\s*END (?:ARCHCONTEXT|CAPABILITY CONTEXT)/.test(line)) {
      inGeneratedBlock = false;
      return;
    }
    if (inGeneratedBlock) return;
    const fenceMatch = line.match(/^\s*(```+|~~~+)\s*([A-Za-z0-9_-]*)/);
    if (fenceMatch) {
      if (!fenced) {
        fenced = true;
        fenceLang = fenceMatch[2]!.toLowerCase();
      } else {
        fenced = false;
        fenceLang = "";
      }
      return;
    }
    if (fenced) {
      if (!SHELL_FENCES.has(fenceLang)) return;
      const cleaned = stripShellComment(line.trim().replace(/^\$\s+/, ""));
      if (cleaned.endsWith("\\")) return;
      const invocation = extractRhInvocation(cleaned);
      if (invocation === undefined) return;
      for (const finding of checkSpan(root, invocation)) findings.push(`${file}:${index + 1}: ${finding}`);
      return;
    }
    for (const match of line.matchAll(/`([^`\n]+)`/g)) {
      const invocation = extractRhInvocation(match[1]);
      if (invocation === undefined) continue;
      for (const finding of checkSpan(root, invocation)) findings.push(`${file}:${index + 1}: ${finding}`);
    }
  });
  return findings;
}

/** Findings for commands in `root` that omit an environment declaration (`local`, `cloud`, or `both`). */
export function checkCommandEnvironments(root: Command): string[] {
  return undeclaredCommandPaths(root).map(path => `undeclared command environment for "rh ${path}"`);
}

interface ReadSurface {
  readonly path: string;
  readonly environment: ManifestCommand["environment"];
  readonly arguments: readonly string[];
  readonly options: readonly (readonly [flags: string, required: boolean])[];
}

function checkReadSurface(entry: ManifestCommand | undefined, expected: ReadSurface): string[] {
  if (entry?.environment !== expected.environment || entry.passthrough
    || !isDeepStrictEqual(entry.arguments, expected.arguments)
    || !isDeepStrictEqual(entry.options.map(option => [option.flags, option.required]), expected.options)) {
    return [`invalid command surface for "rh ${expected.path}"`];
  }
  return [];
}

export interface BoundedCommandSample extends ReadSurface {
  readonly answers: readonly {
    readonly json: string | null;
    readonly text: string | null;
    readonly matches?: (value: Record<string, unknown>) => boolean;
  }[];
  readonly max_text_lines: number;
  readonly max_bytes: number;
}

/** Each answer must fit on its own. The manifest lists the union of the JSON fields. */
export function checkBoundedCommandOutput(root: Command, sample: BoundedCommandSample): string[] {
  const { path, answers, max_text_lines, max_bytes } = sample;
  const entry = collectCommandManifest(root).find(command => command.path.join(" ") === path);
  const findings = checkReadSurface(entry, sample);
  const fields = new Set<string>();
  const fits = (line: string | null): line is string => line !== null && line.length > 1 && line.endsWith("\n")
    && !line.includes("\r") && line.split("\n").length - 1 <= max_text_lines && Buffer.byteLength(line) <= max_bytes;
  for (const { json, text, matches } of answers) {
    if (!fits(json) || !fits(text)) return [...findings, `invalid output size for "rh ${path}"`];
    let value: unknown;
    try {
      value = JSON.parse(json);
    } catch {
      return [...findings, `invalid JSON output for "rh ${path}"`];
    }
    if (!isRecord(value) || (matches && !matches(value))) return [...findings, `invalid answer for "rh ${path}"`];
    for (const key of Object.keys(value)) fields.add(key);
  }
  if (answers.length === 0 || !isDeepStrictEqual(entry?.output, { fields: [...fields], max_text_lines, max_bytes })
    || ![max_text_lines, max_bytes].every(limit => Number.isSafeInteger(limit) && limit > 0)) {
    findings.push(`invalid output fields or size limits for "rh ${path}"`);
  }
  return findings;
}

export function checkBoardJudgmentCommands(root: Command): string[] {
  const limits = { arguments: [], max_text_lines: 1, max_bytes: 2048 } as const;
  const globals = [["--parent <number>", false], ["--json", false]] as const;
  const answer = (result: Parameters<typeof renderBoardJudgment>[0], truncated = false) => ({
    json: renderBoardJudgment(result, true),
    text: renderBoardJudgment(result, false),
    matches(value: Record<string, unknown>) {
      if (!truncated) return isDeepStrictEqual(value, result);
      const { detail } = value;
      return "detail" in result && typeof detail === "string" && detail.length > 0
        && detail.length < result.detail.length && result.detail.startsWith(detail) && !/[\ud800-\udbff]$/u.test(detail)
        && isDeepStrictEqual(value, { ...result, detail, detail_truncated: true });
    },
  });
  const refused = { pr: 42, eligible: false, reason: "plan_hold", detail: "Wait for review." } as const;
  return [
    ...checkBoundedCommandOutput(root, {
      ...limits, path: "board can-merge", environment: "both", options: [["--pr <number>", true], ...globals],
      answers: [
        answer({ pr: 42, eligible: true }),
        answer(refused),
        answer({ ...refused, detail: '界🚀"\\\r\n\u0001'.repeat(300) }, true),
      ],
    }),
    ...checkBoundedCommandOutput(root, {
      ...limits, path: "board next", environment: "local", options: globals,
      answers: [answer({ parent: 40, unit: [43, 41] }), answer({ parent: 40, unit: null, reason: "over_limit" })],
    }),
  ];
}

export function checkBoardCosignCommand(root: Command): string[] {
  const collected: BoardCosignAnswerV1 = {
    pr: Number.MAX_SAFE_INTEGER, status: "REJECTED", mode: "combined", seat: "gatekeeper-light", terminal: "t1bcdfgh",
    request_id: "0".repeat(36), subject_sha256: `sha256:${"0".repeat(64)}`, review: "review_publish_provider_unavailable", seat_close: "closed",
  };
  const missing: BoardCosignAnswerV1 = { pr: 42, status: "missing", mode: null, seat: null, terminal: null,
    request_id: null, subject_sha256: null, review: null, seat_close: null };
  const unknown: BoardCosignAnswerV1 = { ...collected, status: "launch_unknown", review: null, seat_close: null };
  return checkBoundedCommandOutput(root, {
    path: "board cosign", environment: "local", arguments: [], max_text_lines: 1, max_bytes: 1024,
    options: [["--pr <number>", true], ["--decision <url>", true], ["--collect <terminal>", false], ["--status", false],
      ["--parent <number>", false], ["--json", false]],
    answers: [collected, unknown, missing].map(result => ({
      json: renderBoardCosign(result, true), text: renderBoardCosign(result, false),
      matches: (value: Record<string, unknown>) => isDeepStrictEqual(value, result),
    })),
  });
}

/** Exercise the public decoders and formatters at the advertised page limits. */
export function checkBbsCommands(root: Command): string[] {
  const commands = collectCommandManifest(root);
  const base = Array.from({ length: MAX_RECORDS + 1 }, (_, i) => ({
    kind: "issue" as const, repository_id: "1", parent: 100, issue: i + 1, tag_hashes: null,
  }));
  const context = decodeBbsContext(bbsContext({ ...createBbsJournal("1", "manifest"), base, floor: base.length }));
  const match = decodeBbsMatch({
    repository_id: "1", freshness: "fresh", judgment_required: true,
    suggestions: Array.from({ length: MAX_SUGGESTIONS }, (_, i) => ({ parent: 100, issue: i + 1, matches: 1 })),
  });
  const checks = [
    { path: "board context", flag: "--since <opaque-cursor>", required: false, fields: Object.keys(context),
      lines: formatBbsContext(context).split("\n").length, maxLines: MAX_RECORDS + 1,
      items: { field: "records", max_count: context.records.length } },
    { path: "mail match", flag: "--tag <slug>", required: true, fields: Object.keys(match),
      lines: formatBbsMatch(match).split("\n").length, maxLines: MAX_SUGGESTIONS + 1,
      items: { field: "suggestions", max_count: match.suggestions.length, fields: Object.keys(match.suggestions[0]!) } },
  ];
  const findings: string[] = [];
  if (!context.more || context.records.length !== MAX_RECORDS) findings.push('invalid page limit for "rh board context"');
  for (const { path, flag, required, fields, lines, maxLines, items } of checks) {
    const entry = commands.find(command => command.path.join(" ") === path);
    findings.push(...checkReadSurface(entry, {
      path, environment: "local", arguments: [], options: [[flag, required], ["--json", false]],
    }));
    if (lines > maxLines || !isDeepStrictEqual(entry?.output, { fields, max_text_lines: lines, items })) {
      findings.push(`invalid output fields or size limits for "rh ${path}"`);
    }
  }
  const matchEntry = commands.find(command => command.path.join(" ") === "mail match");
  const tagHelp = matchEntry?.options.find(option => option.flags === "--tag <slug>")?.description;
  if (!tagHelp?.includes(`up to ${MAX_TAGS} tags`) || !tagHelp.includes(`1–${MAX_TAG_LENGTH} Unicode code points`)
    || !tagHelp.includes("NFKC")) {
    findings.push('invalid tag limit for "rh mail match"');
  }
  return findings;
}

function main(): void {
  const repoIndex = process.argv.indexOf("--repo");
  const repo = resolve(repoIndex === -1 ? "." : process.argv[repoIndex + 1] ?? ".");
  const tracked = execFileSync("git", ["-C", repo, "ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean);
  const root = buildProgram();
  const findings = [
    ...checkCommandEnvironments(root).map(finding => `src/cli/index.ts: ${finding}`),
    ...checkBbsCommands(root).map(finding => `src/cli/commands/board/bbs.ts: ${finding}`),
    ...checkBoardJudgmentCommands(root).map(finding => `src/cli/commands/board/judgment.ts: ${finding}`),
    ...checkBoardCosignCommand(root).map(finding => `src/cli/commands/board/cosign.ts: ${finding}`),
    ...tracked
      .filter(file => SCANNED.some(pattern => pattern.test(file)))
      .flatMap(file => checkDocument(root, file, readFileSync(resolve(repo, file), "utf8"))),
  ];
  for (const finding of findings) console.log(finding);
  process.exit(findings.length > 0 ? 1 : 0);
}

if (import.meta.main) main();
