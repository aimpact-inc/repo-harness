import { sha256Hex } from '../../../core/evidence/sha256';
import { errorResult, textResult, type McpToolResult } from '../result';
import {
  GeneralRepoAccessError,
  readIgnorePolicy,
  readStableResolvedFile,
  resolveRepo,
  resolveRepoPath,
  type IgnorePolicy,
  type RepoRecord,
} from './authority';
import { numberArg } from './args';
import { BINARY_PROBE_BYTES, DEFAULT_PAGE_SIZE, DEFAULT_SEARCH_RESULTS, FILESYSTEM_BACKEND, GENERAL_REPO_TOOLS, HARD_PAGE_SIZE, HARD_READ_BYTES, HARD_SEARCH_RESULTS, MAX_READ_LINES, SEARCH_FILE_SCAN_BYTES, WRITE_TOOLS } from './constants';
import { assertSnapshotFresh, buildManifestPageSnapshot, buildVisibleEntrySnapshot, cachedSnapshotById, commonFields, metadataForResolved } from './snapshot';
import type { GeneralRepoToolContext, ManifestEntry, VisibleEntrySnapshot } from './types';

function pageEntries<T>(entries: T[], cursor: unknown, pageSize: unknown): { page: T[]; nextCursor: string | null } {
  const offset = numberArg(cursor, 0, 0, Number.MAX_SAFE_INTEGER);
  const size = numberArg(pageSize, DEFAULT_PAGE_SIZE, 1, HARD_PAGE_SIZE);
  const page = entries.slice(offset, offset + size);
  const next = offset + page.length < entries.length ? String(offset + page.length) : null;
  return { page, nextCursor: next };
}

function lineRange(value: unknown): [number, number] | null {
  if (!Array.isArray(value) || value.length !== 2) return null;
  const start = Number(value[0]);
  const end = Number(value[1]);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) return null;
  return [start, Math.min(end, start + MAX_READ_LINES - 1)];
}

function byteRange(value: unknown, maxLength: number): [number, number] | null {
  if (!Array.isArray(value) || value.length !== 2) return null;
  const start = Number(value[0]);
  const length = Number(value[1]);
  if (!Number.isInteger(start) || !Number.isInteger(length) || start < 0 || length < 1) return null;
  return [start, Math.min(length, maxLength)];
}

function assertSnapshotEntryCurrent(snapshot: VisibleEntrySnapshot, path: string, actualHash: string): void {
  const snapshotEntry = snapshot.entriesByPath.get(path);
  if (!snapshotEntry || snapshotEntry.sha256 !== actualHash) {
    throw new GeneralRepoAccessError('SNAPSHOT_STALE', 'requested snapshot_id does not match current file revision', {
      requested_snapshot_id: snapshot.id,
      path,
    }, true);
  }
}

function readFilePayload(_ctx: GeneralRepoToolContext, repo: RepoRecord, ignore: IgnorePolicy, snapshot: VisibleEntrySnapshot, args: Record<string, unknown>, maxBytes = HARD_READ_BYTES, tool = 'read_file', verifySnapshotEntry = false): Record<string, unknown> {
  if (args.line_range !== undefined && args.byte_range !== undefined) {
    throw new GeneralRepoAccessError('INVALID_RANGE', 'line_range and byte_range are mutually exclusive');
  }
  let cursorByteStart: number | null = null;
  const cursor = typeof args.cursor === 'string' ? args.cursor.trim() : '';
  if (cursor && args.line_range === undefined && args.byte_range === undefined) {
    const match = /^(byte|line):([0-9]+)$/.exec(cursor);
    if (!match) throw new GeneralRepoAccessError('INVALID_RANGE', 'cursor must use byte:<offset> or line:<line>');
    const offset = Number(match[2]);
    if (!Number.isSafeInteger(offset) || offset < 0) throw new GeneralRepoAccessError('INVALID_RANGE', 'cursor offset is invalid');
    if (match[1] === 'byte') cursorByteStart = offset;
    if (match[1] === 'line') args = { ...args, line_range: [Math.max(1, offset), Math.max(1, offset) + MAX_READ_LINES - 1] };
  }
  const target = resolveRepoPath(repo, args.path, ignore, { requireFile: true });
  const fields = commonFields(repo, ignore, snapshot, { tool, paths: [target.relativePath] });
  const raw = readStableResolvedFile(target, ignore);
  const fullHash = sha256Hex(raw);
  if (verifySnapshotEntry) assertSnapshotEntryCurrent(snapshot, target.relativePath, fullHash);
  const binary = raw.subarray(0, BINARY_PROBE_BYTES).includes(0);

  if (args.byte_range !== undefined || cursorByteStart !== null) {
    const range = cursorByteStart !== null ? [cursorByteStart, maxBytes] as [number, number] : byteRange(args.byte_range, maxBytes);
    if (!range) throw new GeneralRepoAccessError('INVALID_RANGE', 'byte_range must be [start, length]');
    const [start, length] = range;
    const chunk = raw.subarray(start, start + length);
    return {
      ...fields,
      path: target.relativePath,
      sha256: fullHash,
      encoding: 'base64',
      content: chunk.toString('base64'),
      bytes_returned: chunk.length,
      has_more: start + chunk.length < raw.length,
      next_cursor: start + chunk.length < raw.length ? `byte:${start + chunk.length}` : null,
      binary,
    };
  }

  if (binary) {
    throw new GeneralRepoAccessError('BINARY_CONTENT', 'binary content requires byte_range', { path: target.relativePath });
  }

  const text = raw.toString('utf-8');
  if (args.line_range !== undefined) {
    const range = lineRange(args.line_range);
    if (!range) throw new GeneralRepoAccessError('INVALID_RANGE', 'line_range must be [start_line, end_line]');
    const [start, end] = range;
    const lines = text.split(/\r?\n/);
    const selected = lines.slice(start - 1, end).join('\n');
    const bytes = Buffer.byteLength(selected, 'utf-8');
    if (bytes > maxBytes) {
      throw new GeneralRepoAccessError('PAYLOAD_LIMIT_REACHED', 'line_range exceeds response byte budget', { max_bytes: maxBytes });
    }
    return {
      ...fields,
      path: target.relativePath,
      sha256: fullHash,
      encoding: 'utf-8',
      content: selected,
      start_line: start,
      end_line: Math.min(end, lines.length),
      bytes_returned: bytes,
      has_more: end < lines.length,
      next_cursor: end < lines.length ? `line:${end + 1}` : null,
      binary: false,
    };
  }

  const bytes = raw.subarray(0, maxBytes);
  const content = bytes.toString('utf-8');
  return {
    ...fields,
    path: target.relativePath,
    sha256: fullHash,
    encoding: 'utf-8',
    content,
    bytes_returned: Buffer.byteLength(content, 'utf-8'),
    has_more: bytes.length < raw.length,
    next_cursor: bytes.length < raw.length ? `byte:${bytes.length}` : null,
    binary: false,
  };
}

export function getRepoCapabilities(ctx: GeneralRepoToolContext, args: Record<string, unknown>): McpToolResult {
  const repo = resolveRepo(ctx, args.repo_id);
  const ignore = readIgnorePolicy(repo.canonicalRoot);
  const built = buildVisibleEntrySnapshot(ctx, repo, ignore, { contentHash: false });
  const { snapshot, ignore: snapshotIgnore } = built;
  assertSnapshotFresh(args, snapshot);
  return textResult({
    ...commonFields(repo, snapshotIgnore, snapshot, { tool: 'get_repo_capabilities' }),
    access_mode: repo.accessMode,
    writable: repo.accessMode === 'read_write',
    display_name: repo.displayName,
    registry_revision: repo.registryRevision,
    source: repo.source,
    read_tools: GENERAL_REPO_TOOLS.filter((tool) => tool !== 'get_repo_capabilities' && !WRITE_TOOLS.has(tool)),
    write_tools: repo.accessMode === 'read_write' ? [...WRITE_TOOLS] : [],
    limits: {
      max_page_size: HARD_PAGE_SIZE,
      max_read_bytes: HARD_READ_BYTES,
      max_read_lines: MAX_READ_LINES,
    },
  });
}

export function repoManifest(ctx: GeneralRepoToolContext, args: Record<string, unknown>): McpToolResult {
  const repo = resolveRepo(ctx, args.repo_id);
  const ignore = readIgnorePolicy(repo.canonicalRoot);
  const streamed = buildManifestPageSnapshot(ctx, repo, ignore, args);
  const snapshot = streamed.snapshot;
  assertSnapshotFresh(args, snapshot);
  return textResult({
    ...commonFields(repo, streamed.ignore, snapshot, { tool: 'repo_manifest', paths: ['.'] }),
    entries: snapshot.entries,
    next_cursor: streamed.nextCursor,
    complete: !snapshot.partial,
    page_complete: streamed.nextCursor === null,
    manifest_streaming: true,
    snapshot_coverage: snapshot.coverage,
    counts: streamed.counts,
    manifest_digest: snapshot.manifestDigest,
    walker_errors: snapshot.walkerErrors,
  });
}

export function listTree(ctx: GeneralRepoToolContext, args: Record<string, unknown>): McpToolResult {
  const repo = resolveRepo(ctx, args.repo_id);
  const ignore = readIgnorePolicy(repo.canonicalRoot);
  resolveRepoPath(repo, args.path ?? '.', ignore, { allowRoot: true, requireDirectory: true });
  const built = buildVisibleEntrySnapshot(ctx, repo, ignore, { contentHash: false });
  const { snapshot, ignore: snapshotIgnore } = built;
  assertSnapshotFresh(args, snapshot);
  const root = resolveRepoPath(repo, args.path ?? '.', snapshotIgnore, { allowRoot: true, requireDirectory: true });
  const depth = numberArg(args.depth, 1, 0, 6);
  const entries = snapshot.entries
    .filter((entry) => entry.path !== root.relativePath)
    .filter((entry) => {
      const relation = root.relativePath === '.'
        ? entry.path
        : entry.path.startsWith(`${root.relativePath}/`) ? entry.path.slice(root.relativePath.length + 1) : '';
      if (!relation) return false;
      return relation.split('/').length <= depth + 1;
    });
  const paged = pageEntries(entries, args.cursor, (args.page_size ?? DEFAULT_PAGE_SIZE));
  return textResult({
    ...commonFields(repo, snapshotIgnore, snapshot, { tool: 'list_tree', paths: [root.relativePath] }),
    path: root.relativePath,
    entries: paged.page,
    next_cursor: paged.nextCursor,
  });
}

export function statFile(ctx: GeneralRepoToolContext, args: Record<string, unknown>): McpToolResult {
  const repo = resolveRepo(ctx, args.repo_id);
  const ignore = readIgnorePolicy(repo.canonicalRoot);
  const resolved = resolveRepoPath(repo, args.path, ignore);
  const cachedSnapshot = cachedSnapshotById(repo, args.snapshot_id, [resolved.relativePath], { requireHashes: true });
  if (cachedSnapshot) {
    const current = metadataForResolved(resolved, ignore);
    const cachedEntry = cachedSnapshot.entriesByPath.get(resolved.relativePath);
    if (!cachedEntry || cachedEntry.sha256 !== current.sha256) {
      throw new GeneralRepoAccessError('SNAPSHOT_STALE', 'requested snapshot_id does not match current file revision', {
        requested_snapshot_id: cachedSnapshot.id,
        path: resolved.relativePath,
      }, true);
    }
    return textResult({
      ...commonFields(repo, ignore, cachedSnapshot, { tool: 'stat_file', paths: [resolved.relativePath] }),
      ...current,
    });
  }
  const built = buildVisibleEntrySnapshot(ctx, repo, ignore);
  const { snapshot, ignore: snapshotIgnore } = built;
  assertSnapshotFresh(args, snapshot);
  const currentResolved = resolveRepoPath(repo, args.path, snapshotIgnore);
  const entry = snapshot.entriesByPath.get(currentResolved.relativePath) ?? metadataForResolved(currentResolved, snapshotIgnore);
  return textResult({
    ...commonFields(repo, snapshotIgnore, snapshot, { tool: 'stat_file', paths: [currentResolved.relativePath] }),
    ...entry,
  });
}

export function readFileTool(ctx: GeneralRepoToolContext, args: Record<string, unknown>): McpToolResult {
  const repo = resolveRepo(ctx, args.repo_id);
  const ignore = readIgnorePolicy(repo.canonicalRoot);
  const requestedPath = typeof args.snapshot_id === 'string' && args.snapshot_id.trim()
    ? [resolveRepoPath(repo, args.path, ignore, { requireFile: true }).relativePath]
    : undefined;
  const cachedSnapshot = cachedSnapshotById(repo, args.snapshot_id, requestedPath, { requireHashes: true });
  if (cachedSnapshot) {
    return textResult(readFilePayload(ctx, repo, ignore, cachedSnapshot, args, HARD_READ_BYTES, 'read_file', true));
  }
  const built = buildVisibleEntrySnapshot(ctx, repo, ignore, { contentHash: false });
  const { snapshot, ignore: snapshotIgnore } = built;
  assertSnapshotFresh(args, snapshot);
  return textResult(readFilePayload(ctx, repo, snapshotIgnore, snapshot, args));
}

export function readFiles(ctx: GeneralRepoToolContext, args: Record<string, unknown>): McpToolResult {
  const repo = resolveRepo(ctx, args.repo_id);
  const ignore = readIgnorePolicy(repo.canonicalRoot);
  const cachedSnapshot = cachedSnapshotById(repo, args.snapshot_id, undefined, { requireHashes: true });
  let snapshot = cachedSnapshot;
  let snapshotIgnore = ignore;
  if (!snapshot) {
    const built = buildVisibleEntrySnapshot(ctx, repo, ignore);
    snapshot = built.snapshot;
    snapshotIgnore = built.ignore;
    assertSnapshotFresh(args, snapshot);
  }
  const requests = Array.isArray(args.requests) ? args.requests : [];
  const byteBudget = numberArg(args.byte_budget, HARD_READ_BYTES, 1, HARD_READ_BYTES);
  let remaining = byteBudget;
  const results: unknown[] = [];
  let partial = false;

  for (const request of requests) {
    if (typeof request !== 'object' || request === null || Array.isArray(request)) {
      results.push({ error: { code: 'INVALID_RELATIVE_PATH', message: 'request must be an object', retryable: false } });
      partial = true;
      continue;
    }
    if (remaining <= 0) {
      results.push({ path: (request as { path?: unknown }).path, error: { code: 'PAYLOAD_LIMIT_REACHED', message: 'byte budget exhausted', retryable: true } });
      partial = true;
      continue;
    }
    try {
      const payload = readFilePayload(ctx, repo, snapshotIgnore, snapshot, request as Record<string, unknown>, remaining, 'read_files', Boolean(cachedSnapshot));
      remaining -= Number(payload.bytes_returned ?? 0);
      results.push(payload);
    } catch (error) {
      partial = true;
      if (error instanceof GeneralRepoAccessError) {
        results.push({ path: (request as { path?: unknown }).path, error: { code: error.code, message: error.message, retryable: error.retryable, details: error.details } });
      } else {
        results.push({ path: (request as { path?: unknown }).path, error: { code: 'INTERNAL_ADAPTER_ERROR', message: error instanceof Error ? error.message : String(error), retryable: false } });
      }
    }
  }

  return textResult({
    ...commonFields(repo, snapshotIgnore, snapshot, {
      tool: 'read_files',
      paths: requests
        .map((request) => (typeof request === 'object' && request !== null && !Array.isArray(request) ? String((request as { path?: unknown }).path ?? '') : ''))
        .filter((path) => path.length > 0),
    }),
    partial: partial || snapshot.partial,
    results,
    bytes_remaining: remaining,
  });
}

export function searchText(ctx: GeneralRepoToolContext, args: Record<string, unknown>): McpToolResult {
  const query = String(args.query ?? '');
  if (!query) return errorResult('INVALID_RANGE', 'query is required', { retryable: false });
  const mode = args.mode === 'regex' ? 'regex' : 'literal';
  const repo = resolveRepo(ctx, args.repo_id);
  const ignore = readIgnorePolicy(repo.canonicalRoot);
  const built = buildVisibleEntrySnapshot(ctx, repo, ignore, { contentHash: false });
  const { snapshot, ignore: snapshotIgnore } = built;
  assertSnapshotFresh(args, snapshot);
  const requestedPaths = Array.isArray(args.paths) && args.paths.length > 0 ? args.paths : ['.'];
  const candidates: ManifestEntry[] = [];
  for (const path of requestedPaths) {
    const resolved = resolveRepoPath(repo, path, snapshotIgnore, { allowRoot: true });
    if (resolved.type === 'directory') {
      candidates.push(...snapshot.entries.filter((entry) => (
        resolved.relativePath === '.'
          ? true
          : entry.path === resolved.relativePath || entry.path.startsWith(`${resolved.relativePath}/`)
      )));
    } else {
      candidates.push(snapshot.entriesByPath.get(resolved.relativePath) ?? metadataForResolved(resolved, snapshotIgnore));
    }
  }
  const seen = new Set<string>();
  let regex: RegExp | null = null;
  if (mode === 'regex') {
    try {
      regex = new RegExp(query);
    } catch (_error) {
      throw new GeneralRepoAccessError('INVALID_RANGE', 'query is not a valid regular expression');
    }
  }
  const needle = query.toLowerCase();
  const matches: Record<string, unknown>[] = [];
  const maxResults = numberArg(args.max_results, DEFAULT_SEARCH_RESULTS, 1, HARD_SEARCH_RESULTS);
  const offset = numberArg(args.cursor, 0, 0, Number.MAX_SAFE_INTEGER);
  let seenMatches = 0;

  for (const entry of candidates.sort((a, b) => a.path.localeCompare(b.path))) {
    if (matches.length >= maxResults + 1) break;
    if (entry.type !== 'file' || !entry.readable || seen.has(entry.path) || entry.binary || (entry.size ?? 0) > SEARCH_FILE_SCAN_BYTES) continue;
    seen.add(entry.path);
    const resolved = resolveRepoPath(repo, entry.path, snapshotIgnore, { requireFile: true });
    const raw = readStableResolvedFile(resolved, snapshotIgnore);
    const text = raw.toString('utf-8');
    const fileHash = entry.sha256 ?? sha256Hex(raw);
    const lines = text.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? '';
      const column = regex ? line.search(regex) : line.toLowerCase().indexOf(needle);
      if (column < 0) continue;
      if (seenMatches < offset) {
        seenMatches += 1;
        continue;
      }
      matches.push({
        path: entry.path,
        line: index + 1,
        column: column + 1,
        snippet: line.slice(Math.max(0, column - 60), column + 120),
        sha256: fileHash,
        backend: FILESYSTEM_BACKEND,
      });
      seenMatches += 1;
      if (matches.length >= maxResults + 1) break;
    }
  }
  const returned = matches.slice(0, maxResults);
  const nextCursor = matches.length > maxResults ? String(offset + maxResults) : null;

  return textResult({
    ...commonFields(repo, snapshotIgnore, snapshot, { tool: 'search_text', paths: requestedPaths.map((path) => String(path)) }),
    query,
    mode,
    matches: returned,
    truncated: nextCursor !== null,
    partial: snapshot.partial,
    next_cursor: nextCursor,
  });
}
