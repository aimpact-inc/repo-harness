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
  writeFileSync,
  type Stats,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { isPathInside } from '../path-containment';
import { ensureSelfIgnoringDirectory } from '../self-ignoring-directory';
import { resolveGitCommonDirectory } from '../git/common-directory';
import { gitExecFileSync } from '../git/runner';
import { runGhText } from '../board/collect-gh';
import { githubRemoteRepository } from '../../core/board/source';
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
  readonly base?: string;
}

export interface PublishedPageV1 {
  readonly page: PageVersionV1;
  readonly card: ArtifactCardV1;
  readonly branch: string;
  readonly commit: string;
  readonly base_commit: string;
  readonly base_branch: string;
  readonly pr_url: string;
  readonly path: string;
  readonly ownership: { readonly node_path: string; readonly owner_id: string } | null;
}

interface StoreLocation {
  readonly repo: string;
  readonly artifacts: string;
}

const VERSION_ENTRY = /^v(\d{4})\.(html|json)$/u;
const PAGE_METADATA_MAX_BYTES = 64 * 1024;

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function writeFailure(error: unknown, label: string): PageError {
  if (error instanceof PageError) return error;
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
    return new PageError('page_store_write_denied', `${label}: the host refused the write`);
  }
  return new PageError('page_store_invalid', label);
}

function primaryCheckout(repoRoot: string): string {
  let commonDir: string;
  try {
    commonDir = resolveGitCommonDirectory(repoRoot);
  } catch {
    throw new PageError('page_repo_missing', 'page store requires a Git worktree');
  }
  if (basename(commonDir) !== '.git') {
    throw new PageError('page_store_not_primary', 'page store requires a primary checkout; bare repositories and separate git directories are refused');
  }
  const primary = realpathSync(dirname(commonDir));
  let top: string;
  let primaryCommon: string;
  try {
    top = realpathSync(gitText(primary, ['rev-parse', '--show-toplevel']));
    primaryCommon = resolveGitCommonDirectory(primary);
  } catch {
    throw new PageError('page_store_not_primary', 'page store requires a primary checkout; the parent of the git common directory is not a worktree');
  }
  if (top !== primary || primaryCommon !== commonDir) {
    throw new PageError('page_store_not_primary', 'page store requires a primary checkout; the parent of the git common directory is not the primary worktree');
  }
  return primary;
}

function requireDirectory(path: string, label: string): void {
  const stat = lstatOrNull(path);
  if (stat === null) return;
  if (stat.isSymbolicLink()) throw new PageError('page_store_unsafe', `${label} is a symbolic link; rh page refuses to leave the repository`);
  if (!stat.isDirectory()) throw new PageError('page_store_unsafe', `${label} is not a directory`);
}

function resolveStoreRootReadOnly(repoRoot: string): StoreLocation | null {
  const repo = primaryCheckout(repoRoot);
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
  const repo = primaryCheckout(repoRoot);
  const harness = join(repo, '.repo-harness');
  const harnessStat = lstatOrNull(harness);
  if (harnessStat === null) {
    try { mkdirSync(harness, { mode: 0o700 }); }
    catch (error) { throw writeFailure(error, 'cannot create .repo-harness in the primary checkout'); }
  } else requireDirectory(harness, '.repo-harness');
  const artifacts = join(harness, 'artifacts');
  requireDirectory(artifacts, '.repo-harness/artifacts');
  try {
    ensureSelfIgnoringDirectory(artifacts);
  } catch (error) {
    throw writeFailure(error, 'cannot guard .repo-harness/artifacts in the primary checkout');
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
  if (stat === null) {
    try { mkdirSync(directory, { mode: 0o700 }); }
    catch (error) { throw writeFailure(error, `cannot create page directory ${name} in the primary checkout`); }
  } else {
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
    writeFileSync(fd, bytes);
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
    throw writeFailure(error, 'cannot write a page version');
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
  const metaBytes = readRegularFile(metaPath, PAGE_METADATA_MAX_BYTES);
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
    throw new PageError('page_store_invalid', 'cannot list stored page versions');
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
  readonly claude_artifact?: PageVersionV1['claude_artifact'];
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
  const page = decodePageVersion({
    protocol: PAGE_PROTOCOL,
    kind: PAGE_KIND,
    name,
    version,
    title,
    size_bytes: htmlBytes.length,
    sha256: sha256Hex(htmlBytes),
    path: pageRelativePath(name, version),
    created_at: (input.now ?? (() => new Date().toISOString()))(),
    ...(input.claude_artifact === undefined ? {} : { claude_artifact: input.claude_artifact }),
  });
  const meta = Buffer.from(`${JSON.stringify(page, null, 2)}\n`, 'utf8');
  if (meta.length > PAGE_METADATA_MAX_BYTES) throw new PageError('page_store_invalid', 'page metadata exceeds its size bound');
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
  return gitOutput(repoRoot, args, env).trim();
}

function gitOutput(repoRoot: string, args: readonly string[], env?: NodeJS.ProcessEnv): string {
  try {
    return gitExecFileSync(['-C', repoRoot, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(env === undefined ? {} : { env }),
    });
  } catch {
    // Git diagnostics can include the remote URL. Report only the failed operation.
    throw new PageError('page_publish_failed', `git ${args[0]} failed`);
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface OwnershipNode {
  readonly path: string;
  readonly content: string;
  readonly doc: Record<string, unknown>;
  readonly id: string;
  readonly source: Record<string, unknown> | null;
  readonly include: readonly string[];
}

function parseOwnershipNode(path: string, content: string): OwnershipNode {
  let raw: unknown;
  try {
    raw = Bun.YAML.parse(content);
  } catch (error) {
    throw new PageError('page_publish_invalid', `ownership node ${path} is not valid YAML: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(raw)) throw new PageError('page_publish_invalid', `ownership node ${path} is not a YAML mapping`);
  const id = typeof raw.id === 'string' ? raw.id : '';
  let source: Record<string, unknown> | null = null;
  let include: string[] = [];
  if (raw.source !== undefined) {
    if (!isRecord(raw.source)) throw new PageError('page_publish_invalid', `ownership node ${path} source is not a mapping`);
    source = raw.source;
    if (source.include !== undefined) {
      if (!Array.isArray(source.include) || source.include.some(item => typeof item !== 'string')) {
        throw new PageError('page_publish_invalid', `ownership node ${path} source.include is not a string list`);
      }
      include = source.include as string[];
    }
  }
  return { path, content, doc: raw, id, source, include };
}

function insertIncludeLine(node: OwnershipNode, pattern: string): string {
  const newline = node.content.includes('\r\n') ? '\r\n' : '\n';
  const lines = node.content.replace(/\r\n/g, '\n').split('\n');
  const sourceIndex = lines.findIndex(line => /^source:\s*$/u.test(line));
  if (sourceIndex < 0) throw new PageError('page_publish_invalid', `ownership node ${node.path} has no block source mapping`);
  let includeIndex = -1;
  let includeIndent = 0;
  for (let index = sourceIndex + 1; index < lines.length; index++) {
    const line = lines[index]!;
    if (line.trim() !== '' && !/^\s/u.test(line)) break;
    const match = /^(\s*)include:\s*$/u.exec(line);
    if (match !== null) {
      includeIndex = index;
      includeIndent = match[1]!.length;
      break;
    }
  }
  if (includeIndex === -1) throw new PageError('page_publish_invalid', `ownership node ${node.path} has no block source.include list`);
  let lastItemIndex = -1;
  let itemIndent = '';
  for (let index = includeIndex + 1; index < lines.length; index++) {
    const line = lines[index]!;
    if (line.trim() === '') continue;
    const indent = line.match(/^\s*/u)![0].length;
    if (indent <= includeIndent) break;
    const item = /^(\s*)-\s+/u.exec(line);
    if (item === null) break;
    lastItemIndex = index;
    itemIndent = item[1]!;
  }
  if (lastItemIndex === -1) throw new PageError('page_publish_invalid', `ownership node ${node.path} has no source.include item to follow`);
  const updated = [...lines];
  updated.splice(lastItemIndex + 1, 0, `${itemIndent}- ${pattern}`);
  return updated.join(newline);
}

function addOwnershipPattern(node: OwnershipNode, pattern: string): string {
  const content = insertIncludeLine(node, pattern);
  const reparsed = parseOwnershipNode(node.path, content);
  const expected = {
    ...node.doc,
    source: { ...(node.source ?? {}), include: [...node.include, pattern] },
  };
  if (!Bun.deepEquals(reparsed.doc, expected)) {
    throw new PageError('page_publish_invalid', `ownership node ${node.path} changed beyond adding ${pattern}`);
  }
  return content;
}

interface OwnershipUpdate {
  readonly nodePath: string;
  readonly ownerId: string;
  readonly content: string | null;
}

function planOwnershipUpdate(repoRoot: string, base: string, ownerInput?: string): OwnershipUpdate | null {
  const nodePaths = gitText(repoRoot, ['ls-tree', '-r', '--name-only', base, '--', '.archcontext/model/nodes'])
    .split('\n')
    .filter(path => path.endsWith('.yaml') || path.endsWith('.yml'));
  if (nodePaths.length === 0) return null;
  const nodes = nodePaths.sort().map(path => parseOwnershipNode(
    path,
    gitOutput(repoRoot, ['cat-file', 'blob', `${base}:${path}`]),
  ));
  const existing = nodes.find(node => node.include.includes('docs/artifacts/**'));
  if (existing !== undefined) {
    return { nodePath: existing.path, ownerId: existing.id || existing.path, content: null };
  }
  const ownerId = ownerInput ?? 'capability.runtime-harness.operator';
  const target = nodes.find(node => node.id === ownerId);
  if (target === undefined) {
    throw new PageError('page_publish_owner_missing', `no architecture node owns docs/artifacts/** and node ${ownerId} does not exist; pass --owner <node-id>`);
  }
  return {
    nodePath: target.path,
    ownerId: target.id,
    content: addOwnershipPattern(target, 'docs/artifacts/**'),
  };
}

function validateBranchName(repoRoot: string, branch: string): void {
  if (branch === 'main') throw new PageError('page_publish_invalid', 'cannot publish directly to main');
  if (!branch || branch.startsWith('-')) throw new PageError('page_publish_invalid', 'branch name is invalid');
  try {
    // Git expands checkout shorthand such as @{-1}. Only accept a literal name.
    if (gitText(repoRoot, ['check-ref-format', '--branch', branch]) === branch) return;
  } catch { /* Report invalid names without git diagnostics. */ }
  throw new PageError('page_publish_invalid', 'branch name is invalid');
}

function tryResolveCommit(repoRoot: string, ref: string): string | null {
  try {
    const output = gitExecFileSync(
      ['-C', repoRoot, 'rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const sha = output.trim();
    return /^[a-f0-9]{40,64}$/u.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

function resolvePublishBase(repoRoot: string, baseInput?: string): string {
  if (baseInput !== undefined) {
    const ref = baseInput.trim();
    if (ref === '') throw new PageError('page_publish_base_missing', 'base ref is required when --base is given');
    const sha = tryResolveCommit(repoRoot, ref);
    if (sha === null) throw new PageError('page_publish_base_missing', `base ref ${ref} resolves to no commit`);
    return sha;
  }
  const remoteHead = tryResolveCommit(repoRoot, 'refs/remotes/origin/HEAD');
  if (remoteHead === null) {
    throw new PageError('page_publish_base_missing', 'refs/remotes/origin/HEAD resolves to no commit; pass --base <ref>');
  }
  return remoteHead;
}

interface PublishTarget {
  readonly repository: string;
  readonly baseBranch: string;
}

function publishTarget(repoRoot: string, branch: string, base: string, baseInput?: string): PublishTarget {
  // Pin gh to the same repository that Git reads and writes, including push URL rewrites.
  const repository = githubRemoteRepository(gitText(repoRoot, ['remote', 'get-url', 'origin']));
  const pushUrls = gitText(repoRoot, ['remote', 'get-url', '--push', '--all', 'origin']).split(/\r?\n/u);
  if (repository === null || pushUrls.length !== 1 || githubRemoteRepository(pushUrls[0]!) !== repository) {
    throw new PageError('page_publish_invalid', 'origin must fetch from and push to one GitHub repository');
  }

  const ref = baseInput === undefined ? '' : gitText(repoRoot, [
    'rev-parse', '--symbolic-full-name', '--verify', '--end-of-options', baseInput.trim(),
  ]);
  const namedBase = /^(?:refs\/heads\/|refs\/remotes\/origin\/)(.+)$/u.exec(ref)?.[1];
  if (ref !== '' && !namedBase) {
    throw new PageError('page_publish_base_missing', 'use an origin branch or the default branch commit as the PR base');
  }
  const refs = gitText(repoRoot, [
    'ls-remote', '--symref', 'origin', 'HEAD', `refs/heads/${branch}`, ...(namedBase ? [`refs/heads/${namedBase}`] : []),
  ]);
  const defaultBranch = /^ref: refs\/heads\/(.+)\tHEAD$/mu.exec(refs)?.[1];
  if (!defaultBranch) throw new PageError('page_publish_base_missing', 'cannot determine the default branch on origin');
  const baseBranch = namedBase ?? defaultBranch;
  const lines = refs.split(/\r?\n/u);
  if (branch === defaultBranch || branch === baseBranch || lines.some(line => line.endsWith(`\trefs/heads/${branch}`))) {
    throw new PageError('page_publish_branch_exists', `branch ${branch} already exists on origin. Pass --branch with a new name`);
  }
  if (!lines.includes(`${base}\t${namedBase ? `refs/heads/${namedBase}` : 'HEAD'}`)) {
    throw new PageError('page_publish_base_missing', `base commit must match the current tip of origin/${baseBranch}. Refresh the local ref and retry`);
  }
  return { repository, baseBranch };
}

function openPagePullRequest(
  repoRoot: string, target: PublishTarget, branch: string, commit: string, title: string, path: string,
): string {
  const { repository, baseBranch } = target;
  try {
    // The empty lease requires an absent ref at push time. Without it, a branch created from the base
    // after the preflight read would accept this commit as a fast-forward.
    gitText(repoRoot, [
      'push', '--no-follow-tags', '--recurse-submodules=no', `--force-with-lease=refs/heads/${branch}:`,
      'origin', `${commit}:refs/heads/${branch}`,
    ]);
  } catch {
    throw new PageError('page_publish_push_failed',
      `Push unconfirmed. Local branch ${branch} holds ${commit}. Check ${repository} for that branch before retrying with --branch <new-name>.`);
  }
  try {
    const url = runGhText({ repo_root: repoRoot }, [
      'pr', 'create', '--repo', repository, '--head', branch, '--base', baseBranch, '--title', title,
      '--body', `Publish \`${path}\` from the stored page version.\n\nRollback: revert the merged commit.`,
    ]);
    const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/[1-9]\d*$/u.exec(url);
    if (match?.[1]?.toLowerCase() === repository) return url;
  } catch {
    // Never echo provider output. A timed-out create can still have opened a PR.
  }
  throw new PageError('page_publish_pr_failed',
    `Pushed ${branch} at ${commit} to ${repository}. Check for a pull request from ${branch} into ${baseBranch} before opening one manually.`);
}

export function publishPage(repoRoot: string, input: PublishPageInputV1): PublishedPageV1 {
  const name = parsePageName(input.name);
  const stored = readPageVersion(repoRoot, name, input.version);
  const base = resolvePublishBase(repoRoot, input.base);
  const targetPath = pagePublishedPath(name);
  const branch = input.branch ?? `artifacts/${name}-v${stored.page.version}`;
  validateBranchName(repoRoot, branch);
  if (tryResolveCommit(repoRoot, `refs/heads/${branch}`) !== null) {
    throw new PageError('page_publish_branch_exists', `branch ${branch} already exists; pass --branch with a new name`);
  }
  const existingTreeEntry = gitText(repoRoot, ['ls-tree', '--name-only', base, '--', targetPath]);
  if (existingTreeEntry !== '') {
    const existing = gitOutput(repoRoot, ['cat-file', 'blob', `${base}:${targetPath}`]);
    if (!existing.includes(PAGE_GENERATOR_META)) {
      throw new PageError('page_publish_foreign', `${targetPath} exists and was not written by rh page`);
    }
  }
  const ownership = planOwnershipUpdate(repoRoot, base, input.owner);
  const target = publishTarget(repoRoot, branch, base, input.base);
  const title = `docs(artifacts): publish ${name} v${stored.page.version}`;
  const tempDir = mkdtempSync(join(tmpdir(), 'rh-page-publish-'));
  const indexFile = join(tempDir, 'index');
  const gitEnv = { ...process.env, GIT_INDEX_FILE: indexFile };
  let commit: string;
  try {
    gitText(repoRoot, ['read-tree', base], gitEnv);
    const pageBlob = gitBlobSync(repoRoot, stored.html);
    gitText(repoRoot, ['update-index', '--add', '--cacheinfo', `100644,${pageBlob},${targetPath}`], gitEnv);
    if (ownership?.content != null) {
      const modelBlob = gitBlobSync(repoRoot, ownership.content);
      gitText(repoRoot, ['update-index', '--add', '--cacheinfo', `100644,${modelBlob},${ownership.nodePath}`], gitEnv);
    }
    const tree = gitText(repoRoot, ['write-tree'], gitEnv);
    if (tree === gitText(repoRoot, ['rev-parse', `${base}^{tree}`])) {
      throw new PageError('page_publish_invalid', `${targetPath} already matches the stored page on ${target.baseBranch}`);
    }
    commit = gitText(repoRoot, ['commit-tree', tree, '-p', base, '-m', title], gitEnv);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
  gitText(repoRoot, ['update-ref', '--no-deref', `refs/heads/${branch}`, commit, '']);
  const prUrl = openPagePullRequest(repoRoot, target, branch, commit, title, targetPath);
  return {
    page: stored.page,
    card: stored.card,
    branch,
    commit,
    base_commit: base,
    base_branch: target.baseBranch,
    pr_url: prUrl,
    path: targetPath,
    ownership: ownership === null ? null : { node_path: ownership.nodePath, owner_id: ownership.ownerId },
  };
}
