import { readFileSync } from 'fs';
import { sha256Hex } from '../../../core/evidence/sha256';
import { textResult, type McpToolResult } from '../result';
import { resolveRepoPath, type IgnorePolicy, type RepoRecord, type ResolvedRepoWritePath } from './authority';
import { cachePaths } from './args';
import { buildVisibleEntrySnapshot, commonFields, metadataForResolved } from './snapshot';
import type { GeneralRepoToolContext, ManifestEntry } from './types';

export function mutationResult(ctx: GeneralRepoToolContext, repo: RepoRecord, ignore: IgnorePolicy, target: ResolvedRepoWritePath, opts: {
  operation: 'create' | 'replace' | 'patch' | 'move';
  beforeHash: string | null;
  beforeSize: number;
  tool?: string;
  responsePath?: string;
  changedPaths?: string[];
  extra?: Record<string, unknown>;
}): McpToolResult {
  const after = resolveRepoPath(repo, target.relativePath, ignore, { requireFile: true });
  const afterRaw = readFileSync(after.canonicalPath);
  const afterHash = sha256Hex(afterRaw);
  const afterEntry = metadataForResolved(after, ignore);
  const built = buildVisibleEntrySnapshot(ctx, repo, ignore, { contentHash: false });
  const { snapshot, ignore: snapshotIgnore } = built;
  const changedPaths = cachePaths(opts.changedPaths ?? [target.relativePath]);
  const responsePath = opts.responsePath ?? target.relativePath;
  const mutationTool = opts.tool ?? (opts.operation === 'patch' ? 'apply_patch' : 'write_file');
  const mutationId = `mut_${sha256Hex(`${repo.repoId}\0${changedPaths.join('\0')}\0${opts.beforeHash ?? 'new'}\0${afterHash}\0${Date.now()}`).slice(0, 16)}`;

  return textResult({
    ...commonFields(repo, snapshotIgnore, snapshot, { tool: mutationTool, paths: changedPaths }),
    path: responsePath,
    operation: opts.operation,
    mutation_id: mutationId,
    before: {
      existed: opts.beforeHash !== null,
      sha256: opts.beforeHash,
      size: opts.beforeSize,
    },
    after: afterEntry,
    diff: {
      format: 'summary',
      bytes_before: opts.beforeSize,
      bytes_after: afterRaw.length,
      bytes_delta: afterRaw.length - opts.beforeSize,
      before_sha256: opts.beforeHash,
      after_sha256: afterHash,
    },
    ...opts.extra,
  });
}

export function deleteMutationResult(ctx: GeneralRepoToolContext, repo: RepoRecord, ignore: IgnorePolicy, deleted: ManifestEntry, beforeHash: string, beforeSize: number): McpToolResult {
  const built = buildVisibleEntrySnapshot(ctx, repo, ignore, { contentHash: false });
  const { snapshot, ignore: snapshotIgnore } = built;
  const mutationId = `mut_${sha256Hex(`${repo.repoId}\0${deleted.path}\0${beforeHash}\0deleted\0${Date.now()}`).slice(0, 16)}`;

  return textResult({
    ...commonFields(repo, snapshotIgnore, snapshot, { tool: 'delete_path', paths: [deleted.path] }),
    path: deleted.path,
    operation: 'delete',
    mutation_id: mutationId,
    before: {
      existed: true,
      sha256: beforeHash,
      size: beforeSize,
    },
    after: {
      existed: false,
      sha256: null,
      size: 0,
    },
    deleted,
    diff: {
      format: 'summary',
      bytes_before: beforeSize,
      bytes_after: 0,
      bytes_delta: -beforeSize,
      before_sha256: beforeHash,
      after_sha256: null,
    },
  });
}
