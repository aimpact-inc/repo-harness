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
- Treat `install-profile.remote_only` (backed by `REMOTE_ONLY_COMMANDS` in
  `src/cli/installer/remote-only.ts`) as the runtime authority for commands
  that fail closed on this container.

## Command Boundaries on the Cloud Profile

### Available in the container

The `cloud` profile installs `core` plus the fixed plugins `architecture` and
`product`, the Claude hook routes, the agent fleet, Waza, Mermaid, and the
CodeGraph CLI and MCP entry (without pre-building a CodeGraph index).

- **State, verification, setup & diagnostics:** `rh state resolve`,
  `rh state next`, `rh state attempt`, `rh state attempt-repair`,
  `rh verify plan`, `rh run <helper>`, `rh capability resolve`,
  `rh capability blocks`, `rh capability register`,
  `rh capability context status`, `rh capability context sync`, `rh docs list`,
  `rh docs path`, `rh docs show`, `rh commands`, `rh status`, `rh doctor`,
  `rh setup check`, `rh security scan`, `rh config status`, `rh config diff`,
  `rh config restore`, `rh config gc`, `rh retention`, `rh bots list`,
  `rh bots show`, `rh bots register`, `rh init`, `rh install`, `rh update`,
  `rh uninstall`, `rh upgrade decide`, `rh mcp access set`.
- **Architecture & CodeGraph (`architecture` plugin):** `rh arch verify`,
  `rh arch debt`, `rh arch module list`, `rh arch module review-prompt`,
  `rh arch projection status`, `rh arch projection check`,
  `rh arch projection plan`, `rh arch projection apply`,
  `rh arch projection adopt`, `rh arch projection anchors`,
  `rh arch projection hand-edits`, `rh arch projection policy`,
  `rh arch projection render-check`, `rh arch projection slice`,
  `rh arch projection publish`, `rh arch refactor list`,
  `rh arch refactor show`, `rh arch refactor decide`,
  `rh arch refactor resolve`, `rh arch refactor recommendations`,
  `rh arch refactor verify`, `rh arch codegraph ensure`,
  `rh arch codegraph configure`. Build the CodeGraph index on demand when a
  task needs it (`rh init` or `rh arch codegraph ensure --init`).
- **Local worktrees (ephemeral when the container exits):**
  `rh worktrees start`, `rh worktrees status`, `rh worktrees ship`,
  `rh worktrees cleanup`, `rh worktrees sweep`. Do not run
  `rh worktrees runtime` or `rh worktrees notify-merged` in the cloud; both
  expect Herdr terminals.
- **Offline & REST-only board, capacity, fleet & review helpers:**
  `rh capacity show`, `rh board triage-check`, `rh board post <kind>` for `plan`, `hold`,
  `release`, `question`, `decision`, and `release-set-go`, `rh rules status`,
  `rh fleet inbox list`, `rh fleet inbox ack`,
  `rh fleet inbox migrate-layout`, `rh fleet message send`,
  `rh fleet register`, `rh fleet prune`, `rh fleet remove`,
  `rh fleet feedback ack`, `rh fleet feedback offers`,
  `rh fleet feedback show`, `rh review admit`, `rh review revoke`.
- **GitHub REST CLI:** `gh api` (REST endpoints), `gh issue create`,
  `gh issue edit`, `gh issue comment`, `gh pr create`, `gh pr edit`,
  `gh pr comment`.

### Fail closed with `remote_only`

The CLI root `preAction` hook refuses these commands on the `cloud` profile
with exit code 1 and `remote_only` before any action or plugin check:

- **Seats & council:** `rh seats` (`argv`, `council`, `handoff`, `label`,
  `launch`, `overrides`, `pool`, `prefix`, `reset`).
- **Auto-pilot, quota & capacity publish:** `rh autopilot` (`start`, `status`, `stop`),
  `rh quota`, `rh capacity publish`.
- **Herdr & events:** `rh herdr` (`notify install`, `notify relay`,
  `notify start`, `notify uninstall`), `rh events install`.
- **Review runner:** `rh review round`, `rh review status`, `rh review close`,
  `rh review cancel`.
- **Board seat, dispatch & watch commands:** `rh board dispatch`,
  `rh board review`, `rh board seats`, `rh board attention start`,
  `rh board advisor send`, `rh board advisor transcript`,
  `rh board advisor-timer start`, `rh board advisor-timer event`,
  `rh board closeout`, `rh board reap`.

`rh doctor` reports `magpie`, `herdr-notify-relay`, `board-attention-watcher`,
and `board-advisor-timer` as `na` (remote-only) without probing them.

### Refused as unselected plugins (`install_plugin_unavailable`)

The `cloud` profile locks plugins to `architecture,product` and refuses
`--plugins` and `--no-plugins`. Commands owned by unselected plugins fail
closed with `install_plugin_unavailable`:

- `operator`: `rh operator serve`, `rh operator capture`,
  `rh operator diagram`, `rh catch-up`, `rh worktrees list`,
  `rh worktrees clean`, `rh worktrees path`.
- `mcp`: `rh mcp serve`, `rh mcp doctor`.
- `peer-runtime`: `rh operator cleanup-investigation-job` (`herdr`, `events`,
  and `review round`, `review status`, `review close`, `review cancel` fail
  earlier with `remote_only`).
- `strategy-memory`: `rh strategy context`, `rh strategy status`,
  `rh strategy validate`, `rh strategy pilot`, `rh strategy install-skill`,
  `rh strategy uninstall-skill`.

## Current GitHub GraphQL Limit (Until #3880 Lands)

The cloud egress proxy refuses GitHub GraphQL requests with HTTP 403 (`use the
REST API`), while `gh api` REST calls succeed. Until the REST migration in
#3880 lands, commands that call `gh api graphql` fail in Claude cloud
containers even though they are not `remote_only`:

- **Board:** `rh board parents`, `rh board read`, `rh board cluster`,
  `rh board triage-apply`, `rh board migrate-dependencies`, `rh board merge`,
  `rh board retro`, `rh board post advisor-plan`, and
  `rh board post disposition` (calls `gh pr view`).
- **Publication & review:** `rh publication readiness`, `rh publication merge`,
  `rh review publish`, `rh review collect`.
- **Owner inbox, rules & feedback:** `rh owner inbox`, `rh owner digest`,
  `rh rules check`, `rh rules promote`, `rh fleet feedback intake`.

Do not bypass `rh board merge` or `rh publication merge` with `gh pr merge`.
Bring PRs to merge-ready in the cloud, then hand policy-gated merges to the
local Mac host until #3880 lands.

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
     `rh seats council`, `rh board dispatch`, `rh review round`,
     `rh board merge`, or `rh quota`).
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
  `repo-harness-cross-review`, or `rh review round` with tmux or local
  subprocesses in the cloud container.
- **No fabricated evidence:** never manufacture acceptance receipts, review
  records, or local check passes for steps that require the Mac host.
