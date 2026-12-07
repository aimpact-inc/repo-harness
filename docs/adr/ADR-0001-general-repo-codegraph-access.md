---
schemaVersion: archcontext.adr/v1
title: General Repo Access over the Authorized Filesystem
decidedAt: 2026-06-22
appliesTo:
  - capability.runtime-mcp.general-repo-access
---

# ADR-0001: General Repo Access over the Authorized Filesystem

- Date: 2026-06-22
- Provenance: Originated in [#18](https://github.com/Ancienttwo/repo-harness/pull/18),
  moved from `docs/architecture/decisions/20260622-general-repo-codegraph-access.md`
  on 2026-10-27 (#1015), hardened with `.git` refusal on 2026-10-27 (#1028), and
  consolidated onto direct filesystem execution on 2026-12-06 (#4055).

## Context

The earlier MCP reader served only repo-harness planning surfaces and guarded
workflow artifacts. The general repo API gives MCP clients complete read and
guarded write access to user-approved repositories, excluding `.git` and paths
matched by each repository's `.ignore` file.

Authorization and repository visibility must stay under one policy engine.
Serving the API directly over the authorized filesystem eliminates index drift,
stale visibility omissions, and dual-source inventory checks.

## Decision

Repo-harness owns authorization, path policy, ignore policy, snapshot semantics,
mutation safety, and audit boundaries. All general repo tools run solely over
the authorization-gated, `.ignore`-filtered filesystem (`backend: "filesystem"`).

The external MCP contract accepts `repo_id` plus repo-relative paths. Local
absolute paths stay server-side in the repository registry and are rejected as
tool inputs.

For every registered repository:

- The registered repository whitelist is the repo-level authorization boundary.
- Any path containing a `.git` segment at any depth is refused (`PATH_DENIED`).
  The segment match ignores case (`.GIT`, `.Git`) so case-insensitive
  filesystems cannot reach git metadata, config, or hooks (`.git/hooks/*`,
  `.git/config`). The check runs on both the logical path and the physical path
  after `realpath` for all read and write tools. `repo_manifest` and `list_tree`
  never emit `.git` entries.
- `.ignore` is the sole content-level exclusion source outside `.git`.
  `.gitignore`, `.rgignore`, dotfile status, file extension, hidden directory
  status, and workflow-artifact status are not implicit policy.
- Canonical root containment and symlink containment are enforced on every read
  and write path.
- Authorized file content is returned unredacted to MCP callers. Logs, traces,
  metrics, errors, and audit records never include file content or patch text.
- Write tools fail closed on read-only repositories. Write access requires an
  explicit repo-level `read_write` capability, advertised through
  `get_repo_capabilities.write_tools`.
- Every overwriting write, patch, move, or delete requires an exact
  `expected_sha256` precondition (`REVISION_CONFLICT` when omitted or
  mismatched). File creation and move targets require `must_not_exist: true`
  (`TARGET_EXISTS` when the target already exists).

## Tool Boundary

The live general repo surface (`src/cli/mcp/general-repo-access.ts`,
`src/cli/mcp/general-repo-access/tool-schemas.ts`) exposes 11 tools over
`backend: "filesystem"`:

- Read tools (7): `get_repo_capabilities`, `repo_manifest`, `list_tree`,
  `search_text`, `read_file`, `read_files`, `stat_file`.
- Write tools (4): `write_file`, `apply_patch`, `move_path`, `delete_path`.

Mutation rules:

- `write_file` creates (`must_not_exist: true`) or replaces (`expected_sha256`)
  one regular file using an atomic same-directory temporary file, `fsync`, and
  commit (`linkSync` with no-overwrite for creates; `renameSync` for
  replacements). Replacements preserve existing file mode bits.
- `apply_patch` edits existing text files only and accepts structured
  `old_text`/`new_text` edits or a guarded `unified_diff`. Both modes require an
  exact `expected_sha256` precondition; each edit or hunk also acts as a local
  text precondition and returns `REVISION_CONFLICT` on mismatch. Commits use the
  same atomic same-directory rename path.
- `move_path` moves regular files only. It refuses symlinks and directories,
  requires source `expected_sha256`, requires the target parent directory to
  exist, requires `must_not_exist: true`, and commits via atomic no-overwrite
  native rename.
- `delete_path` deletes regular files only and requires `expected_sha256`.
  Symlink deletion, directory deletion, and `recursive: true` fail before any
  filesystem mutation in v1.
- All four write tools acquire per-path mutation locks, re-check preconditions
  immediately before commit, invalidate in-process snapshot and metadata caches,
  and return the common consistency fields together with `mutation_id`,
  `before`, `after`, and `diff` (byte counts and SHA-256 hashes only).
  Filesystem `mtime` updates on commit; ownership, xattrs, and platform-specific
  metadata are not preserved in v1.

## Snapshot Contract

Every read and mutation response carries the same public consistency fields:

- `repo_id`
- `snapshot_id`
- `snapshot_state`
- `snapshot_created_at`
- `snapshot_expires_at`
- `snapshot_ttl_ms`
- `snapshot_cache`
- `backend` (`"filesystem"`)
- `ignore_digest`
- `stale`
- `partial`
- `next_cursor`

If a request cannot be served from one coherent snapshot, or if a caller-supplied
`snapshot_id` no longer matches the current revision, the tool fails with
`SNAPSHOT_STALE` or surfaces explicit `stale` / `partial` state instead of
mixing results from different versions.

## Invariants

- Every path passes canonical root containment, symlink containment,
  case-insensitive `.git` refusal, and `.ignore` policy checks before filesystem
  access.
- `repo_manifest` is the visible file-set authority. `search_text` scans
  bounded text files and is not a completeness proof.
- Transport limits produce pagination, chunking, or explicit errors. They never
  silently drop files from `repo_manifest`.
- Binary and unsupported files remain visible through metadata even when text
  content is unavailable.

## Tradeoffs

Running all 11 tools directly over the filesystem keeps one authorization and
inventory model with deterministic `.ignore` parity and no index-lag states. The
cost is filesystem traversal backed by bounded in-process snapshot and entry
metadata caches (`SNAPSHOT_CACHE`, `ENTRY_METADATA_CACHE`).

## Out Of Scope

- Arbitrary local filesystem access outside registered repositories.
- Shell, process execution, remote Codex execution, or browser automation.
- MCP mutation of the repository whitelist itself.
- Full binary parsing.
- Directory creation, empty-directory mutation, and recursive delete in v1.

## Retired Options

- **CodeGraph adapter and dual-backend fallback (`#18`, retired in `#4055`)**:
  `GeneralRepoCodeGraphAdapter` and `src/cli/tools/codegraph-reader.ts` were
  removed because maintaining an external index alongside filesystem policy
  added lag and dual-authority complexity without improving manifest coverage.
- **Explicit index refresh tool and index wire fields (`#18`, retired in
  `#4055`)**: `refresh_repo_index`, `codegraph`, `index_revision`,
  `index_state`, `index`, `refresh`, `indexed`, `codegraph_language`,
  `codegraph_node_count`, `codegraph_index_lagging`, `INDEX_UNAVAILABLE`, and
  `INDEX_STALE` were removed from the tool surface and response contract.
- **Index invalidation and refresh event log (`#18`, retired in `#4055`)**:
  `.ai/harness/mcp/index-events.jsonl`, `index_invalidation` / `index_refresh`
  events, dead-letter sync metadata, and `index_state: pending` write payloads
  were retired with the CodeGraph backend.
