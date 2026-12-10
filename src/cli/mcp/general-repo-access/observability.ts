import { randomBytes } from 'crypto';
import { join } from 'path';
import { sha256Hex } from '../../../core/evidence/sha256';
import { isRecord } from '../../../core/evidence/is-record';
import { appendSegmentedLog } from '../../../effects/segmented-log';
import { hashMcpInput, tryWriteMcpAuditEntry } from '../audit';
import { MCP_METRICS_RELATIVE_PATH, MCP_TRACE_RELATIVE_PATH } from '../log-paths';
import type { McpToolResult } from '../result';
import type { McpAuditEntry } from '../types';
import type { GeneralRepoAccessError } from './authority';
import { cachePaths } from './args';
import { FILESYSTEM_BACKEND, PATH_ESCAPE_ERROR_CODES, WRITE_TOOLS } from './constants';
import type { GeneralRepoToolContext } from './types';

export function audit(ctx: GeneralRepoToolContext, tool: string, status: 'ok' | 'blocked' | 'failed', input: unknown, targetPath?: string, error?: string, details: Partial<McpAuditEntry> = {}): void {
  tryWriteMcpAuditEntry(ctx.repoRoot, {
    timestamp: new Date().toISOString(),
    tool,
    status,
    actor: `mcp:${ctx.policy.profile}`,
    result: status,
    targetPath,
    inputHash: hashMcpInput(input),
    ...details,
    error,
  });
}

export function auditTargetPath(input: Record<string, unknown>): string | undefined {
  if (typeof input.path === 'string') return input.path;
  if (typeof input.from_path === 'string' && typeof input.to_path === 'string') return `${input.from_path} -> ${input.to_path}`;
  return undefined;
}

export function auditPaths(input: Record<string, unknown>): string[] {
  const paths = new Set<string>();
  if (typeof input.path === 'string') paths.add(input.path);
  if (typeof input.from_path === 'string') paths.add(input.from_path);
  if (typeof input.to_path === 'string') paths.add(input.to_path);
  if (Array.isArray(input.paths)) {
    for (const path of input.paths) {
      if (typeof path === 'string') paths.add(path);
    }
  }
  return [...paths];
}

function recordObject(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  return value;
}

function recordArray(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => recordObject(entry))
    .filter((entry): entry is Record<string, unknown> => entry !== null);
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const values = value.filter((entry): entry is string => typeof entry === 'string');
  return values.length > 0 ? values : undefined;
}

export function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

function numberField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function auditDetailsFromResult(result: McpToolResult, input: Record<string, unknown>, durationMs: number, tool: string): Partial<McpAuditEntry> {
  const payload = recordObject(result.structuredContent);
  if (!payload) {
    return {
      repoId: stringField(input.repo_id),
      operation: tool,
      relativePaths: auditPaths(input),
      durationMs,
    };
  }
  const diff = recordObject(payload.diff);
  const relativePaths = stringArray(payload.paths)
    ?? auditPaths(input);
  return {
    repoId: stringField(payload.repo_id) ?? stringField(input.repo_id),
    operation: stringField(payload.operation) ?? stringField(input.operation) ?? tool,
    relativePaths,
    mutationId: stringField(payload.mutation_id),
    fileHashes: diff ? {
      before_sha256: typeof diff.before_sha256 === 'string' ? diff.before_sha256 : diff.before_sha256 === null ? null : undefined,
      after_sha256: typeof diff.after_sha256 === 'string' ? diff.after_sha256 : diff.after_sha256 === null ? null : undefined,
    } : undefined,
    durationMs,
  };
}

export function auditDetailsFromError(error: GeneralRepoAccessError, input: Record<string, unknown>, durationMs: number, tool: string): Partial<McpAuditEntry> {
  return {
    repoId: stringField(input.repo_id),
    operation: tool,
    relativePaths: auditPaths(input),
    durationMs,
    errorCode: error.code,
  };
}

function mcpMetricsPath(repoRoot: string): string {
  return join(repoRoot, MCP_METRICS_RELATIVE_PATH);
}

function mcpTracePath(repoRoot: string): string {
  return join(repoRoot, MCP_TRACE_RELATIVE_PATH);
}

export function correlationId(tool: string): string {
  return `mcpcorr_${sha256Hex(`${tool}\0${Date.now()}\0${randomBytes(8).toString('hex')}`).slice(0, 16)}`;
}

function tryAppendJsonLine(repoRoot: string, path: string, entry: Record<string, unknown>): void {
  try {
    appendSegmentedLog(path, `${JSON.stringify(entry)}\n`, repoRoot);
  } catch (_error) {
    // Observability must never change MCP tool behavior.
  }
}

export function withCorrelationId(result: McpToolResult, id: string): McpToolResult {
  const payload = recordObject(result.structuredContent);
  if (!payload) return result;
  const nextPayload = { ...payload, correlation_id: id };
  return {
    ...result,
    structuredContent: nextPayload,
    content: [{ type: 'text', text: JSON.stringify(nextPayload, null, 2) }],
  };
}

function payloadDiff(payload: Record<string, unknown> | null): Record<string, unknown> | null {
  return recordObject(payload?.diff);
}

function payloadPathDigest(payload: Record<string, unknown> | null, input: Record<string, unknown>): string {
  const snapshotCache = recordObject(payload?.snapshot_cache);
  const digest = stringField(snapshotCache?.path_digest);
  if (digest) return digest;
  return `sha256:${sha256Hex(JSON.stringify(cachePaths(auditPaths(input))))}`;
}

function payloadPathCount(payload: Record<string, unknown> | null, input: Record<string, unknown>): number {
  const snapshotCache = recordObject(payload?.snapshot_cache);
  const paths = stringArray(snapshotCache?.paths);
  return paths?.length ?? cachePaths(auditPaths(input)).length;
}

function payloadBytesReturned(payload: Record<string, unknown> | null): number {
  let total = numberField(payload?.bytes_returned) ?? 0;
  for (const result of recordArray(payload?.results)) {
    total += numberField(result.bytes_returned) ?? 0;
  }
  return total;
}

function payloadBytesWritten(payload: Record<string, unknown> | null): number {
  const diff = payloadDiff(payload);
  return numberField(diff?.bytes_after) ?? 0;
}

function resultErrorCode(payload: Record<string, unknown> | null): string | undefined {
  return stringField(recordObject(payload?.error)?.code);
}

export function writeToolObservability(ctx: GeneralRepoToolContext, tool: string, status: 'ok' | 'blocked' | 'failed', input: Record<string, unknown>, result: McpToolResult | null, durationMs: number, id: string, errorCode?: string): void {
  const payload = recordObject(result?.structuredContent);
  const effectiveErrorCode = errorCode ?? resultErrorCode(payload);
  const manifestIncomplete = tool === 'repo_manifest' && payload?.complete === false;
  const writeConflict = effectiveErrorCode === 'REVISION_CONFLICT';
  const atomicWriteFailure = WRITE_TOOLS.has(tool) && (effectiveErrorCode === 'INJECTED_MUTATION_FAULT' || status === 'failed');
  const pathEscapeAttempt = effectiveErrorCode ? PATH_ESCAPE_ERROR_CODES.has(effectiveErrorCode) : false;

  const metric = {
    schema_version: 1,
    event_type: 'mcp_tool_metric',
    timestamp: new Date().toISOString(),
    correlation_id: id,
    repo_id: stringField(payload?.repo_id) ?? stringField(input.repo_id),
    tool,
    operation: stringField(payload?.operation) ?? tool,
    status,
    error_code: effectiveErrorCode,
    duration_ms: durationMs,
    path_count: payloadPathCount(payload, input),
    path_digest: payloadPathDigest(payload, input),
    bytes_returned: payloadBytesReturned(payload),
    bytes_written: payloadBytesWritten(payload),
    partial: payload?.partial === true,
    manifest_incomplete: manifestIncomplete,
    snapshot_stale: effectiveErrorCode === 'SNAPSHOT_STALE',
    write_conflict: writeConflict,
    atomic_write_failure: atomicWriteFailure,
    path_escape_attempt: pathEscapeAttempt,
  };

  const trace = {
    schema_version: 1,
    event_type: 'mcp_tool_trace',
    timestamp: metric.timestamp,
    correlation_id: id,
    trace_id: id,
    repo_id: metric.repo_id,
    tool,
    status,
    duration_ms: durationMs,
    error_code: effectiveErrorCode,
    route: ['mcp_tool_gateway', 'repo_policy', 'path_guard_ignore_policy', FILESYSTEM_BACKEND, 'response'],
    backend: FILESYSTEM_BACKEND,
  };

  tryAppendJsonLine(ctx.repoRoot, mcpMetricsPath(ctx.repoRoot), metric);
  tryAppendJsonLine(ctx.repoRoot, mcpTracePath(ctx.repoRoot), trace);
}
