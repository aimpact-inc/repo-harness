#!/usr/bin/env bun
/**
 * Rebuilds the released managed values from the release tags reachable from HEAD
 * (plus an untagged release-prep HEAD) and fails when
 * `assets/released-managed-values.v1.json` differs. (#2708, #3830)
 *
 * update and upgrade may change a managed value only when it equals a value
 * that a release rendered. This list is that proof. The tags (and the prepared
 * release at HEAD before tagging) are the only authority: the script reads each
 * renderer at its ref and the file is a projection of it. `--write` regenerates
 * the file.
 *
 * The renderers are read statically: each one must match a pinned source shape,
 * and an unknown shape fails closed until the extractor learns it. The list
 * starts at the oldest release that upgrades directly (#4505).
 *
 * Fingerprint: `sha256:` + hex SHA-256 of the UTF-8 text. A whole file is its
 * bytes. A marker block is its BEGIN line through its END line joined by "\n",
 * with no trailing newline (the unit that `upsertManagedBlock` compares).
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DIRECT_UPGRADE_FLOOR } from '../src/core/host-config/upgrade-floor';

export const RELEASED_MANAGED_VALUES_PATH = 'assets/released-managed-values.v1.json';
const SCHEMA = 'repo-harness.released-managed-values.v1';
const FIRST_RELEASE = `v${DIRECT_UPGRADE_FLOOR}`;
const MAX_BUFFER = 256 * 1024 * 1024;

/** A valid custom reporting instruction that no released template contains. */
export const CUSTOM_INSTRUCTION_SENTINEL = '{{custom-reporting-instruction}}';
const FOLLOW_INSTRUCTION = "Use the user's language for reports; keep technical terms in English.";
const PRESET_INSTRUCTIONS = {
  follow: FOLLOW_INSTRUCTION,
  'zh-CN': 'Use Chinese to report to user.',
  en: 'Use English to report to user.',
} as const;
const LANGUAGE_LINE = /^- Use the user's language for reports; keep technical terms in English\.$/m;

export interface ReleasedManagedValues {
  readonly schema: typeof SCHEMA;
  readonly releases: readonly string[];
  /** Exact values per package.json `scripts` key that the init of any release writes. */
  readonly packageScripts: Readonly<Record<string, readonly string[]>>;
  readonly rootContext: {
    readonly files: readonly string[];
    readonly preambleLines: readonly string[];
    readonly legacySections: Readonly<Record<string, readonly string[]>>;
  };
  /** Whole-file fingerprints of the `docs/reference-configs/<doc id>.md` stubs. */
  readonly referenceConfigs: Readonly<Record<string, readonly string[]>>;
  readonly projectGitignoreBlock: {
    readonly lines: readonly string[];
    readonly blocks: readonly string[];
    /**
     * One entry per released section header, sorted by header. A block whose content ends with
     * "\n\n" + header + "\n" + a non-empty, in-order subset of `rules` is managed when the block
     * without that section is in the `bases` of the same entry.
     */
    readonly retiredSections: ReadonlyArray<{ readonly header: string; readonly rules: readonly string[]; readonly bases: readonly string[] }>;
  };
  readonly userExcludesBlock: { readonly blocks: readonly string[]; readonly lines: readonly string[] };
  readonly globalRulesBlock: {
    /** Blocks rendered for every preset of the release. */
    readonly blocks: readonly string[];
    /** Blocks that record a custom instruction, rendered with `customInstructionSentinel` as that instruction. */
    readonly customInstructionSentinel: string;
    readonly customInstructionBlocks: readonly string[];
    /**
     * Unmarked sections of the released template, keyed by heading line. A `#` section runs to
     * the next heading; a `##` section runs to the next `#` or `##` heading; headings inside
     * fences do not count; trailing blank lines are dropped.
     */
    readonly legacySections: Readonly<Record<string, readonly string[]>>;
  };
  /**
   * Whole-file fingerprints of every released agent fleet render, keyed by `<host>/<file>`
   * (`claude/<agent>.md` and `codex/<agent>.toml`).
   */
  readonly fleet: Readonly<Record<string, readonly string[]>>;
}

export function fingerprint(text: string | Buffer): string {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`;
}

function blockFingerprint(rendered: string): string {
  return fingerprint(rendered.replace(/\n+$/, ''));
}

function git(repoRoot: string, args: readonly string[], input?: Buffer) {
  const result = spawnSync('git', ['-c', 'core.quotePath=false', ...args], { cwd: repoRoot, maxBuffer: MAX_BUFFER, input });
  if (result.error) throw new Error(`git ${args[0]} failed: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr.toString().trim() || `exit ${result.status}`}`);
  return result.stdout;
}

function semver(tag: string): readonly number[] {
  return tag.slice(1).split('.').map(Number);
}

function compareTags(a: string, b: string): number {
  const [x, y] = [semver(a), semver(b)];
  for (let i = 0; i < 3; i += 1) if (x[i] !== y[i]) return x[i]! - y[i]!;
  return 0;
}

/** Stable release tags `vX.Y.Z` reachable from HEAD, from the first release that renders a managed value. */
export function releaseTags(repoRoot: string): string[] {
  const tags = git(repoRoot, ['tag', '--merged', 'HEAD', '--list', 'v*']).toString().split('\n').filter((tag) => /^v\d+\.\d+\.\d+$/.test(tag));
  if (!tags.includes(FIRST_RELEASE)) throw new Error(`release tag ${FIRST_RELEASE} is missing; fetch the tags (git fetch --tags)`);
  return tags.filter((tag) => compareTags(tag, FIRST_RELEASE) >= 0).sort(compareTags);
}

interface ReleaseEntry {
  readonly prepared?: true;
  readonly ref: string;
  readonly tag: string;
}

function gitFileExists(repoRoot: string, ref: string, path: string): boolean {
  const exists = spawnSync('git', ['cat-file', '-e', `${ref}:${path}`], { cwd: repoRoot, maxBuffer: MAX_BUFFER });
  if (exists.error) throw new Error(`git cat-file failed: ${exists.error.message}`);
  return exists.status === 0;
}

function manifestVersionAt(repoRoot: string, ref: string, path: string): string | null {
  if (!gitFileExists(repoRoot, ref, path)) return null;
  const raw = git(repoRoot, ['cat-file', 'blob', `${ref}:${path}`]).toString('utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${ref}:${path} is invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isPlainObject(parsed) || typeof parsed.version !== 'string') return null;
  return /^\d+\.\d+\.\d+$/.test(parsed.version) ? parsed.version : null;
}

function headPreparedVersion(repoRoot: string): string | null {
  const version = manifestVersionAt(repoRoot, 'HEAD', 'package.json');
  return version === null ? null : `v${version}`;
}

function manifestsAtVersion(repoRoot: string, ref: string, version: string): boolean {
  return manifestVersionAt(repoRoot, ref, 'package.json') === version;
}

function changelogSection(repoRoot: string, ref: string, version: string): string | null {
  if (!gitFileExists(repoRoot, ref, 'docs/CHANGELOG.md')) return null;
  const heading = `## [${version}]`;
  const lines = git(repoRoot, ['cat-file', 'blob', `${ref}:docs/CHANGELOG.md`]).toString('utf8').replaceAll('\r', '').split('\n');
  const section: string[] = [];
  let found = false;
  for (const line of lines) {
    if (line.startsWith(heading)) {
      found = true;
      section.push(line);
      continue;
    }
    if (found && /^## \[/.test(line)) break;
    if (found) section.push(line);
  }
  while (section.length > 0 && section.at(-1) === '') section.pop();
  return section.length > 0 ? section.join('\n') : null;
}

function commitParents(repoRoot: string, sha: string): string[] {
  return git(repoRoot, ['rev-list', '--parents', '-n', '1', sha]).toString('utf8').trim().split(/\s+/).slice(1);
}

function isAncestor(repoRoot: string, ancestor: string, descendant: string): boolean {
  const res = spawnSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], { cwd: repoRoot, maxBuffer: MAX_BUFFER });
  if (res.error) throw new Error(`git merge-base failed: ${res.error.message}`);
  return res.status === 0;
}

function resolveMainRefsOutsideHead(repoRoot: string, headSha: string, curSha: string): string[] {
  const refs: string[] = [];
  for (const ref of ['refs/remotes/origin/main', 'refs/heads/main']) {
    const res = spawnSync('git', ['rev-parse', '-q', '--verify', `${ref}^{commit}`], { cwd: repoRoot, maxBuffer: MAX_BUFFER });
    if (res.error) throw new Error(`git rev-parse failed: ${res.error.message}`);
    if (res.status !== 0) continue;
    const shaStr = res.stdout.toString('utf8').trim();
    if (!shaStr || shaStr === headSha || shaStr === curSha || isAncestor(repoRoot, curSha, shaStr)) continue;
    refs.push(shaStr);
  }
  return refs;
}

function commitChangesVersionChecklist(repoRoot: string, sha: string, parent: string | null, version: string): boolean {
  const suffix = `-repo-harness-${version}.md`;
  const paths = parent === null
    ? git(repoRoot, ['ls-tree', '-r', '--name-only', sha, '--', 'deploy/release-checklists']).toString('utf8').split('\n').filter(Boolean)
    : git(repoRoot, ['diff', '--no-renames', '--name-only', '--diff-filter=AM', parent, sha, '--', 'deploy/release-checklists']).toString('utf8').split('\n').filter(Boolean);
  return paths.some((path) => path.startsWith('deploy/release-checklists/') && path.endsWith(suffix));
}

function sideAmendedPendingRelease(repoRoot: string, tip: string, base: string, version: string): boolean {
  const tipSection = changelogSection(repoRoot, tip, version);
  const baseSection = changelogSection(repoRoot, base, version);
  return (tipSection !== null && tipSection !== baseSection) || commitChangesVersionChecklist(repoRoot, tip, base, version);
}

/**
 * Walks `--first-parent` from `HEAD` to resolve the release prep/merge commit (including PR merge trees,
 * prep/amendment branch merges of `main`, and same-version notes/checklist amendments), while keeping
 * feature branches (rebased, merged, or CI-prospective merges off `main`) pinned to `main`'s prep/amendment commit.
 */
function findPreparedReleaseCommit(repoRoot: string, version: string): string {
  const headSha = git(repoRoot, ['rev-parse', '--verify', 'HEAD']).toString('utf8').trim();
  let cur: string | null = headSha;
  let fallback: string | null = null;
  while (cur !== null && manifestsAtVersion(repoRoot, cur, version)) {
    const parents = commitParents(repoRoot, cur);
    const firstParent: string | null = parents[0] ?? null;
    const section = changelogSection(repoRoot, cur, version);
    let integrateMerge = false;
    if (parents.length >= 2 && firstParent !== null) {
      const p1Has = manifestsAtVersion(repoRoot, firstParent, version);
      const otherWithVersion = parents.slice(1).find((parent) => manifestsAtVersion(repoRoot, parent, version)) ?? null;
      const mainRefs = resolveMainRefsOutsideHead(repoRoot, headSha, cur);
      if (p1Has && otherWithVersion === null) {
        const olderParents = parents.slice(1);
        integrateMerge = mainRefs.some((mainRef) => olderParents.every((parent) => isAncestor(repoRoot, parent, mainRef)) && !isAncestor(repoRoot, firstParent, mainRef));
      } else if (otherWithVersion !== null) {
        const mainParent = !p1Has
          ? (mainRefs.some((mainRef) => isAncestor(repoRoot, otherWithVersion, mainRef)) ? otherWithVersion : null)
          : mainRefs.some((mainRef) => isAncestor(repoRoot, otherWithVersion, mainRef) && !isAncestor(repoRoot, firstParent, mainRef))
            ? otherWithVersion
            : mainRefs.some((mainRef) => isAncestor(repoRoot, firstParent, mainRef) && !isAncestor(repoRoot, otherWithVersion, mainRef))
              ? firstParent
              : null;
        if (mainParent !== null) {
          if (sideAmendedPendingRelease(repoRoot, cur, mainParent, version)) {
            integrateMerge = true;
          } else {
            cur = mainParent;
            continue;
          }
        }
      }
    }
    const introducedHere = firstParent === null || !manifestsAtVersion(repoRoot, firstParent, version);
    const amendedNotesHere = section !== null && (firstParent === null || changelogSection(repoRoot, firstParent, version) !== section);
    const amendedChecklistHere = commitChangesVersionChecklist(repoRoot, cur, firstParent, version);
    if (integrateMerge || introducedHere || amendedNotesHere || amendedChecklistHere) {
      if (section !== null) return cur;
      if (fallback === null) fallback = cur;
    }
    if (integrateMerge) {
      cur = firstParent;
      continue;
    }
    if (introducedHere) break;
    cur = firstParent;
  }
  if (fallback !== null) return fallback;
  throw new Error(`no release prep commit reachable from HEAD sets package manifests to ${version}`);
}

function defaultReleaseEntries(repoRoot: string): ReleaseEntry[] {
  const tags = releaseTags(repoRoot);
  const entries: ReleaseEntry[] = tags.map((tag) => ({ ref: tag, tag }));
  const prepared = headPreparedVersion(repoRoot);
  if (prepared !== null && compareTags(prepared, tags.at(-1)!) > 0) {
    entries.push({ ref: findPreparedReleaseCommit(repoRoot, prepared.slice(1)), tag: prepared, prepared: true });
  }
  return entries;
}

class TagTree {
  private readonly files: ReadonlySet<string>;

  constructor(readonly repoRoot: string, readonly ref: string, readonly tag: string = ref) {
    this.files = new Set(git(repoRoot, ['ls-tree', '-r', '--name-only', ref]).toString().split('\n').filter(Boolean));
  }

  has(path: string): boolean {
    return this.files.has(path);
  }

  private readonly blobs = new Map<string, Buffer>();

  readBytes(path: string): Buffer {
    if (!this.blobs.has(path)) this.blobs.set(path, git(this.repoRoot, ['cat-file', 'blob', `${this.ref}:${path}`]));
    return this.blobs.get(path)!;
  }

  read(path: string): string {
    return this.readBytes(path).toString('utf8');
  }

  markdownNames(dir: string): string[] {
    return [...this.files].filter((path) => path.startsWith(`${dir}/`) && path.endsWith('.md') && !path.slice(dir.length + 1).includes('/'))
      .map((path) => path.slice(dir.length + 1)).sort();
  }

}

const sha = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');

/** The source of a top-level function, from its declaration line to the first line that is exactly `}`. */
function functionSource(source: string, name: string): string | null {
  const start = source.search(new RegExp(`^(?:export )?function ${name}\\(`, 'm'));
  if (start < 0) return null;
  const end = source.indexOf('\n}\n', start);
  return end < 0 ? null : source.slice(start, end + 2);
}

function stringConstant(source: string, name: string): string | null {
  const match = source.match(new RegExp(`^(?:export )?const ${name}(?:: string)? =\\s*(['"])(.*?)\\1;$`, 'm'));
  return match ? match[2]! : null;
}

function requireValue<T>(value: T | null | undefined, tag: string, what: string): T {
  if (value === null || value === undefined) throw new Error(`${tag}: ${what} not found; extend ${RELEASED_MANAGED_VALUES_PATH} extraction`);
  return value;
}

function requirePinned(tag: string, what: string, source: string, pins: ReadonlySet<string>): void {
  const digest = sha(source);
  if (!pins.has(digest)) throw new Error(`${tag}: unknown ${what} source (sha256 ${digest}); teach scripts/check-released-managed-values.ts this renderer`);
}

// ---------------------------------------------------------------------------
// Package scripts
// ---------------------------------------------------------------------------

const STANDARD_PLAN_PATH = 'src/effects/adoption/standard-plan.ts';
/** `addPackageOperation` sources that write exactly the `MANAGED_PACKAGE_SCRIPTS` values. */
const PACKAGE_SCRIPT_WRITER_PINS = new Set<string>([
  'f02d053f9ecd94f950a25741e34abc633509049c6e5f4a5a913d1d3f1478b9e8', // v0.38.0 to v0.44.1
  '4380239bcbc1db0805bdd35b7798e7186b4ed3ac8b7a302307ab31d0eddb797f', // #4505: no retired keys
]);
const MANAGED_PACKAGE_SCRIPTS_PATH = 'src/core/adoption/package-scripts.ts';
const MANAGED_PACKAGE_SCRIPTS_OBJECT = /^export const MANAGED_PACKAGE_SCRIPTS: Readonly<Record<string, string>> = \{\n([\s\S]*?)\n\};$/m;
const MANAGED_PACKAGE_SCRIPTS_ENTRY = /^ {2}"([^"]+)": "([^"]*)",?$/;

/** Every key that the tag's init writes, with its value. */
function packageScriptValues(tree: TagTree, into: Map<string, Set<string>>): void {
  if (!tree.has(STANDARD_PLAN_PATH)) return;
  const source = functionSource(tree.read(STANDARD_PLAN_PATH), 'addPackageOperation');
  if (!source && !tree.has(MANAGED_PACKAGE_SCRIPTS_PATH)) return;
  const writer = requireValue(source, tree.tag, `package script writer in ${STANDARD_PLAN_PATH}`);
  requirePinned(tree.tag, 'addPackageOperation', writer, PACKAGE_SCRIPT_WRITER_PINS);
  const managed = requireValue(tree.has(MANAGED_PACKAGE_SCRIPTS_PATH) ? tree.read(MANAGED_PACKAGE_SCRIPTS_PATH).match(MANAGED_PACKAGE_SCRIPTS_OBJECT)?.[1] : null,
    tree.tag, `MANAGED_PACKAGE_SCRIPTS in ${MANAGED_PACKAGE_SCRIPTS_PATH}`);
  for (const line of managed.split('\n')) {
    const entry = requireValue(line.match(MANAGED_PACKAGE_SCRIPTS_ENTRY), tree.tag, `MANAGED_PACKAGE_SCRIPTS entry shape: ${line.trim()}`);
    addTo(into, entry[1]!, entry[2]!);
  }
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

// ---------------------------------------------------------------------------
// TypeScript renderers, read statically with pinned source shapes
// ---------------------------------------------------------------------------

const REFERENCE_STUB_PINS = new Set<string>([
  '1c7e39c181ebc3d878e1296fa761989933154771d87d6fc5abff5a73b98a8803', // #2701: rh docs path
]);

function referenceStubRenderer(tree: TagTree): ((docId: string) => string) | null {
  if (!tree.has(STANDARD_PLAN_PATH)) return null;
  const source = functionSource(tree.read(STANDARD_PLAN_PATH), 'referenceStub');
  if (!source) return null;
  requirePinned(tree.tag, 'referenceStub', source, REFERENCE_STUB_PINS);
  const literal = requireValue(source.match(/return (`[\s\S]*`);\n\}/)?.[1], tree.tag, 'referenceStub template');
  // The pinned function body is `const docId = name.replace(/\.md$/, ""); return <template literal>;`.
  return new Function('docId', `return ${literal};`) as (docId: string) => string;
}

const MANAGED_BLOCK_PATH = 'src/core/adoption/managed-block.ts';
const GITIGNORE_PLAN_PATH = 'src/effects/adoption/gitignore-plan.ts';
const RENDER_MANAGED_BLOCK_PINS = new Set<string>(['8c07c726f7f9ae9f54043a2695208c593646330078cca596d2dfe82d22dc1a57']);
const MANAGED_BLOCK_MARKER_PINS = new Set<string>(['46f2c52a082bacb96b98a41581cff06f052246ec9b8c7b5b942693b482a471c3']);
const GITIGNORE_RETIRED_CONTENT_PIN = '0c251fe179d1848983f348d441f3518bb64b99c70746ec78f69180a1ae1f7f23'; // [base, retired, extra]
const GITIGNORE_CONTENT_PINS = new Set<string>([
  GITIGNORE_RETIRED_CONTENT_PIN,
  'ce90947791f26fafaa615f6623f95753b2302087ce602170403bee52e99a85ad', // #4567: [base, extra]
]);

function renderManagedBlockFor(tree: TagTree): ((marker: string, content: string) => string) | null {
  if (!tree.has(MANAGED_BLOCK_PATH)) return null;
  const source = tree.read(MANAGED_BLOCK_PATH);
  requirePinned(tree.tag, 'renderManagedBlock', requireValue(functionSource(source, 'renderManagedBlock'), tree.tag, 'renderManagedBlock'), RENDER_MANAGED_BLOCK_PINS);
  requirePinned(tree.tag, 'managedBlockMarker', requireValue(functionSource(source, 'managedBlockMarker'), tree.tag, 'managedBlockMarker'), MANAGED_BLOCK_MARKER_PINS);
  return (marker, content) => [`# BEGIN: ${marker}`, content.trimEnd(), `# END: ${marker}`].join('\n');
}

/** `GITIGNORE_MANAGED_BLOCK_CONTENT`: the runtime.gitignore asset. */
function gitignoreBaseContent(tree: TagTree, source: string): string {
  const asset = /^export const GITIGNORE_MANAGED_BLOCK_CONTENT = readFileSync\(\n {2}join\(import\.meta\.dir, "(?:\.\.\/)+assets\/templates\/runtime\.gitignore"\), "utf8",\n\)(?:\.replace\(\/\\r\\n\/g, "\\n"\))?\.trimEnd\(\);$/m;
  if (asset.test(source)) return tree.read('assets/templates/runtime.gitignore').replace(/\r\n/g, '\n').trimEnd();
  throw new Error(`${tree.tag}: unknown GITIGNORE_MANAGED_BLOCK_CONTENT shape`);
}

interface TsGitignore {
  readonly block: string;
  readonly retired: { readonly header: string; readonly rules: readonly string[] } | null;
  readonly userExcludesBlock: string | null;
}

function retiredRules(tree: TagTree): readonly string[] {
  const source = tree.read('src/effects/upgrade/legacy-inventory.ts');
  const list = requireValue(source.match(/^export const RETIRED_RUNTIME_IGNORE_RULES: readonly string\[\] = \[\n([\s\S]*?)\n\];$/m)?.[1], tree.tag, 'RETIRED_RUNTIME_IGNORE_RULES');
  const rules = JSON.parse(`[${list.replace(/'/g, '"').replace(/,\s*$/, '')}]`) as unknown;
  if (!Array.isArray(rules) || !rules.every((rule) => typeof rule === 'string')) throw new Error(`${tree.tag}: RETIRED_RUNTIME_IGNORE_RULES is not a string array`);
  return rules;
}

function tsGitignore(tree: TagTree): TsGitignore | null {
  if (!tree.has(GITIGNORE_PLAN_PATH)) return null;
  const render = requireValue(renderManagedBlockFor(tree), tree.tag, 'renderManagedBlock');
  const source = tree.read(GITIGNORE_PLAN_PATH);
  const markerSource = source.includes('import { GITIGNORE_MANAGED_BLOCK_MARKER,') ? tree.read(MANAGED_BLOCK_PATH) : source;
  const marker = requireValue(stringConstant(markerSource, 'GITIGNORE_MANAGED_BLOCK_MARKER'), tree.tag, 'GITIGNORE_MANAGED_BLOCK_MARKER');
  const contentSource = requireValue(functionSource(source, 'gitignoreManagedBlockContent'), tree.tag, 'gitignoreManagedBlockContent');
  requirePinned(tree.tag, 'gitignoreManagedBlockContent', contentSource, GITIGNORE_CONTENT_PINS);
  const retired = sha(contentSource) !== GITIGNORE_RETIRED_CONTENT_PIN ? null : { header: requireValue(stringConstant(source, 'RETIRED_RUNTIME_HEADER'), tree.tag, 'RETIRED_RUNTIME_HEADER'), rules: retiredRules(tree) };
  let userExcludesBlock: string | null = null;
  const excludesMarker = stringConstant(source, 'RUNTIME_STATE_IGNORE_MARKER');
  if (excludesMarker !== null) {
    const asset = /^export const RUNTIME_STATE_IGNORE_CONTENT = readFileSync\(\n {2}join\(import\.meta\.dir, "(?:\.\.\/)+assets\/templates\/runtime-state\.gitignore"\), "utf8",\n\)(?:\.replace\(\/\\r\\n\/g, "\\n"\))?\.trimEnd\(\);$/m;
    if (!asset.test(source) || !/^ {4}content: RUNTIME_STATE_IGNORE_CONTENT,$/m.test(source)) throw new Error(`${tree.tag}: unknown runtime-state ignore block shape`);
    userExcludesBlock = render(excludesMarker, tree.read('assets/templates/runtime-state.gitignore').replace(/\r\n/g, '\n').trimEnd());
  }
  return { block: render(marker, gitignoreBaseContent(tree, source)), retired, userExcludesBlock };
}

// ---------------------------------------------------------------------------
// Global rules block
// ---------------------------------------------------------------------------

type RulesRecipe = 'encoded' | 'languages' | 'languages-docs';
const GLOBAL_RULES_PATH = 'src/cli/installer/global-context.ts';
const GLOBAL_RULES_TEMPLATE = 'assets/reference-configs/global-working-rules.md';
const CANONICAL_RULES_TEMPLATE = 'docs/reference-configs/global-working-rules.md';
/** sha256 of the joined renderer functions -> recipe. */
const GLOBAL_RULES_PINS = new Map<string, RulesRecipe>([
  ['786ef373e9441dea24e8201e98fa5cc4b1bbc9eacdd743df07773fda1b2696d8', 'encoded'], // v0.38.0 to v0.39.0
  ['d0fcce01ab2faf1f1b040c5609a894bb3d12a09b864b8a24d006fcd7c496889e', 'encoded'], // CRLF-normalized template read
  ['b910cc2a0d51848eb5c2199265c1bf1980f859d1f6ccdb0028513cb3e34f1f8b', 'languages'], // languages from src/core/host-config/reporting-languages.ts onward
  ['a00ef0b2e789a9798530d937e07dda6fcf865011cf7e5975f2be4b5725bc50e9', 'languages-docs'], // canonical reference docs under docs/
]);
const RULES_FUNCTIONS = ['languageInstruction', 'readGlobalRulesTemplate', 'renderCompletionSummaryLabel', 'encodeReportingLanguage', 'renderGlobalRules', 'renderGlobalRulesBlock'];
const REPORTING_LANGUAGES_SOURCE = 'src/core/host-config/reporting-languages.ts';
const RULES_MARKER_SOURCE = 'src/core/host-config/marked-block.ts';
const RULES_MARKER_PINS = new Set([
  '018ca4fb8dc36e7b7cae74e848807fe2673ec2054f655ea784b36dea35bada07',
]);

function globalRulesMarkers(tree: TagTree, source: string): readonly [string, string] {
  if (source.includes('export const { begin: GLOBAL_RULES_BEGIN, end: GLOBAL_RULES_END } = markedBlockMarkers(GLOBAL_RULES_SELECTOR);')) {
    const selector = requireValue(stringConstant(source, 'GLOBAL_RULES_SELECTOR'), tree.tag, 'GLOBAL_RULES_SELECTOR');
    if (selector !== 'global-working-rules') throw new Error(`${tree.tag}: unknown global rules selector ${selector}`);
    const markers = requireValue(functionSource(tree.read(RULES_MARKER_SOURCE), 'markedBlockMarkers'), tree.tag, 'markedBlockMarkers');
    requirePinned(tree.tag, 'markedBlockMarkers', markers, RULES_MARKER_PINS);
    return [`<!-- BEGIN: repo-harness ${selector} -->`, `<!-- END: repo-harness ${selector} -->`];
  }
  return [requireValue(stringConstant(source, 'GLOBAL_RULES_BEGIN'), tree.tag, 'GLOBAL_RULES_BEGIN'),
    requireValue(stringConstant(source, 'GLOBAL_RULES_END'), tree.tag, 'GLOBAL_RULES_END')];
}

function readTemplate(raw: string): string {
  const normalized = raw.replace(/\r\n/g, '\n');
  return normalized.match(/```md\n([\s\S]*?)\n```/)?.[1] ?? normalized;
}

/** The presets of a release and their instructions; since the `languages` recipe the release's own table lists them. */
function presetInstructions(tree: TagTree, recipe: RulesRecipe): Readonly<Record<string, string>> {
  if (recipe === 'encoded') return PRESET_INSTRUCTIONS;
  const rows = [...tree.read(REPORTING_LANGUAGES_SOURCE).matchAll(/^ {2}\{ id: '([\w-]+)', name: '[^']+', english: '([\w ]+)' \},$/gm)];
  if (rows.length === 0) throw new Error(`${tree.tag}: ${REPORTING_LANGUAGES_SOURCE} has no language rows`);
  return { follow: FOLLOW_INSTRUCTION, ...Object.fromEntries(rows.map(([, id, english]) => [id!, `Use ${english} to report to user.`])) };
}

interface RulesRenders {
  readonly templatePath: string;
  readonly blocks: readonly string[];
  readonly customInstructionBlock: string;
}

function globalRulesRenders(tree: TagTree): RulesRenders | null {
  if (!tree.has(GLOBAL_RULES_PATH)) return null;
  const source = tree.read(GLOBAL_RULES_PATH);
  const joined = RULES_FUNCTIONS.map((name) => functionSource(source, name)).filter((text): text is string => text !== null).join('\n');
  const recipe = GLOBAL_RULES_PINS.get(sha(joined));
  if (!recipe) throw new Error(`${tree.tag}: unknown global rules renderer (sha256 ${sha(joined)}); teach scripts/check-released-managed-values.ts this renderer`);
  const [begin, end] = globalRulesMarkers(tree, source);
  const selfNote = requireValue(source.match(/^const GLOBAL_RULES_SELF_NOTE =\s*(['"])(.*?)\1;$/m)?.[2], tree.tag, 'GLOBAL_RULES_SELF_NOTE');
  const [labelEn, labelZh, prefix, suffix] = ['COMPLETION_SUMMARY_LABEL_EN', 'COMPLETION_SUMMARY_LABEL_ZH', 'REPORTING_LANGUAGE_PREFIX', 'REPORTING_LANGUAGE_SUFFIX']
    .map((name) => requireValue(stringConstant(source, name), tree.tag, name)) as [string, string, string, string];
  const templatePath = recipe === 'languages-docs' ? CANONICAL_RULES_TEMPLATE : GLOBAL_RULES_TEMPLATE;
  const template = readTemplate(tree.read(templatePath));
  const render = (preset: string, instruction: string): string => {
    const labelled = preset === 'zh-CN' || preset === 'zh-TW' ? template.replaceAll(labelEn, labelZh) : template;
    const rendered = labelled.replace(LANGUAGE_LINE, () => `- ${instruction}`).trim();
    const header = `${prefix}${JSON.stringify({ preset, instruction }).replaceAll('>', '\\u003e')}${suffix}`;
    return [begin, selfNote, header, rendered, end].join('\n');
  };
  return {
    templatePath,
    blocks: Object.entries(presetInstructions(tree, recipe)).map(([preset, instruction]) => render(preset, instruction)),
    customInstructionBlock: render('custom', CUSTOM_INSTRUCTION_SENTINEL),
  };
}

/** Splits released template text into the spans that the legacy-section scan replaces. */
export function legacySections(template: string): Array<readonly [string, string]> {
  const lines = template.split('\n').map((line) => line.replace(/\r$/, ''));
  const sections: Array<[string, string[]]> = [];
  let current: [string, string[]] | null = null;
  let level = 0;
  let fence: { readonly char: string; readonly length: number } | null = null;
  for (const line of lines) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    let fenceLine = false;
    if (fence === null && marker) {
      fence = { char: marker[1]![0]!, length: marker[1]!.length };
      fenceLine = true;
    } else if (fence !== null && marker && marker[1]![0] === fence.char && marker[1]!.length >= fence.length && marker[2]!.trim() === '') {
      fence = null;
      fenceLine = true;
    }
    const heading = fence === null && !fenceLine ? line.match(/^(#{1,6}) (.+?)\s*$/) : null;
    if (heading) {
      const headingLevel = heading[1]!.length;
      if (headingLevel <= 2) {
        current = [`${heading[1]} ${heading[2]}`, []];
        level = headingLevel;
        sections.push(current);
      } else if (level === 1) {
        current = null;
      }
    }
    current?.[1].push(line);
  }
  return sections.map(([key, body]) => [key, body.join('\n').replace(/\n+$/, '')] as const);
}

// ---------------------------------------------------------------------------
// Agent fleet renders (claude/*.md and codex/*.toml), read statically with pinned generateToml shapes
// ---------------------------------------------------------------------------

const FLEET_INSTALLER_PATH = 'scripts/install-agent-fleet.sh';
const FLEET_PROFILES_PATH = 'src/effects/terminal/task-role-profiles.ts';
const FLEET_RECOMMENDED_MODELS_PATH = 'src/core/board/recommended-models.ts';
const FLEET_MODEL_CATALOG_PATH = 'src/core/board/model-catalog.ts';
const FLEET_SEATS_SETTINGS_PATH = 'src/core/board/seats-settings.ts';

/** sha256 of `function generateToml(...) { ... }`: WRITABLE_AGENTS, replaces the description, body only. */
const FLEET_TOML_PINS = new Set<string>(['59e3d95ff3c6783b295efcc1ed2e86fef82900fce38c769e4677b3f14aa40067']);

interface FleetModelTarget {
  readonly model: string;
  readonly effort: string;
  readonly targetDescription: string;
}

function parseQuotedStringList(raw: string, tag: string, what: string): string[] {
  const items = [...raw.matchAll(/(['"])([^'"]+)\1/g)].map((match) => match[2]!);
  if (items.length === 0) throw new Error(`${tag}: empty ${what}; extend ${RELEASED_MANAGED_VALUES_PATH} extraction`);
  return items;
}

function parseStringConstantArray(source: string, name: string, tag: string): string[] {
  const match = source.match(new RegExp(`^(?:export )?const ${name}(?::[^=]+)? =\\s*\\[([\\s\\S]*?)\\];`, 'm'));
  return parseQuotedStringList(requireValue(match?.[1], tag, name), tag, name);
}

function parseOptionalStringSet(source: string, name: string, tag: string): Set<string> {
  const match = source.match(new RegExp(`^(?:export )?const ${name}(?::[^=]+)? =\\s*new Set\\(\\[([\\s\\S]*?)\\]\\);`, 'm'));
  if (!match) return new Set();
  return new Set(parseQuotedStringList(match[1]!, tag, name));
}

function parseStringRecordEntries(body: string, tag: string, what: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of body.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('//')) continue;
    const match = line.match(/^(?:(['"])([^'"]+)\1|([A-Za-z_][A-Za-z0-9_-]*)):\s*(['"])([^'"]+)\4,?$/);
    const key = match?.[2] ?? match?.[3];
    const value = match?.[5];
    if (!key || !value) throw new Error(`${tag}: unknown ${what} entry: ${line}`);
    result[key] = value;
  }
  return result;
}

function parseCatalogOverrides(tree: TagTree): Record<string, FleetModelTarget> {
  const catalog = tree.read(FLEET_MODEL_CATALOG_PATH);
  const labelsMatch = catalog.match(/^const OPENAI_CODEX_TARGET_LABELS[\s\S]*?=\s*Object\.freeze\(\{\n([\s\S]*?)\n\}\);/m);
  const labels = parseStringRecordEntries(requireValue(labelsMatch?.[1], tree.tag, 'OPENAI_CODEX_TARGET_LABELS'), tree.tag, 'OPENAI_CODEX_TARGET_LABELS');
  const nativeModels: Record<string, string> = {};
  for (const id of Object.keys(labels)) {
    const entryMatch = catalog.match(new RegExp(`^ {2}(?:['"]${id}['"]|${id}):\\s*defineModel\\(\\{[\\s\\S]*?native:\\s*route\\('codex',\\s*([^,]+),`, 'm'));
    const rawModel = requireValue(entryMatch?.[1], tree.tag, `MODEL_CATALOG.${id}.native`).trim();
    const literal = rawModel.match(/^(['"])([^'"]+)\1$/);
    if (literal) {
      nativeModels[id] = literal[2]!;
    } else {
      const imported = [...catalog.matchAll(/^import \{([^}]*)\} from '\.\/([\w-]+)';$/gm)].find(([, names]) => names!.split(',').some(name => name.trim() === rawModel));
      const path = `${dirname(FLEET_MODEL_CATALOG_PATH)}/${requireValue(imported?.[2], tree.tag, `import of ${rawModel} in ${FLEET_MODEL_CATALOG_PATH}`)}.ts`;
      nativeModels[id] = requireValue(stringConstant(tree.read(path), rawModel), tree.tag, `${rawModel} in ${path}`);
    }
  }
  const overridesMatch = catalog.match(/^export const CATALOG_AGENT_TARGET_OVERRIDES[\s\S]*?=\s*Object\.freeze\(\{\n([\s\S]*?)\n\}\);/m);
  const body = requireValue(overridesMatch?.[1], tree.tag, 'CATALOG_AGENT_TARGET_OVERRIDES');
  const result: Record<string, FleetModelTarget> = {};
  for (const rawLine of body.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('//')) continue;
    const match = line.match(/^(?:(['"])([^'"]+)\1|([A-Za-z_][A-Za-z0-9_-]*)):\s*codexTargetOverride\((['"])([^'"]+)\4,\s*(['"])([^'"]+)\6\),?$/);
    const agent = match?.[2] ?? match?.[3];
    const id = match?.[5];
    const effort = match?.[7];
    if (!agent || !id || !effort) throw new Error(`${tree.tag}: unknown CATALOG_AGENT_TARGET_OVERRIDES entry: ${line}`);
    const model = requireValue(nativeModels[id], tree.tag, `native codex model for ${id}`);
    const label = requireValue(labels[id], tree.tag, `codex target label for ${id}`);
    result[agent] = { model, effort, targetDescription: `${label} at ${effort} reasoning` };
  }
  return result;
}

function parseFleetFrontmatter(raw: string): {
  readonly name: string;
  readonly description: string;
  readonly model: string;
  readonly effort: string;
  readonly body: string;
} | null {
  const lines = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  if (lines[0] !== '---') return null;
  const closeIndex = lines.indexOf('---', 1);
  if (closeIndex === -1) return null;
  const fields: Record<string, string> = {};
  for (const line of lines.slice(1, closeIndex)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/);
    if (match) fields[match[1]!] = match[2]!;
  }
  const bodyLines = lines.slice(closeIndex + 1);
  while (bodyLines.length > 0 && bodyLines[0]!.trim() === '') bodyLines.shift();
  while (bodyLines.length > 0 && bodyLines.at(-1)!.trim() === '') bodyLines.pop();
  const scalar = (value: string | undefined) => {
    const match = value?.trim().match(/^(?:"([A-Za-z0-9_-]+)"|'([A-Za-z0-9_-]+)'|([A-Za-z0-9_-]+))(?:\s+#.*)?$/);
    return match?.[1] || match?.[2] || match?.[3];
  };
  const name = scalar(fields.name);
  if (!name || !fields.description || !fields.model || !fields.effort) return null;
  return { name, description: fields.description, model: fields.model, effort: fields.effort, body: bodyLines.join('\n') };
}

function tomlBasicString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function fleetRenders(tree: TagTree): Array<readonly [string, string | Buffer]> {
  if (!tree.has(FLEET_INSTALLER_PATH)) return [];
  const installer = tree.read(FLEET_INSTALLER_PATH);
  const genSource = requireValue(functionSource(installer, 'generateToml'), tree.tag, 'generateToml in scripts/install-agent-fleet.sh');
  requirePinned(tree.tag, 'generateToml', genSource, FLEET_TOML_PINS);
  const profileSource = tree.read(FLEET_PROFILES_PATH);
  const managedAgents = parseStringConstantArray(profileSource, 'MANAGED_AGENTS', tree.tag);
  const writableAgents = parseOptionalStringSet(profileSource, 'WRITABLE_AGENTS', tree.tag);
  const claudeOnlyAgents = parseOptionalStringSet(profileSource, 'CLAUDE_ONLY_AGENTS', tree.tag);
  const labelsMatch = tree.read(FLEET_SEATS_SETTINGS_PATH).match(/^export const MODEL_FAMILY_LABELS[\s\S]*?=\s*Object\.freeze\(\{\n([\s\S]*?)\n\}\);/m);
  const familyLabels = parseStringRecordEntries(requireValue(labelsMatch?.[1], tree.tag, 'MODEL_FAMILY_LABELS'), tree.tag, 'MODEL_FAMILY_LABELS');
  if (!tree.read(FLEET_RECOMMENDED_MODELS_PATH).includes('...CATALOG_AGENT_TARGET_OVERRIDES')) {
    throw new Error(`${tree.tag}: ${FLEET_RECOMMENDED_MODELS_PATH} does not take the catalog overrides; extend ${RELEASED_MANAGED_VALUES_PATH} extraction`);
  }
  const agentTargets = parseCatalogOverrides(tree);
  const rendered: Array<readonly [string, string | Buffer]> = [];
  for (const agent of managedAgents) {
    const sourcePath = `agents/fleet/${agent}.md`;
    if (!tree.has(sourcePath)) throw new Error(`${tree.tag}: missing fleet source ${sourcePath}`);
    const rawBytes = tree.readBytes(sourcePath);
    rendered.push([`claude/${agent}.md`, rawBytes]);
    if (claudeOnlyAgents.has(agent)) continue;
    const parsed = requireValue(parseFleetFrontmatter(rawBytes.toString('utf8')), tree.tag, `frontmatter in ${sourcePath}`);
    const target = requireValue(agentTargets[agent], tree.tag, `model target for ${agent}`);
    const label = requireValue(familyLabels[parsed.model], tree.tag, `family label for ${parsed.model} in ${sourcePath}`);
    const lines = [
      `name = ${tomlBasicString(parsed.name)}`,
      `description = ${tomlBasicString(parsed.description.replace(`${label} at ${parsed.effort} effort`, target.targetDescription))}`,
      `model = ${tomlBasicString(target.model)}`,
      `model_reasoning_effort = ${tomlBasicString(target.effort)}`,
      writableAgents.has(agent) ? 'sandbox_mode = "workspace-write"' : 'sandbox_mode = "read-only"',
      `developer_instructions = '''${parsed.body}'''`,
    ];
    rendered.push([`codex/${agent}.toml`, `${lines.join('\n')}\n`]);
  }
  return rendered;
}

// ---------------------------------------------------------------------------
// Build, compare, write
// ---------------------------------------------------------------------------

const sorted = (values: Iterable<string>) => [...new Set(values)].sort();

function addTo(map: Map<string, Set<string>>, key: string, value: string): void {
  if (!map.has(key)) map.set(key, new Set());
  map.get(key)!.add(value);
}

function record(map: Map<string, Set<string>>): Record<string, string[]> {
  return Object.fromEntries([...map.keys()].sort().map((key) => [key, sorted(map.get(key)!)]));
}

/**
 * `refs` defaults to the release tags reachable from HEAD, plus the prepared release commit reachable
 * from HEAD (labeled with its `package.json` version) when preparing an untagged release; explicit `refs`
 * read those exact refs.
 */
export function buildReleasedManagedValues(repoRoot: string, refs?: readonly string[]): ReleasedManagedValues {
  const entries: ReleaseEntry[] = refs !== undefined ? refs.map((ref) => ({ ref, tag: ref })) : defaultReleaseEntries(repoRoot);
  const releases = entries.map((entry) => entry.tag);
  const packageScripts = new Map<string, Set<string>>();
  const rootFiles = new Set<string>();
  const preambleLines = new Set<string>();
  const rootSections = new Map<string, Set<string>>();
  const referenceConfigs = new Map<string, Set<string>>();
  const gitignoreBlocks = new Set<string>();
  const gitignoreLines = new Set<string>();
  const excludesLines = new Set<string>();
  // One section per header and rule list: a release that adds a retired rule keeps the earlier
  // releases' sections, and each base block pairs only with the rules of its own release.
  const retiredSections = new Map<string, { readonly header: string; readonly rules: readonly string[]; readonly bases: Set<string> }>();
  const userExcludesBlocks = new Set<string>();
  const rulesBlocks = new Set<string>();
  const customRulesBlocks = new Set<string>();
  const legacy = new Map<string, Set<string>>();
  const fleet = new Map<string, Set<string>>();
  for (const entry of entries) {
    const tree = new TagTree(repoRoot, entry.ref, entry.tag);
    packageScriptValues(tree, packageScripts);
    const rootTemplate = 'assets/templates/root-context.md';
    // Only shipped root templates can authorize deletion. An untagged prep can still change.
    if (!entry.prepared && tree.has(rootTemplate)) {
      const text = tree.read(rootTemplate);
      rootFiles.add(fingerprint(text));
      const [title, blank, intro, separator, first] = text.split(/\r?\n/);
      if (title !== '# Repo Agent Context' || blank !== '' || !intro || separator !== '' || !first?.startsWith('## ')) {
        throw new Error(`${tree.tag}: unknown root context preamble`);
      }
      for (const line of [title, intro]) preambleLines.add(fingerprint(line));
      for (const [heading, body] of legacySections(text)) {
        if (heading.startsWith('## ')) addTo(rootSections, heading, fingerprint(body));
      }
    }

    const stub = referenceStubRenderer(tree);
    if (stub) {
      for (const name of tree.markdownNames('assets/reference-configs')) {
        const docId = name.replace(/\.md$/, '');
        addTo(referenceConfigs, docId, fingerprint(stub(docId)));
      }
    }

    const ignore = tsGitignore(tree);
    if (ignore) {
      const block = blockFingerprint(ignore.block);
      gitignoreBlocks.add(block);
      for (const line of ignore.block.split('\n').slice(1, -1)) if (line) gitignoreLines.add(line);
      if (ignore.retired) {
        const key = JSON.stringify([ignore.retired.header, ignore.retired.rules]);
        const section = retiredSections.get(key) ?? { ...ignore.retired, bases: new Set<string>() };
        section.bases.add(block);
        retiredSections.set(key, section);
      }
      if (ignore.userExcludesBlock) {
        userExcludesBlocks.add(blockFingerprint(ignore.userExcludesBlock));
        for (const line of ignore.userExcludesBlock.split('\n').slice(1, -1)) if (line) excludesLines.add(line);
      }
    }

    const rules = globalRulesRenders(tree);
    for (const block of rules?.blocks ?? []) rulesBlocks.add(blockFingerprint(block));
    if (rules) customRulesBlocks.add(blockFingerprint(rules.customInstructionBlock));
    const rulesTemplate = rules?.templatePath ?? GLOBAL_RULES_TEMPLATE;
    if (tree.has(rulesTemplate)) {
      for (const [heading, text] of legacySections(readTemplate(tree.read(rulesTemplate)))) addTo(legacy, heading, fingerprint(text));
    }
    for (const [key, content] of fleetRenders(tree)) addTo(fleet, key, fingerprint(content));
  }
  return {
    schema: SCHEMA,
    releases,
    packageScripts: record(packageScripts),
    rootContext: { files: sorted(rootFiles), preambleLines: sorted(preambleLines), legacySections: record(rootSections) },
    referenceConfigs: record(referenceConfigs),
    projectGitignoreBlock: {
      blocks: sorted(gitignoreBlocks),
      lines: sorted(gitignoreLines),
      retiredSections: [...retiredSections.keys()].sort().map((key) => {
        const section = retiredSections.get(key)!;
        return { header: section.header, rules: section.rules, bases: sorted(section.bases) };
      }),
    },
    userExcludesBlock: { blocks: sorted(userExcludesBlocks), lines: sorted(excludesLines) },
    globalRulesBlock: {
      blocks: sorted(rulesBlocks),
      customInstructionSentinel: CUSTOM_INSTRUCTION_SENTINEL,
      customInstructionBlocks: sorted(customRulesBlocks),
      legacySections: record(legacy),
    },
    fleet: record(fleet),
  };
}

export function renderReleasedManagedValues(values: ReleasedManagedValues): string {
  return `${JSON.stringify(values, null, 2)}\n`;
}

/** JSON paths whose values differ, with added and removed entries named. */
export function diffReleasedManagedValues(expected: unknown, actual: unknown, path = '$'): string[] {
  if (Array.isArray(expected) && Array.isArray(actual)) {
    const [want, have] = [new Set(expected.map((item) => JSON.stringify(item))), new Set(actual.map((item) => JSON.stringify(item)))];
    return [
      ...[...want].filter((item) => !have.has(item)).map((item) => `${path}: missing ${item}`),
      ...[...have].filter((item) => !want.has(item)).map((item) => `${path}: unexpected ${item}`),
    ];
  }
  if (expected && actual && typeof expected === 'object' && typeof actual === 'object' && !Array.isArray(expected) && !Array.isArray(actual)) {
    const keys = sorted([...Object.keys(expected), ...Object.keys(actual)]);
    return keys.flatMap((key) => diffReleasedManagedValues((expected as Record<string, unknown>)[key], (actual as Record<string, unknown>)[key], `${path}.${key}`));
  }
  return JSON.stringify(expected) === JSON.stringify(actual) ? [] : [`${path}: expected ${JSON.stringify(expected)}, found ${JSON.stringify(actual)}`];
}

function main(argv: readonly string[]): number {
  const write = argv.includes('--write');
  const unknown = argv.filter((arg) => arg !== '--write');
  if (unknown.length > 0) {
    console.error(`usage: bun scripts/check-released-managed-values.ts [--write]; unknown argument ${unknown[0]}`);
    return 2;
  }
  const repoRoot = resolve(import.meta.dir, '..');
  const built = buildReleasedManagedValues(repoRoot);
  const rendered = renderReleasedManagedValues(built);
  const file = join(repoRoot, RELEASED_MANAGED_VALUES_PATH);
  if (write) {
    writeFileSync(file, rendered);
    console.log(`wrote ${RELEASED_MANAGED_VALUES_PATH} from ${built.releases.length} release tags`);
    return 0;
  }
  const committed = readFileSync(file, 'utf8');
  if (committed !== rendered) {
    const drift = diffReleasedManagedValues(built, JSON.parse(committed) as unknown);
    console.error(`${RELEASED_MANAGED_VALUES_PATH} differs from the release tags; run bun scripts/check-released-managed-values.ts --write`);
    for (const line of drift.length > 0 ? drift : ['the values match; the file layout differs']) console.error(`  ${line}`);
    return 1;
  }
  console.log(`${RELEASED_MANAGED_VALUES_PATH} matches ${built.releases.length} release tags`);
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
