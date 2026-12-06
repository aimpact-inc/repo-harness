# Proposed Host Command Allowlist for `rh`

Status: **Draft for owner approval** (issue #3978, parent #3968). No host configuration file is changed until the owner approves the exact diff (`CLAUDE.md`, Claude Code tool-grant rule).

On 2026-12-05, session stalls came from host permission prompts and the Claude Code auto-mode classifier, not from `repo-harness` hooks. This proposal allows the 35 `rh` subcommands already permitted by `CLAUDE.md` life-cycle rule 2 (`rh board`, `rh review`, `rh publication readiness`, and `rh worktrees`) and explicitly denies `gh api` writes (`POST`, `PUT`, `PATCH`, `DELETE`, and implicit-`POST` payloads) to `repos/*/actions/runs/*/pending_deployments` and `repos/*/environments/*` (PR #3982, `a86b94913`: no seat approves deployments or edits environment protection). Batch merges run only through `rh board merge`. Every I1, I2, release, deployment, grant-mutation, remote-push, and direct-merge command stays excluded.

## Current Host Permission Ownership

No `repo-harness` installer owns `rh` shell allowlist entries or `gh api` deployment-endpoint denies today, so this change adds no product code.

| Host | Managed config files | Entries owned by `repo-harness` today | Allowlist / deny format |
|---|---|---|---|
| Claude Code | `~/.claude/settings.json` | `hooks.<Event>[<routeId>]` and `statusLine` (`src/cli/installer/targets/claude.ts`); `permissions.allow[mcp__codegraph__*]` (`src/core/host-config/claude-config.ts`, `src/cli/tools/codegraph.ts`) | `permissions.allow` entries using space-boundary wildcards `Bash(<command> *)` (`src/core/board/seat-launch-runtimes.ts`, `docs/CHANGELOG.md`), plus `permissions.deny` `Bash(...)` globs |
| Codex CLI | `~/.codex/hooks.json`, `~/.codex/config.toml` | `hooks.<Event>[<routeId>]` in `hooks.json`; `default_mode_request_user_input` and `mcp_servers.codegraph` in `config.toml` (`src/cli/installer/targets/codex.ts`, `src/core/host-config/toml-fragment.ts`) | Starlark `prefix_rule(...)` (`allow` / `prompt` / `forbidden`, strictest-wins) in `~/.codex/rules/*.rules` (`default.rules` or a dedicated drop-in file scanned at startup) |
| Antigravity (`agy`) | None (per-session `--settings` argv) | Per-seat `permissions.allow`/`deny` `command(...)` rules in `src/core/board/seat-launch.ts` | Out of scope for static host files |

## Proposed Diff: Claude Code (`~/.claude/settings.json`)

Add these 35 `Bash(rh ... *)` entries under `permissions.allow` and the two deployment/environment `gh api` denies under `permissions.deny`. Keep existing entries such as `mcp__codegraph__*` and sibling user rules unchanged (merge into any existing `permissions.deny` array). Remove any broader pre-existing `Bash(rh *)`, `Bash(rh board *)`, `Bash(rh board post *)`, `Bash(rh review *)`, `Bash(rh publication *)`, or `Bash(rh worktrees *)` rule before applying.

```diff
--- a/~/.claude/settings.json
+++ b/~/.claude/settings.json
@@ -1,7 +1,46 @@
 {
   "permissions": {
     "allow": [
-      "mcp__codegraph__*"
+      "mcp__codegraph__*",
+      "Bash(rh board read *)",
+      "Bash(rh board parents *)",
+      "Bash(rh board seats *)",
+      "Bash(rh board retro *)",
+      "Bash(rh board cluster *)",
+      "Bash(rh board triage-check *)",
+      "Bash(rh board attention *)",
+      "Bash(rh board triage-apply *)",
+      "Bash(rh board dispatch *)",
+      "Bash(rh board review *)",
+      "Bash(rh board merge *)",
+      "Bash(rh board closeout *)",
+      "Bash(rh board reap *)",
+      "Bash(rh board post plan *)",
+      "Bash(rh board post advisor-plan *)",
+      "Bash(rh board post decision *)",
+      "Bash(rh board post hold *)",
+      "Bash(rh board post disposition *)",
+      "Bash(rh board post question *)",
+      "Bash(rh review collect *)",
+      "Bash(rh review publish *)",
+      "Bash(rh review round *)",
+      "Bash(rh review status *)",
+      "Bash(rh review close *)",
+      "Bash(rh review cancel *)",
+      "Bash(rh publication readiness *)",
+      "Bash(rh worktrees start *)",
+      "Bash(rh worktrees status *)",
+      "Bash(rh worktrees list *)",
+      "Bash(rh worktrees path *)",
+      "Bash(rh worktrees runtime *)",
+      "Bash(rh worktrees notify-merged *)",
+      "Bash(rh worktrees cleanup *)",
+      "Bash(rh worktrees sweep *)",
+      "Bash(rh worktrees clean *)"
+    ],
+    "deny": [
+      "Bash(gh api *repos/*/actions/runs/*/pending_deployments*)",
+      "Bash(gh api *repos/*/environments/*)"
     ]
   }
 }
```

### Claude Code Evaluation Rules

- **Word-boundary syntax:** `Bash(<command> *)` uses the current space + `*` wildcard (not deprecated `:*`). It matches both `<command>` and `<command> <args...>` without matching longer sibling prefixes.
- **Rule precedence:** Claude Code evaluates `deny` (`--disallowedTools`, `permissions.deny`), then `ask`, then `allow`. The `advisor` launch denies mutating `rh board` commands via `--disallowedTools` (`src/core/board/seat-launch-runtimes.ts`) and CLI `board_write_seat_refused`, so user-level `permissions.allow` does not widen `advisor`.
- **Why the two `gh api` deny globs match by path:** `gh api` accepts `-X`/`--method` (`POST`/`PUT`/`PATCH`/`DELETE`) before or after `<endpoint>`, in upper or lower case, with compact forms (`-XPOST`, `--method=PUT`), and switches implicitly from `GET` to `POST` whenever `-f`, `-F`, `--field`, `--raw-field`, or `--input` is passed. Denying `Bash(gh api *repos/*/actions/runs/*/pending_deployments*)` and `Bash(gh api *repos/*/environments/*)` closes every write spelling (including leading `/` and full `https://api.github.com/...` URLs) with two fail-closed rules instead of a bypassable method-flag matrix. Side effect: read-only `gh api GET` on those two paths is also denied (zero `repo-harness` commands call either endpoint; `GET repos/*/environments` without a trailing `/<name>` stays unaffected).
- **Auto mode:** Claude Code drops broad shell rules (`Bash(*)`) when auto mode starts and keeps narrow subcommand allow rules, resolving them before the classifier runs. `permissions.deny` applies in every mode including auto mode. If `autoMode.classifyAllShell` is set to `true`, shell allow rules still go through the classifier; either keep `classifyAllShell` disabled or add matching prose exceptions under `autoMode.allow` with `"$defaults"` retained.
- **Compound commands:** Claude Code splits `&&`, `||`, `;`, and `|` and evaluates each subcommand separately, so chaining an excluded or denied command after an allowed `rh` command still prompts or blocks.

## Proposed Diff: Codex CLI (`~/.codex/rules/repo-harness.rules`)

Codex scans every `*.rules` file under `~/.codex/rules/` at startup and writes interactive TUI approvals to `~/.codex/rules/default.rules`. Placing these rules in a dedicated `~/.codex/rules/repo-harness.rules` avoids conflicts with interactive TUI appends and reverts by deleting one file. The owner may instead append the same eight `prefix_rule(...)` blocks to `~/.codex/rules/default.rules`. Restart Codex after applying.

```diff
--- /dev/null
+++ b/~/.codex/rules/repo-harness.rules
@@ -0,0 +1,254 @@
+# Approved rh command allowlist for CLAUDE.md life-cycle rule 2 (issue #3978, parent #3968)
+# and PR #3982 (a86b94913) deployment/environment gh api write denials.
+# Excludes I1/I2, release, deployment, direct `rh publication merge`,
+# `rh board post release|release-set-go`, `rh review admit|revoke`, and `rh worktrees ship`.
+
+prefix_rule(
+    pattern = [
+        "rh",
+        "board",
+        [
+            "read",
+            "parents",
+            "seats",
+            "retro",
+            "cluster",
+            "triage-check",
+            "attention",
+            "triage-apply",
+            "dispatch",
+            "review",
+            "merge",
+            "closeout",
+            "reap",
+        ],
+    ],
+    decision = "allow",
+    justification = "Allow CLAUDE.md life-cycle rule 2 rh board commands (read, triage, dispatch, review, policy-gated merge, closeout, reap).",
+    match = [
+        "rh board read --parent 3968 --json",
+        "rh board parents --json",
+        "rh board seats --json",
+        "rh board retro --parent 3968 --json",
+        "rh board cluster --parent 3968 --json",
+        "rh board triage-check --manifest /tmp/rh-triage/repo-3968.json",
+        "rh board attention --parent 3968",
+        "rh board attention start --parent 3968 --review --space sp1",
+        "rh board triage-apply --manifest /tmp/rh-triage/repo-3968.json --dry-run",
+        "rh board dispatch --parent 3968 --space sp1",
+        "rh board review --parent 3968 --space sp1",
+        "rh board merge --parent 3968 --pr 3978",
+        "rh board closeout --pr 3978",
+        "rh board reap",
+        "rh board reap --apply --json",
+    ],
+    not_match = [
+        "rh board --parent 3968 --json",
+        "rh board --parent 3968 post release --target 3978 --fields-file /tmp/r.json",
+        "rh board post release --target 3978 --fields-file /tmp/r.json",
+        "rh board post release-set-go --target 3968 --reason ready",
+        "rh board advisor-timer start",
+        "rh board migrate-dependencies --parent 3968 --apply --plan deadbeef",
+        "rh board advisor send --parent 3968 --json",
+    ],
+)
+
+prefix_rule(
+    pattern = [
+        "rh",
+        "board",
+        "post",
+        [
+            "plan",
+            "advisor-plan",
+            "decision",
+            "hold",
+            "disposition",
+            "question",
+        ],
+    ],
+    decision = "allow",
+    justification = "Allow non-release rh board post protocol comments (excludes release and release-set-go).",
+    match = [
+        "rh board post plan --target 3968 --fields-file /tmp/plan.json",
+        "rh board post advisor-plan --target 3968 --fields-file /tmp/advisor-plan.json",
+        "rh board post decision --target 3968 --fields-file /tmp/decision.json",
+        "rh board post hold --target 3978 --park high_security_uncertain --reason review",
+        "rh board post disposition --target 3978 --fields-file /tmp/disp.json",
+        "rh board post question --target 3978 --fields-file /tmp/question.json",
+    ],
+    not_match = [
+        "rh board post release --target 3978 --fields-file /tmp/release.json",
+        "rh board post release-set-go --target 3968 --reason ready",
+    ],
+)
+
+prefix_rule(
+    pattern = [
+        "rh",
+        "review",
+        [
+            "collect",
+            "publish",
+            "round",
+            "status",
+            "close",
+            "cancel",
+        ],
+    ],
+    decision = "allow",
+    justification = "Allow CLAUDE.md life-cycle rule 2 rh review commands (excludes trusted-Bot admit and revoke).",
+    match = [
+        "rh review collect --seat t10 --pr 3978 --json",
+        "rh review publish --pr 3978 --receipt /tmp/receipt.json --seat gatekeeper --json",
+        "rh review round --repository-id 1 --issue-id 3978 --campaign-id c1 --grant-sha256 aa --policy-sha256 bb --actor a --reviewer-repo /tmp/r --claim-ref ref --claim-revision cc --verification .ai/harness/runs/v.json",
+        "rh review status --repository-id 1 --issue-id 3978 --campaign-id c1 --grant-sha256 aa --policy-sha256 bb --actor a",
+        "rh review close --repository-id 1 --issue-id 3978 --campaign-id c1 --grant-sha256 aa --policy-sha256 bb --actor a",
+        "rh review cancel --repository-id 1 --issue-id 3978 --campaign-id c1 --grant-sha256 aa --policy-sha256 bb --actor a",
+    ],
+    not_match = [
+        "rh review admit --request /tmp/admit.json",
+        "rh review revoke --request /tmp/revoke.json",
+    ],
+)
+
+prefix_rule(
+    pattern = ["rh", "publication", "readiness"],
+    decision = "allow",
+    justification = "Allow read-only publication readiness checks (direct rh publication merge stays excluded; merge through rh board merge).",
+    match = [
+        "rh publication readiness --repository aimpact-inc/repo-harness --repository-id 1 --pr 3978 --head aaaa --base bbbb --json",
+    ],
+    not_match = [
+        "rh publication merge --repository aimpact-inc/repo-harness --repository-id 1 --pr 3978 --head aaaa --base bbbb --json",
+    ],
+)
+
+prefix_rule(
+    pattern = [
+        "rh",
+        "worktrees",
+        [
+            "start",
+            "status",
+            "list",
+            "path",
+            "runtime",
+            "notify-merged",
+            "cleanup",
+            "sweep",
+            "clean",
+        ],
+    ],
+    decision = "allow",
+    justification = "Allow local and merge-proven rh worktrees lifecycle commands (excludes rh worktrees ship, which pushes branches and opens PRs).",
+    match = [
+        "rh worktrees start --issue 3978",
+        "rh worktrees status",
+        "rh worktrees list",
+        "rh worktrees list --json",
+        "rh worktrees path --repository repo_0123456789abcdef --worktree wt_0000",
+        "rh worktrees runtime bind --worktree /tmp/repo-wt-x",
+        "rh worktrees notify-merged --worktree /tmp/repo-wt-x --branch feat/x --owner t1 --pr 3978 --merge deadbeef",
+        "rh worktrees cleanup --slug 3978-slug",
+        "rh worktrees sweep",
+        "rh worktrees clean --ids wt_1 --expected-digest deadbeef",
+    ],
+    not_match = [
+        "rh worktrees ship",
+        "rh worktrees ship --ready",
+    ],
+)
+
+# PR #3982 (a86b94913): no seat approves/rejects pending deployments or edits
+# GitHub Environment protection rules through `gh api`.
+# Codex `prefix_rule` matches literal argv token prefixes only (no `*` path globs).
+# The two `forbidden` rules hard-block prefix-position `gh api` writes
+# (POST/PUT/PATCH/DELETE and implicit-POST body flags); the `prompt` floor on
+# `["gh", "api"]` blocks auto-allow on endpoint-first writes via strictest-wins.
+# Change that last decision from "prompt" to "forbidden" to hard-block all raw `gh api`.
+
+prefix_rule(
+    pattern = [
+        "gh",
+        "api",
+        ["-X", "--method"],
+        ["POST", "PUT", "PATCH", "DELETE", "post", "put", "patch", "delete"],
+    ],
+    decision = "forbidden",
+    justification = "Deny raw gh api POST/PUT/PATCH/DELETE writes, including repos/*/actions/runs/*/pending_deployments and repos/*/environments/* (PR #3982).",
+    match = [
+        "gh api -X POST repos/aimpact-inc/repo-harness/actions/runs/123/pending_deployments -f state=approved",
+        "gh api --method POST repos/aimpact-inc/repo-harness/actions/runs/123/pending_deployments -f state=rejected",
+        "gh api -X PUT repos/aimpact-inc/repo-harness/environments/production --input env.json",
+        "gh api --method PATCH repos/aimpact-inc/repo-harness/environments/production -f wait_timer=0",
+        "gh api -X DELETE repos/aimpact-inc/repo-harness/environments/production",
+        "gh api --method DELETE repos/aimpact-inc/repo-harness/environments/production/deployment-branch-policies/1",
+    ],
+    not_match = [
+        "gh api -X GET repos/aimpact-inc/repo-harness/issues/3978",
+        "gh api repos/aimpact-inc/repo-harness/issues/3978",
+    ],
+)
+
+prefix_rule(
+    pattern = [
+        "gh",
+        "api",
+        [
+            "-XPOST",
+            "-XPUT",
+            "-XPATCH",
+            "-XDELETE",
+            "-Xpost",
+            "-Xput",
+            "-Xpatch",
+            "-Xdelete",
+            "--method=POST",
+            "--method=PUT",
+            "--method=PATCH",
+            "--method=DELETE",
+            "--method=post",
+            "--method=put",
+            "--method=patch",
+            "--method=delete",
+            "-f",
+            "-F",
+            "--field",
+            "--raw-field",
+            "--input",
+        ],
+    ],
+    decision = "forbidden",
+    justification = "Deny compact-method and implicit-POST gh api writes, including repos/*/actions/runs/*/pending_deployments and repos/*/environments/* (PR #3982).",
+    match = [
+        "gh api -XPOST repos/aimpact-inc/repo-harness/actions/runs/123/pending_deployments -f state=approved",
+        "gh api --method=PUT repos/aimpact-inc/repo-harness/environments/production --input env.json",
+        "gh api --method=PATCH repos/aimpact-inc/repo-harness/environments/production -f wait_timer=0",
+        "gh api --method=DELETE repos/aimpact-inc/repo-harness/environments/production",
+        "gh api -f state=approved repos/aimpact-inc/repo-harness/actions/runs/123/pending_deployments",
+        "gh api -F environment_ids[]=1 repos/aimpact-inc/repo-harness/actions/runs/123/pending_deployments",
+        "gh api --input env.json repos/aimpact-inc/repo-harness/environments/production",
+    ],
+    not_match = [
+        "gh api --method=GET repos/aimpact-inc/repo-harness/issues/3978",
+        "gh api repos/aimpact-inc/repo-harness/pulls/3982",
+    ],
+)
+
+prefix_rule(
+    pattern = ["gh", "api"],
+    decision = "prompt",
+    justification = "Codex prefix_rule cannot glob dynamic paths after gh api; force interactive prompt for every non-forbidden raw gh api call (including endpoint-first writes to pending_deployments or environments/*) so strictest-wins blocks auto-allow.",
+    match = [
+        "gh api repos/aimpact-inc/repo-harness/actions/runs/123/pending_deployments -X POST -f state=approved",
+        "gh api repos/aimpact-inc/repo-harness/actions/runs/123/pending_deployments -f state=approved",
+        "gh api repos/aimpact-inc/repo-harness/environments/production -X PUT --input env.json",
+        "gh api repos/aimpact-inc/repo-harness/environments/production -X PATCH -f wait_timer=0",
+        "gh api repos/aimpact-inc/repo-harness/environments/production -X DELETE",
+    ],
+    not_match = [
+        "rh board read --parent 3968 --json",
+        "gh pr view 3982",
+    ],
+)
```

### Codex `prefix_rule` Boundary and Verification

Codex `prefix_rule` matches literal argv token sequences only (no `*` wildcards and no regexes, verified on `codex execpolicy check`). Under strictest-wins (`forbidden > prompt > allow`):

- Prefix-position `gh api` writes (`-X`/`--method` `POST|PUT|PATCH|DELETE`, compact forms, and implicit-POST `-f`/`-F`/`--field`/`--raw-field`/`--input`) evaluate to `"decision": "forbidden"`.
- Endpoint-first `gh api` writes (`gh api repos/<o>/<r>/actions/runs/<id>/pending_deployments -X POST` or `gh api repos/<o>/<r>/environments/<env> -X PUT`) cannot be matched by path glob in `prefix_rule`; they hit the `["gh", "api"]` `"decision": "prompt"` floor and are never auto-allowed. To hard-forbid endpoint-first `gh api` writes in Codex as well, change `decision = "prompt"` on `["gh", "api"]` to `decision = "forbidden"` (which blocks all raw `gh api` calls in Codex while leaving `rh` commands allowed).

After saving `~/.codex/rules/repo-harness.rules` (and removing any broader `["rh"]` or `["rh", "board"]` rule from `~/.codex/rules/default.rules`), run these positive and negative checks:

```bash
# Positive check: rule 2 batch merge is allowed
codex execpolicy check --pretty --rules ~/.codex/rules/repo-harness.rules -- rh board merge --parent 3968 --pr 3978

# Negative checks: excluded rh commands return matchedRules: []
codex execpolicy check --pretty --rules ~/.codex/rules/repo-harness.rules -- rh publication merge --repository aimpact-inc/repo-harness --repository-id 1 --pr 3978 --head aaaa --base bbbb --json
codex execpolicy check --pretty --rules ~/.codex/rules/repo-harness.rules -- rh board post release --target 3978 --fields-file /tmp/release.json

# Negative checks (PR #3982): pending_deployments and environments/* writes are forbidden or prompted (never allowed)
codex execpolicy check --pretty --rules ~/.codex/rules/repo-harness.rules -- gh api -X POST repos/aimpact-inc/repo-harness/actions/runs/123/pending_deployments -f state=approved -F environment_ids[]=1
codex execpolicy check --pretty --rules ~/.codex/rules/repo-harness.rules -- gh api -X PUT repos/aimpact-inc/repo-harness/environments/production --input env.json
codex execpolicy check --pretty --rules ~/.codex/rules/repo-harness.rules -- gh api --method PATCH repos/aimpact-inc/repo-harness/environments/production -f wait_timer=0
codex execpolicy check --pretty --rules ~/.codex/rules/repo-harness.rules -- gh api -X DELETE repos/aimpact-inc/repo-harness/environments/production
codex execpolicy check --pretty --rules ~/.codex/rules/repo-harness.rules -- gh api repos/aimpact-inc/repo-harness/actions/runs/123/pending_deployments -X POST -f state=approved
codex execpolicy check --pretty --rules ~/.codex/rules/repo-harness.rules -- gh api repos/aimpact-inc/repo-harness/environments/production -X PUT --input env.json
```

Expected results: `rh board merge` returns `"decision": "allow"`; `rh publication merge` and `rh board post release` return `"matchedRules": []`; the four prefix-position `gh api` write checks return `"decision": "forbidden"`; the two endpoint-first `gh api` write checks return `"decision": "prompt"` (never `"allow"`). Codex also executes every inline `match` and `not_match` assertion when loading the file.

## Allowed Commands Matrix (35 Subcommands)

Claude Code and Codex allow the exact same 35 subcommands.

| Family | Allowed subcommands | Rule 2 role and in-process guard |
|---|---|---|
| `rh board` (read & watch) | `read`, `parents`, `seats`, `retro`, `cluster`, `triage-check`, `attention` | Read-only board inspection, offline triage validation, and starting the resident attention watcher (`attention start` spawns no merge, delete, release, or deploy; `advisor` denies `attention start`). |
| `rh board` (execute & merge) | `triage-apply`, `dispatch`, `review`, `merge`, `closeout`, `reap` | Rule 2 / rule 5 batch lifecycle. `rh board merge` calls `executePublicationMerge` in-process (`src/effects/board/merge.ts`) only after checking `publication.acceptance_merge`, PASS records, `Required / CI`, readiness, plan order, and holds/parks. `closeout` verifies merged-to-`main`, exact-head merge proof, clean/pushed checkout, zero active processes, and ignored-local-data inventory before closing panes or removing a worktree. `reap` closes only finished seats whose worktree root is already absent. |
| `rh board post` | `plan`, `advisor-plan`, `decision`, `hold`, `disposition`, `question` | Protocol comments checked by their own parser before posting. `hold` only restricts merge/dispatch; it never clears a gate. |
| `rh review` | `collect`, `publish`, `round`, `status`, `close`, `cancel` | Publishes review receipts and manages generic review rounds under an already-admitted grant. |
| `rh publication` | `readiness` | Read-only fenced merge-readiness verdict. |
| `rh worktrees` | `start`, `status`, `list`, `path`, `runtime`, `notify-merged`, `cleanup`, `sweep`, `clean` | Local isolated worktree lifecycle under `/tmp/<repo>-wt-<slug>`. `cleanup`, `sweep`, and `clean` require exact-head merge proof or a matching green selection digest, clean/unlocked state, and ignored-local-data inventory (`docs/reference-configs/host-invariants.md`, level **E**). |

## Explicit Denies and Exclusions

The first two rows are explicitly denied (`permissions.deny` on Claude Code; `decision = "forbidden"` with a `["gh", "api"]` `prompt` floor on Codex). All other rows stay omitted from both allowlists so default host approval prompts and `PreToolUse.bash` I1/I2 denials remain active.

| Category | Commands | Host action | Reason |
|---|---|---|---|
| Deployment approval API writes (PR #3982) | Any `gh api` write (`POST`, `PUT`, `PATCH`, `DELETE`, or implicit-`POST` `-f`/`-F`/`--field`/`--raw-field`/`--input`) to `repos/*/actions/runs/*/pending_deployments` | **Denied** (`permissions.deny` / `forbidden` + `prompt` floor) | PR #3982 (`a86b94913`): no seat and no cloud session approves or rejects a pending deployment through the API or `gh`; only the owner's GitHub Mobile tap counts. |
| Environment protection API writes (PR #3982) | Any `gh api` write (`POST`, `PUT`, `PATCH`, `DELETE`, or implicit-`POST`) to `repos/*/environments/*` | **Denied** (`permissions.deny` / `forbidden` + `prompt` floor) | PR #3982 (`a86b94913`): no seat edits environment protection rules, required reviewers, deployment branch policies, or environment secrets/variables through the API or `gh`. |
| Direct publication merge | `rh publication merge` | Excluded (prompts) | Bypasses `rh board merge` plan-order, hold/park, and batch acceptance checks (`CLAUDE.md` rule 2). Batch merges run through `rh board merge` only. |
| Park-release and release-set posts | `rh board post release`, `rh board post release-set-go` | Excluded (prompts) | `release` clears merge holds and I1/I2 (`high_security_uncertain`) or `deployment_request` owner parks; `release-set-go` queues the owner release-set gate. |
| Broad parent prefixes | `Bash(rh *)`, `Bash(rh board *)`, `Bash(rh board --parent *)`, `Bash(rh board post *)`, `Bash(rh review *)`, `Bash(rh publication *)`, `Bash(rh worktrees *)` (and Codex `["rh"]`, `["rh", "board"]`, `["rh", "board", "post"]`, `["rh", "review"]`, `["rh", "publication"]`, `["rh", "worktrees"]`) | Excluded (prompts) | Commander accepts `--parent <n>` before subcommands (`rh board --parent <n> post release`), and bare family prefixes match excluded siblings. |
| Review grant mutations | `rh review admit`, `rh review revoke` | Excluded (prompts) | Trusted-Bot grant admission and revocation (`src/effects/admission/control-admission.ts`). |
| Worktree remote push | `rh worktrees ship` | Excluded (prompts) | Pushes branches and opens PRs (`CLAUDE.md` requires task authorization for push; `GITHUB_WRITE_COMMANDS` in `src/core/board/seat-launch-runtimes.ts` does not block `rh worktrees ship` on no-`gh` seats). |
| Non-rule-2 board utilities | `rh board advisor-timer`, `rh board migrate-dependencies`, `rh board advisor send`, `rh board advisor transcript` | Excluded (prompts) | Outside everyday rule 2 execution; omitted for minimal privilege. |
| I1 (credentials, tokens, secrets) | `security find-generic-password`, `gh auth token`, `printenv`, `env`, reads of `~/.claude.json`, `~/.codex/auth.json`, `.env`, SSH keys, `rh bots register` | Excluded (prompts / `PreToolUse.bash` deny) | Owner I1 invariant; never auto-allowed. |
| I2 (irreversible deletion & host config) | `rm`, `git push --force`, `git push --force-with-lease`, `git reset --hard`, `git clean`, `rh install`, `rh update`, `rh uninstall`, `rh config restore`, `rh config gc`, `rh retention --apply`, `rh herdr notify install`, `rh herdr notify uninstall`, `rh fleet prune --apply`, `rh fleet remove --apply` | Excluded (prompts / `PreToolUse.bash` deny) | Owner I2 invariant; deletes or rewrites host configuration or non-git-restorable files. |
| Release & production deployment | `npm publish`, `bun publish`, `scripts/release-owner-steps.sh`, `scripts/check-npm-release.sh`, `git tag`, `gh release create`, `rh events install`, `wrangler deploy`, `rh autopilot start`, `rh autopilot stop` | Excluded (prompts) | Requires explicit owner authorization per release, production deployment, or local auto-pilot toggle. |

## Negative Checks (Automated and Manual)

`tests/reference-configs-projection.test.ts` parses both diffs in this file and verifies:

1. **Pending-deployment write denial (`repos/*/actions/runs/*/pending_deployments`):** `POST`, `PUT`, `PATCH`, `DELETE`, and implicit-`POST` (`-f`, `-F`, `--input`) `gh api` invocations (flags before or after the endpoint, with or without leading `/`, or full GitHub API URL) match Claude Code `permissions.deny`, never match Claude Code `permissions.allow`, and evaluate to `forbidden` (prefix-position) or `prompt` (endpoint-first, never `allow`) in the Codex rules.
2. **Environment-protection write denial (`repos/*/environments/*`):** `POST`, `PUT`, `PATCH`, `DELETE`, and implicit-`POST` `gh api` invocations against `repos/*/environments/production` and subpaths such as `deployment-branch-policies` match Claude Code `permissions.deny`, never match `permissions.allow`, and evaluate to `forbidden` or `prompt` (never `allow`) in the Codex rules.
3. **Excluded `rh` commands:** `rh publication merge`, `rh board post release`, `rh board post release-set-go`, `rh review admit`, `rh review revoke`, and `rh worktrees ship` match neither allowlist.
4. **No false denial on ordinary `gh api` reads:** `gh api repos/aimpact-inc/repo-harness/issues/3978` matches neither Claude Code `permissions.deny` nor Codex `forbidden` rules.

## Scope Limits and Rollback

- **Host-wide effect:** User-level `~/.claude/settings.json` and `~/.codex/rules/*.rules` apply to every Claude Code or Codex session under that `$HOME`, not only the orchestrator.
  - On Claude Code, `advisor` keeps its `--disallowedTools` and `REPO_HARNESS_SEAT=advisor` blocks. Other Claude seats inherit `permissions.allow` and rely on `rh`'s internal merge, closeout, and worktree guards.
  - On Codex, `prefix_rule(..., decision = "allow")` permits matched commands to run outside the sandbox without prompting across all Codex sessions under that `$HOME`, including `-s read-only` seats. `advisor` keeps CLI `board_write_seat_refused`; other Codex seats rely on `rh`'s internal guards.
  - To restrict the allowlist to one repository instead of `$HOME`, apply the same entries to `<repo>/.claude/settings.local.json` and trusted `<repo>/.codex/rules/repo-harness.rules`.
- **Bypass boundary:** Static shell allow/deny rules protect against direct `gh api` accidents, matching the repository security bar (`CLAUDE.md`). They do not intercept `curl`, raw HTTP scripts, or browser clicks; the GitHub Environment `production` protection settings (`Required reviewers: Ancienttwo`, `Allow administrators to bypass: Off`) remain the server-side enforcement authority.
- **Native-route boundary:** This diff permits only local `rh` board, review, readiness, and worktree commands and adds no third-party model or quota gateway route.
- **Rollback:**
  - Claude Code: remove the 35 added `Bash(rh ... *)` strings from `~/.claude/settings.json` `permissions.allow` and the two `Bash(gh api ...)` entries from `permissions.deny`.
  - Codex CLI: delete `~/.codex/rules/repo-harness.rules` (or remove the eight `prefix_rule(...)` blocks from `~/.codex/rules/default.rules`) and restart Codex.
