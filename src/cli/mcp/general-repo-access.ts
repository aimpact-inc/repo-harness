import { existsSync, rmSync } from 'fs';
import { dirname } from 'path';
import type { RepoHarnessAccessMode } from '../../effects/repo-registry';
import { errorResult, type McpToolResult } from './result';
import {
  GeneralRepoAccessError,
  assertRepoWriteEnabled,
  readIgnorePolicy,
  resolveRepo,
  resolveRepoPath,
  resolveRepoWritePath,
  uniqueRepoRecords,
  type RepoRecord,
  type ResolvedRepoPath,
  type ResolvedRepoWritePath,
} from './general-repo-access/authority';
import { buildRepoToolSchemas } from './general-repo-access/tool-schemas';
import { redactMcpText } from './redaction';
import { booleanArg } from './general-repo-access/args';
import { ENTRY_METADATA_CACHE, GENERAL_REPO_TOOLS, SNAPSHOT_CACHE, WRITE_TOOLS, type GeneralRepoToolName } from './general-repo-access/constants';
import { assertExpectedHash, assertWriteTargetAbsent, atomicWriteFile, fsyncDirectoryBestEffort, readExpectedExistingWriteTarget, readMutationFile, renameNoReplaceNative } from './general-repo-access/fs-commit';
import { beforeMutationCommit, injectMutationFault, withMutationLocks } from './general-repo-access/mutation-locks';
import { deleteMutationResult, mutationResult } from './general-repo-access/mutation-result';
import { audit, auditDetailsFromError, auditDetailsFromResult, auditPaths, auditTargetPath, correlationId, stringField, withCorrelationId, writeToolObservability } from './general-repo-access/observability';
import { applyPatchContent, assertTextPatchable, writeContentBuffer } from './general-repo-access/patch';
import { getRepoCapabilities, listTree, readFileTool, readFiles, repoManifest, searchText, statFile } from './general-repo-access/read-tools';
import { metadataForResolved } from './general-repo-access/snapshot';
import type { GeneralRepoToolContext, GeneralRepoToolDefinition } from './general-repo-access/types';

export type { GeneralRepoToolContext, GeneralRepoToolDefinition } from './general-repo-access/types';
export type { GeneralRepoToolName } from './general-repo-access/constants';
export { booleanArg, numberArg } from './general-repo-access/args';

export { GeneralRepoAccessError };

function commitMoveNoOverwrite(source: ResolvedRepoPath, target: ResolvedRepoWritePath, beforeCommit: () => void, beforeNativeCommit?: () => void): void {
  beforeCommit();
  injectMutationFault('move_before_rename');
  beforeNativeCommit?.();
  let result = -1;
  try {
    result = renameNoReplaceNative(source.canonicalPath, target.canonicalPath);
  } catch (error) {
    throw new GeneralRepoAccessError('MOVE_COMMIT_FAILED', 'atomic no-overwrite move failed', {
      from_path: source.relativePath,
      path: target.relativePath,
      platform: process.platform,
      cause: error instanceof Error ? error.message : String(error),
    }, true);
  }
  if (result !== 0) {
    if (existsSync(target.canonicalPath)) {
      throw new GeneralRepoAccessError('TARGET_EXISTS', 'move target already exists at commit time', { path: target.relativePath }, true);
    }
    if (!existsSync(source.canonicalPath)) {
      throw new GeneralRepoAccessError('REVISION_CONFLICT', 'move source disappeared before commit', {
        path: source.relativePath,
        actual_sha256: null,
      }, true);
    }
    throw new GeneralRepoAccessError('MOVE_COMMIT_FAILED', 'atomic no-overwrite move is unavailable on this platform or filesystem', {
      from_path: source.relativePath,
      path: target.relativePath,
      platform: process.platform,
      arch: process.arch,
    }, true);
  }
  fsyncDirectoryBestEffort(dirname(source.canonicalPath));
  if (dirname(source.canonicalPath) !== target.parentCanonicalPath) fsyncDirectoryBestEffort(target.parentCanonicalPath);
}

function invalidateRepoCaches(repo: RepoRecord): void {
  for (const [key, snapshot] of SNAPSHOT_CACHE) {
    if (snapshot.repoId === repo.repoId && snapshot.repoRoot === repo.canonicalRoot) SNAPSHOT_CACHE.delete(key);
  }
  ENTRY_METADATA_CACHE.clear();
}

function writeFileTool(ctx: GeneralRepoToolContext, args: Record<string, unknown>): McpToolResult {
  const repo = resolveRepo(ctx, args.repo_id);
  assertRepoWriteEnabled(repo);
  const ignore = readIgnorePolicy(repo.canonicalRoot);
  const initialTarget = resolveRepoWritePath(repo, args.path, ignore);
  const { raw, encoding } = writeContentBuffer(args);
  const expectedHash = typeof args.expected_sha256 === 'string' ? args.expected_sha256.trim() : '';
  const mustNotExist = booleanArg(args.must_not_exist, false);

  return withMutationLocks(repo, [initialTarget.relativePath], () => {
    const target = resolveRepoWritePath(repo, args.path, ignore);
    const existed = target.existing !== undefined;
    let beforeHash: string | null = null;
    let beforeSize = 0;
    let mode = 0o666;

    if (target.existing) {
      if (mustNotExist) {
        throw new GeneralRepoAccessError('TARGET_EXISTS', 'target already exists', { path: target.relativePath });
      }
      const current = readMutationFile(target.existing, ignore);
      beforeHash = current.sha256;
      beforeSize = current.raw.length;
      mode = current.mode;
      if (!expectedHash) {
        throw new GeneralRepoAccessError('REVISION_CONFLICT', 'expected_sha256 is required when replacing an existing file', {
          path: target.relativePath,
          actual_sha256: beforeHash,
        });
      }
      assertExpectedHash(target.relativePath, expectedHash, beforeHash);
      atomicWriteFile(target, raw, mode, {
        beforeCommit: () => {
          beforeMutationCommit(ctx, repo, 'write_file', [target.relativePath]);
          readExpectedExistingWriteTarget(repo, ignore, target.relativePath, expectedHash);
        },
      });
    } else {
      if (!mustNotExist) {
        throw new GeneralRepoAccessError('REVISION_CONFLICT', 'must_not_exist: true is required when creating a new file', {
          path: target.relativePath,
        });
      }
      assertWriteTargetAbsent(target);
      atomicWriteFile(target, raw, mode, {
        noOverwrite: true,
        beforeCommit: () => {
          beforeMutationCommit(ctx, repo, 'write_file', [target.relativePath]);
          const latest = resolveRepoWritePath(repo, target.relativePath, ignore);
          assertWriteTargetAbsent(latest);
        },
      });
    }

    invalidateRepoCaches(repo);

    return mutationResult(ctx, repo, ignore, target, {
      operation: existed ? 'replace' : 'create',
      beforeHash,
      beforeSize,
      extra: { encoding },
    });
  });
}

function applyPatchTool(ctx: GeneralRepoToolContext, args: Record<string, unknown>): McpToolResult {
  const repo = resolveRepo(ctx, args.repo_id);
  assertRepoWriteEnabled(repo);
  const ignore = readIgnorePolicy(repo.canonicalRoot);
  const initialTarget = resolveRepoWritePath(repo, args.path, ignore);
  const expectedHash = typeof args.expected_sha256 === 'string' ? args.expected_sha256.trim() : '';

  return withMutationLocks(repo, [initialTarget.relativePath], () => {
    const target = resolveRepoWritePath(repo, args.path, ignore);
    if (!target.existing) {
      throw new GeneralRepoAccessError('NOT_FOUND', 'apply_patch requires an existing file', { path: target.relativePath });
    }
    if (!expectedHash) {
      throw new GeneralRepoAccessError('REVISION_CONFLICT', 'expected_sha256 is required when applying a patch', { path: target.relativePath });
    }
    const current = readMutationFile(target.existing, ignore);
    const beforeHash = current.sha256;
    assertExpectedHash(target.relativePath, expectedHash, beforeHash);
    const beforeText = assertTextPatchable(current.raw, target.relativePath);
    const patched = applyPatchContent(beforeText, args);

    atomicWriteFile(target, patched.raw, current.mode, {
      beforeCommit: () => {
        beforeMutationCommit(ctx, repo, 'apply_patch', [target.relativePath]);
        readExpectedExistingWriteTarget(repo, ignore, target.relativePath, expectedHash);
      },
    });
    invalidateRepoCaches(repo);

    return mutationResult(ctx, repo, ignore, target, {
      operation: 'patch',
      beforeHash,
      beforeSize: current.raw.length,
      extra: {
        patch: {
          format: patched.format,
          applied_count: patched.applied.length,
          applied: patched.applied,
        },
      },
    });
  });
}

function movePathTool(ctx: GeneralRepoToolContext, args: Record<string, unknown>): McpToolResult {
  const repo = resolveRepo(ctx, args.repo_id);
  assertRepoWriteEnabled(repo);
  const ignore = readIgnorePolicy(repo.canonicalRoot);
  const initialSource = resolveRepoPath(repo, args.from_path, ignore, { requireFile: true });
  const initialTarget = resolveRepoWritePath(repo, args.to_path, ignore);
  const expectedHash = typeof args.expected_sha256 === 'string' ? args.expected_sha256.trim() : '';
  const mustNotExist = booleanArg(args.must_not_exist, false);

  return withMutationLocks(repo, [initialSource.relativePath, initialTarget.relativePath], () => {
    const source = resolveRepoPath(repo, args.from_path, ignore, { requireFile: true });
    if (source.type === 'symlink') {
      throw new GeneralRepoAccessError('SYMLINK_ESCAPE', 'move_path does not move symlinks', { path: source.relativePath });
    }
    const current = readMutationFile(source, ignore);
    const beforeHash = current.sha256;
    if (!expectedHash) {
      throw new GeneralRepoAccessError('REVISION_CONFLICT', 'expected_sha256 is required when moving a file', {
        path: source.relativePath,
        actual_sha256: beforeHash,
      });
    }
    assertExpectedHash(source.relativePath, expectedHash, beforeHash);
    const target = resolveRepoWritePath(repo, args.to_path, ignore);
    if (!mustNotExist) {
      throw new GeneralRepoAccessError('REVISION_CONFLICT', 'must_not_exist: true is required when moving to a new target', {
        path: target.relativePath,
      });
    }
    assertWriteTargetAbsent(target);

    commitMoveNoOverwrite(source, target, () => {
      beforeMutationCommit(ctx, repo, 'move_path', [source.relativePath, target.relativePath]);
      const latestSource = resolveRepoPath(repo, source.relativePath, ignore, { requireFile: true });
      const latest = readMutationFile(latestSource, ignore);
      assertExpectedHash(source.relativePath, expectedHash, latest.sha256);
      const latestTarget = resolveRepoWritePath(repo, target.relativePath, ignore);
      assertWriteTargetAbsent(latestTarget);
    }, () => {
      ctx.testHooks?.beforeNativeMoveCommit?.({
        repoRoot: repo.canonicalRoot,
        fromPath: source.relativePath,
        toPath: target.relativePath,
      });
    });
    invalidateRepoCaches(repo);

    return mutationResult(ctx, repo, ignore, target, {
      operation: 'move',
      tool: 'move_path',
      responsePath: target.relativePath,
      changedPaths: [source.relativePath, target.relativePath],
      beforeHash,
      beforeSize: current.raw.length,
      extra: {
        from_path: source.relativePath,
        to_path: target.relativePath,
        move: {
          source_sha256: beforeHash,
          target_must_not_exist: true,
        },
      },
    });
  });
}

function deletePathTool(ctx: GeneralRepoToolContext, args: Record<string, unknown>): McpToolResult {
  const repo = resolveRepo(ctx, args.repo_id);
  assertRepoWriteEnabled(repo);
  const ignore = readIgnorePolicy(repo.canonicalRoot);
  const recursive = booleanArg(args.recursive, false);
  const initialTarget = resolveRepoPath(repo, args.path, ignore);
  const expectedHash = typeof args.expected_sha256 === 'string' ? args.expected_sha256.trim() : '';

  return withMutationLocks(repo, [initialTarget.relativePath], () => {
    const target = resolveRepoPath(repo, args.path, ignore);
    if (target.type === 'directory') {
      if (recursive) {
        throw new GeneralRepoAccessError('INVALID_RANGE', 'recursive delete is disabled in v1', { path: target.relativePath, recursive });
      }
      throw new GeneralRepoAccessError('NOT_A_FILE', 'delete_path only deletes regular files; directory deletion is disabled', {
        path: target.relativePath,
        recursive: false,
      });
    }
    if (target.type === 'symlink') {
      throw new GeneralRepoAccessError('SYMLINK_ESCAPE', 'delete_path does not delete symlinks', { path: target.relativePath });
    }
    if (!target.contentFile) {
      throw new GeneralRepoAccessError('NOT_A_FILE', 'delete_path only deletes regular files', { path: target.relativePath });
    }
    const current = readMutationFile(target, ignore);
    const beforeHash = current.sha256;
    if (!expectedHash) {
      throw new GeneralRepoAccessError('REVISION_CONFLICT', 'expected_sha256 is required when deleting a file', {
        path: target.relativePath,
        actual_sha256: beforeHash,
      });
    }
    assertExpectedHash(target.relativePath, expectedHash, beforeHash);
    const deleted = metadataForResolved(target, ignore, undefined, { contentHash: true, cache: false });

    beforeMutationCommit(ctx, repo, 'delete_path', [target.relativePath]);
    const latest = resolveRepoPath(repo, target.relativePath, ignore, { requireFile: true });
    const latestFile = readMutationFile(latest, ignore);
    assertExpectedHash(target.relativePath, expectedHash, latestFile.sha256);
    injectMutationFault('delete_before_unlink');
    rmSync(target.canonicalPath);
    fsyncDirectoryBestEffort(dirname(target.canonicalPath));
    invalidateRepoCaches(repo);

    return deleteMutationResult(ctx, repo, ignore, deleted, beforeHash, current.raw.length);
  });
}

export function listGeneralRepoRecords(ctx: GeneralRepoToolContext): Array<{ repo_id: string; display_name: string; readable: boolean; access_mode: RepoHarnessAccessMode; source: RepoRecord['source'] }> {
  return uniqueRepoRecords(ctx).map((repo) => ({
    repo_id: repo.repoId,
    display_name: repo.displayName,
    readable: true,
    access_mode: repo.accessMode,
    source: repo.source,
  }));
}

export function isGeneralRepoTool(name: string): name is GeneralRepoToolName {
  return (GENERAL_REPO_TOOLS as readonly string[]).includes(name);
}

export function buildGeneralRepoToolDefinitions(): GeneralRepoToolDefinition[] {
  const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  const writeTool = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };
  return buildRepoToolSchemas().map((schema) => ({
    ...schema,
    annotations: WRITE_TOOLS.has(schema.name) ? writeTool : readOnly,
  }));
}

export async function callGeneralRepoTool(ctx: GeneralRepoToolContext, name: string, args: Record<string, unknown> = {}): Promise<McpToolResult> {
  const startedAtMs = Date.now();
  const callCorrelationId = correlationId(name);
  try {
    let result: McpToolResult;
    switch (name) {
      case 'get_repo_capabilities':
        result = getRepoCapabilities(ctx, args);
        break;
      case 'repo_manifest':
        result = repoManifest(ctx, args);
        break;
      case 'list_tree':
        result = listTree(ctx, args);
        break;
      case 'search_text':
        result = searchText(ctx, args);
        break;
      case 'read_file':
        result = readFileTool(ctx, args);
        break;
      case 'read_files':
        result = readFiles(ctx, args);
        break;
      case 'stat_file':
        result = statFile(ctx, args);
        break;
      case 'write_file':
        result = writeFileTool(ctx, args);
        break;
      case 'apply_patch':
        result = applyPatchTool(ctx, args);
        break;
      case 'move_path':
        result = movePathTool(ctx, args);
        break;
      case 'delete_path':
        result = deletePathTool(ctx, args);
        break;
      default:
        return errorResult('INTERNAL_ADAPTER_ERROR', `tool is not a general repo reader tool: ${name}`, { retryable: false });
    }
    const durationMs = Date.now() - startedAtMs;
    const correlated = withCorrelationId(result, callCorrelationId);
    audit(ctx, name, 'ok', args, auditTargetPath(args), undefined, {
      ...auditDetailsFromResult(correlated, args, durationMs, name),
      correlationId: callCorrelationId,
    });
    writeToolObservability(ctx, name, 'ok', args, correlated, durationMs, callCorrelationId);
    return correlated;
  } catch (error) {
    const durationMs = Date.now() - startedAtMs;
    if (error instanceof GeneralRepoAccessError) {
      const message = redactMcpText(error.message).text;
      const result = withCorrelationId(errorResult(error.code, message, { details: error.details, retryable: error.retryable }), callCorrelationId);
      audit(ctx, name, 'blocked', args, auditTargetPath(args), message, {
        ...auditDetailsFromError(error, args, durationMs, name),
        correlationId: callCorrelationId,
      });
      writeToolObservability(ctx, name, 'blocked', args, result, durationMs, callCorrelationId, error.code);
      return result;
    }
    const message = redactMcpText(error instanceof Error ? error.message : String(error)).text;
    const result = withCorrelationId(errorResult('INTERNAL_ADAPTER_ERROR', message, { retryable: false }), callCorrelationId);
    audit(ctx, name, 'failed', args, auditTargetPath(args), message, {
      repoId: stringField(args.repo_id),
      operation: name,
      relativePaths: auditPaths(args),
      durationMs,
      correlationId: callCorrelationId,
      errorCode: 'INTERNAL_ADAPTER_ERROR',
    });
    writeToolObservability(ctx, name, 'failed', args, result, durationMs, callCorrelationId, 'INTERNAL_ADAPTER_ERROR');
    return result;
  }
}
