---
schemaVersion: archcontext.adr/v1
title: Operator health protocol for desktop integration
status: accepted
decidedAt: 2026-11-06
appliesTo:
  - capability.runtime-harness.operator
---

# ADR-0003: Operator health protocol for desktop integration

## Context

The desktop shell has its own release version. The npm packages in this
repository release in lockstep. The shell needs a contract that identifies
the server behavior it can use, separate from the package release version.
This decision records [#1890](https://github.com/Ancienttwo/repo-harness/issues/1890)
and the [desktop handshake decision in #1298](https://github.com/Ancienttwo/repo-harness/issues/1298#issuecomment-6675473710).
[#1968](https://github.com/Ancienttwo/repo-harness/issues/1968) added the
first native call in protocol 3. Replacing the browser shell with the native
desktop application retires HTML cookie distribution and moves the startup
handshake and write authentication to protocol 4.

## Decision

`GET /healthz` returns `ok: true`, `service: "repo-harness-operator"`,
`protocol: 4` and `version`, the core package version. The server imports
`version` from its own `package.json`. It does not read the current working
directory's package metadata or import the CLI.

`/healthz.protocol` is the desktop integration contract. Its owner is
`OPERATOR_SERVER_PROTOCOL` in `src/effects/operator/server.ts`. Bump it only
for a breaking change to one of these shell-facing surfaces:

- Health response fields.
- Startup handshake output.
- Origin, method, and write-token header rules.
- Shutdown behavior.
- An API or CLI surface that the shell uses.

A new native requirement that the shell must provide is a breaking change. A
UI-only change does not bump this protocol. A package version change alone
does not bump it. The `version` field identifies the core release; it does
not replace the integration protocol.

### Protocol 4 surfaces

A protocol-4 shell and server agree on exactly these surfaces:

- Health: `{ ok: true, service: "repo-harness-operator", protocol: 4, version }`.
  The response type keeps the name `OperatorHealthResponseV2`.
- Startup handshake: `rh operator serve --port 0 --exit-on-stdin-close` prints
  one JSON line on stdout:
  `{"url":"http://127.0.0.1:<port>","write_token":"<32-byte-base64url>","protocol":4}`.
- Write authentication and request rules:
  - `Host` must match the listening authority (`421 host_not_allowed`).
  - Cross-origin `Origin` is refused (`403 origin_not_allowed`).
  - Only `GET`, `HEAD`, and `POST` are admitted (`405 method_not_allowed`,
    blocking browser CORS `OPTIONS` preflight).
  - `POST /api/v1/*` requires `Content-Type: application/json`,
    `X-Repo-Harness-Write-Token: <write_token>` matching the in-process token
    in constant time (`403 write_token_invalid`), a 64 KiB body cap, a 5 s
    body deadline, and a lower-case UUID `request_id`.
- Shutdown: `SIGTERM` or `--exit-on-stdin-close` stdin EOF stops the server.
- `GET /api/v1/dev-activity`: the shell reads `projection_version`, `status`
  and `attention[].kind`, `attention[].subject_id` and `attention[].summary`.
- `rh worktrees path --repository <repo_id> --worktree <wt_id>`:
  one JSON line `{"protocol":1,"kind":"operator_worktree_path","repository_id",
  "worktree_id","path"}`, where `path` is the absolute real path of a
  registered worktree. A refusal prints `{"error":{"code","message"}}` on
  stderr and exits 2. The codes are `invalid_argument`,
  `inventory_unavailable`, `repository_not_found` and `worktree_not_found`.
  A worktree that Git lists but whose directory is missing gives
  `worktree_not_found`.
  The shell runs the command with its login environment. No HTTP response
  carries the path.
- Native desktop shell surfaces replace the earlier `window.repoHarnessDesktop`
  browser bridge: the shell owns opening worktrees (`rh worktrees path` + macOS
  Terminal/Editor launch), Dock badge, notifications, and `repo-harness://`
  deep links directly in-process.
- App routes: `#home`, `#board/...`, and `#<workspace>`.

The startup check is an exact protocol match.

## Consequences

The server serves protocol 4 only. It has no protocol 1, 2, or 3 path or
translator, and no cookie write-token fallback. A protocol-3 shell refuses a
protocol-4 server with `protocol_unsupported`. The native desktop app and the
protocol-4 server move together.

Other route protocols keep their own contracts. This change does not alter
`BOARD_PROTOCOL` 3, `BOARD_PARENTS_PROTOCOL` 4, `BOARD_SUMMARIES_PROTOCOL` 3
or `QUOTA_PROTOCOL` `repo-harness.quota.v1`.
