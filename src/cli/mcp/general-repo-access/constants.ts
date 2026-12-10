import type { EntryMetadataCacheValue, VisibleEntrySnapshot } from './types';

export const GENERAL_REPO_TOOLS = [
  'get_repo_capabilities',
  'repo_manifest',
  'list_tree',
  'search_text',
  'read_file',
  'read_files',
  'stat_file',
  'write_file',
  'apply_patch',
  'move_path',
  'delete_path',
] as const;

export const FILESYSTEM_BACKEND = 'filesystem' as const;
export const DEFAULT_PAGE_SIZE = 300;
export const HARD_PAGE_SIZE = 1000;
export const HARD_READ_BYTES = 262_144;
export const MAX_READ_LINES = 2_000;
export const BINARY_PROBE_BYTES = 8 * 1024;
export const SEARCH_FILE_SCAN_BYTES = 1024 * 1024;
export const DEFAULT_SEARCH_RESULTS = 50;
export const HARD_SEARCH_RESULTS = 100;
export const SNAPSHOT_TTL_MS = 5 * 60_000;
export const MAX_SNAPSHOT_CACHE_ENTRIES = 16;
export const MAX_ENTRY_METADATA_CACHE_ENTRIES = 200_000;
export const MAX_SNAPSHOT_BUILD_ATTEMPTS = 2;
export const SNAPSHOT_CACHE = new Map<string, VisibleEntrySnapshot>();
export const ENTRY_METADATA_CACHE = new Map<string, EntryMetadataCacheValue>();
export const WRITE_TOOLS = new Set<string>(['write_file', 'apply_patch', 'move_path', 'delete_path']);
export const MCP_MUTATION_LOCKS_RELATIVE_PATH = 'mcp/mutation-locks';
export const MUTATION_FAULT_ENV = 'REPO_HARNESS_MCP_MUTATION_FAULT_POINT';
export const PATH_ESCAPE_ERROR_CODES = new Set(['INVALID_RELATIVE_PATH', 'PATH_OUTSIDE_REPO', 'SYMLINK_ESCAPE']);

export type GeneralRepoToolName = typeof GENERAL_REPO_TOOLS[number];
