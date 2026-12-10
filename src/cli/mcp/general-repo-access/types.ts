import type { Dirent } from 'fs';
import type { McpPolicy } from '../types';
import type { IgnorePolicy, RepoEntryType, SymlinkTargetKind } from './authority';

export interface GeneralRepoToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export interface GeneralRepoToolContext {
  repoRoot: string;
  policy: McpPolicy;
  testHooks?: {
    afterSnapshotWalk?: (event: { repoRoot: string; kind: 'complete' | 'manifest_page'; attempt: number }) => void;
    beforeMutationCommit?: (event: { repoRoot: string; tool: string; paths: string[] }) => void;
    beforeNativeMoveCommit?: (event: { repoRoot: string; fromPath: string; toPath: string }) => void;
  };
}

export type SnapshotState = 'ready' | 'stale';
export const ENTRY_REVISION: unique symbol = Symbol('entryRevision');

export interface SnapshotRevisionValidation {
  stale: boolean;
  partial: boolean;
  walkerErrors: number;
  digest: string;
  ignore: IgnorePolicy;
}

export interface VisibleEntrySnapshotBuild {
  snapshot: VisibleEntrySnapshot;
  ignore: IgnorePolicy;
}

export interface ManifestPageSnapshotBuild extends VisibleEntrySnapshotBuild {
  counts: ManifestCounts;
  nextCursor: string | null;
}

export interface ManifestEntry {
  [ENTRY_REVISION]?: string;
  path: string;
  type: RepoEntryType;
  size?: number;
  modified_at?: string;
  sha256?: string;
  binary?: boolean;
  readable: boolean;
  writable: boolean;
  symlink_target_kind: SymlinkTargetKind;
}

export interface ManifestCounts {
  entries: number;
  files: number;
  directories: number;
  symlinks: number;
  text: number;
  binary: number;
  content_deferred: number;
}

export interface VisibleEntrySnapshot {
  id: string;
  repoId: string;
  repoRoot: string;
  coverage: 'complete' | 'page';
  content: 'exact' | 'metadata';
  state: SnapshotState;
  createdAtMs: number;
  createdAt: string;
  expiresAt: string;
  ttlMs: number;
  cacheKey: string;
  cacheHit: boolean;
  cacheSize: number;
  entries: ManifestEntry[];
  entriesByPath: Map<string, ManifestEntry>;
  manifestDigest: string;
  partial: boolean;
  walkerErrors: number;
  entryMetadataCacheHits: number;
  entryMetadataCacheMisses: number;
}

export interface EntryMetadataCacheStats {
  hits: number;
  misses: number;
}

export interface PendingWalkEntry {
  relativePath: string;
  absolutePath: string;
  dirent: Dirent;
}

export interface EntryMetadataCacheValue {
  entry: ManifestEntry;
  lastUsedAtMs: number;
}
