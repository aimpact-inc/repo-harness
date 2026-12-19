import { createHash } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeSync,
  type Stats,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isPathInside } from '../path-containment';
import { ensureSelfIgnoringDirectory } from '../self-ignoring-directory';
import { gitExecFileSync } from '../git/runner';
import type { ArtifactCardV1 } from '../../core/board/cards';
import {
  PAGE_GENERATOR_META,
  PAGE_MAX_BYTES,
  PAGE_MAX_VERSIONS,
  PAGE_PROTOCOL,
  PAGE_KIND,
  PageError,
  artifactCardForPage,
  decodePageVersion,
  pageMetaFileName,
  pagePublishedPath,
  pageRelativePath,
  pageVersionFileName,
  parsePageName,
  parsePageVersion,
  renderPageShell,
  type PageVersionV1,
} from '../../core/operator/pages';

export interface SavedPageV1 {
  readonly page: PageVersionV1;
  readonly card: ArtifactCardV1;
}

export interface PageWithHtmlV1 extends SavedPageV1 {
  readonly html: string;
}

export interface PageSummaryV1 {
  readonly name: string;
  readonly versions: readonly PageVersionV1[];
  readonly latest: PageVersionV1;
}

export interface PublishPageInputV1 {
  readonly name: string;
  readonly version?: number;
  readonly branch?: string;
  readonly owner?: string;
}

export interface PublishedPageV1 {
  readonly page: PageVersionV1;
  readonly card: ArtifactCardV1;
  readonly branch: string;
  readonly commit: string;
  readonly base_commit: string;
  readonly path: string;
  readonly ownership: { readonly node_path: string; readonly owner_id: string } | null;
}

interface StoreLocation {
  readonly repo: string;
  readonly artifacts: string;
}

const VERSION_ENTRY = /^v(\d{4})\.(html|json)$/u;

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function requireDirectory(path: string, label: string): void {
  const stat = lstatOrNull(path);
  if (stat === null) return;
  if (stat.isSymbolicLink()) throw new PageError('page_store_unsafe', `${label} is a symbolic link; rh page refuses to leave the repository`);
  if (!stat.isDirectory()) throw new PageError('page_store_unsafe', `${label} is not a directory`);
}

function resolveStoreRootReadOnly(repoRoot: string): StoreLocation | null {
  const repo = realpathSync(repoRoot);
  const harness = join(repo, '.repo-harness');
  if (lstatOrNull(harness) === null) return null;
  requireDirectory(harness, '.repo-harness');
  const artifacts = join(harness, 'artifacts');
  if (lstatOrNull(artifacts) === null) return null;
  requireDirectory(artifacts, '.repo-harness/artifacts');
  const real = realpathSync(artifacts);
  if (real !== artifacts || !isPathInside(repo, real)) {
    throw new PageError('page_store_unsafe', '.repo-harness/artifacts escapes the repository');
  }
  return { repo, artifacts: real };
}

function ensureStoreRoot(repoRoot: string): StoreLocation {
  const repo = realpathSync(repoRoot);
  const harness = join(repo, '.repo-harness');
  const harnessStat = lstatOrNull(harness);
  if (harnessStat === null) mkdirSync(harness, { mode: 0o700 });
  else requireDirectory(harness, '.repo-harness');
  const artifacts = join(harness, 'artifacts');
  const artifactsStat = lstatOrNull(artifacts);
  if (artifactsStat !== null) requireDirectory(artifacts, '.repo-harness/artifacts');
  else {
    try {
      ensureSelfIgnoringDirectory(artifacts);
    } catch (error) {
      throw new PageError('page_store_unsafe', error instanceof Error ? error.message : String(error));
    }
  }
  requireDirectory(artifacts, '.repo-harness/artifacts');
  const real = realpathSync(artifacts);
  if (real !== artifacts || !isPathInside(repo, real)) {
    throw new PageError('page_store_unsafe', '.repo-harness/artifacts escapes the repository');
  }
  return { repo, artifacts: real };
}

function pageDirectoryReadOnly(store: StoreLocation, name: string): string | null {
  const directory = join(store.artifacts, name);
  const stat = lstatOrNull(directory);
  if (stat === null) return null;
  if (stat.isSymbolicLink()) throw new PageError('page_store_unsafe', `page directory ${name} is a symbolic link`);
  if (!stat.isDirectory()) throw new PageError('page_store_unsafe', `page directory ${name} is not a directory`);
  const real = realpathSync(directory);
  if (real !== directory || !isPathInside(store.artifacts, real)) {
    throw new PageError('page_store_unsafe', `page directory ${name} escapes the page store`);
  }
  return directory;
}

function ensurePageDirectory(store: StoreLocation, name: string): string {
  const directory = join(store.artifacts, name);
  const stat = lstatOrNull(directory);
  if (stat === null) mkdirSync(directory, { mode: 0o700 });
  else {
    if (stat.isSymbolicLink()) throw new PageError('page_store_unsafe', `page directory ${name} is a symbolic link`);
    if (!stat.isDirectory()) throw new PageError('page_store_unsafe', `page directory ${name} is not a directory`);
  }
  const real = realpathSync(directory);
  if (real !== directory || !isPathInside(store.artifacts, real)) {
    throw new PageError('page_store_unsafe', `page directory ${name} escapes the page store`);
  }
  return directory;
}

function readRegularFile(path: string, maxBytes: number): Buffer {
  const stat = lstatOrNull(path);
  if (stat === null) throw new PageError('page_not_found', 'page version files are missing');
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new PageError('page_store_unsafe', 'page store entry is not a regular file');
  }
  const bytes = readFileSync(path);
  if (bytes.length > maxBytes) {
    throw new PageError(bytes.length > PAGE_MAX_BYTES ? 'page_content_too_large' : 'page_store_invalid', 'page store entry exceeds its size bound');
  }
  return bytes;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function writeExclusive(path: string, bytes: Uint8Array): void {
  let fd: number | undefined;
  let created = false;
  try {
    fd = openSync(path, 'wx', 0o600);
    created = true;
    writeSync(fd, bytes);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    if (created) unlinkSync(path);
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new PageError('page_store_invalid', 'target page file already exists; rh page never overwrites a file it did not write');
    }
    if (error instanceof PageError) throw error;
    throw new PageError('page_store_invalid', error instanceof Error ? error.message : String(error));
  }
}

interface VersionScan {
  readonly versions: readonly PageVersionV1[];
  readonly maxUsed: number;
}

function readStoredVersion(directory: string, name: string, version: number): PageWithHtmlV1 | null {
  const htmlPath = join(directory, pageVersionFileName(version));
  const metaPath = join(directory, pageMetaFileName(version));
  if (lstatOrNull(htmlPath) === null || lstatOrNull(metaPath) === null) return null;
  const metaBytes = readRegularFile(metaPath, 64 * 1024);
  const htmlBytes = readRegularFile(htmlPath, PAGE_MAX_BYTES);
  let parsed: unknown;
  try {
    parsed = JSON.parse(metaBytes.toString('utf8'));
  } catch {
    throw new PageError('page_store_invalid', 'page metadata is not valid JSON');
  }
  const page = decodePageVersion(parsed);
  if (page.name !== name || page.version !== version || page.path !== pageRelativePath(name, version)) {
    throw new PageError('page_store_invalid', 'page metadata does not match its version path');
  }
  if (htmlBytes.length !== page.size_bytes || sha256Hex(htmlBytes) !== page.sha256) {
    throw new PageError('page_store_invalid', 'page version does not match its metadata');
  }
  const html = htmlBytes.toString('utf8');
  if (!html.includes(PAGE_GENERATOR_META)) throw new PageError('page_store_invalid', 'page version is not in the rh CSP shell');
  return { page, html, card: artifactCardForPage(page) };
}

function scanVersions(directory: string, name: string): VersionScan {
  let entries: string[];
  try {
    entries = readdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { versions: [], maxUsed: 0 };
    throw new PageError('page_store_invalid', error instanceof Error ? error.message : String(error));
  }
  const used = new Set<number>();
  for (const entry of entries) {
    const match = VERSION_ENTRY.exec(entry);
    if (match !== null) used.add(Number(match[1]));
  }
  const versions: PageVersionV1[] = [];
  let maxUsed = 0;
  for (const version of [...used].sort((left, right) => left - right)) {
    maxUsed = Math.max(maxUsed, version);
    try {
      const stored = readStoredVersion(directory, name, version);
      if (stored !== null) versions.push(stored.page);
    } catch {
      // A foreign or damaged entry with our file-name shape is never touched.
    }
  }
  return { versions, maxUsed };
}

export function savePage(repoRoot: string, input: {
  readonly name: string;
  readonly html: string;
  readonly title?: string;
  readonly now?: () => string;
}): SavedPageV1 {
  const name = parsePageName(input.name);
  if (typeof input.html !== 'string') throw new PageError('page_store_invalid', 'page HTML is required');
  const title = (input.title ?? name).trim();
  if (title === '') throw new PageError('page_store_invalid', 'page title is required');
  const shell = renderPageShell({ title, body: input.html });
  const htmlBytes = Buffer.from(shell, 'utf8');
  if (htmlBytes.length > PAGE_MAX_BYTES) throw new PageError('page_content_too_large', `page version exceeds ${PAGE_MAX_BYTES} bytes`);
  const store = ensureStoreRoot(repoRoot);
  const directory = ensurePageDirectory(store, name);
  const scan = scanVersions(directory, name);
  if (scan.versions.length >= PAGE_MAX_VERSIONS) {
    throw new PageError('page_version_limit', `page ${name} already has ${PAGE_MAX_VERSIONS} versions; rh page refuses another version`);
  }
  const version = scan.maxUsed + 1;
  if (version > 9999) throw new PageError('page_store_invalid', 'page version namespace is exhausted');
  const page: PageVersionV1 = Object.freeze({
    protocol: PAGE_PROTOCOL,
    kind: PAGE_KIND,
    name,
    version,
    title,
    size_bytes: htmlBytes.length,
    sha256: sha256Hex(htmlBytes),
    path: pageRelativePath(name, version),
    created_at: (input.now ?? (() => new Date().toISOString()))(),
  });
  const meta = Buffer.from(`${JSON.stringify(page, null, 2)}\n`, 'utf8');
  writeExclusive(join(directory, pageVersionFileName(version)), htmlBytes);
  try {
    writeExclusive(join(directory, pageMetaFileName(version)), meta);
  } catch (error) {
    // The HTML file was written by this call and has no metadata; remove only our own file.
    try { unlinkSync(join(directory, pageVersionFileName(version))); } catch {}
    throw error;
  }
  return { page, card: artifactCardForPage(page) };
}

export function readPageVersion(repoRoot: string, nameInput: string, versionInput?: number): PageWithHtmlV1 {
  const name = parsePageName(nameInput);
  const store = resolveStoreRootReadOnly(repoRoot);
  if (store === null) throw new PageError('page_not_found', `page ${name} does not exist`);
  const directory = pageDirectoryReadOnly(store, name);
  if (directory === null) throw new PageError('page_not_found', `page ${name} does not exist`);
  const scan = scanVersions(directory, name);
  if (versionInput === undefined) {
    if (scan.versions.length === 0) throw new PageError('page_not_found', `page ${name} has no stored versions`);
    const latest = scan.versions.reduce((best, page) => page.version > best.version ? page : best, scan.versions[0]!);
    const stored = readStoredVersion(directory, name, latest.version);
    if (stored === null) throw new PageError('page_not_found', `page ${name} version ${latest.version} is missing`);
    return stored;
  }
  const version = parsePageVersion(versionInput);
  if (!scan.versions.some(page => page.version === version)) {
    throw new PageError('page_not_found', `page ${name} version ${version} does not exist`);
  }
  const stored = readStoredVersion(directory, name, version);
  if (stored === null) throw new PageError('page_not_found', `page ${name} version ${version} is missing`);
  return stored;
}

export function listPages(repoRoot: string): readonly PageSummaryV1[] {
  const store = resolveStoreRootReadOnly(repoRoot);
  if (store === null) return [];
  const names = readdirSync(store.artifacts)
    .filter(entry => !entry.startsWith('.'))
    .sort();
  const pages: PageSummaryV1[] = [];
  for (const name of names) {
    let validName: string;
    try { validName = parsePageName(name); } catch { continue; }
    let directory: string | null;
    try {
      directory = pageDirectoryReadOnly(store, validName);
    } catch {
      continue;
    }
    if (directory === null) continue;
    let scan: VersionScan;
    try { scan = scanVersions(directory, validName); } catch { continue; }
    if (scan.versions.length === 0) continue;
    const latest = scan.versions.reduce((best, page) => page.version > best.version ? page : best, scan.versions[0]!);
    pages.push({ name: validName, versions: scan.versions, latest });
  }
  return pages;
}

function gitText(repoRoot: string, args: readonly string[], env?: NodeJS.ProcessEnv): string {
  try {
    const output = gitExecFileSync(['-C', repoRoot, ...args], {
      encoding: 'utf8',
      ...(env === undefined ? {} : { env }),
    });
    return output.trim();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new PageError('page_publish_failed', `git ${args[0] ?? ''} failed: ${detail}`);
  }
}

function gitBlobSync(repoRoot: string, content: string | Buffer): string {
  try {
    const output = gitExecFileSync(['-C', repoRoot, 'hash-object', '-w', '--stdin'], {
      input: content,
      encoding: 'utf8',
    });
    return output.trim();
  } catch (error) {
    throw new PageError('page_publish_failed', `git hash-object failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

interface ModelNode {
  readonly path: string;
  readonly id: string;
  readonly content: string;
  readonly includes: readonly string[];
}

function parseSourceInclude(content: string): { lines: string[]; includeIndex: number; indent: number; patterns: string[]; lastItemIndex: number } | null {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const sourceIndex = lines.findIndex(line => /^source:\s*$/u.test(line));
  if (sourceIndex === -1) return null;
  let includeIndex = -1;
  let includeIndent = 0;
  for (let index = sourceIndex + 1; index < lines.length; index++) {
    const line = lines[index]!;
    if (line.trim() !== '' && !/^\s/u.test(line)) break;
    const match = /^(\s*)include:\s*(.*)$/u.exec(line);
    if (match !== null) {
      if (match[2]!.trim() !== '') return null;
      includeIndex = index;
      includeIndent = match[1]!.length;
      break;
    }
  }
  if (includeIndex === -1) return null;
  const patterns: string[] = [];
  let itemIndent = includeIndent + 2;
  let lastItemIndex = includeIndex;
  for (let index = includeIndex + 1; index < lines.length; index++) {
    const line = lines[index]!;
    if (line.trim() === '') continue;
    const lineIndent = line.match(/^\s*/u)![0].length;
    if (lineIndent <= includeIndent) break;
    const item = /^(\s*)-\s+["']?([^"'#]+?)["']?\s*(?:#.*)?$/u.exec(line);
    if (item !== null) {
      itemIndent = item[1]!.length;
      lastItemIndex = index;
      patterns.push(item[2]!.trim());
      continue;
    }
    const key = /^\s*[A-Za-z0-9_.-]+:\s*/u.exec(line);
    if (key !== null && lineIndent <= itemIndent) break;
  }
  return { lines, includeIndex, indent: includeIndent, patterns, lastItemIndex };
}

function addIncludePattern(content: string, pattern: string): string {
  const parsed = parseSourceInclude(content);
  if (parsed === null) throw new PageError('page_publish_invalid', 'ownership node has no block source.include list');
  if (parsed.patterns.includes(pattern)) return content;
  const newline = content.includes('\r\n') ? '\r\n' : '\n';
  const itemIndentText = parsed.lastItemIndex === parsed.includeIndex
    ? ' '.repeat(parsed.indent + 2)
    : parsed.lines[parsed.lastItemIndex]!.match(/^\s*/u)![0];
  const lines = [...parsed.lines];
  lines.splice(parsed.lastItemIndex + 1, 0, `${itemIndentText}- ${pattern}`);
  return lines.join(newline);
}

function planOwnershipUpdate(repoRoot: string, ownerInput?: string): { nodePath: string; ownerId: string; content: string } | null {
  let nodePaths: string[];
  try {
    nodePaths = gitText(repoRoot, ['ls-tree', '-r', '--name-only', 'HEAD', '--', '.archcontext/model/nodes'])
      .split('\n')
      .filter(path => path.endsWith('.yaml') || path.endsWith('.yml'));
  } catch (error) {
    if (error instanceof PageError && /git ls-tree failed/u.test(error.message)) {
      // A repository without an architecture model has no ownership registry to update.
      return null;
    }
    throw error;
  }
  if (nodePaths.length === 0) return null;
  const nodes: ModelNode[] = nodePaths.sort().map(path => {
    const content = gitText(repoRoot, ['cat-file', 'blob', `HEAD:${path}`]);
    const idMatch = /^id:\s*"?([^"\n]+)"?\s*$/mu.exec(content);
    const parsed = parseSourceInclude(content);
    return {
      path,
      id: idMatch?.[1]?.trim() ?? '',
      content,
      includes: parsed?.patterns ?? [],
    };
  });
  if (nodes.some(node => node.includes.includes('docs/artifacts/**'))) return null;
  const ownerId = ownerInput ?? 'capability.runtime-harness.operator';
  const target = nodes.find(node => node.id === ownerId);
  if (target === undefined) {
    throw new PageError('page_publish_owner_missing', `no architecture node owns docs/artifacts/** and node ${ownerId} does not exist; pass --owner <node-id>`);
  }
  return {
    nodePath: target.path,
    ownerId,
    content: addIncludePattern(target.content, 'docs/artifacts/**'),
  };
}

function validateBranchName(repoRoot: string, branch: string): void {
  if (branch.trim() === '' || branch.startsWith('-')) throw new PageError('page_publish_invalid', 'branch name is invalid');
  try {
    gitExecFileSync(['-C', repoRoot, 'check-ref-format', '--branch', branch], { encoding: 'utf8' });
  } catch {
    throw new PageError('page_publish_invalid', `branch name ${branch} is not valid`);
  }
}

export function publishPage(repoRoot: string, input: PublishPageInputV1): PublishedPageV1 {
  const name = parsePageName(input.name);
  const stored = readPageVersion(repoRoot, name, input.version);
  const base = gitText(repoRoot, ['rev-parse', '--verify', 'HEAD^{commit}']);
  const targetPath = pagePublishedPath(name);
  const branch = input.branch ?? `artifacts/${name}-v${stored.page.version}`;
  validateBranchName(repoRoot, branch);
  let existingRef: string | null = null;
  try { existingRef = gitText(repoRoot, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]); }
  catch { existingRef = null; }
  if (existingRef !== null && existingRef !== '') {
    throw new PageError('page_publish_branch_exists', `branch ${branch} already exists; pass --branch with a new name`);
  }
  const existingTreeEntry = gitText(repoRoot, ['ls-tree', '--name-only', 'HEAD', '--', targetPath]);
  if (existingTreeEntry !== '') {
    const existing = gitText(repoRoot, ['cat-file', 'blob', `HEAD:${targetPath}`]);
    if (!existing.includes(PAGE_GENERATOR_META)) {
      throw new PageError('page_publish_foreign', `${targetPath} exists and was not written by rh page`);
    }
  }
  const worktreeTarget = join(repoRoot, targetPath);
  const worktreeStat = lstatOrNull(worktreeTarget);
  if (worktreeStat !== null) {
    if (worktreeStat.isSymbolicLink() || !worktreeStat.isFile()) {
      throw new PageError('page_publish_foreign', `${targetPath} in the worktree is not a file written by rh page`);
    }
    if (!readFileSync(worktreeTarget, 'utf8').includes(PAGE_GENERATOR_META)) {
      throw new PageError('page_publish_foreign', `${targetPath} in the worktree was not written by rh page`);
    }
  }
  const ownership = planOwnershipUpdate(repoRoot, input.owner);
  const tempDir = mkdtempSync(join(tmpdir(), 'rh-page-publish-'));
  const indexFile = join(tempDir, 'index');
  const gitEnv = { ...process.env, GIT_INDEX_FILE: indexFile };
  try {
    gitText(repoRoot, ['read-tree', base], gitEnv);
    const pageBlob = gitBlobSync(repoRoot, stored.html);
    gitText(repoRoot, ['update-index', '--add', '--cacheinfo', `100644,${pageBlob},${targetPath}`], gitEnv);
    if (ownership !== null) {
      const modelBlob = gitBlobSync(repoRoot, ownership.content);
      gitText(repoRoot, ['update-index', '--add', '--cacheinfo', `100644,${modelBlob},${ownership.nodePath}`], gitEnv);
    }
    const tree = gitText(repoRoot, ['write-tree'], gitEnv);
    const commit = gitText(repoRoot, ['commit-tree', tree, '-p', base, '-m', `docs(artifacts): publish ${name} v${stored.page.version}`], gitEnv);
    gitText(repoRoot, ['update-ref', `refs/heads/${branch}`, commit, ''], gitEnv);
    return {
      page: stored.page,
      card: stored.card,
      branch,
      commit,
      base_commit: base,
      path: targetPath,
      ownership: ownership === null ? null : { node_path: ownership.nodePath, owner_id: ownership.ownerId },
    };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}
