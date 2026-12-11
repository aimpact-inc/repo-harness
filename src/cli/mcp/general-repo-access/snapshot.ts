import { createHash } from 'crypto';
import { lstatSync, readdirSync, type Dirent } from 'fs';
import { resolve } from 'path';
import { sha256Hex } from '../../../core/evidence/sha256';
import {
  GeneralRepoAccessError,
  isGitDirectoryPath,
  isIgnored,
  readIgnorePolicy,
  readStableResolvedFile,
  resolveRepoPath,
  resolveWalkedRepoPath,
  sameIgnorePolicyRevision,
  type IgnorePolicy,
  type RepoRecord,
  type ResolvedRepoPath,
} from './authority';
import { cachePaths, numberArg } from './args';
import { BINARY_PROBE_BYTES, DEFAULT_PAGE_SIZE, ENTRY_METADATA_CACHE, FILESYSTEM_BACKEND, HARD_PAGE_SIZE, MAX_ENTRY_METADATA_CACHE_ENTRIES, MAX_SNAPSHOT_BUILD_ATTEMPTS, MAX_SNAPSHOT_CACHE_ENTRIES, SNAPSHOT_CACHE, SNAPSHOT_TTL_MS } from './constants';
import { ENTRY_REVISION, type EntryMetadataCacheStats, type GeneralRepoToolContext, type ManifestCounts, type ManifestEntry, type ManifestPageSnapshotBuild, type PendingWalkEntry, type SnapshotRevisionValidation, type SnapshotState, type VisibleEntrySnapshot, type VisibleEntrySnapshotBuild } from './types';

function responseCacheKey(repo: RepoRecord, ignore: IgnorePolicy, snapshot: VisibleEntrySnapshot, scope: { tool: string; paths?: string[] }): { key: string; paths: string[]; pathDigest: string } {
  const paths = cachePaths(scope.paths);
  const pathDigest = `sha256:${sha256Hex(JSON.stringify(paths))}`;
  const key = `cache_${sha256Hex(`${repo.repoId}\0${repo.registryRevision}\0${ignore.digest}\0${snapshot.id}\0${scope.tool}\0${pathDigest}`).slice(0, 16)}`;
  return { key, paths, pathDigest };
}

export function commonFields(repo: RepoRecord, ignore: IgnorePolicy, snapshot: VisibleEntrySnapshot, scope: { tool: string; paths?: string[] }) {
  const scopedCache = responseCacheKey(repo, ignore, snapshot, scope);
  return {
    repo_id: repo.repoId,
    snapshot_id: snapshot.id,
    snapshot_state: snapshot.state,
    snapshot_created_at: snapshot.createdAt,
    snapshot_expires_at: snapshot.expiresAt,
    snapshot_ttl_ms: snapshot.ttlMs,
    snapshot_cache: {
      key: scopedCache.key,
      snapshot_key: snapshot.cacheKey,
      scope: scope.tool,
      paths: scopedCache.paths,
      path_digest: scopedCache.pathDigest,
      hit: snapshot.cacheHit,
      size: snapshot.cacheSize,
      max_entries: MAX_SNAPSHOT_CACHE_ENTRIES,
      entry_metadata: {
        hits: snapshot.entryMetadataCacheHits,
        misses: snapshot.entryMetadataCacheMisses,
        size: ENTRY_METADATA_CACHE.size,
        max_entries: MAX_ENTRY_METADATA_CACHE_ENTRIES,
      },
    },
    backend: FILESYSTEM_BACKEND,
    ignore_digest: ignore.digest,
    stale: snapshot.state === 'stale',
    partial: snapshot.partial,
    next_cursor: null,
  };
}

function entryMetadataCacheKey(resolved: ResolvedRepoPath, ignore: IgnorePolicy, contentHash = true): string {
  return `entry_${sha256Hex(`${resolved.repo.repoId}\0${resolved.repo.registryRevision}\0${ignore.digest}\0${resolved.relativePath}\0${resolved.metadataSignature}\0${contentHash ? 'content-hash' : 'metadata-only'}`).slice(0, 16)}`;
}

function rememberEntryMetadata(key: string, entry: ManifestEntry): void {
  ENTRY_METADATA_CACHE.set(key, { entry: { ...entry }, lastUsedAtMs: Date.now() });
  while (ENTRY_METADATA_CACHE.size > MAX_ENTRY_METADATA_CACHE_ENTRIES) {
    const oldestKey = ENTRY_METADATA_CACHE.keys().next().value;
    if (oldestKey === undefined) break;
    ENTRY_METADATA_CACHE.delete(oldestKey);
  }
}

export function metadataForResolved(resolved: ResolvedRepoPath, ignore: IgnorePolicy, stats?: EntryMetadataCacheStats, opts: { contentHash?: boolean; cache?: boolean } = {}): ManifestEntry {
  const contentHash = opts.contentHash ?? true;
  const useCache = opts.cache ?? true;
  const cacheKey = useCache ? entryMetadataCacheKey(resolved, ignore, contentHash) : '';
  if (useCache) {
    const cached = ENTRY_METADATA_CACHE.get(cacheKey);
    if (cached) {
      stats && (stats.hits += 1);
      ENTRY_METADATA_CACHE.delete(cacheKey);
      ENTRY_METADATA_CACHE.set(cacheKey, { entry: cached.entry, lastUsedAtMs: Date.now() });
      return { ...cached.entry };
    }
  }
  stats && (stats.misses += 1);
  let binary: boolean | undefined = resolved.contentFile ? undefined : false;
  let fileHash: string | undefined;
  if (contentHash && resolved.readable && resolved.contentFile) {
    const raw = readStableResolvedFile(resolved, { digest: '', fileIdentity: null, rules: [] });
    binary = raw.subarray(0, BINARY_PROBE_BYTES).includes(0);
    fileHash = sha256Hex(raw);
  }
  const entry: ManifestEntry = {
    [ENTRY_REVISION]: resolved.metadataSignature,
    path: resolved.relativePath,
    type: resolved.type,
    size: resolved.size,
    modified_at: resolved.modifiedAt,
    sha256: fileHash,
    binary,
    readable: resolved.readable,
    writable: resolved.repo.accessMode === 'read_write' && resolved.readable,
    symlink_target_kind: resolved.symlinkTargetKind,
  };
  if (useCache) rememberEntryMetadata(cacheKey, entry);
  return { ...entry };
}

function walkVisibleEntries(repo: RepoRecord, ignore: IgnorePolicy, startRelative = '.', stats: EntryMetadataCacheStats = { hits: 0, misses: 0 }, opts: { contentHash?: boolean; cacheMetadata?: boolean } = {}): { entries: ManifestEntry[]; partial: boolean; walkerErrors: number } {
  const start = resolveRepoPath(repo, startRelative, ignore, { allowRoot: true, allowExternalSymlinkMetadata: true });
  const entries: ManifestEntry[] = [];
  let walkerErrors = 0;

  const visit = (absoluteDir: string, relativeDir: string): void => {
    let children;
    try {
      children = readdirSync(absoluteDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch (_error) {
      walkerErrors += 1;
      return;
    }
    for (const child of children) {
      const childRelative = relativeDir === '.' ? child.name : `${relativeDir}/${child.name}`;
      if (isGitDirectoryPath(childRelative)) continue;
      const childAbsolute = resolve(absoluteDir, child.name);
      const ignored = isIgnored(ignore, childRelative);
      let resolvedChild: ResolvedRepoPath | null = null;
      if (!ignored) {
        try {
          const childLstat = lstatSync(childAbsolute);
          resolvedChild = resolveWalkedRepoPath(repo, ignore, childRelative, childAbsolute, childLstat);
          entries.push(metadataForResolved(resolvedChild, ignore, stats, { contentHash: opts.contentHash ?? true, cache: opts.cacheMetadata ?? true }));
        } catch (_error) {
          walkerErrors += 1;
        }
      }
      if (child.isDirectory()) {
        visit(childAbsolute, childRelative);
      } else if (resolvedChild?.type === 'directory') {
        visit(resolvedChild.canonicalPath, childRelative);
      }
    }
  };

  if (start.relativePath !== '.') entries.push(metadataForResolved(start, ignore, stats, { contentHash: opts.contentHash ?? true, cache: opts.cacheMetadata ?? true }));
  if (start.readable && start.type === 'directory') visit(start.canonicalPath, start.relativePath);
  return { entries: entries.sort((a, b) => a.path.localeCompare(b.path)), partial: walkerErrors > 0, walkerErrors };
}

function pushManifestChildren(pending: PendingWalkEntry[], absoluteDir: string, relativeDir: string): boolean {
  let children: Dirent[];
  try {
    children = readdirSync(absoluteDir, { withFileTypes: true });
  } catch (_error) {
    return false;
  }
  for (const child of children) {
    const childRelative = relativeDir === '.' ? child.name : `${relativeDir}/${child.name}`;
    pending.push({
      relativePath: childRelative,
      absolutePath: resolve(absoluteDir, child.name),
      dirent: child,
    });
  }
  pending.sort((a, b) => b.relativePath.localeCompare(a.relativePath));
  return true;
}

function isInternalRevisionPath(path: string): boolean {
  return path === '.ai' || path === '.ai/harness' || path === '.ai/harness/mcp' || path.startsWith('.ai/harness/mcp/');
}

function createManifestDigest() {
  const hash = createHash('sha256');
  hash.update('general-repo-manifest-v2\0');
  return {
    update(entry: ManifestEntry, revision = entry[ENTRY_REVISION] ?? entry.sha256 ?? ''): void {
      if (isInternalRevisionPath(entry.path)) return;
      hash.update(JSON.stringify([
        entry.path,
        revision,
        entry.type,
      ]));
      hash.update('\0');
    },
    digest(): string {
      return `sha256:${hash.digest('hex')}`;
    },
  };
}

function metadataDigest(entries: ManifestEntry[]): string {
  const digest = createManifestDigest();
  for (const entry of entries) digest.update(entry);
  return digest.digest();
}

function validateSnapshotRevision(repo: RepoRecord, ignore: IgnorePolicy, expectedDigest: string): SnapshotRevisionValidation {
  const validationIgnore = readIgnorePolicy(repo.canonicalRoot);
  const validation = walkVisibleEntries(repo, validationIgnore, '.', { hits: 0, misses: 0 }, { contentHash: false, cacheMetadata: false });
  const digest = metadataDigest(validation.entries);
  const finalIgnore = readIgnorePolicy(repo.canonicalRoot);
  return {
    stale: digest !== expectedDigest || !sameIgnorePolicyRevision(ignore, validationIgnore) || !sameIgnorePolicyRevision(validationIgnore, finalIgnore),
    partial: validation.partial,
    walkerErrors: validation.walkerErrors,
    digest,
    ignore: finalIgnore,
  };
}

function snapshotState(stale: boolean): SnapshotState {
  return stale ? 'stale' : 'ready';
}

function staleSnapshotError(snapshot: VisibleEntrySnapshot): GeneralRepoAccessError {
  return new GeneralRepoAccessError('SNAPSHOT_STALE', 'repo changed while snapshot was being built', {
    snapshot_id: snapshot.id,
    manifest_digest: snapshot.manifestDigest,
  }, true);
}

function emptyManifestCounts(): ManifestCounts {
  return {
    entries: 0,
    files: 0,
    directories: 0,
    symlinks: 0,
    text: 0,
    binary: 0,
    content_deferred: 0,
  };
}

function addManifestCount(counts: ManifestCounts, entry: ManifestEntry): void {
  counts.entries += 1;
  if (entry.type === 'file') counts.files += 1;
  if (entry.type === 'directory') counts.directories += 1;
  if (entry.type === 'symlink') counts.symlinks += 1;
  if (entry.type === 'file' && entry.binary === false) counts.text += 1;
  if (entry.type === 'file' && entry.binary === true) counts.binary += 1;
  if (entry.type === 'file' && entry.binary === undefined) counts.content_deferred += 1;
}

export function buildManifestPageSnapshot(ctx: GeneralRepoToolContext, repo: RepoRecord, ignore: IgnorePolicy, args: Record<string, unknown>, attempt = 0): ManifestPageSnapshotBuild {
  const createdAtMs = Date.now();
  const entryMetadataStats = { hits: 0, misses: 0 };
  const counts = emptyManifestCounts();
  const digest = createManifestDigest();
  const pageSize = numberArg(args.page_size, DEFAULT_PAGE_SIZE, 1, HARD_PAGE_SIZE);
  const offset = numberArg(args.cursor, 0, 0, Number.MAX_SAFE_INTEGER);
  const pageEntries: ManifestEntry[] = [];
  const pageByPath = new Map<string, ManifestEntry>();
  const pending: PendingWalkEntry[] = [];
  let walkerErrors = 0;

  const start = resolveRepoPath(repo, '.', ignore, { allowRoot: true, allowExternalSymlinkMetadata: true });
  if (start.readable && start.type === 'directory' && !pushManifestChildren(pending, start.canonicalPath, start.relativePath)) {
    walkerErrors += 1;
  }

  while (pending.length > 0) {
    const current = pending.pop();
    if (!current) break;
    if (isGitDirectoryPath(current.relativePath)) continue;
    const ignored = isIgnored(ignore, current.relativePath);
    let resolvedChild: ResolvedRepoPath | null = null;
    if (!ignored) {
      try {
        const childLstat = lstatSync(current.absolutePath);
        resolvedChild = resolveWalkedRepoPath(repo, ignore, current.relativePath, current.absolutePath, childLstat);
        const includeContentHash = counts.entries >= offset && pageEntries.length < pageSize;
        const entry = metadataForResolved(resolvedChild, ignore, entryMetadataStats, {
          contentHash: includeContentHash,
          cache: includeContentHash,
        });
        digest.update(entry);
        addManifestCount(counts, entry);
        if (counts.entries > offset && pageEntries.length < pageSize) {
          pageEntries.push(entry);
          pageByPath.set(entry.path, entry);
        }
      } catch (_error) {
        walkerErrors += 1;
      }
    }

    if (current.dirent.isDirectory()) {
      if (!pushManifestChildren(pending, current.absolutePath, current.relativePath)) walkerErrors += 1;
    } else if (resolvedChild?.type === 'directory') {
      if (!pushManifestChildren(pending, resolvedChild.canonicalPath, current.relativePath)) walkerErrors += 1;
    }
  }

  const manifestDigest = digest.digest();
  ctx.testHooks?.afterSnapshotWalk?.({ repoRoot: repo.canonicalRoot, kind: 'manifest_page', attempt });
  const validation = validateSnapshotRevision(repo, ignore, manifestDigest);
  if (validation.stale && attempt + 1 < MAX_SNAPSHOT_BUILD_ATTEMPTS) {
    return buildManifestPageSnapshot(ctx, repo, validation.ignore, args, attempt + 1);
  }
  const id = `snap_${sha256Hex(`${repo.repoId}\0${repo.registryRevision}\0${ignore.digest}\0${manifestDigest}`).slice(0, 16)}`;
  const coverage: VisibleEntrySnapshot['coverage'] = offset === 0 && pageEntries.length === counts.entries ? 'complete' : 'page';
  const cacheKey = coverage === 'complete'
    ? `cache_${sha256Hex(`${repo.repoId}\0${repo.registryRevision}\0${ignore.digest}\0${id}`).slice(0, 16)}`
    : `cache_${sha256Hex(`${repo.repoId}\0${repo.registryRevision}\0${ignore.digest}\0${id}\0repo_manifest\0${offset}\0${pageSize}`).slice(0, 16)}`;
  const state = snapshotState(validation.stale);
  const expiresAtMs = createdAtMs + SNAPSHOT_TTL_MS;
  const snapshot: VisibleEntrySnapshot = {
    id,
    repoId: repo.repoId,
    repoRoot: repo.canonicalRoot,
    coverage,
    content: coverage === 'complete' ? 'exact' : 'metadata',
    state,
    createdAtMs,
    createdAt: new Date(createdAtMs).toISOString(),
    expiresAt: new Date(expiresAtMs).toISOString(),
    ttlMs: SNAPSHOT_TTL_MS,
    cacheKey,
    cacheHit: false,
    cacheSize: SNAPSHOT_CACHE.size,
    entries: pageEntries,
    entriesByPath: pageByPath,
    manifestDigest,
    partial: walkerErrors > 0 || validation.partial || validation.stale,
    walkerErrors: walkerErrors + validation.walkerErrors + (validation.stale ? 1 : 0),
    entryMetadataCacheHits: entryMetadataStats.hits,
    entryMetadataCacheMisses: entryMetadataStats.misses,
  };
  const nextCursor = offset + pageEntries.length < counts.entries ? String(offset + pageEntries.length) : null;
  return { snapshot: rememberSnapshot(snapshot), counts, nextCursor, ignore: validation.stale ? validation.ignore : ignore };
}

export function buildVisibleEntrySnapshot(ctx: GeneralRepoToolContext, repo: RepoRecord, ignore: IgnorePolicy, opts: { contentHash?: boolean } = {}, attempt = 0): VisibleEntrySnapshotBuild {
  const createdAtMs = Date.now();
  const entryMetadataStats = { hits: 0, misses: 0 };
  const contentHash = opts.contentHash ?? true;
  const walked = walkVisibleEntries(repo, ignore, '.', entryMetadataStats, { contentHash, cacheMetadata: contentHash });
  const entriesByPath = new Map(walked.entries.map((entry) => [entry.path, entry]));
  const manifestDigest = metadataDigest(walked.entries);
  ctx.testHooks?.afterSnapshotWalk?.({ repoRoot: repo.canonicalRoot, kind: 'complete', attempt });
  const validation = validateSnapshotRevision(repo, ignore, manifestDigest);
  if (validation.stale && attempt + 1 < MAX_SNAPSHOT_BUILD_ATTEMPTS) {
    return buildVisibleEntrySnapshot(ctx, repo, validation.ignore, opts, attempt + 1);
  }
  const id = `snap_${sha256Hex(`${repo.repoId}\0${repo.registryRevision}\0${ignore.digest}\0${manifestDigest}`).slice(0, 16)}`;
  const cacheKey = contentHash
    ? `cache_${sha256Hex(`${repo.repoId}\0${repo.registryRevision}\0${ignore.digest}\0${id}`).slice(0, 16)}`
    : `cache_${sha256Hex(`${repo.repoId}\0${repo.registryRevision}\0${ignore.digest}\0${id}\0metadata-only`).slice(0, 16)}`;
  const state = snapshotState(validation.stale);
  const expiresAtMs = createdAtMs + SNAPSHOT_TTL_MS;
  const snapshot: VisibleEntrySnapshot = {
    id,
    repoId: repo.repoId,
    repoRoot: repo.canonicalRoot,
    coverage: 'complete',
    content: contentHash ? 'exact' : 'metadata',
    state,
    createdAtMs,
    createdAt: new Date(createdAtMs).toISOString(),
    expiresAt: new Date(expiresAtMs).toISOString(),
    ttlMs: SNAPSHOT_TTL_MS,
    cacheKey,
    cacheHit: false,
    cacheSize: SNAPSHOT_CACHE.size,
    entries: walked.entries,
    entriesByPath,
    manifestDigest,
    partial: walked.partial || validation.partial || validation.stale,
    walkerErrors: walked.walkerErrors + validation.walkerErrors + (validation.stale ? 1 : 0),
    entryMetadataCacheHits: entryMetadataStats.hits,
    entryMetadataCacheMisses: entryMetadataStats.misses,
  };
  return { snapshot: rememberSnapshot(snapshot), ignore: validation.stale ? validation.ignore : ignore };
}

function rememberSnapshot(snapshot: VisibleEntrySnapshot): VisibleEntrySnapshot {
  if (snapshot.state === 'stale') {
    return {
      ...snapshot,
      cacheSize: SNAPSHOT_CACHE.size,
    };
  }
  const now = Date.now();
  for (const [key, cached] of SNAPSHOT_CACHE) {
    if (Date.parse(cached.expiresAt) <= now) SNAPSHOT_CACHE.delete(key);
  }

  const cached = SNAPSHOT_CACHE.get(snapshot.cacheKey);
  if (cached && cached.id === snapshot.id && Date.parse(cached.expiresAt) > now) {
    const cacheHit = {
      ...cached,
      cacheHit: true,
      cacheSize: SNAPSHOT_CACHE.size,
      entryMetadataCacheHits: snapshot.entryMetadataCacheHits,
      entryMetadataCacheMisses: snapshot.entryMetadataCacheMisses,
    };
    SNAPSHOT_CACHE.set(snapshot.cacheKey, cacheHit);
    return cacheHit;
  }

  SNAPSHOT_CACHE.set(snapshot.cacheKey, snapshot);
  while (SNAPSHOT_CACHE.size > MAX_SNAPSHOT_CACHE_ENTRIES) {
    let oldestKey: string | null = null;
    let oldestCreatedAt = Number.POSITIVE_INFINITY;
    for (const [key, cachedSnapshot] of SNAPSHOT_CACHE) {
      if (cachedSnapshot.createdAtMs < oldestCreatedAt) {
        oldestCreatedAt = cachedSnapshot.createdAtMs;
        oldestKey = key;
      }
    }
    if (!oldestKey) break;
    SNAPSHOT_CACHE.delete(oldestKey);
  }

  return {
    ...snapshot,
    cacheSize: SNAPSHOT_CACHE.size,
  };
}

function snapshotCoversPaths(snapshot: VisibleEntrySnapshot, paths?: string[], opts: { requireHashes?: boolean } = {}): boolean {
  if (!paths || paths.length === 0) return snapshot.coverage === 'complete' && (!opts.requireHashes || snapshot.content === 'exact');
  if (snapshot.coverage !== 'complete' && paths.some((path) => !snapshot.entriesByPath.has(path))) return false;
  if (snapshot.coverage === 'complete' && paths.some((path) => !snapshot.entriesByPath.has(path))) return false;
  if (opts.requireHashes && paths.some((path) => typeof snapshot.entriesByPath.get(path)?.sha256 !== 'string')) return false;
  return true;
}

export function cachedSnapshotById(repo: RepoRecord, snapshotId: unknown, paths?: string[], opts: { requireHashes?: boolean } = {}): VisibleEntrySnapshot | null {
  const requested = typeof snapshotId === 'string' ? snapshotId.trim() : '';
  if (!requested) return null;
  const now = Date.now();
  for (const [key, cached] of SNAPSHOT_CACHE) {
    if (Date.parse(cached.expiresAt) <= now) {
      SNAPSHOT_CACHE.delete(key);
      continue;
    }
    if (cached.id === requested && cached.repoId === repo.repoId && cached.repoRoot === repo.canonicalRoot && snapshotCoversPaths(cached, paths, opts)) {
      const cacheHit = {
        ...cached,
        cacheHit: true,
        cacheSize: SNAPSHOT_CACHE.size,
      };
      SNAPSHOT_CACHE.set(key, cacheHit);
      return cacheHit;
    }
  }
  return null;
}

export function assertSnapshotFresh(args: Record<string, unknown>, snapshot: VisibleEntrySnapshot): void {
  if (snapshot.state === 'stale') {
    throw staleSnapshotError(snapshot);
  }
  const requested = typeof args.snapshot_id === 'string' ? args.snapshot_id.trim() : '';
  if (requested && requested !== snapshot.id) {
    throw new GeneralRepoAccessError('SNAPSHOT_STALE', 'requested snapshot_id does not match current repo snapshot', {
      requested_snapshot_id: requested,
      current_snapshot_id: snapshot.id,
    }, true);
  }
}
