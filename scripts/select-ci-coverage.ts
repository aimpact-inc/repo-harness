import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, posix } from 'node:path';
import { createHash } from 'node:crypto';
import { discoverPathReferences, loadPathReferences, savePathReferences, sourceKey, type PathReference } from './ci-path-consumers';
import { isDocumentationPath, PROJECTION_DIRECTORY, PROJECTION_MANIFEST, projectionOutputs } from '../src/core/ci/documentation-path';
import { loadTestDurations, planShards } from './select-test-suite';

const DESKTOP_WORKFLOW = '.github/workflows/desktop.yml';

export type CoverageInput = {
  eventName: string; event: unknown; headSha: string; actualHead: string; diffRaw: string | null;
  /** Present for PRs only after the checkout's ordered merge parents were verified. */
  testedBase?: string;
};
export type RawDiffRecord = { path: string; oldMode: string; newMode: string; oldSha: string; newSha: string; status: 'A' | 'M' | 'D' };
export type CoverageSelection = { mode: 'affected' | 'documentation' | 'daily' | 'report' | 'invalid'; reason: string; paths: string[]; records: RawDiffRecord[] };
export type ExcludedReference = { source: string; start: number; end: number; reason: 'resolved-static-import' | 'unchanged-directory-kind'; record?: RawDiffRecord };
export function validSha(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value) && value !== '0'.repeat(40);
}

export function diffBase(eventName: string, event: unknown): unknown {
  const payload = event as any;
  if (eventName === 'pull_request') return payload?.pull_request?.base?.sha;
  return payload?.before;
}
function validPath(path: string): boolean {
  return !path.split('/').some(part => !part || part === '.' || part === '..') && !/[\r\n]/.test(path);
}
export function parseRawDiff(diffRaw: string): RawDiffRecord[] | null {
  if (diffRaw === '') return [];
  if (!diffRaw.endsWith('\0')) return null;
  const fields = diffRaw.slice(0, -1).split('\0');
  if (fields.length % 2) return null;
  const records: RawDiffRecord[] = [];
  const paths = new Set<string>();
  for (let index = 0; index < fields.length; index += 2) {
    const metadata = /^:(\d{6}) (\d{6}) ([0-9a-f]{40}) ([0-9a-f]{40}) ([AMD])$/.exec(fields[index]!);
    const path = fields[index + 1]!;
    if (!metadata || !validPath(path) || paths.has(path)) return null;
    paths.add(path);
    const [, oldMode, newMode, oldSha, newSha, status] = metadata;
    const modes = ['100644', '100755', '120000', '160000'];
    if (status === 'A' ? oldMode !== '000000' || oldSha !== '0'.repeat(40) || !modes.includes(newMode!)
      : status === 'D' ? newMode !== '000000' || newSha !== '0'.repeat(40) || !modes.includes(oldMode!)
      : !modes.includes(oldMode!) || !modes.includes(newMode!)) return null;
    records.push({ path, oldMode: oldMode!, newMode: newMode!, oldSha: oldSha!, newSha: newSha!, status: status as RawDiffRecord['status'] });
  }
  return records;
}

export function selectCoverage(input: CoverageInput): CoverageSelection {
  const result = (mode: CoverageSelection['mode'], reason: string, records: RawDiffRecord[] = []): CoverageSelection =>
    ({ mode, reason, paths: records.map(record => record.path), records });
  const { eventName, event, headSha, actualHead, diffRaw } = input;
  if (!validSha(headSha) || headSha !== actualHead) return result('invalid', 'checkout-mismatch');
  if (eventName === 'schedule' || eventName === 'workflow_dispatch') return result('daily', 'fixed-main-snapshot');
  if (!['pull_request', 'push', 'local'].includes(eventName)) return result('invalid', 'unknown-event');
  if (!validSha(diffBase(eventName, event))) return result('invalid', 'invalid-diff-endpoint');
  if (eventName === 'pull_request' && !validSha(input.testedBase)) return result('invalid', 'pull-request-base-unverified');
  if (eventName === 'local' && diffRaw === '') return result('affected', 'complete-diff');
  if (diffRaw === null || !diffRaw) return result('invalid', 'diff-unavailable-or-empty');
  const records = parseRawDiff(diffRaw);
  return records ? result(eventName === 'push' ? 'report' : 'affected', 'complete-diff', records) : result('invalid', 'invalid-diff');
}

/** The actual import graph and static-specifier proof use the same path
 * candidates, including exact files and directory index modules. */
function importCandidates(file: string, specifier: string): string[] {
  const path = posix.normalize(posix.join(dirname(file), specifier));
  return [path, `${path}.ts`, `${path}.tsx`, `${path}/index.ts`, `${path}/index.tsx`];
}

/** Imports and exact paths propagate; directory content edges apply to direct changes only. */
export async function selectAffectedTests(paths: readonly string[], sources: ReadonlyMap<string, string>, documentationConsumers: readonly string[], previousSources: ReadonlyMap<string, string> = new Map()): Promise<string[]> {
  const result = await analyzeAffectedTests(paths, sources, documentationConsumers, previousSources);
  if (result.uncovered.length) throw new Error(`Affected coverage is unknown for: ${result.uncovered.join(', ')}. Add the actual consumer regression; do not substitute a skipped/full-suite pass.`);
  return result.tests;
}

/** Every CI test job sources this runner. */
const CI_TEST_RUNNER = 'scripts/lib/ci-run-tests.sh';

/** The bunfig test preloads run in every test process. Empty when bunfig.toml is absent or names none. */
export function configuredTestPreloads(sources: ReadonlyMap<string, string>): string[] {
  const preload = (Bun.TOML.parse(sources.get('bunfig.toml') ?? '') as any)?.test?.preload;
  if (preload === undefined) return [];
  if (!Array.isArray(preload) || preload.some((path: unknown) => typeof path !== 'string' || !validPath(path.replace(/^\.\//, '')))) throw new Error('Test selection requires test preloads');
  return preload.map((path: string) => path.replace(/^\.\//, ''));
}

export async function analyzeAffectedTests(paths: readonly string[], sources: ReadonlyMap<string, string>, documentationConsumers: readonly string[], previousSources: ReadonlyMap<string, string> = new Map(), outputs: ReadonlySet<string> = new Set(), records: readonly RawDiffRecord[] = []) {
  const files = [...sources.keys()];
  const allTests = files.filter(file => /^tests\/.*\.test\.tsx?$/.test(file)).sort();
  const globalInputs = localImportClosure(configuredTestPreloads(sources), sources).add(CI_TEST_RUNNER);
  if (previousSources.size) {
    const baseSources = new Map([...sources, ...previousSources]);
    for (const path of localImportClosure(configuredTestPreloads(baseSources), baseSources)) globalInputs.add(path);
  }
  const fullReasons = paths.filter(path => ['package.json', 'bun.lock', 'bunfig.toml', 'tsconfig.json'].includes(path) || globalInputs.has(path));
  const reverse = new Map<string, Set<string>>();
  const data = new Map<string, Set<string>>();
  const excluded = new Map<string, ExcludedReference[]>();
  // A same-mode ordinary tracked file at the same path in both exact Git
  // endpoints proves its ancestor directories exist as trees on both sides.
  // Local/untracked/unknown/symlink/type/mode/rename changes retain coverage.
  const contentOnly = new Map(records.filter(record => record.status === 'M'
    && ['100644', '100755'].includes(record.oldMode) && record.oldMode === record.newMode
    && validSha(record.oldSha) && validSha(record.newSha) && record.oldSha !== record.newSha
    && sources.has(record.path) && previousSources.has(record.path)).map(record => [record.path, record]));
  const exclude = (dependency: string, consumer: string, source: string, reference: PathReference, reason: ExcludedReference['reason'], record?: RawDiffRecord) => {
    const key = dependency + '\0' + consumer;
    const entries = excluded.get(key) ?? [];
    entries.push({ source: sourceKey(consumer, source), start: reference.start, end: reference.end, reason, ...(record ? { record } : {}) });
    excluded.set(key, entries);
  };
  const add = (graph: Map<string, Set<string>>, dependency: string, consumer: string) => {
    if (dependency === consumer) return;
    const entries = graph.get(dependency) ?? new Set<string>(); entries.add(consumer); graph.set(dependency, entries);
  };
  const candidates = new Set([...files, ...paths, ...previousSources.keys()]);
  const references = new Map<string, Map<string, boolean>>();
  const rootedReferences = new Map<string, Map<string, boolean>>();
  const reference = (index: typeof references, key: string, dependency: string, directory: boolean) => {
    const entries = index.get(key) ?? new Map<string, boolean>(); entries.set(dependency, directory); index.set(key, entries);
  };
  for (const dependency of candidates) {
    reference(references, dependency, dependency, false);
    reference(rootedReferences, dependency, dependency, false);
    const parts = dependency.split('/');
    for (let i = 1; i < parts.length; i++) {
      reference(references, parts.slice(0, i).join('/'), dependency, true);
      reference(rootedReferences, parts.slice(0, i).join('/'), dependency, true);
      if (parts.at(-1)!.includes('.')) reference(references, parts.slice(i).join('/'), dependency, false);
    }
  }
  const pathReferences = await discoverPathReferences([...sources, ...previousSources]);
  for (const [file, source] of [...sources, ...previousSources]) {
    if (!/\.[cm]?[jt]sx?$/.test(file)) continue;
    const imports = new Bun.Transpiler({ loader: file.endsWith('x') ? 'tsx' : 'ts', tsconfig: { compilerOptions: { jsx: 'react' } } }).scanImports(source.replace(/^#![^\n]*$/gm, '')).map(entry => entry.path);
    for (const raw of imports) {
      for (const dependency of importCandidates(file, raw)) {
        if (candidates.has(dependency)) add(reverse, dependency, file);
      }
    }
    for (const entry of pathReferences.get(sourceKey(file, source)) ?? []) {
      const wildcard = entry.path.indexOf('*');
      const literal = wildcard >= 0 ? entry.path.slice(0, wildcard).replace(/\/$/, '') : entry.path;
      if (!literal) continue;
      // Static import specifiers are already resolved by the real import
      // graph above. Only an unambiguous existing module target can remove
      // its duplicate filesystem aliases; an unresolved/ambiguous one keeps
      // the old conservative path edges.
      const moduleTargets = entry.operation === 'module' && entry.specifier !== undefined
        ? importCandidates(file, entry.specifier).filter(path => candidates.has(path)) : [];
      const target = moduleTargets[0];
      const resolvedModule = moduleTargets.length === 1 && target !== undefined && sources.has(target)
        && (!paths.includes(target) || previousSources.has(target)) && reverse.get(target)?.has(file);
      for (const [dependency, directory] of (entry.rooted ? rootedReferences : references).get(literal) ?? []) {
        if (directory && entry.operation === 'constructed') continue;
        if (resolvedModule) {
          exclude(dependency, file, source, entry, 'resolved-static-import');
          continue;
        }
        const proof = directory && entry.operation === 'metadata-kind' ? contentOnly.get(dependency) : undefined;
        if (proof) {
          exclude(dependency, file, source, entry, 'unchanged-directory-kind', proof);
          continue;
        }
        add(directory && entry.operation !== 'execute' ? data : reverse, dependency, file);
      }
      if (entry.rooted || resolvedModule) continue;
      const relativePath = posix.normalize(posix.join(dirname(file), literal));
      for (const dependency of [relativePath, `${relativePath}.ts`, `${relativePath}.tsx`, `${relativePath}/index.ts`, `${relativePath}/index.tsx`]) {
        if (candidates.has(dependency)) add(reverse, dependency, file);
      }
    }
  }
  const dailyInputs = discoverDailyInputs(sources);
  const tests = new Set<string>();
  const uncovered: string[] = [], dailyOnly: string[] = [], retired: string[] = [];
  for (const path of paths) {
    // A projection output selects no test by name, and it needs no coverage of its own.
    if (outputs.has(path)) continue;
    if (isDocumentationPath(path)) { for (const test of documentationConsumers) if (sources.has(test)) tests.add(test); continue; }
    if (fullReasons.includes(path)) continue;
    // Eval fixtures are inputs to the eval suite; a rename or deletion must run it.
    if (path.startsWith('evals/fixtures/')) {
      if (sources.has('tests/run-skill-evals.test.ts')) tests.add('tests/run-skill-evals.test.ts');
      else uncovered.push(path);
      continue;
    }
    // desktop/ is a separate NSH app that .github/workflows/desktop.yml checks on each PR that
    // changes it; no root test reaches it. Without that workflow it stays uncovered.
    if (path.startsWith('desktop/') || path === DESKTOP_WORKFLOW) {
      if (!sources.has(DESKTOP_WORKFLOW)) uncovered.push(path);
      continue;
    }
    const seen = new Set([path]); const queue = [path]; let covered = false;
    for (const consumer of data.get(path) ?? []) if (!seen.has(consumer)) { seen.add(consumer); queue.push(consumer); }
    for (let i = 0; i < queue.length; i++) {
      const consumer = queue[i]!;
      if (/^tests\/.*\.test\.tsx?$/.test(consumer) && sources.has(consumer)) { tests.add(consumer); covered = true; }
      for (const next of reverse.get(consumer) ?? []) if (!seen.has(next)) { seen.add(next); queue.push(next); }
    }
    if (covered || path.startsWith('docs/images/')) continue;
    if (previousSources.has(path) && !sources.has(path) && [...seen].some(file => /^tests\/.*\.test\.tsx?$/.test(file) && previousSources.has(file)) && [...seen].every(file => !sources.has(file))) { retired.push(path); continue; }
    if (dailyInputs.has(path)) { dailyOnly.push(path); continue; }
    // Deleted skill-routing evidence has no runtime consumer: reports, matrices
    // and probes are inputs to an explicit eval command, not source code.
    // Retire the deletion instead of demanding a test edge. The non-code guard
    // keeps a deleted script or test under the same prefix fail-closed.
    if (previousSources.has(path) && !sources.has(path) && path.startsWith('evals/skill-routing/') && !/\.[cm]?[jt]sx?$/.test(path)) { retired.push(path); continue; }
    // Deleted TLA+ specification files are non-code inputs to the retired manual TLA check.
    if (previousSources.has(path) && !sources.has(path) && path.startsWith('specs/tla/') && /\.(?:tla|cfg)$/.test(path)) { retired.push(path); continue; }
    uncovered.push(path);
  }
  return { graph: { reverse, data, excluded }, tests: fullReasons.length ? allTests : [...tests].sort(), uncovered, dailyOnly, retired, fullReasons };
}

/** Explicit daily commands are evidence of deferred execution, never a claimed PR pass. */
export function discoverDailyInputs(sources: ReadonlyMap<string, string>): Set<string> {
  const script = sources.get('scripts/check-ci.sh') ?? '';
  const start = script.indexOf('if [[ "$lane" == all || "$lane" == functional ]]');
  if (start < 0) return new Set();
  const inputs = new Set<string>();
  let depth = 0;
  // Only command-position control words count. Do not scan past the closing fi,
  // including a command on the same line. Ignore quoted text and comments.
  const code = script.slice(start).replace(/"(?:\\.|[^"\\])*"|'[^']*'|#[^\n]*/g, '');
  for (const statement of code.split(/[;\n]/)) {
    const command = statement.trim().replace(/^(?:then|else)\s+/, '');
    if (/^if\b/.test(command)) depth++;
    if (/^fi\b/.test(command) && --depth === 0) return inputs;
    for (const match of command.matchAll(/(?:^|\s)(?:bash|bun)\s+(scripts\/[\w/.-]+\.(?:sh|ts))/g)) {
      if (sources.has(match[1]!)) inputs.add(match[1]!);
    }
  }
  return new Set();
}

/** Resolve only real local imports. A root pulls in every repo-local module it imports. */
export function localImportClosure(roots: readonly string[], sources: ReadonlyMap<string, string>): Set<string> {
  const seen = new Set(roots);
  const queue = [...roots];
  for (let index = 0; index < queue.length; index++) {
    const file = queue[index]!;
    const source = sources.get(file);
    if (source === undefined) throw new Error(`Import closure requires source: ${file}`);
    // Data imports such as JSON schemas are trigger inputs with no imports of their own.
    if (!/\.[cm]?[jt]sx?$/.test(file)) continue;
    const imports = new Bun.Transpiler({ loader: file.endsWith('x') ? 'tsx' : 'ts' }).scanImports(source.replace(/^#![^\n]*$/gm, ''));
    for (const entry of imports) {
      if (!entry.path.startsWith('.')) continue;
      const base = posix.normalize(posix.join(dirname(file), entry.path));
      const dependency = [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`].find(path => sources.has(path));
      if (!dependency) throw new Error(`Unresolved local import: ${file} -> ${entry.path}`);
      if (seen.has(dependency)) continue;
      seen.add(dependency); queue.push(dependency);
    }
  }
  return seen;
}

/** Every input of the path parse: the analyzer's local import closure and the lockfile that pins the TypeScript parser. */
export function pathAnalyzerFingerprint(sources: ReadonlyMap<string, string>): string {
  const hash = createHash('sha256');
  for (const file of [...localImportClosure(['scripts/ci-path-consumers.ts'], sources), 'bun.lock'].sort()) {
    const source = sources.get(file);
    if (source === undefined) throw new Error(`Path reference cache requires source: ${file}`);
    hash.update(`${file}\0${source}\0`);
  }
  return hash.digest('hex');
}

function git(args: string[]): string {
  const result = spawnSync('git', args, { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr || `git ${args[0]} failed`);
  return result.stdout;
}
/** A pull_request workflow tests the immutable GitHub merge candidate, not
 * the event's possibly stale base, a moving main ref, or the PR head alone.
 * Only a proved first parent is a safe diff/previous-source endpoint. */
export function testedPullRequestBase(event: unknown, headSha: string, actualHead: string, ref: string | undefined): string {
  if (!validSha(headSha) || actualHead !== headSha) throw new Error('checkout-mismatch');
  const payload = event as any;
  const number = payload?.number;
  const pr = payload?.pull_request;
  const eventBase = pr?.base?.sha, eventHead = pr?.head?.sha;
  if (!Number.isSafeInteger(number) || number < 1 || (pr?.number !== undefined && pr.number !== number)
    || !validSha(eventBase) || !validSha(eventHead) || eventBase === eventHead
    || ref !== `refs/pull/${number}/merge`) throw new Error('pull-request-identity-unverified');

  let parents: string[];
  try {
    parents = git(['rev-list', '--parents', '-n', '1', headSha]).trim().split(/\s+/);
  } catch {
    throw new Error('pull-request-merge-parents-unverified');
  }
  const [candidate, first, second] = parents;
  if (parents.length !== 3 || candidate !== headSha || !validSha(first) || !validSha(second)
    || first === second || first === headSha || second === headSha || second !== eventHead) {
    throw new Error('pull-request-merge-parents-unverified');
  }
  try {
    // Shallow, missing, or rewritten objects cannot furnish proof.
    if (git(['rev-parse', '--verify', `${first}^{commit}`]).trim() !== first
      || git(['rev-parse', '--verify', `${second}^{commit}`]).trim() !== second) {
      throw new Error('missing merge parent');
    }
  } catch {
    throw new Error('pull-request-merge-parents-unverified');
  }
  try {
    git(['merge-base', '--is-ancestor', eventBase, first]);
  } catch {
    throw new Error('pull-request-base-ancestry-unverified');
  }
  return first;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const local = args.length === 2 && args[0] === '--base' && !!args[1] && !args[1].startsWith('-');
  if (args.length && !local) throw new Error('Usage: select-ci-coverage.ts [--base <git-ref>]');
  const actualHead = git(['rev-parse', 'HEAD']).trim();
  const eventName = local ? 'local' : process.env.GITHUB_EVENT_NAME ?? '';
  const headSha = local ? actualHead : process.env.GITHUB_SHA ?? '';
  const event = local ? { before: git(['rev-parse', '--verify', `${args[1]}^{commit}`]).trim() }
    : JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH!, 'utf8'));
  const eventBase = diffBase(eventName, event);
  const base = eventName === 'pull_request' ? testedPullRequestBase(event, headSha, actualHead, process.env.GITHUB_REF) : eventBase;
  const testedBase = eventName === 'pull_request' && validSha(base) ? base : undefined;
  const diffRaw = validSha(base) && validSha(headSha) && actualHead === headSha
    ? git(['diff', '--raw', '--no-abbrev', '--no-renames', '-z', base, ...(local ? [] : [headSha]), '--']) : null;
  const input = { eventName, event, headSha, actualHead, diffRaw, testedBase };
  const selection = selectCoverage(input);
  if (selection.mode === 'invalid') throw new Error(selection.reason);
  if (selection.mode === 'daily' && process.env.GITHUB_REF !== 'refs/heads/main') throw new Error('Daily validation requires the fixed main snapshot');
  if (selection.mode === 'affected' && local) {
    const untracked = git(['ls-files', '--others', '--exclude-standard', '--exclude=.ci-affected-tests.json', '-z']).split('\0').filter(Boolean);
    if (untracked.some(path => !validPath(path))) throw new Error('invalid-diff');
    selection.paths = [...new Set([...selection.paths, ...untracked])];
  }
  // A mixed diff keeps every documentation consumer. A documentation-only diff runs the tests that
  // name a changed document; with none, it runs no build or test job. A test that only may read
  // any document (a child process in the checkout root) runs in the daily suite.
  let documentationConsumers: string[] = [];
  // A projection output counts as documentation only when no code path joins it, and no test is
  // selected for it by name. A missing or invalid manifest stops the selection.
  const outputs = selection.mode === 'affected' && selection.paths.some(path => path.startsWith(PROJECTION_DIRECTORY))
    ? projectionOutputs(readFileSync(PROJECTION_MANIFEST, 'utf8')) : new Set<string>();
  const documentsOnly = selection.paths.length > 0 && selection.paths.every(path => isDocumentationPath(path) || outputs.has(path));
  if (selection.mode === 'affected' && (documentsOnly || selection.paths.some(path => isDocumentationPath(path) && !outputs.has(path)))) {
    const { discoverDocumentationReaders, namedDocumentReaders } = await import('./ci-documentation-consumers');
    // Changed paths add the base-tree documents that the head no longer has, so a deletion keeps its readers.
    const tracked = git(['ls-files', '-z']).split('\0').filter(isDocumentationPath);
    const readers = await discoverDocumentationReaders(process.cwd(), new Set([...tracked, ...selection.paths.filter(isDocumentationPath)]));
    documentationConsumers = documentsOnly ? namedDocumentReaders(readers, selection.paths.filter(path => !outputs.has(path))) : [...readers.keys()];
    if (!documentationConsumers.length && documentsOnly) selection.mode = 'documentation';
  }
  // The push-to-main run fills the cache that PR runs restore; it runs no test.
  const referenceCache = process.env.CI_PATH_REFERENCE_CACHE;
  if (selection.mode === 'affected' || (selection.mode === 'report' && referenceCache)) {
    const sources = new Map<string, string>();
    for (const file of git(['ls-files', ...(local ? ['--cached', '--others', '--exclude-standard', '--exclude=.ci-affected-tests.json'] : []), '-z']).split('\0').filter(Boolean)) if (existsSync(file)) {
      try { sources.set(file, readFileSync(file, 'utf8')); } catch { /* directories/submodules are validated by their consumer */ }
    }
    const previousSources = new Map<string, string>();
    const analyzer = referenceCache ? pathAnalyzerFingerprint(sources) : '';
    if (referenceCache) console.log(`Loaded ${loadPathReferences(referenceCache, analyzer)} cached path-reference entries`);
    if (selection.mode === 'report') await discoverPathReferences([...sources]);
    else {
      for (const file of selection.paths) {
        const old = spawnSync('git', ['show', `${base}:${file}`], { encoding: 'utf8' });
        if (old.status === 0) previousSources.set(file, old.stdout);
      }
      const coverage = await analyzeAffectedTests(selection.paths, sources, documentationConsumers, previousSources, outputs, local ? [] : selection.records);
      if (coverage.uncovered.length) throw new Error(`Affected coverage is unknown for: ${coverage.uncovered.join(', ')}`);
      for (const path of coverage.dailyOnly) console.log(`daily-only=${path}; not verified by this PR`);
      const tests = coverage.tests;
      // The shard plan is the selection: each verify shard runs one array, and no shard computes a split.
      const total = Number(process.env.CI_SHARD_TOTAL ?? '1');
      const durations = loadTestDurations();
      const plan = planShards(tests, durations, total);
      writeFileSync('.ci-affected-tests.json', JSON.stringify(plan));
      console.log(`Selected ${tests.length} affected tests for ${selection.paths.length} changed paths`);
      console.log(`Test durations: ${durations ? `${Object.keys(durations).length} recorded files` : 'no table; equal weights'}`);
      for (const [index, files] of plan.entries()) console.log(`shard ${index}/${total}: ${files.length} files${files.length ? `: ${files.join(' ')}` : ''}`);
    }
    if (referenceCache) savePathReferences(referenceCache, analyzer, [...sources, ...previousSources]);
  }
  console.log(`mode=${selection.mode}\nreason=${selection.reason}\nhead=${headSha}\nbase=${base ?? headSha}`);
  if (eventName === 'pull_request') console.log(`event_base=${eventBase}`);
  if (!local) appendFileSync(process.env.GITHUB_OUTPUT!, `mode=${selection.mode}\nsha=${headSha}\n`);
}
