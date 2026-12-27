---
name: repo-harness-cloud-bridge
description: In a Claude cloud container running the cloud install profile, check which rh commands work locally vs fail with remote_only, enforce cloud token and GraphQL boundaries, and hand off local-host work (Herdr seats, council, Codex cross-review, quota, autopilot, board dispatch) to the owner's Mac through Remote Control. Exclude local hosts.
when_to_use: "repo-harness-cloud-bridge, remote_only, cloud profile, Remote Control, local Mac hand-off"
---

# repo-harness-cloud-bridge

Bot entrypoint. Use this skill in a Claude cloud container installed with
`--profile cloud`, either on explicit invocation or when an `rh` command fails
with `remote_only`. It maps cloud-available vs local-host capabilities and
defines the Remote Control hand-off. For gh-only coordination steps, follow
`repo-harness-issue-flow`.

## Check Profile First

Run `rh doctor --json` and inspect the `install-profile` check (`profile` and
`remote_only`).

- If `profile` is not `cloud`, stop: this host runs the local profile and does
  not use this bridge.
- Each CLI command declares its environment (`local`, `cloud`, or `both`) at its
  registration site. Run `rh commands --json` and inspect `environment` and
  `plugin` for the exact command list, or read `install-profile.remote_only`
  from `rh doctor --json` for the collapsed local-only command list.

## Command Boundaries on the Cloud Profile

The `cloud` profile installs `core` plus the fixed plugins `architecture` and
`product`, the agent fleet, and Mermaid. It installs no hook adapters. A
switch from `local` reverts the intact Claude hook and status-line entries that
rh provably wrote, and keeps user-edited and unproved entries. It refuses
`--plugins` and `--no-plugins`.

- **Available in the container:** commands with `environment: "both"` (or
  `"cloud"`) whose `plugin` is `"core"`, `"architecture"`, or `"product"`, plus
  GitHub REST CLI calls (`gh api` REST endpoints, `gh issue create|edit|comment`,
  `gh pr create|edit|comment`). Use `rg`, `ast-grep`, and host LSP tools for
  code search. Worktrees created
  in the container are ephemeral and disappear when the container exits.
- **Fail closed with `remote_only`:** commands with `environment: "local"` fail
  with exit code 1 and `remote_only` in the root `preAction` gate before any
  action or plugin check. `rh doctor` reports `magpie`, `herdr-notify-relay` and
  `board-attention-watcher` as `na` (remote-only) without probing them.
- **Refused as unselected plugins (`install_plugin_unavailable`):** commands
  with `environment: "both"` owned by `operator`, `mcp`, `peer-runtime`, or
  `strategy-memory` fail closed because the `cloud` profile locks plugins to
  `architecture,product`.

Query the live command tree instead of keeping a second list:

```bash
rh commands --json   # path, plugin, environment (local | cloud | both)
rh doctor --json     # install-profile.profile and install-profile.remote_only
```

## GitHub GraphQL Boundary

The cloud egress proxy refuses GitHub GraphQL requests with HTTP 403 (`use the
REST API`), while `gh api` REST calls succeed. Board, review, and publication
operations use GitHub REST (#3880), including `rh publication merge` and
`rh board merge`. Hand off `rh board post disposition` to the local Mac host: it
checks the PR target with `gh pr view`.

These commands use REST only when the install state records the cloud profile.
When a `provider_unavailable` blocker names `rh install --target claude
--profile cloud`, run that command first.

The merge reads the closing issues from the keywords that GitHub marks in the
rendered PR body and from the active Development sidebar connections. It stops
before any GitHub write when REST cannot prove the set
(`closing_references_incomplete`), for example when the PR has a closing keyword
and its base changed. Then hand off the merge.
Above round 5, `rh review publish` accepts an owner record on the PR or on an
issue with a verified active Development sidebar connection. When REST
cannot prove that connection, run the step on the local host or connect to
that host through Remote Control.

Do not call `gh api graphql` from a cloud container or bypass the merge commands
with `gh pr merge`.

## Hand-Off to the Local Mac Host

When a task hits a `remote_only` command, an unselected local plugin, or a
GraphQL-blocked step:

1. Complete every cloud-capable step first (edits, typecheck, affected tests,
   branch push, PR creation, or offline validation such as
   `rh board triage-check` and `rh arch verify`).
2. Do not simulate, mock, or downgrade the missing local capability inside the
   container.
3. Build one bounded hand-off packet containing:
   - Goal and the exact local-host command to run (for example
     `rh seats council`, `rh board dispatch`, `rh review collect`, or
     `rh quota`).
   - Repository (`owner/repo`) and issue or PR number and URL.
   - Branch name and exact head commit SHA.
   - File scope and forbidden areas.
   - Cloud verification commands already run and their observed results.
   - Return channel: the GitHub issue or PR thread where results should land.
4. Deliver the packet by starting or using a Remote Control session on the
   owner's local Mac host (routing to the repository's local orchestrator seat
   for multi-seat dispatch, council, or cross-model review). If no Remote
   Control session is available, report the blocked step and hand-off packet
   directly to the owner.
5. Read results back from the GitHub issue or PR thread.

## Credentials and Boundaries

- **Cloud GitHub App token only:** use only the GitHub App installation token
  that the container already injects, scoped to attached repositories. Never
  request, add, store, print, or copy a personal access token (PAT), macOS
  Keychain secret, Codex/OpenAI/Gemini/Pi credential, magpie credential, or
  `.env` secret in the cloud container (owner decision, #3875).
- **No Claude-only council:** `rh seats council` stays on the local Mac host so
  cross-vendor seats remain intact (owner decision, #3875). Do not emulate a
  council with Claude-only subagents in the cloud.
- **No local Herdr or cross-review substitute:** never replace Herdr seats,
  `repo-harness-cross-review`, or `rh board review` with tmux or local
  subprocesses in the cloud container.
- **No fabricated evidence:** never manufacture acceptance receipts, review
  records, or local check passes for steps that require the Mac host.
