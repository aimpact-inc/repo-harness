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
 * Bash renderers run from a scratch copy of the tag (`scripts/lib` and the
 * assets they read), so their output is the released output. TypeScript
 * renderers are read statically: each one must match a pinned source shape,
 * and an unknown shape fails closed until the extractor learns it.
 *
 * Fingerprint: `sha256:` + hex SHA-256 of the UTF-8 text. A whole file is its
 * bytes. A marker block is its BEGIN line through its END line joined by "\n",
 * with no trailing newline (the unit that `upsertManagedBlock` compares).
 */
import { spawn, spawnSync } from 'node:child_process';
import { availableParallelism, tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { canonicalJson, type HookRendering } from '../src/core/host-config/json-fragment';

export const RELEASED_MANAGED_VALUES_PATH = 'assets/released-managed-values.v1.json';
const SCHEMA = 'repo-harness.released-managed-values.v1';
const FIRST_RELEASE = 'v0.1.2';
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
  /** Exact values per package.json `scripts` key that the init of any release writes or deletes. */
  readonly packageScripts: Readonly<Record<string, readonly string[]>>;
  /** Whole-file fingerprints of `docs/reference-configs/<doc id>.md`: stubs and the pre-stub full copies. */
  readonly referenceConfigs: Readonly<Record<string, readonly string[]>>;
  readonly projectGitignoreBlock: {
    readonly blocks: readonly string[];
    /**
     * One entry per released section header, sorted by header. A block whose content ends with
     * "\n\n" + header + "\n" + a non-empty, in-order subset of `rules` is managed when the block
     * without that section is in the `bases` of the same entry.
     */
    readonly retiredSections: ReadonlyArray<{ readonly header: string; readonly rules: readonly string[]; readonly bases: readonly string[] }>;
  };
  readonly userExcludesBlock: { readonly blocks: readonly string[] };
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
   * Each hook command that a release wrote in a host hook file: its event, its hook entry without
   * `hooks`, and the command object. `shimPlaceholder` stands for the hook shim path that the
   * installer interpolated from HOME or REPO_HARNESS_HOME. Sorted by canonical JSON.
   */
  readonly hookRenderings: { readonly shimPlaceholder: string; readonly entries: readonly HookRendering[] };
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
    entries.push({ ref: findPreparedReleaseCommit(repoRoot, prepared.slice(1)), tag: prepared });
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

  first(paths: readonly string[]): string | null {
    return paths.find((path) => this.has(path)) ?? null;
  }

  markdownNames(dir: string): string[] {
    return [...this.files].filter((path) => path.startsWith(`${dir}/`) && path.endsWith('.md') && !path.slice(dir.length + 1).includes('/'))
      .map((path) => path.slice(dir.length + 1)).sort();
  }

  /** Writes the listed paths of the tag below `dir`, with their repository layout. */
  materialize(dir: string, paths: readonly string[]): void {
    const present = paths.filter((path) => this.has(path) || [...this.files].some((file) => file.startsWith(`${path}/`)));
    if (present.length === 0) return;
    const archive = git(this.repoRoot, ['archive', '--format=tar', this.ref, '--', ...present]);
    const tar = spawnSync('tar', ['-x', '-C', dir], { input: archive, maxBuffer: MAX_BUFFER });
    if (tar.status !== 0) throw new Error(`tar failed for ${this.tag}: ${tar.stderr.toString().trim()}`);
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

const BASH_INIT_LIB = 'scripts/lib/project-init-lib.sh';

/** The init code that writes package.json `scripts`: a bash function, or a TS function. */
const PACKAGE_SCRIPT_RENDERERS = [
  { path: BASH_INIT_LIB, region: (source: string) => bashFunctionSource(source, 'pi_ensure_task_sync') },
  { path: 'src/core/adoption/standard-plan.ts', region: (source: string) => functionSource(source, 'addPackageOperation') },
  { path: 'src/effects/adoption/standard-plan.ts', region: (source: string) => functionSource(source, 'addPackageOperation') },
] as const;
/** `"scripts": {` in the bash heredoc and `Object.assign(scripts, {` in TS: one `"key": "value"` per line. */
const SCRIPT_OBJECT = /(?:^ {2}"scripts": \{|^ {2}Object\.assign\(scripts, \{)\n([\s\S]*?)\n {2}\}/gm;
const SCRIPT_OBJECT_ENTRY = /^ {4}"([^"]+)": "([^"]*)",?$/;
/** `pkg.scripts["key"] = "value";` writes; `if (scripts["key"] === "value") {` guards a delete. */
const SCRIPT_LINE = /^\s*(?:pkg\.scripts\["([^"]+)"\] = "([^"]*)";|if \((?:pkg\.)?scripts\["([^"]+)"\] === "([^"]*)"\) \{|delete (?:pkg\.)?scripts\["([^"]+)"\];)$/;
/** The TS writers since #2701 take their values from `MANAGED_PACKAGE_SCRIPTS`. */
const MANAGED_PACKAGE_SCRIPTS_PATH = 'src/core/adoption/package-scripts.ts';
const MANAGED_PACKAGE_SCRIPTS_OBJECT = /^export const MANAGED_PACKAGE_SCRIPTS: Readonly<Record<string, string>> = \{\n([\s\S]*?)\n\};$/m;
const MANAGED_PACKAGE_SCRIPTS_ENTRY = /^ {2}"([^"]+)": "([^"]*)",?$/;
/**
 * addPackageOperation sources that index `scripts` only with a loop key: they write the
 * `MANAGED_PACKAGE_SCRIPTS` values and delete a retired key only when its value is released.
 */
const PACKAGE_SCRIPT_LOOP_PINS = new Set<string>(['f02d053f9ecd94f950a25741e34abc633509049c6e5f4a5a913d1d3f1478b9e8']); // #2708

/** A bash function from `name() {` to the next top-level function; its heredocs hold lines that are exactly `}`. */
function bashFunctionSource(source: string, name: string): string | null {
  const start = source.search(new RegExp(`^${name}\\(\\) \\{$`, 'm'));
  if (start < 0) return null;
  const body = source.indexOf('\n', start) + 1;
  const next = source.slice(body).search(/^[A-Za-z_][A-Za-z0-9_]*\(\) \{$/m);
  return next < 0 ? source.slice(start) : source.slice(start, body + next);
}

const BASH_WRITERS = ['pi_ensure_task_sync', 'pi_default_runtime_block', 'pi_write_reference_config_stub'] as const;
/** The last release whose bash scaffold writes managed values; #2734 moved every writer to `rh init`. */
export const LAST_RELEASE_WITH_BASH_WRITERS = 'v0.32.0';
/** A bash function definition of a writer: `name()`, `name ()` or `function name`. */
const BASH_WRITER_DEFINITION = `(^|[^A-Za-z0-9_])(function[[:space:]]+(${BASH_WRITERS.join('|')})([^A-Za-z0-9_]|$)|(${BASH_WRITERS.join('|')})[[:space:]]*\\([[:space:]]*\\))`;

/**
 * The version decides, not the source text: a tag up to `LAST_RELEASE_WITH_BASH_WRITERS` has the bash
 * writers, and their readers fail closed when a writer is not where they expect it. A later tag and HEAD
 * have none; one that still defines a writer anywhere under `scripts/` fails closed, so the pin cannot
 * hide a live writer (for example a hotfix cut from a branch that has them).
 */
function hasBashWriters(tree: TagTree): boolean {
  if (tree.tag !== 'HEAD' && !/^v\d+\.\d+\.\d+$/.test(tree.tag)) throw new Error(`${tree.tag}: not a release tag or HEAD`);
  if (tree.tag !== 'HEAD' && compareTags(tree.tag, LAST_RELEASE_WITH_BASH_WRITERS) <= 0) return true;
  const grep = spawnSync('git', ['grep', '-l', '-E', BASH_WRITER_DEFINITION, tree.ref, '--', 'scripts'], { cwd: tree.repoRoot, maxBuffer: MAX_BUFFER });
  if (grep.status === 1) return false;
  if (grep.status === 0) throw new Error(`${tree.tag}: defines a bash writer after ${LAST_RELEASE_WITH_BASH_WRITERS} (${grep.stdout.toString().trim().split('\n').join(', ')}); a later release must not write managed values from bash`);
  throw new Error(`git grep failed for ${tree.tag}: ${grep.stderr.toString().trim() || `exit ${grep.status}`}`);
}

/**
 * Every key that the tag's init writes or deletes, with each value it writes or deletes. The keys
 * come from the tag, so a retired key keeps its released values. A line that names `scripts[` in a
 * shape this parser does not know fails closed.
 */
function packageScriptValues(tree: TagTree, bashWriters: boolean, into: Map<string, Set<string>>): void {
  for (const renderer of PACKAGE_SCRIPT_RENDERERS) {
    if (!tree.has(renderer.path)) continue;
    if (renderer.path === BASH_INIT_LIB && !bashWriters) continue;
    const region = requireValue(renderer.region(tree.read(renderer.path)), tree.tag, `package script writer in ${renderer.path}`);
    let found = 0;
    if (region.includes('MANAGED_PACKAGE_SCRIPTS')) {
      const managed = requireValue(tree.has(MANAGED_PACKAGE_SCRIPTS_PATH) ? tree.read(MANAGED_PACKAGE_SCRIPTS_PATH).match(MANAGED_PACKAGE_SCRIPTS_OBJECT)?.[1] : null,
        tree.tag, `MANAGED_PACKAGE_SCRIPTS in ${MANAGED_PACKAGE_SCRIPTS_PATH}`);
      for (const line of managed.split('\n')) {
        const entry = requireValue(line.match(MANAGED_PACKAGE_SCRIPTS_ENTRY), tree.tag, `MANAGED_PACKAGE_SCRIPTS entry shape: ${line.trim()}`);
        addTo(into, entry[1]!, entry[2]!);
        found += 1;
      }
    }
    const loop = PACKAGE_SCRIPT_LOOP_PINS.has(sha(region));
    for (const object of region.matchAll(SCRIPT_OBJECT)) {
      for (const line of object[1]!.split('\n')) {
        const entry = requireValue(line.match(SCRIPT_OBJECT_ENTRY), tree.tag, `package script entry shape in ${renderer.path}: ${line.trim()}`);
        addTo(into, entry[1]!, entry[2]!);
        found += 1;
      }
    }
    const deleted = new Set<string>();
    const guarded = new Set<string>();
    for (const line of loop ? [] : region.split('\n').filter((text) => text.includes('scripts['))) {
      const match = requireValue(line.match(SCRIPT_LINE), tree.tag, `package script line shape in ${renderer.path}: ${line.trim()}`);
      if (match[1] !== undefined) addTo(into, match[1], match[2]!);
      if (match[3] !== undefined) {
        addTo(into, match[3], match[4]!);
        guarded.add(match[3]);
      }
      if (match[5] !== undefined) deleted.add(match[5]);
      found += 1;
    }
    for (const key of deleted) if (!guarded.has(key)) throw new Error(`${tree.tag}: ${renderer.path} deletes package script ${key} without a value guard`);
    if (found === 0) throw new Error(`${tree.tag}: no package scripts found in ${renderer.path}; extend ${RELEASED_MANAGED_VALUES_PATH} extraction`);
  }
}

// ---------------------------------------------------------------------------
// Bash renderers, run from a scratch copy of the tag
// ---------------------------------------------------------------------------

const BASH_PATHS = ['scripts/lib', 'assets/templates/runtime.gitignore', 'assets/skill-version.json', 'assets/reference-configs', 'assets/workflow-contract.v1.json'];

/**
 * The extras follow the callers of `pi_ensure_gitignore_block`: the factor-factory entry when the plan
 * enables it, and in the helper-wrapper releases the helper entries unless the repo is the source repo or
 * pins the helper source. Stubs cover every name a full documentation profile renders.
 */
const BASH_DRIVER = String.raw`
set -u
. scripts/lib/project-init-lib.sh >/dev/null 2>&1
declare -F pi_default_runtime_block >/dev/null || exit 90
mkdir -p out/gitignore out/stubs
factor="$(pi_factor_factory_gitignore_entries)" || exit 91
[ -n "$factor" ] || exit 91
pi_default_runtime_block "" > out/gitignore/plain || exit 92
pi_default_runtime_block "$factor" > out/gitignore/factor || exit 92
if declare -F pi_helper_wrapper_gitignore_entries >/dev/null; then
  helper="$(pi_helper_wrapper_gitignore_entries assets/workflow-contract.v1.json)" || exit 93
  [ -n "$helper" ] || exit 93
  pi_default_runtime_block "$helper" > out/gitignore/helper || exit 92
  pi_default_runtime_block "$factor"$'\n'"$helper" > out/gitignore/factor-helper || exit 92
fi
if declare -F pi_write_reference_config_stub >/dev/null; then
  for file in assets/reference-configs/*.md; do
    name="\${file##*/}"
    case "$name" in AGENTS.md|CLAUDE.md) continue ;; esac
    pi_write_reference_config_stub "out/stubs/$name" "$name" "$PWD/assets/reference-configs" >/dev/null || exit 94
  done
fi
`.replace(/\\\$\{/g, '${');

interface BashRenders {
  readonly gitignoreBlocks: readonly string[];
  /** Stub text per file name; null when the tag predates stubs. */
  readonly stubs: ReadonlyMap<string, string> | null;
}

function runBash(dir: string): Promise<{ readonly status: number | null; readonly stderr: string }> {
  return new Promise((done, fail) => {
    const child = spawn('bash', ['-c', BASH_DRIVER], { cwd: dir, env: { PATH: process.env.PATH ?? '', HOME: dir }, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on('error', fail);
    child.on('close', (status) => done({ status, stderr }));
  });
}

async function runBashRenderers(tree: TagTree, bashWriters: boolean, scratch: string): Promise<BashRenders> {
  // An empty stub map, not null: null means the tag copied whole reference configs.
  if (!bashWriters) return { gitignoreBlocks: [], stubs: new Map() };
  const dir = join(scratch, tree.tag);
  mkdirSync(dir, { recursive: true });
  tree.materialize(dir, BASH_PATHS);
  const result = await runBash(dir);
  if (result.status !== 0) throw new Error(`${tree.tag}: bash renderer driver failed with exit ${result.status}: ${result.stderr.trim()}`);
  const gitignoreDir = join(dir, 'out/gitignore');
  const gitignoreBlocks = readdirSync(gitignoreDir).sort().map((name) => readFileSync(join(gitignoreDir, name), 'utf8'));
  const stubDir = join(dir, 'out/stubs');
  const stubNames = readdirSync(stubDir).sort();
  const stubs = stubNames.length === 0 ? null : new Map(stubNames.map((name) => [name, readFileSync(join(stubDir, name), 'utf8')]));
  rmSync(dir, { recursive: true, force: true });
  return { gitignoreBlocks, stubs };
}

// ---------------------------------------------------------------------------
// Hook renderings: the hook templates, and the installer's build_hooks_json run from a scratch copy
// ---------------------------------------------------------------------------

/** Placeholder for the hook shim path that `build_hooks_json` interpolated. */
export const HOOK_SHIM_PLACEHOLDER = '{{shim}}';
const HOOK_TEMPLATES = ['assets/hooks/settings.template.json', 'assets/hooks/codex.hooks.template.json'];
const INSTALLER = 'scripts/repo-harness.sh';
const INSTALLER_DRIVER = String.raw`
set -u
unset REPO_HARNESS_HOME
. scripts/repo-harness.sh help >/dev/null 2>&1
declare -F build_hooks_json >/dev/null || exit 95
build_hooks_json > hooks.json || exit 96
`;

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The renderings of one `{ <event>: [hook entry] }` object. A shape that no release wrote fails closed. */
function hookRenderingsOf(tag: string, what: string, events: unknown): HookRendering[] {
  const fail = (detail: string): never => { throw new Error(`${tag}: ${what}: ${detail}; extend ${RELEASED_MANAGED_VALUES_PATH} extraction`); };
  if (!isPlainObject(events)) return fail('the hooks are not an object keyed by event');
  const renderings: HookRendering[] = [];
  for (const [event, entries] of Object.entries(events)) {
    if (!Array.isArray(entries)) fail(`${event} is not an array`);
    for (const entry of entries as unknown[]) {
      if (!isPlainObject(entry) || !Array.isArray(entry.hooks)) return fail(`a ${event} hook entry has no hooks array`);
      const { hooks, ...block } = entry;
      if (Object.keys(block).some((key) => key !== 'matcher') || (block.matcher !== undefined && typeof block.matcher !== 'string')) fail(`a ${event} hook entry has an unknown field`);
      for (const hook of hooks as unknown[]) {
        if (!isPlainObject(hook) || typeof hook.command !== 'string') return fail(`a ${event} hook has no command`);
        renderings.push({ event, block, hook });
      }
    }
  }
  return renderings;
}

function templateHookRenderings(tree: TagTree): HookRendering[] {
  return HOOK_TEMPLATES.filter((path) => tree.has(path)).flatMap((path) => {
    const template = JSON.parse(tree.read(path)) as { hooks?: unknown };
    const renderings = hookRenderingsOf(tree.tag, path, template.hooks);
    if (renderings.some(({ hook }) => (hook.command as string).includes('{{'))) throw new Error(`${tree.tag}: ${path} holds a placeholder; extend ${RELEASED_MANAGED_VALUES_PATH} extraction`);
    return renderings;
  });
}

const LEGACY_INSTALLER_SHAS = new Set<string>([
  'e293d26ce4ac0c3489ec17ce40ea0db763ecd68ef13daa3d1715bf0337144bf2',
  '1e35952ab64f1beb71f9aa2e056da3d17f68041a34fb1357898c810e991c56e1',
  'c0eb418c86bb02d7d071abc3c9b1d0cfa3d9b180bd70ddd4746b6b00615c26a4',
  '64c60af849aa23091e7ee2e89745723ab0e3074d3fbd39cfadd1828a0c58df5a',
  'c4362e1e268ce8ed2842967e0e84cddc53effd9834c707de8efca4b492894685',
  'f667f3896bc6de2df2791a0aa4ed3980f8021ee4c46fe4f97245941ab4eead92',
]);

/** `build_hooks_json` of the tag's installer, run with HOME in the scratch copy; null when the tag has none. */
async function installerHookRenderings(tree: TagTree, scratch: string): Promise<HookRendering[] | null> {
  if (!tree.has(INSTALLER) || !tree.read(INSTALLER).includes('\nbuild_hooks_json() {\n')) return null;
  if (!LEGACY_INSTALLER_SHAS.has(sha(tree.readBytes(INSTALLER)))) {
    throw new Error(`${tree.tag}: untrusted ${INSTALLER} build_hooks_json blob`);
  }
  const dir = join(scratch, `hooks-${tree.tag}`);
  mkdirSync(join(dir, 'home'), { recursive: true });
  tree.materialize(dir, [INSTALLER]);
  const result = await new Promise<{ readonly status: number | null; readonly stderr: string }>((done, fail) => {
    const child = spawn('bash', ['-c', INSTALLER_DRIVER], { cwd: dir, env: { PATH: process.env.PATH ?? '', HOME: join(dir, 'home') }, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on('error', fail);
    child.on('close', (status) => done({ status, stderr }));
  });
  if (result.status !== 0) throw new Error(`${tree.tag}: build_hooks_json driver failed with exit ${result.status}: ${result.stderr.trim()}`);
  const shim = `${join(dir, 'home')}/.repo-harness/hook-shim.sh`;
  const rendered = readFileSync(join(dir, 'hooks.json'), 'utf8');
  rmSync(dir, { recursive: true, force: true });
  if (!rendered.includes(shim)) throw new Error(`${tree.tag}: build_hooks_json does not render the hook shim path; extend ${RELEASED_MANAGED_VALUES_PATH} extraction`);
  return hookRenderingsOf(tree.tag, `${INSTALLER} build_hooks_json`, JSON.parse(rendered.replaceAll(shim, HOOK_SHIM_PLACEHOLDER)));
}

// ---------------------------------------------------------------------------
// TypeScript renderers, read statically with pinned source shapes
// ---------------------------------------------------------------------------

const STANDARD_PLAN_PATHS = ['src/effects/adoption/standard-plan.ts', 'src/core/adoption/standard-plan.ts'];
const REFERENCE_STUB_PINS = new Set<string>([
  '29b009a2c44a9af4281aca4262e344212bce313b9fa2988cb01d0070d79e7071', // v0.10.0 to v0.32.0
  '1c7e39c181ebc3d878e1296fa761989933154771d87d6fc5abff5a73b98a8803', // #2701: rh docs path
]);

function referenceStubRenderer(tree: TagTree): ((docId: string) => string) | null {
  const path = tree.first(STANDARD_PLAN_PATHS);
  if (!path) return null;
  const source = functionSource(tree.read(path), 'referenceStub');
  if (!source) return null;
  requirePinned(tree.tag, 'referenceStub', source, REFERENCE_STUB_PINS);
  const literal = requireValue(source.match(/return (`[\s\S]*`);\n\}/)?.[1], tree.tag, 'referenceStub template');
  // The pinned function body is `const docId = name.replace(/\.md$/, ""); return <template literal>;`.
  return new Function('docId', `return ${literal};`) as (docId: string) => string;
}

const MANAGED_BLOCK_PATHS = ['src/core/adoption/managed-block.ts', 'src/effects/managed-block.ts'];
const GITIGNORE_PLAN_PATHS = ['src/effects/adoption/gitignore-plan.ts', 'src/core/adoption/gitignore-plan.ts'];
const RENDER_MANAGED_BLOCK_PINS = new Set<string>(['8c07c726f7f9ae9f54043a2695208c593646330078cca596d2dfe82d22dc1a57']); // v0.6.0 to v0.32.0
const MANAGED_BLOCK_MARKER_PINS = new Set<string>(['46f2c52a082bacb96b98a41581cff06f052246ec9b8c7b5b942693b482a471c3']); // v0.6.0 to v0.32.0
const GITIGNORE_CONTENT_PINS = new Set<string>([
  '09b13d3a2a5e6f03e2c1c3c003d88889fe610d8b1b8dbf35f7417054137a2ae9', // v0.6.0 to v0.25.0: [base, extra]
  '0c251fe179d1848983f348d441f3518bb64b99c70746ec78f69180a1ae1f7f23', // v0.25.1 to v0.32.0: [base, retired, extra]
]);
const HELPER_GITIGNORE_PINS = new Set<string>(['ae7eda2820f24b88f5f15794d81d56be55289edd81ff65a4ec26f60973f28f6b']); // v0.6.0 to v0.8.2

function renderManagedBlockFor(tree: TagTree): ((marker: string, content: string) => string) | null {
  const path = tree.first(MANAGED_BLOCK_PATHS);
  if (!path) return null;
  const source = tree.read(path);
  requirePinned(tree.tag, 'renderManagedBlock', requireValue(functionSource(source, 'renderManagedBlock'), tree.tag, 'renderManagedBlock'), RENDER_MANAGED_BLOCK_PINS);
  requirePinned(tree.tag, 'managedBlockMarker', requireValue(functionSource(source, 'managedBlockMarker'), tree.tag, 'managedBlockMarker'), MANAGED_BLOCK_MARKER_PINS);
  return (marker, content) => [`# BEGIN: ${marker}`, content.trimEnd(), `# END: ${marker}`].join('\n');
}

/** `GITIGNORE_MANAGED_BLOCK_CONTENT`: an inline string array joined by "\n", or the runtime.gitignore asset. */
function gitignoreBaseContent(tree: TagTree, source: string): string {
  const inline = source.match(/^export const GITIGNORE_MANAGED_BLOCK_CONTENT = \[\n([\s\S]*?)\n\]\.join\("\\n"\);$/m);
  if (inline) {
    const items = JSON.parse(`[${inline[1]!.replace(/,\s*$/, '')}]`) as unknown;
    if (!Array.isArray(items) || !items.every((item) => typeof item === 'string')) throw new Error(`${tree.tag}: GITIGNORE_MANAGED_BLOCK_CONTENT is not a string array`);
    return items.join('\n');
  }
  const asset = /^export const GITIGNORE_MANAGED_BLOCK_CONTENT = readFileSync\(\n {2}join\(import\.meta\.dir, "(?:\.\.\/)+assets\/templates\/runtime\.gitignore"\), "utf8",\n\)(?:\.replace\(\/\\r\\n\/g, "\\n"\))?\.trimEnd\(\);$/m;
  if (asset.test(source)) return tree.read('assets/templates/runtime.gitignore').replace(/\r\n/g, '\n').trimEnd();
  throw new Error(`${tree.tag}: unknown GITIGNORE_MANAGED_BLOCK_CONTENT shape`);
}

/** The helper-wrapper extra content of `repo-harness adopt`, from the tag's workflow contract. */
function helperGitignoreContent(tree: TagTree): string | null {
  const path = 'src/core/adoption/helper-wrapper-plan.ts';
  if (!tree.has(path)) return null;
  const source = requireValue(functionSource(tree.read(path), 'helperWrapperGitignoreContent'), tree.tag, 'helperWrapperGitignoreContent');
  requirePinned(tree.tag, 'helperWrapperGitignoreContent', source, HELPER_GITIGNORE_PINS);
  const contract = JSON.parse(tree.read('assets/workflow-contract.v1.json')) as { helpers: { compatibilityDirectory?: string; scripts: string[] } };
  const directory = contract.helpers.compatibilityDirectory ?? 'scripts';
  return ['# repo-harness generated helper wrappers', ...contract.helpers.scripts.map((name) => `${directory}/${name}`), `${directory}/repo-harness/`].join('\n');
}

interface TsGitignore {
  readonly blocks: readonly string[];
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
  const path = tree.first(GITIGNORE_PLAN_PATHS);
  if (!path) return null;
  const render = requireValue(renderManagedBlockFor(tree), tree.tag, 'renderManagedBlock');
  const source = tree.read(path);
  const marker = requireValue(stringConstant(source, 'GITIGNORE_MANAGED_BLOCK_MARKER'), tree.tag, 'GITIGNORE_MANAGED_BLOCK_MARKER');
  const contentSource = requireValue(functionSource(source, 'gitignoreManagedBlockContent'), tree.tag, 'gitignoreManagedBlockContent');
  requirePinned(tree.tag, 'gitignoreManagedBlockContent', contentSource, GITIGNORE_CONTENT_PINS);
  const base = gitignoreBaseContent(tree, source);
  const helper = helperGitignoreContent(tree);
  const blocks = [render(marker, base)];
  if (helper !== null) blocks.push(render(marker, [base, helper].join('\n\n')));
  const retired = contentSource.includes('RETIRED_RUNTIME_HEADER')
    ? { header: requireValue(stringConstant(source, 'RETIRED_RUNTIME_HEADER'), tree.tag, 'RETIRED_RUNTIME_HEADER'), rules: retiredRules(tree) }
    : null;
  let userExcludesBlock: string | null = null;
  const excludesMarker = stringConstant(source, 'RUNTIME_STATE_IGNORE_MARKER');
  if (excludesMarker !== null) {
    const asset = /^export const RUNTIME_STATE_IGNORE_CONTENT = readFileSync\(\n {2}join\(import\.meta\.dir, "(?:\.\.\/)+assets\/templates\/runtime-state\.gitignore"\), "utf8",\n\)(?:\.replace\(\/\\r\\n\/g, "\\n"\))?\.trimEnd\(\);$/m;
    if (!asset.test(source) || !/^ {4}content: RUNTIME_STATE_IGNORE_CONTENT,$/m.test(source)) throw new Error(`${tree.tag}: unknown runtime-state ignore block shape`);
    userExcludesBlock = render(excludesMarker, tree.read('assets/templates/runtime-state.gitignore').replace(/\r\n/g, '\n').trimEnd());
  }
  return { blocks, retired, userExcludesBlock };
}

// ---------------------------------------------------------------------------
// Global rules block
// ---------------------------------------------------------------------------

type RulesRecipe = 'plain' | 'self-note' | 'self-note-label' | 'encoded' | 'languages';
const GLOBAL_RULES_PATHS = ['src/cli/installer/global-context.ts', 'src/cli/commands/init.ts'];
const GLOBAL_RULES_TEMPLATE = 'assets/reference-configs/global-working-rules.md';
/** sha256 of the joined renderer functions -> recipe. */
const GLOBAL_RULES_PINS = new Map<string, RulesRecipe>([
  ['cd25bf3ee55960081d0b0fee4f965831cf6f6aca2176fbed7f2908e77a5fd97b', 'plain'], // v0.2.0 to v0.8.4
  ['2e1909c2d21b7e27e71bfde5deb96938113851a99e7aa295690a8b6b1e2b2158', 'self-note'], // v0.8.5 to v0.18.0
  ['cad35faf2f0c0a6225751574c67f3e1bf47af82b1c9f50147851ef37ace0890c', 'self-note-label'], // v0.19.0 to v0.23.1
  ['786ef373e9441dea24e8201e98fa5cc4b1bbc9eacdd743df07773fda1b2696d8', 'encoded'], // v0.24.0 to v0.39.0
  ['d0fcce01ab2faf1f1b040c5609a894bb3d12a09b864b8a24d006fcd7c496889e', 'encoded'], // CRLF-normalized template read
  ['b910cc2a0d51848eb5c2199265c1bf1980f859d1f6ccdb0028513cb3e34f1f8b', 'languages'], // languages from src/core/host-config/reporting-languages.ts onward
]);
const RULES_FUNCTIONS = ['languageInstruction', 'readGlobalRulesTemplate', 'renderCompletionSummaryLabel', 'encodeReportingLanguage', 'renderGlobalRules', 'renderGlobalRulesBlock'];
const REPORTING_LANGUAGES_SOURCE = 'src/core/host-config/reporting-languages.ts';
const RULES_MARKER_SOURCE = 'src/core/host-config/marked-block.ts';
const RULES_MARKER_PINS = new Set([
  'bd099b302b6c605def77aee754fd0d6f25fdc35e6f1027588014225ae58e2adb', // v0.35.0 to v0.35.1
  '018ca4fb8dc36e7b7cae74e848807fe2673ec2054f655ea784b36dea35bada07', // v0.35.2 onward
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
  if (recipe !== 'languages') return PRESET_INSTRUCTIONS;
  const rows = [...tree.read(REPORTING_LANGUAGES_SOURCE).matchAll(/^ {2}\{ id: '([\w-]+)', name: '[^']+', english: '([\w ]+)' \},$/gm)];
  if (rows.length === 0) throw new Error(`${tree.tag}: ${REPORTING_LANGUAGES_SOURCE} has no language rows`);
  return { follow: FOLLOW_INSTRUCTION, ...Object.fromEntries(rows.map(([, id, english]) => [id!, `Use ${english} to report to user.`])) };
}

interface RulesRenders {
  readonly blocks: readonly string[];
  readonly customInstructionBlock: string | null;
}

function globalRulesRenders(tree: TagTree): RulesRenders | null {
  const path = GLOBAL_RULES_PATHS.find((candidate) => tree.has(candidate) && tree.read(candidate).includes('GLOBAL_RULES_BEGIN'));
  if (!path) return null;
  const source = tree.read(path);
  const joined = RULES_FUNCTIONS.map((name) => functionSource(source, name)).filter((text): text is string => text !== null).join('\n');
  const recipe = GLOBAL_RULES_PINS.get(sha(joined));
  if (!recipe) throw new Error(`${tree.tag}: unknown global rules renderer (sha256 ${sha(joined)}); teach scripts/check-released-managed-values.ts this renderer`);
  const [begin, end] = globalRulesMarkers(tree, source);
  const selfNote = recipe === 'plain' ? null
    : requireValue(source.match(/^const GLOBAL_RULES_SELF_NOTE =\s*(['"])(.*?)\1;$/m)?.[2], tree.tag, 'GLOBAL_RULES_SELF_NOTE');
  const recorded = recipe === 'encoded' || recipe === 'languages';
  const labels = recipe === 'self-note-label' || recorded
    ? [requireValue(stringConstant(source, 'COMPLETION_SUMMARY_LABEL_EN'), tree.tag, 'COMPLETION_SUMMARY_LABEL_EN'),
      requireValue(stringConstant(source, 'COMPLETION_SUMMARY_LABEL_ZH'), tree.tag, 'COMPLETION_SUMMARY_LABEL_ZH')] as const
    : null;
  const encoding = recorded
    ? [requireValue(stringConstant(source, 'REPORTING_LANGUAGE_PREFIX'), tree.tag, 'REPORTING_LANGUAGE_PREFIX'),
      requireValue(stringConstant(source, 'REPORTING_LANGUAGE_SUFFIX'), tree.tag, 'REPORTING_LANGUAGE_SUFFIX')] as const
    : null;
  const template = readTemplate(tree.read(GLOBAL_RULES_TEMPLATE));
  const render = (preset: string, instruction: string): string => {
    const labelled = labels && (preset === 'zh-CN' || preset === 'zh-TW') ? template.replaceAll(labels[0], labels[1]) : template;
    const rendered = labelled.replace(LANGUAGE_LINE, () => `- ${instruction}`).trim();
    const header = encoding ? `${encoding[0]}${JSON.stringify({ preset, instruction }).replaceAll('>', '\\u003e')}${encoding[1]}` : null;
    return [begin, selfNote, header, rendered, end].filter((line): line is string => line !== null).join('\n');
  };
  return {
    blocks: Object.entries(presetInstructions(tree, recipe)).map(([preset, instruction]) => render(preset, instruction)),
    customInstructionBlock: encoding ? render('custom', CUSTOM_INSTRUCTION_SENTINEL) : null,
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

type FleetTomlRecipe = 'v0.9.0' | 'v0.9.2' | 'v0.10.0' | 'v0.16.1';
const FLEET_INSTALLER_PATH = 'scripts/install-agent-fleet.sh';
const FLEET_PROFILES_PATH = 'src/effects/terminal/task-role-profiles.ts';
const FLEET_RECOMMENDED_MODELS_PATH = 'src/core/board/recommended-models.ts';
const FLEET_MODEL_CATALOG_PATH = 'src/core/board/model-catalog.ts';
const FLEET_SEATS_SETTINGS_PATH = 'src/core/board/seats-settings.ts';

/** sha256 of `function generateToml(...) { ... }` -> rendering recipe. */
const FLEET_TOML_PINS = new Map<string, FleetTomlRecipe>([
  ['0a2e8496bc49da67c8e15b6402391602ba7fe4b7450f9f99edf11df40c463376', 'v0.9.0'], // v0.9.0..v0.9.1: hasTools, raw description, appends EXECUTION_BOUNDARY
  ['d2222ba81f79f0483b9212aa2ef1b5e9c3b2f13ec4dfa26b94bb107beff6a6a5', 'v0.9.2'], // v0.9.2: hasTools, replaces description, appends EXECUTION_BOUNDARY
  ['5dc4c157842b258a18f801e25e3a768ea463296340542aa0a4e3c9c896cb123b', 'v0.10.0'], // v0.10.0..v0.16.0: WRITABLE_AGENTS, replaces description, appends EXECUTION_BOUNDARY
  ['59e3d95ff3c6783b295efcc1ed2e86fef82900fce38c769e4677b3f14aa40067', 'v0.16.1'], // v0.16.1+: WRITABLE_AGENTS, replaces description, body only
]);

interface FleetModelTarget {
  readonly model: string;
  readonly effort: string;
  readonly sourceDescription?: string;
  readonly targetDescription?: string;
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

function parseInlineOverrides(body: string, tag: string, what: string): Record<string, FleetModelTarget> {
  const result: Record<string, FleetModelTarget> = {};
  for (const rawLine of body.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('//')) continue;
    const match = line.match(
      /^(?:(['"])([^'"]+)\1|([A-Za-z_][A-Za-z0-9_-]*)):\s*\{\s*model:\s*(['"])([^'"]+)\4,\s*effort:\s*(['"])([^'"]+)\6,\s*targetDescription:\s*(['"])([^'"]+)\8\s*\},?$/,
    );
    const key = match?.[2] ?? match?.[3];
    if (!key || !match) throw new Error(`${tag}: unknown ${what} entry: ${line}`);
    result[key] = { model: match[5]!, effort: match[7]!, targetDescription: match[9]! };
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
  readonly hasTools: boolean;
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
  return { name, description: fields.description, model: fields.model, effort: fields.effort, hasTools: Object.hasOwn(fields, 'tools'), body: bodyLines.join('\n') };
}

function tomlBasicString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function fleetRenders(tree: TagTree): Array<readonly [string, string | Buffer]> {
  if (!tree.has(FLEET_INSTALLER_PATH)) return [];
  const installer = tree.read(FLEET_INSTALLER_PATH);
  const genSource = requireValue(functionSource(installer, 'generateToml'), tree.tag, 'generateToml in scripts/install-agent-fleet.sh');
  const recipe = FLEET_TOML_PINS.get(sha(genSource));
  if (!recipe) throw new Error(`${tree.tag}: unknown generateToml source (sha256 ${sha(genSource)}); teach scripts/check-released-managed-values.ts this renderer`);

  const usesProfiles = installer.includes('src/effects/terminal/task-role-profiles.ts');
  const usesRecommended = installer.includes('src/core/board/recommended-models.ts');
  const profileSource = usesProfiles ? tree.read(FLEET_PROFILES_PATH) : installer;
  const managedAgents = parseStringConstantArray(profileSource, 'MANAGED_AGENTS', tree.tag);
  const writableAgents = parseOptionalStringSet(profileSource, 'WRITABLE_AGENTS', tree.tag);
  const claudeOnlyAgents = parseOptionalStringSet(profileSource, 'CLAUDE_ONLY_AGENTS', tree.tag);

  let executionBoundary = '';
  if (recipe === 'v0.9.0' || recipe === 'v0.9.2' || recipe === 'v0.10.0') {
    const boundaryMatch = installer.match(/^const EXECUTION_BOUNDARY = \[\n([\s\S]*?)\n\]\.join\("\\n"\);$/m);
    const items = JSON.parse(`[${requireValue(boundaryMatch?.[1], tree.tag, 'EXECUTION_BOUNDARY').replace(/,\s*$/, '')}]`) as unknown;
    if (!Array.isArray(items) || !items.every((item) => typeof item === 'string')) throw new Error(`${tree.tag}: EXECUTION_BOUNDARY is not a string array`);
    executionBoundary = items.join('\n');
  }

  let familyLabels: Record<string, string> = {};
  let familyEffortMap: Record<string, Record<string, FleetModelTarget>> = {};
  let agentOverrides: Record<string, FleetModelTarget> = {};

  if (recipe === 'v0.9.0') {
    familyEffortMap = {
      opus: { max: { model: 'gpt-5.5', effort: 'xhigh' } },
      sonnet: { max: { model: 'gpt-5.5', effort: 'medium' } },
    };
    const mapBlock = requireValue(installer.match(/^const MODEL_EFFORT_MAP = \{\n([\s\S]*?)\n\};$/m)?.[0], tree.tag, 'MODEL_EFFORT_MAP');
    if (sha(mapBlock) !== '8a503106aafd6bb4354ef79b4dc3e7c8ecdaf41cc67e3aa68d13715b9898a03f') {
      throw new Error(`${tree.tag}: unknown v0.9.0 MODEL_EFFORT_MAP (sha256 ${sha(mapBlock)})`);
    }
  } else if (recipe === 'v0.9.2') {
    familyEffortMap = {
      opus: { max: { model: 'gpt-5.6-sol', effort: 'xhigh', sourceDescription: 'Opus 4.8 at max effort', targetDescription: 'GPT-5.6 Sol at extra high reasoning' } },
      sonnet: { max: { model: 'gpt-5.6-terra', effort: 'medium', sourceDescription: 'Sonnet 5 at max effort', targetDescription: 'GPT-5.6 Terra at medium reasoning' } },
    };
    const mapBlock = requireValue(installer.match(/^const MODEL_EFFORT_MAP = \{\n([\s\S]*?)\n\};$/m)?.[0], tree.tag, 'MODEL_EFFORT_MAP');
    if (sha(mapBlock) !== 'dd7f59f5e13a80263a1e1595be9dd015f420401346fd56c796a7012c884acfaf') {
      throw new Error(`${tree.tag}: unknown v0.9.2 MODEL_EFFORT_MAP (sha256 ${sha(mapBlock)})`);
    }
  } else {
    const modelMapMatch = profileSource.match(/^(?:export )?const MODEL_EFFORT_MAP(?::[^=]+)? = \{\n([\s\S]*?)\n\};/m);
    if (modelMapMatch) {
      const efforts = ['low', 'medium', 'high', 'xhigh', 'max'];
      for (const rawLine of modelMapMatch[1]!.split('\n')) {
        const line = rawLine.trim();
        if (!line || line.startsWith('//')) continue;
        const m = line.match(/^([a-z]+):\s*buildFamilyEffortMap\("([^"]+)",\s*"([^"]+)",\s*"([^"]+)"\),?$/);
        if (!m) throw new Error(`${tree.tag}: unknown MODEL_EFFORT_MAP entry: ${line}`);
        const [, family, sourceLabel, targetModel, targetLabel] = m;
        familyLabels[family!] = sourceLabel!;
        familyEffortMap[family!] = Object.fromEntries(efforts.map((effort) => [effort, {
          model: targetModel!,
          effort,
          sourceDescription: `${sourceLabel} at ${effort} effort`,
          targetDescription: `${targetLabel} at ${effort} reasoning`,
        }]));
      }
    } else if (profileSource.includes("from '../../core/board/seats-settings'")) {
      const settings = tree.read(FLEET_SEATS_SETTINGS_PATH);
      const labelsMatch = settings.match(/^export const MODEL_FAMILY_LABELS[\s\S]*?=\s*Object\.freeze\(\{\n([\s\S]*?)\n\}\);/m);
      familyLabels = parseStringRecordEntries(requireValue(labelsMatch?.[1], tree.tag, 'MODEL_FAMILY_LABELS'), tree.tag, 'MODEL_FAMILY_LABELS');
    } else {
      const labelsMatch = profileSource.match(/^export const MODEL_FAMILY_LABELS[\s\S]*?=\s*\{\n([\s\S]*?)\n\};/m);
      familyLabels = parseStringRecordEntries(requireValue(labelsMatch?.[1], tree.tag, 'MODEL_FAMILY_LABELS'), tree.tag, 'MODEL_FAMILY_LABELS');
    }

    if (usesRecommended) {
      const recSource = tree.read(FLEET_RECOMMENDED_MODELS_PATH);
      if (recSource.includes('...CATALOG_AGENT_TARGET_OVERRIDES')) {
        agentOverrides = parseCatalogOverrides(tree);
      } else {
        const overrideMatch = recSource.match(/^export const AGENT_TARGET_OVERRIDES[\s\S]*?=\s*\{\n([\s\S]*?)\n\};/m);
        agentOverrides = parseInlineOverrides(requireValue(overrideMatch?.[1], tree.tag, 'AGENT_TARGET_OVERRIDES'), tree.tag, 'AGENT_TARGET_OVERRIDES');
      }
    } else {
      const overrideMatch = profileSource.match(/^(?:export )?const AGENT_TARGET_OVERRIDES(?::[^=]+)? = \{\n([\s\S]*?)\n\};/m);
      if (overrideMatch) agentOverrides = parseInlineOverrides(overrideMatch[1]!, tree.tag, 'AGENT_TARGET_OVERRIDES');
    }
  }

  const sourceDir = recipe === 'v0.9.0' || recipe === 'v0.9.2' ? '.claude/agents' : 'agents/fleet';
  const rendered: Array<readonly [string, string | Buffer]> = [];
  for (const agent of managedAgents) {
    const sourcePath = `${sourceDir}/${agent}.md`;
    if (!tree.has(sourcePath)) throw new Error(`${tree.tag}: missing fleet source ${sourcePath}`);
    const rawBytes = tree.readBytes(sourcePath);
    rendered.push([`claude/${agent}.md`, rawBytes]);
    if (claudeOnlyAgents.has(agent)) continue;
    const parsed = requireValue(parseFleetFrontmatter(rawBytes.toString('utf8')), tree.tag, `frontmatter in ${sourcePath}`);
    const override = agentOverrides[agent];
    let mapped: FleetModelTarget;
    if (override) {
      const label = requireValue(familyLabels[parsed.model], tree.tag, `family label for ${parsed.model} in ${sourcePath}`);
      mapped = { ...override, sourceDescription: `${label} at ${parsed.effort} effort` };
    } else {
      mapped = requireValue(familyEffortMap[parsed.model]?.[parsed.effort], tree.tag, `model/effort mapping for ${agent} (${parsed.model}/${parsed.effort})`);
    }
    const description = recipe === 'v0.9.0'
      ? parsed.description
      : parsed.description.replace(requireValue(mapped.sourceDescription, tree.tag, 'sourceDescription'), requireValue(mapped.targetDescription, tree.tag, 'targetDescription'));
    const lines = [
      `name = ${tomlBasicString(parsed.name)}`,
      `description = ${tomlBasicString(description)}`,
      `model = ${tomlBasicString(mapped.model)}`,
      `model_reasoning_effort = ${tomlBasicString(mapped.effort)}`,
    ];
    if (recipe === 'v0.9.0' || recipe === 'v0.9.2') {
      if (parsed.hasTools) lines.push('sandbox_mode = "read-only"');
    } else {
      lines.push(writableAgents.has(agent) ? 'sandbox_mode = "workspace-write"' : 'sandbox_mode = "read-only"');
    }
    const instructions = executionBoundary ? `${parsed.body}\n\n${executionBoundary}` : parsed.body;
    lines.push(`developer_instructions = '''${instructions}'''`);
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

async function inPool<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * `refs` defaults to the release tags reachable from HEAD, plus the prepared release commit reachable
 * from HEAD (labeled with its `package.json` version) when preparing an untagged release; explicit `refs`
 * read those exact refs.
 */
export async function buildReleasedManagedValues(repoRoot: string, refs?: readonly string[]): Promise<ReleasedManagedValues> {
  const entries: ReleaseEntry[] = refs !== undefined ? refs.map((ref) => ({ ref, tag: ref })) : defaultReleaseEntries(repoRoot);
  const releases = entries.map((entry) => entry.tag);
  const scratch = mkdtempSync(join(tmpdir(), 'released-managed-values-'));
  const packageScripts = new Map<string, Set<string>>();
  const referenceConfigs = new Map<string, Set<string>>();
  const gitignoreBlocks = new Set<string>();
  // One section per header and rule list: a release that adds a retired rule keeps the earlier
  // releases' sections, and each base block pairs only with the rules of its own release.
  const retiredSections = new Map<string, { readonly header: string; readonly rules: readonly string[]; readonly bases: Set<string> }>();
  const userExcludesBlocks = new Set<string>();
  const rulesBlocks = new Set<string>();
  const customRulesBlocks = new Set<string>();
  const legacy = new Map<string, Set<string>>();
  const hookRenderings = new Map<string, HookRendering>();
  const fleet = new Map<string, Set<string>>();
  try {
    const trees = entries.map((entry) => new TagTree(repoRoot, entry.ref, entry.tag));
    const bashWriters = trees.map(hasBashWriters);
    const bashRenders = await inPool(trees.map((tree, index) => [tree, bashWriters[index]!] as const), availableParallelism(), ([tree, writers]) => runBashRenderers(tree, writers, scratch));
    const installerHooks = await inPool(trees, availableParallelism(), (tree) => installerHookRenderings(tree, scratch));
    for (const [index, tree] of trees.entries()) {
      const tag = tree.tag;
      packageScriptValues(tree, bashWriters[index]!, packageScripts);

      const bash = bashRenders[index]!;
      for (const block of bash.gitignoreBlocks) gitignoreBlocks.add(blockFingerprint(block));
      if (bash.stubs) {
        for (const [name, text] of bash.stubs) addTo(referenceConfigs, name.replace(/\.md$/, ''), fingerprint(text));
      } else {
        // Before stubs, init copied each reference config whole.
        for (const name of tree.markdownNames('assets/reference-configs')) {
          addTo(referenceConfigs, name.replace(/\.md$/, ''), fingerprint(tree.readBytes(`assets/reference-configs/${name}`)));
        }
      }
      const stub = referenceStubRenderer(tree);
      if (stub) {
        for (const name of tree.markdownNames('assets/reference-configs')) {
          const docId = name.replace(/\.md$/, '');
          addTo(referenceConfigs, docId, fingerprint(stub(docId)));
        }
      }

      const ts = tsGitignore(tree);
      for (const block of ts?.blocks ?? []) gitignoreBlocks.add(blockFingerprint(block));
      if (ts?.retired) {
        const key = JSON.stringify([ts.retired.header, ts.retired.rules]);
        const section = retiredSections.get(key) ?? { header: ts.retired.header, rules: ts.retired.rules, bases: new Set<string>() };
        for (const block of ts.blocks) section.bases.add(blockFingerprint(block));
        retiredSections.set(key, section);
      }
      if (ts?.userExcludesBlock) userExcludesBlocks.add(blockFingerprint(ts.userExcludesBlock));

      const rules = globalRulesRenders(tree);
      for (const block of rules?.blocks ?? []) rulesBlocks.add(blockFingerprint(block));
      if (rules?.customInstructionBlock) customRulesBlocks.add(blockFingerprint(rules.customInstructionBlock));
      if (tree.has(GLOBAL_RULES_TEMPLATE)) {
        for (const [heading, text] of legacySections(readTemplate(tree.read(GLOBAL_RULES_TEMPLATE)))) addTo(legacy, heading, fingerprint(text));
      }
      for (const rendering of [...templateHookRenderings(tree), ...(installerHooks[index] ?? [])]) {
        hookRenderings.set(canonicalJson(rendering), JSON.parse(canonicalJson(rendering)) as HookRendering);
      }
      for (const [key, content] of fleetRenders(tree)) addTo(fleet, key, fingerprint(content));
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return {
    schema: SCHEMA,
    releases,
    packageScripts: record(packageScripts),
    referenceConfigs: record(referenceConfigs),
    projectGitignoreBlock: {
      blocks: sorted(gitignoreBlocks),
      retiredSections: [...retiredSections.keys()].sort().map((key) => {
        const section = retiredSections.get(key)!;
        return { header: section.header, rules: section.rules, bases: sorted(section.bases) };
      }),
    },
    userExcludesBlock: { blocks: sorted(userExcludesBlocks) },
    globalRulesBlock: {
      blocks: sorted(rulesBlocks),
      customInstructionSentinel: CUSTOM_INSTRUCTION_SENTINEL,
      customInstructionBlocks: sorted(customRulesBlocks),
      legacySections: record(legacy),
    },
    hookRenderings: {
      shimPlaceholder: HOOK_SHIM_PLACEHOLDER,
      entries: [...hookRenderings.keys()].sort().map((key) => hookRenderings.get(key)!),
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

async function main(argv: readonly string[]): Promise<number> {
  const write = argv.includes('--write');
  const unknown = argv.filter((arg) => arg !== '--write');
  if (unknown.length > 0) {
    console.error(`usage: bun scripts/check-released-managed-values.ts [--write]; unknown argument ${unknown[0]}`);
    return 2;
  }
  const repoRoot = resolve(import.meta.dir, '..');
  const built = await buildReleasedManagedValues(repoRoot);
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

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
