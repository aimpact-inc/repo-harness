# repo-harness usage guide

The [README](../README.md) is the landing page. This guide holds the operational
detail: install in depth, update and cleanup, cross-session work, acceptance
review, hooks, the operator console, MCP, skills and maintainer notes.

## Contents

- [Install in depth](#install-in-depth)
- [Update, upgrade and remove](#update-upgrade-and-remove)
- [Long-running product loops](#long-running-product-loops)
- [Work across sessions](#work-across-sessions)
- [Persistent acceptance review](#persistent-acceptance-review)
- [Bot merge](#bot-merge)
- [Hooks](#hooks)
- [Local operator console](#local-operator-console)
- [MCP connector](#mcp-connector)
- [Seat mailbox](#seat-mailbox)
- [Reviewing work](#reviewing-work)
- [Skills](#skills)
- [Maintainer reference](#maintainer-reference)
- [Optional strategic reflection](#optional-strategic-reflection)

## Install in depth

### 1. Install the CLI

Prerequisites: a Git working tree, `bun`, and `hc` (herdr-core) >= the `min_version` in the package file `src/core/terminal/herdr-core-pin.json` for host readiness; macOS/Linux also require `bash`,
while Windows requires Git for Windows (including its Bash and `usr/bin`
tools). `jq` is optional. No Node.js required — the installer uses Bun >=
1.4.0 as the runtime, installing or upgrading Bun first when needed.

```bash
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/install.sh | sh

# Windows (PowerShell)
irm https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/install.ps1 | iex
```

With Bun >= 1.4.0 already on PATH, skip the shell installer. Package-manager-owned
Bun installs fail closed with the matching upgrade command (`brew upgrade bun`)
instead of overwriting manager-owned files.

```bash
bunx -p repo-harness@latest rh install     # Bun one-shot bootstrap
bun add -g repo-harness                    # or install the persistent CLI first
rh install
npx -y -p repo-harness@latest rh install   # npx fallback; the CLI still runs on Bun
```

Install `hc` through Herdr.app or a herdr-core release. Verify that `hc --version`
reports at least `min_version` of `src/core/terminal/herdr-core-pin.json` in the installed package.
Missing, unusable or older hc blocks host readiness. Before upgrading from tmux,
drain existing reviewers using the previous version and explicitly rebind terminal
endpoints. See [runtime cutover](https://github.com/aimpact-inc/repo-harness/blob/archive/docs-researches-20261004/docs/researches/20260909-herdr-runtime-cutover.md).

### 2. Bootstrap the host runtime

```bash
rh install
```

Pi is an optional host under the default `--target both`. When `pi` is on
PATH, install and update register the installed repo-harness directory with
`pi install <package-directory>`. An existing user package entry is retained.
Missing Pi skips this step. Preview with `rh install --dry-run --json`.
The minimum Pi version is [MIN_PI_VERSION](../src/pi/compat.ts); there is no upper bound.
`rh setup check` reports the version,
path resolver capability, package entry and skill projection.

Catalog skills use `${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/skills` and the
same profile selection and ownership rules as the other hosts. Uninstall removes
only owned package entries and unchanged owned skills. Package commands use Pi's
CLI; repo-harness does not write Pi settings, credentials or trust files.
Pi covers session context, agent notices, edit/write, bash and Stop hooks.
It has no fleet roles or subagent hooks. PowerShell, `!`/`!!` user shell,
other extensions' file writes and third-party MCP writes are outside this coverage.

On Windows, keep Git for Windows on the install/update `PATH`. That explicit
ceremony validates and pins `git.exe`, its matching `bash.exe`/`usr/bin`, and
the install account's absolute `TEMP` directory plus native `System32` tools in the OS account's
`~/.repo-harness/config.json#protectedHelperRuntime`. Protected workflow
helpers do not rediscover tools from a caller's `PATH`; rerun
`rh update` after relocating or replacing Git for Windows.

The global bootstrap: installs the npm package as the global CLI, refreshes
repo-harness skill aliases, installs user-level hook adapters, and records the
plugin selection. With no flag it installs core and the hard-dependency plugins
that the host can run. Select optional plugins with `--plugins <ids>` and include
every plugin you want to keep. `--no-plugins` installs core only. It is idempotent and does not apply repo-local workflow
files to the current directory. `--dry-run --json` lists the plugins to install,
keep, remove and skip first. Plugins, the retired install-state protocols
and their bridge releases, native Codex delegation authority, refresh commands, and the read-only `setup check`
audit:
[`install-profiles.md`](reference-configs/install-profiles.md).

Dispatch with several agents needs worker lists. Ask your agent to set them up
with the `repo-harness-setup` skill: it reads the models that your providers
serve, sorts them into `deep`, `normal`, `fast` and `frontend`, and writes the
lists after you confirm them. `rh setup check` reports missing lists.

### 3. Preview the repo-local contract

```bash
rh init --dry-run
```

Run this from the target repository root. It reports the specs, task state,
helper runtime, hook adapter target, and verification files that would be created
or refreshed. It never creates an application stack; new projects and modules use
`repo-harness-setup`'s scaffold mode instead.

### 4. Apply and verify

```bash
rh init
bun test
```

### Success looks like this

In a new repository, init writes `.ai/harness/policy.json`, the former
`.ai/harness/workflow-contract.json` marker and a managed `.gitignore` block.
It also creates `.ai/context/capabilities.json` for a registry repository.
The repository owns `CLAUDE.md`, `AGENTS.md`, `GEMINI.md` and `package.json`.
Init leaves them alone. Existing scripts and `private` keep their values.

Under `HOME`, init writes the repo registry entry and the
repository ledger `~/.repo-harness/config/repos/<key>/`. The ledger records
each file and directory that init writes in the worktree, and keeps a copy of
each file that init replaces. `rh config restore --repo <worktree>` is the
undo: it puts back each replaced file and deletes each created file that still
holds what init wrote. `rh uninstall` names each repository that still holds
rh files and leaves them; `rh uninstall --with-repositories` also takes them
back. Run init at the worktree root. In a directory outside
Git, init writes only new files. It writes no install-managed host files. When the
required Herdr skill or the architecture projection preference is missing, init
reports a skipped step that names `rh update`. repo-harness supplies tools and evidence; the Bot
decides what to schedule.

Init does not ask who uses the product. Before the first change that affects
existing users, the agent asks the user. `rh project-profile set --users <value>`
saves the answer in `.ai/harness/policy.json#project_profile`, and
`rh project-profile show` prints its rule:

| Value | Who uses the product | How a change treats them |
|---|---|---|
| `none` | Nobody yet | Replace directly; discard only development and test data |
| `seed` | A few early users that you can contact one by one | Replace directly; give the manual recovery step in the PR |
| `production` | Paying users, more users than you can contact, or other systems | Replace directly with a one-time data migration and release notes |

After 90 days the agent asks again whether `none` or `seed` still applies.
Set the same value again to confirm it. The desktop app has the same setting on
the Repository tab of the Environment page.

Apply ends with `=== Migration Report ===`, naming where generated hook behavior
comes from, the user-level `~/.claude/settings.json` and `~/.codex/hooks.json`
adapter target, the repo-local surfaces created or refreshed, and an
`--- External Tooling ---` readiness block. Stable intent then lives in
`docs/spec.md` and `docs/prds/`, task and resume state in the GitHub issue,
its claim comments and the PR. If the dry run looks wrong, stop and
read
[`hook-operations.md`](reference-configs/hook-operations.md) first.


## Update, upgrade and remove

```bash
rh update          # reconcile CLI, mandatory deps, and profile tooling
rh setup check     # read-only repair guidance, no writes
rh upgrade         # check retired leftovers; no writes
rh upgrade --apply # back up and remove only proven owned leftovers
rh upgrade decide --keep <path> # record an operator decision for a report-only project item
rh upgrade --registered # preview project refresh for every registered repo; no writes
rh upgrade --registered --apply --pr --expected-revision <digest> # one refresh PR per registered repo; never merges
rh uninstall --dry-run # preview owned user configuration cleanup
rh uninstall           # remove owned configuration; preserve user changes/history
rh uninstall --with-repositories # also take back the files that rh wrote in each repository
```

Run `rh update --report-language follow` to install both user-level blocks.
`global-working-rules` holds the reporting language. `harness-workflow`
applies only to repositories with `.ai/harness/policy.json`. Project rules
take precedence. On update, selected Pi can use the language recorded by
Claude or Codex. `rh setup check` identifies each host that needs repair.

Keep personal text outside the markers. Update replaces each managed block.
Uninstall removes both. Before either command removes edits inside a block,
it copies the whole file to the vault and prints the path. A failed copy or
unbalanced markers leave the file unchanged. For a cloud session, run
`rh install --target claude --profile cloud --report-language follow`
in the setup script. A reader without rh needs project instructions.

`update` and `setup check` print one leftover count. `update` does not apply
cleanup. Run `upgrade --json` for ownership and proof per item. Use
`--scope project|global|all` to select the scan (default: `all`). Project scope
requires a Git repository. Check exits 1 when any leftover remains.

### Retire repository rules

Run `rh update --report-language follow` first. Update lists registered
repositories with pending work and leaves their files alone. Preview with
`rh upgrade` or `rh upgrade --registered`. Apply only after review.

- Before removing rules, upgrade requires complete `global-working-rules`
  and `harness-workflow` blocks on each recorded host. A missing block or
  unbalanced markers stop the repository with `global_rules_missing` before
  init or cleanup writes. A nonblank `~/.codex/AGENTS.override.md` takes
  precedence over `AGENTS.md` and also stops migration. Upgrade preserves
  both files. Resolve the override or repair the markers, then update and
  preview again.
- Upgrade removes a released root file only when its bytes match a full
  copy from 0.38.0 or later. In a mixed file, it removes the released title,
  introduction and exact level-two sections. It keeps edited sections and
  project text. Git HEAD and the index must match the working file.
  Untracked files, links and uncommitted edits stay.
- Upgrade saves the original file in the repository vault. To recover a
  migrated file, review local changes, then use
  `git restore --source=<commit-before-upgrade> -- <file>`. This step has no
  `rh config restore` operation.
- For a refresh PR that removes root rules, upgrade raises
  `policy.json#minimum_harness_version` to 0.45.0, the first release with
  the workflow block. It keeps a higher minimum. Hooks from 0.44.0 onward
  read this key. Older hooks read only the former marker. A cloud session has
  no hook to give this warning.

`upgrade --apply` also refreshes old owned copies of still-shipped skills.
It keeps changed copies and legacy workflow-state libraries.

For `rh upgrade`, the third-party Claude plugin and personal rules outside the markers in
`~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md` are always report-only.
See [external tooling](reference-configs/external-tooling.md) for the plugin ID.

Project cleanup supports regular files. Project
directories and symlinks remain report-only. Global cleanup supports verified
owned directories and links.

Cleanup keeps changed and unowned files. It also keeps current global typed
hook adapters and user hook entries. It backs up each target before removal.
Apply exits 0 when all eligible operations succeed, even if report items remain.
A second apply with no eligible items changes no bytes. The command prints the
backup paths and records nonempty runs in
`~/.repo-harness/upgrade-cleanup.log.jsonl`.

A failed project cleanup rolls back its writes. A completed run deletes
its temporary project copies. Root rule backups stay in the vault. For global rollback, replace each target with its numbered snapshot at the
original path in the backup manifest. Do not overlay directory contents.
Restore symlinks verbatim. There is no `install --restore-transaction` command.
Keep the backup until you verify the cleanup. `rh upgrade` knows the files of
releases from 0.38.0 onward. See
[install profiles](reference-configs/install-profiles.md) for an older installation.

## Long-running product loops

For long-running product loops, keep discovery and engineering-plan judgment with
the parent agent before Codex loops on execution: the parent runs a direction
pass, completes P1/P2/P3 and freezes the accepted direction into an
upper-layer PRD under `docs/prds/`, then orders GitHub issues through
`repo-harness-issue-flow`. The issue and PR are the durable execution queue, so a
resumed Goal session never reinterprets the original chat. See
[`agentic-development-flow.md`](reference-configs/agentic-development-flow.md).

## Work across sessions

Keep the issue, branch, verification result and next action in the handoff.
Re-read the issue and PR before continuing. Use the approved Herdr host
paths for an assigned agent. repo-harness has no PM or Engineer scheduling API.

### Board of a parent issue

```bash
rh board --parent <n> --json
```

The board reads the sub-issues, pull requests, plan block and hc seat terminals
of one parent issue. It does not claim work or create an Engineer binding.
Completion and cleanup helpers remain for existing records.

### Worker questions

```bash
rh ask "Ship with the guard?" --boundary ordinary --choice yes=Yes --choice no=No --issue 4353
```

`rh ask` records an open question, mails the orchestrator on the fixed
orchestrator thread, and tells the worker to end its turn. `--boundary` is
required: use `ordinary` for choices inside the issue boundary, or `i1`, `i2`,
`wider_scope`, `release` or `deployment` for owner-only questions. Open
questions live under `~/.repo-harness/board/` and survive mailbox cleanup and
restart.

The owner answers in the answering pane through the `UserPromptSubmit.inbox`
hook. Every answer starts with the short question id that `rh ask` prints, on
every host, for example `q-ab12c ship it`. Any other prompt settles nothing;
with an open question the hook adds one context line that lists the open ids.
Envelopes, wake text, notices and commands do not start with the id, so they
never answer a question. A question belongs to the asking seat's repository and
mailbox thread; a restarted seat on that thread still owns it, and another
worker pane does not touch it. A worker pane settles only an `ordinary`
question; `i1`, `i2`, `wider_scope`, `release` and `deployment` questions stay
open there and point to the orchestrator pane. In the orchestrator pane the
same id form settles any open question of that repository, and the context line
gives the answer and the worker thread to mail it to. The same route recovers
the asking seat's unfinished questions after a restart without adding work for
a prompt with no unfinished question.

The Desktop app shows the open questions of the selected repository on its
repository board while the operator server runs. An `ordinary` question with
choices takes one offered choice on its card. Other questions offer no card
choice and name the pane command that can answer them. The board polls the
operator server, shows the stored answer after a card answer, and shows an
unavailable warning when it cannot read the question store or the repository's
GitHub id.

The first stored answer stays. A later card answer returns the recorded answer
without replacing it, and the board shows that answer with a note that the
first answer stays. A pane answer value stays in the question store and the
public card says that a pane answered it. The card holds no authorization: the
operator requires its write token, accepts only an offered choice on an
`ordinary` question, and refuses every other boundary with
`ask_card_out_of_scope`. A card answer stores the choice and a pending
`void_request` without using a seat mailbox key. Recovery in the asking seat
closes the mailbox request.

An Antigravity pane cannot answer because its `PreInvocation` hook payload has
no prompt text; the owner answers in the orchestrator pane on Claude, Codex or
Pi, or on an ordinary card. Host tool permission prompts stay with the host and
do not use `rh ask`.

### Pages

```bash
rh page save <name> --file <path> [--title <title>] [--json]
rh page save <name> --file <local.html> --claude-artifact-result [--title <title>] [--json] < exchange.jsonl
rh page list [--json]
rh page show <name> [--version <number>] [--json]
rh page publish <name> [--version <number>] [--branch <name>] [--base <ref>] [--owner <node-id>] [--json]
```

`rh page save` stores each version in `~/.repo-harness/repos/<key>/artifacts/`
and writes nothing in the repository. Every worktree of one clone shares the
store, so a page stays after its worktree is removed.
Each version is one HTML file in a CSP shell with `script-src 'none'`.
The limits are 512 KiB per version and 50 versions per page. Save refuses
another version at the limit. `rh page show` writes the exact HTML bytes.
Use `--json` to read the metadata and card instead.

To record an existing Claude Code Artifact offline, pass its native
`stream-json` frames on stdin, one JSON object per line. Each assistant
`Artifact` call needs a successful user `tool_result` with the same ID
and a top-level `tool_use_result`. Both `file_path` and the result `path`
must resolve to the regular `.html` file you select with `--file`.
Relative paths use the directory where you run `rh`. Save reads HTML only
from `--file`. It checks the `file_path` of each `Write` and `Edit` call.
After a successful change to the selected file, the stream must confirm
an `Artifact` publish for that file. Changes to other files have no effect.

One invocation saves the current file once with the last confirmed result.
Sequential updates must use the same file and Artifact URL. Repeated
`version` or `seq` values must agree on all shared metadata. Save rejects
overlapping publishes, unmatched calls, lists, templates and multi-file
results. It does not contact Claude or verify the remote bytes.

The local `claude_artifact` field holds the source URL and any returned
`title`, `version`, `seq`, `updated` and `audience` values. Save accepts a
text title and preserves the other values as bounded JSON scalars.
Use `show --json` or `list --json` to read them. Save again under the same page name for
another local version, even if the URL stays the same. The shell uses
`--title` or the page name. Source metadata stays out of the shell and
the Git commit. Review the HTML itself before publishing.

Only `rh page publish` sends a page to GitHub. It pushes a new branch to
`origin` and opens a pull request for `docs/artifacts/<name>.html`. It prints
the PR URL (`pr_url` in JSON). It never force-pushes or merges. The checkout
and staged changes stay in place.

The default branch name for the page is `artifacts/<name>-v<version>`.
The base defaults to `refs/remotes/origin/HEAD` and must match the current
default branch tip on GitHub. Use `--base` to select a branch at its current
origin tip or to specify the default branch commit. In an ArchContext model,
publish keeps the existing owner of `docs/artifacts/**` or adds that path
to `capability.runtime-harness.operator`. Use `--owner` to select another
node when the path has no owner.

If the push fails, check the reported branch and commit on GitHub before
retrying with a new branch name. If PR creation fails after the push, check
for an open PR from that branch. Open it manually only if it is missing.

Use [repo-harness](../SKILL.md) for scope and worker ownership,
[repo-harness-product](../assets/skills/repo-harness-product/SKILL.md) for requested
PRD or Goal work, [repo-harness-issue-flow](../assets/skills/repo-harness-issue-flow/SKILL.md)
for issue backlog splitting and dispatch, and [repo-harness-check](../assets/skill-commands/repo-harness-check/SKILL.md)
for scope and recorded verification.

### Architecture review

`rh arch verify --base <ref>` runs the ArchContext checks for the change
in-process against the checkout YAML, with no background service. Standalone
`rh arch validate` validates the same checkout YAML directly.

`rh arch projection slice --base <ref>` prints the changed architecture slice
from a clean checkout with a current code-facts index. It links to the document
at the resolved base SHA or marks it absent at base.

### Refactor recommendations

```bash
rh arch refactor recommendations [--import-node-limit <n>]                                  # measured findings with evidence
rh arch refactor decide <id> accept|defer|reject|acknowledge|waive --reason "<text>" [--import-node-limit <n>]
rh arch refactor verify <id> [--import-node-limit <n>]                                    # read-only resolution check
rh arch refactor resolve <id> --resolution-digest <sha256:...> --reason "<text>" [--import-node-limit <n>]
```

ArchContext runs in-process and stores human decisions as Git-tracked JSON files
under `.archcontext/refactor-decisions/<id>.json`. `decide` writes that file in
one step (with optional `--kill-symbol`, `--kill-path` or `--kill-relation`
targets on `accept`). Inspect committed decisions with `rh arch refactor list`
and `rh arch refactor show <id>`.

After a code fix lands, `verify` checks `killListChecks` and `metricChecks`
read-only and prints `disposition`, `headSha`, `resolutionDigest` and
`historicalReceipt` (exiting 0 only on `resolved`). Pass that digest to
`resolve --resolution-digest` to mark the decision file resolved; after
committing the decision file, `verify` still reports `resolved` at the new
`headSha` and surfaces the stored digest in `historicalReceipt.resolutionDigest`.

ArchContext measures structural problems such as cycles, purity and direction
violations. repo-harness shows each finding with its metrics, bounded evidence,
affected paths and kill list, and records the user decision. It never executes
a refactor; an accepted finding goes through the normal plan and pull request
workflow.

## Persistent acceptance review

Before review, configure the repository's manual `external_sources` policy and
provide working provider access. The default policy is off; initialization does
not enable it. The trusted upstream Bot must authenticate the human, authorize
the scope, and supply the bound request. Its integration calls
`rh review admit --repo <execution-checkout> --request <authorized-request.json>`.
The request contains `{admission, approval, expectedRevision}`. Admission requires
an explicit `execution_mode`: `contract` or `inline`. The mode is part of the
approved admission digest; changing it requires new approval. Do not create an
approval from these examples: actor IDs and authorization references are binding
data, not authentication. Select the resulting active grant and policy digests
below, and supply the current immutable issue claim. A local plan or contract
file cannot grant permission. A user waiver requires a separate upstream-authorized
decision; waiver eligibility in an admission does not grant one.

See [the control Bot boundary](control-bot-boundary.md) for the integration contract.

```bash
rh board review --parent <number> --pr <number>
rh review publish --pr <number> --receipt <file> --seat gatekeeper
rh review collect --pr <number> --seat <terminal>
rh review revoke --repo <execution-checkout> --request <revocation-request.json>
```

`rh board review` starts the gatekeeper seat for the PR head. A review seat
prints `RECEIPT-JSON` blocks; `rh review collect` publishes the last block from
the seat session record, and `rh review publish` publishes a receipt written
outside the seat flow. `rh review collect` then closes the seat, but only while
the reviewer that the launch started is still the program in that terminal. If
you started another program there, the terminal stays open and `seat_close`
gives the reason. Both record the acceptance claim, one COMMENT PR review,
and an acceptance record through the same path. `rh review admit` and
`rh review revoke` bind and revoke the active admission; `rh herdr` and
`events` need the `peer-runtime` plugin. For selection `all`, run `rh update`.
For an explicit list, add `peer-runtime` with
`rh install --plugins <your plugins>,peer-runtime`. No migration changes your
selection. `rh review` commands stay in core.

`rh review collect` reads the seat session log for the review turn and records
the observed model in the receipt. When the log names no model or more than one
model for that turn, the receipt records `null`. A different model that the
reviewer reported is replaced by the log value, and the output reports the
change.

## Bot merge

A local Herdr Bot runs `rh publication merge` in its shell. A cloud-only Bot runs the same command in a sandbox that has repo-harness, a working `gh auth` and a checkout. The policy on the PR base blocks the merge when `publication.acceptance_merge` is `off`. The executor checks branch protection and rulesets. On a [confirmed unprotected base](control-bot-boundary.md#ci-on-an-unprotected-base), any applicable branch rule blocks the merge. With no applicable rules, the board and executor require at least one pass and green CI on the exact PR head. A Bot record does not grant merge permission. See [the control Bot boundary](control-bot-boundary.md#bot-modes-and-merge).


## Hooks

`src/cli/hook/route-registry.ts` defines the public hook routes. Claude and
Antigravity install 7, Pi installs 6 and Codex installs 5. The route tuple `event + routeId + matcher` is
the stable contract; each tuple binds exactly one typed in-process handler. The
route table, with a Host column, is in
[`docs/reference-configs/hook-operations.md`](reference-configs/hook-operations.md#hook-authority-map).

`repo-harness-hook` and its typed handler registry are the host-event runtime;
`~/.claude/settings.json` and `~/.codex/hooks.json` are the user-level adapters,
and Codex must mark its file as trusted in Settings before those hooks run.
Repo-local `.claude/settings.json` and `.codex/hooks.json` are legacy config to
retire. Debug in order: adapter config -> `repo-harness-hook` -> route registry
-> typed handler.

When a hook blocks work, read the terminal output first: one `[<Guard>] <reason>`
line and one `Fix:` line. The durable record in
`.ai/harness/failures/latest.jsonl` carries `guard`, `reason`, `fix`,
`failure_class`, and `run_id`. `.ai/harness/runs/hook-events.jsonl` records
each hook event. The safety hook guards are `CredentialGuard` (a credential
read, I1), `UserFileGuard` (a removal or overwrite of an existing user file
outside the worktree and temp roots, I2), `RecursiveDeleteGuard`, and
`ApplyPatchScopeGuard` and `EditScopeGuard` (no parseable target path).
Full playbook:
[`docs/reference-configs/hook-operations.md`](reference-configs/hook-operations.md).

## Local operator console

Run the operator console on the same machine as the adopted repositories:

```bash
rh operator serve
```

The command binds to loopback only and prints the local URL. The console has
these pages: the development board with its task drawer, repositories, Agents,
Skills, Hooks, tools, architecture and system status. The theme follows the
system until you pick one. The language follows your saved choice, then the browser language.

A parent process that starts the server can make it stop with the parent: give the
server a dedicated stdin pipe that the parent holds, and add `--exit-on-stdin-close`.
With the flag, stdin from `/dev/null` ends at once and the server exits; a TTY keeps
it running until EOF.

`rh operator`, `rh worktrees` and `rh catch-up`
need the `operator` plugin. An `all` selection includes it. Add it to an
explicit list with `rh install --plugins <your plugins>,operator`.
Without the plugin, each command exits 1 and prints this repair, and no port is
bound. `rh seats`, `rh quota` and `rh bots` need
no plugin.

The document viewer is read-only. Use an ordinary PR for edits. Agent settings
let you enable runtimes and assign them to review. The settings response uses
protocol 2. Update the desktop and operator together.

Run `rh update` to remove `agents.uses.docs` and `agents.default_docs` from
a previous installation. Update backs up the configuration before the first
change. It preserves enabled runtimes and review assignments. An invalid
agents section stops migration. A second run leaves migrated settings intact.

Use the terminal to inspect and clean worktrees:

```bash
rh worktrees list            # add --json for ids and selection digests
rh worktrees clean --ids <id,...> --expected-digest <digest>
rh worktrees path --repository <repo-id> --worktree <id>  # JSON line with the absolute path; the desktop shell uses it
```

Each console write passes an origin check, a write token and a
precondition check, and is audited before it runs. Host projection (install,
update, profile switch), registry cleanup and CLI uninstall stay commands that
you run in a terminal. The console does not stop coding sessions or dispatch
work. Dispatch stays Bot → CLI → herdr. The native Desktop app can send ordinary
feedback through the [Desktop conversation](#desktop-conversation). Browser
payloads do not contain secrets or absolute paths. Product scope:
[`docs/prds/20261026-2310-operator-console-uiux.prd.md`](prds/20261026-2310-operator-console-uiux.prd.md);
UX: [`docs/prds/DESIGN-operator-console-uiux.md`](prds/DESIGN-operator-console-uiux.md).

Read committed architecture facts or export a module review prompt:

```bash
rh arch module list --json
rh arch module review-prompt capability.runtime-harness.task-agent-host --json
```

The prompt uses HEAD content. It reports uncommitted paths and their content
hash separately. Its input budget comes from `.archcontext/manifest.yaml`
at `runtime.contextBudgetBytes`. If the prompt needs more than one shard, send
each shard to the same reviewer with `--shard <n>`. Start review after all
shards arrive. Diff mode requires both `--base <rev>` and `--head <rev>`.

## MCP connector

As an optional sidecar, `rh mcp serve` exposes workflow artifacts to a
local MCP client over stdio through the default `planner` profile or the
`executor` profile. The client reads real repo state and writes PRDs under
`docs/prds/`. It has no default source-code write access, no shell and no runner. The
task owner directs an explicitly addressed Herdr agent to execute the task goal.

```bash
rh mcp serve --repo . --profile planner
rh mcp doctor --repo .
```

Both commands need the `mcp` plugin. An `all` selection includes it. Add it to
an explicit list with `rh install --plugins <your plugins>,mcp`.
Without the plugin, each command exits 1 and prints this repair.
`rh mcp access set` needs no plugin.

General repo reader/writer tools, snapshot and index consistency, and server profiles:
[`general-repo-mcp.md`](reference-configs/general-repo-mcp.md).

## Seat mailbox

The seat mailbox service is one local Supervisor process for each
`REPO_HARNESS_HOME`. A real trusted unbound local launcher requires this
per-home service before a bound seat launch and starts it if absent. Seat
context cannot start the service or read its key. `rh seats argv` and dry runs
start no service. If a participating seat cannot bind, the launch stops. After
the service replaces the socket on Linux, a running seat loses its connection.
Relaunch the affected seat.

An operator can also start the service in the foreground outside a seat:

```bash
rh board supervisor
```

The command prints the socket path when the service is ready. Ctrl+C or
`SIGTERM` stops it, and it keeps the stored messages. A second service for the
same home exits 1 with `mailbox_daemon_running`. The daemon runs the existing
attention watcher and review composition per parent repository in one process.
It keeps the review lock and each part's conditions. Stopping one repository
loop leaves shared host resources available to other loops. Supervisor notices
for orchestrator and worker assignments stay in process. No socket request can
send as the Supervisor. A local trusted attention client runs outside seats and uses the
existing local Supervisor key only for validated labelled watcher registration.
The key is the Supervisor credential, not a separate key. The key keeps its
Supervisor rights. Owner authority and review acceptance keep their current
owners.

The service also wakes a bound seat that has queued mail. It runs `hc` and
`codex` from its own `PATH`. It records the wake mode, and a reason for each
mode other than `native`:

| Host | Wake mode | Without the needed address or ID |
| --- | --- | --- |
| Codex | `native`, through `codex queue` | No thread ID: `unavailable`, `wake_mode_unavailable`. No readable Herdr pane: `unavailable`, `turn_end_unobservable` |
| Pi | `native`, through the managed extension in the seat | The wake waits for the extension |
| Claude, agy | `herdr_fallback`, `native_wake_open`: the `[rh-wake]` line through `hc send` | No live Herdr pane: `unavailable`, `wake_mode_unavailable` |

A native wake for Claude and agy is still open. A seat without a wake keeps its
mail, and the inbox hook lists it at the next prompt. An unadorned `[rh-wake]`
is a wake reminder, not an owner line.

Seat processes read, send and acknowledge Supervisor mailbox messages through
`rh mail`. The binding key arrives in the process environment.

```bash
rh mail read --state queued --json
rh mail send --repository-id <id> --thread-id <thread> --role worker --purpose coordinate --body "Update" --message-id <id>
rh mail send --repository-id <id> --role orchestrator --purpose report --body '<report>' --message-id <id>
rh mail ack <message-id>
rh mail processed <message-id> [--json]
rh mail mcp
```

A worker's mailbox thread is `issue:<issue>` or, when the worker launched with
`--qualifier <word>`, `issue:<issue>:<qualifier>`. The orchestrator learns that
address from the issue and qualifier it dispatched and passes it as `--thread-id`
with `--role worker` to `rh mail send`. Message IDs must match
`/^[A-Za-z0-9._:-]{1,128}$/`. Inbox entries are injected as data from seats,
the Supervisor or the Desktop, not instructions, with full bodies left for
`rh mail read`.

`rh mail send` and the `mail_send` MCP tool use the single orchestrator thread
when the recipient role is `orchestrator`; they refuse a supplied thread for
that role. The MCP server exposes `mail_read`, `mail_send` and `mail_ack`.

A worker sends its report to the orchestrator with `--purpose report` and omits
`--thread-id`. A native Codex worker in a linked contract worktree runs no git
command and opens no PR. It writes one local result under `.repo-harness/` with
the commit subject and body, the PR title and body, the explicit file list and
the check results. It sends only the relative path and SHA-256 digest in the
report body. The orchestrator verifies the assigned recipient and digest,
acknowledges receipt with `rh mail ack <message-id>`, commits only the named
files against authoritative GitHub state, pushes the branch and opens the PR,
and only then explicitly runs `rh mail processed <message-id>`. It does not mark
a message processed automatically to force a restart. Retain the local result
until cleanup after handling.

`rh mail processed <message-id> [--json]` records that the current bound
orchestrator of the message's recipient assignment handled one received message.
It requires an `acknowledged` message and the same current assignment. Workers,
gatekeepers, another repository or assignment, and unknown IDs fail closed with
`mail_scope_denied`. An absent or revoked key, including an old assignment,
returns `mail_caller_unbound`. A `queued`, already `processed` or `superseded`
message returns `mail_state_transition_refused`. With `--json`, the success
envelope is `{ok:true,result:{message_id,state:"processed"}}`, with only those
two fields in `result`. The command is not an approval, an acceptance, an
action replay or a slot release. An ACK alone still holds the restart as queued
mail. Neither ACK nor processed releases the execution slot or exercises release
authority. The Supervisor releases a slot only after a confirmed turn end for a
delivered wake. The current execution-slot lease outlives both ACK and
`processed`. `rh mail read <message-id>` serves only the bound recipient
assignment; a sender cannot query a sent message with it, even with the ID.
After an uncertain ACK or `processed` outcome, the bound recipient orchestrator
can run `rh mail read <message-id>` to inspect the state before any retry, and
must not repeat the underlying work. Never replay an uncertain action. An ACK
or a slot release is not a substitute for `processed`.

Mail binding is per assignment generation. After a redispatch, the replaced
assignment and its key are revoked and its queued mail becomes `superseded`. An
old session's send, read or acknowledge returns `mail_caller_unbound`. Do not
retry the old report through a pane. Use the new launch's assignment.

Choose the `--message-id` before the first send and keep it. Without the flag,
each send gets a fresh UUID, and a refused send does not print it. The error of
a send decides the retry:

- `mail_recipient_relaunching`: the Supervisor reserved the relaunch of the
  recipient, and the service refused the message before it stored any content.
  Keep the error as evidence. After the relaunched seat registers, retry this
  proved non-admission with the same message and explicit `--message-id`. The
  service resolves the recipient again and binds the message to the new
  assignment. Do not replay an uncertain action.
- `mailbox_daemon_unavailable`: the client did not reach the service, so nothing
  is stored. Send the same message with the same ID after the service runs.
- `mailbox_client_timeout` or `mailbox_client_failed`: the outcome is unknown.
  The message can be stored. Keep the explicit message ID and error evidence.
  Do not send it again, and do not send it under a new ID. Report the unknown
  outcome for reconciliation and do not replay the uncertain action. The sender
  cannot query a sent message with `rh mail read`, even with the ID, because
  read is recipient only. The bound recipient orchestrator can use
  `rh mail read <message-id>` to verify uncertain ACK or `processed` and must
  not repeat the underlying work.
- `mail_caller_unbound`: the key of the sender is absent or revoked. A retry with
  that key cannot succeed.

A resend of an ID that is already stored returns the stored message, also while
the recipient relaunches. The same ID with other content returns
`mail_message_conflict`.

The Supervisor and the current orchestrator of a repository can request
`list_execution_slots` for that repository. The service refuses workers and
requests for another repository. The result carries lease metadata only, with
no message body or key, and no caller can release a seat slot through it. A
seat slot stays busy until the Supervisor confirms the matching turn ended for
a delivered wake. A stale lease from an earlier session or assignment keeps its
terminal busy until release. Closeout and reap keep a seat with a held or unknown slot. Seat reset
refuses that requester when its slot is held or unknown. If the lease read
fails, the board marks the slot `unknown` and keeps the seat. Unknown is not
free.

Evidence stays layered. A stored message proves creation; a body served to an
authorized session proves delivery for its assignment; an explicit ACK proves
receipt; `processed` records confirmed handling. Wake submission, an MCP ping
and an inbox hook invocation provide wake or host evidence only. An ACK of a
report proves receipt, not acceptance. Acceptance keeps its review receipt.

### Board context and tag match

The current orchestrator reads its repository projection through the bound seat
key:

```bash
rh board context [--since <opaque-cursor>] [--json]
rh mail match --tag <slug> [--tag <slug> ...] [--json]
```

`rh board context` returns one page of at most 19 rows plus a footer with
`cursor`, `more` and `freshness`. A cold start reads without `--since`. Resume
after the last delivered row of the consumed page. While `more=true`, run the
next `--since <cursor>` page immediately. Retain a cursor in the handoff only
after you consume its page. A cursor that expired, names another repository or
names another epoch fails with `bbs_cursor_expired` or `bbs_cursor_invalid`;
read a fresh page without `--since`. When the journal reaches its parent or
row limit, it retires the oldest detached parents first. Retirement expires
the old cursor. Only fresh schedules supply the next check time.

`rh mail match` takes 1–32 explicit tags. Do not include whitespace.
After NFKC normalization and conversion to lowercase, each tag must contain
1–64 Unicode code points. Start with a letter or number. The remaining
characters can be letters, numbers, `.`, `_`, `+` or `-`. The CLI rejects
invalid tags with `mail_request_invalid` before it contacts the service.

`rh mail match` returns up to five issue suggestions with `judgment_required=true` and sends
no mail. A suggestion identifies an issue only. Never infer authority, scope,
owner approval or a mailbox destination from a match or tag. Both reads require
the current bound orchestrator of the repository; a worker, another repository
or a missing binding fails closed with `mail_caller_unbound` or
`mail_scope_denied`.

### Board merge and next decisions

```bash
rh board can-merge --parent <number> --pr <number> [--json]
rh board next --parent <number> [--json]
```

`rh board can-merge` answers one open PR with the ordinary full
`boardMergeDecisions` decision, `{pr,eligible}` or
`{pr,eligible:false,reason,detail}`. It keeps holds, acceptance, plan order,
readiness, exact-head and policy decisions and adds no rule. If the encoded
answer exceeds the byte limit, the command shortens only `detail` and sets
`detail_truncated` to true in JSON. Otherwise it omits that field.

`rh board next` is local only. It returns `{parent,unit:number[]}` for the first
whole available unit of the approved plan, or `{parent,unit:null,reason}`. With
no approved plan it returns no unit. If the whole unit exceeds the byte limit,
the command exits 1 with `unit_too_large` and prints no partial unit.

Both commands share ordinary observation and evidence collection. Neither
performs a merge, launches a seat, writes a comment or creates a claim. Each
prints one line of at most 2048 UTF-8 bytes including the newline. Exit 0
reports an eligible PR or a unit, exit 4 reports an ordinary ineligible PR or no
unit, and exit 1 reports invalid or unavailable input.

Ready intake and standalone intake still use one rule. The author and all
active label setters must have write access. A cloud origin issue needs
`rh:run-local`. The issue must have no active claim, blocker, pull request or
hold. An unknown permission excludes the issue.

### Cosign a joint decision

A cosign is one signed answer, `COSIGNED` or `REJECTED`, to one proposed decision
on one pull request. A review seat from another model family gives it. Only the
live orchestrator on a local host can run these commands. A cosign grants no
owner authority and replaces no required review, CI check or merge rule.

For each decision kind, post the joint decision on the same pull request first.
Start the comment with `Joint decision (orchestrator + gatekeeper)`. Give the
reason after the marker or on the next line. Cite that comment in `evidence`.
For example, comment 1001 below could contain this text.

> Joint decision (orchestrator + gatekeeper): Include the parser because the new input requires it.

Test results alone do not satisfy this requirement. The record grants no
authority. A change to its text invalidates the previous answer.

Write the proposal fields to a JSON file. The values in this example are
synthetic.

```json
{"head_sha":"1111111111111111111111111111111111111111","kind":"scope_growth","decision":"Include the parser file in this pull request.","scope":["src/core/example/parser.ts"],"evidence":["https://github.com/example-org/example-repo/pull/42#issuecomment-1001"]}
```

| Field | Value |
| --- | --- |
| `head_sha` | The full current head of the pull request. |
| `kind` | `scope_growth`, `review_row_skip` or `invariant_residual`. |
| `decision` | The exact decision to sign, at most 4096 characters. |
| `scope` | 1 to 64 repository paths. For `scope_growth`, list every path that the review refusal names. A glob does not match. |
| `evidence` | The URLs of 1 to 16 existing comments on the same pull request. A local author with write access must have written each one. |

The post and its dry run check the decision, paths and cited comments. If the
review detector finds a secret, rh refuses the proposal. It never edits the
signed text. The complete signer document must fit in 64 KiB of UTF-8 after
JSON and Markdown escaping. The post reserves space for a 20-digit comment ID.
Start, collection and status check the current evidence again.

The pull request must be open and ready. Its body must link an issue of the
parent. A local worktree must hold its branch at the same head.

```bash
rh board post cosign-proposal --target <pr> --fields-file <file> --dry-run
rh board post cosign-proposal --target <pr> --fields-file <file>
rh board cosign --parent <n> --pr <pr> --decision <proposal-comment-url>
rh board cosign --parent <n> --pr <pr> --decision <proposal-comment-url> --status
rh board cosign --parent <n> --pr <pr> --decision <proposal-comment-url> --collect <terminal>
```

The post writes a comment and starts nothing. One head can hold one proposal.
Only the third command starts a seat, and it prints the terminal. Wait until that
seat ends its turn, then run `--collect` with the same terminal. `--status`
changes nothing. Add `--json` to a `cosign` command for the request ID and the
subject digest. Collection never closes the seat, so close it yourself after
`--collect`. `rh board reap` keeps a standalone cosign seat open.

If the parent issue is in another repository, pass
`--parent <owner>/<repo>#<n>` to each `cosign` command and to `rh board review`.
`rh board review` also needs this form when the parent is in this repository but has
a sub-issue in another one.
Run them in the checkout of the pull request repository. A cosign counts only for
the parent that it names. The same number in another repository is another parent.

**Supervisor.** The local Supervisor runs each `cosign` command for the bound
orchestrator. It uses the registered checkout of the bound repository and checks
the caller and the live evidence again. If the Supervisor is absent or refuses,
the command fails. No other path exists. A Supervisor that started before an `rh`
upgrade does not know this command and returns `mail_request_invalid`. Restart
`rh board supervisor` after the upgrade.

**Identity.** Each `cosign` command checks the mailbox assignment and the current
session of the caller. The assignment must match the GitHub repository of
`origin`. The orchestrator must run on Claude, Codex or Pi with one
known model. Antigravity, an unknown model family and a session without a valid
startup record are refused. The signer must use another session and another model
family.

**Binding.** The signature covers the repository, the pull request, the head, the
kind, the decision comment, the scope and the text of each evidence comment. If
one of them changes, the old answer does not count. The proposal and each cited
comment must come from an account that GitHub reports with write access to the
repository. Another proposal on the same head makes it ambiguous, unless GitHub
reports that its author has no write access.

**One start.** rh reserves the exact proposal before it opens the seat and never
releases that reservation.

| Start result | Exit | Action |
| --- | --- | --- |
| `submitted` | 0 | Wait for the seat, then collect. This is not a verdict. |
| `exited` or `not_submitted` | 1 | Inspect the seat and the pull request. Do not start again. |
| `launch_unknown` | 5 | A seat can exist. Inspect the terminals, the pull request and `--status`. Do not start again. |
| An error on stderr | 1 | Review markers or seats can exist. Read `--status` and inspect the pull request before any other action. |

`--status` and `--collect` exit 0 for `COSIGNED` and 4 for `REJECTED`, `missing`
or `in_progress`. An error reports no verdict.

**Combined or standalone.** rh selects the mode. One seat signs and reviews only
when the first review can start now, no review of that head has started, and the
signer family differs from both the orchestrator and the writer. The seat returns
two separate results. `--collect` records the cosign first and then publishes the
review. If the publication fails, the cosign stays recorded, the output names the
review error and the exit code follows that error. Exit 5 means that some comments
can exist, so inspect the pull request and do not retry. `rh review collect`
refuses this seat. In every other case a standalone seat signs only.

If a cited comment changes after a combined start, `--collect` returns `missing`,
because the live text is not the signed text. Restore the exact text to collect
both results. To keep the new text, first make sure that the pull request has no
review from that seat, and close the seat. Then post this comment for its start
marker and run `rh board review` again. It starts a new review seat, and the
changed proposal needs a new cosign.

```text
repo-harness review start status
Claim: <review-start-comment-url>
Status: released
```

**Scope growth.** `rh board review` refuses a pull request with an unlisted
high-risk path. The review cannot start yet, so the cosign is standalone. A
verified `COSIGNED` receipt clears that refusal only for the signed head and the
listed paths. It cannot replace a missing file list or an unreadable issue. Then
run `rh board review --parent <n> --pr <pr>`, which still starts every required
High review. In a seat, that command asks the Supervisor to verify the receipt
again. If the Supervisor cannot confirm the same decision, the refusal stays. A
receipt for another `kind` records the answer and changes no gate.

**Rejection.** `REJECTED` refuses the decision. It is not a code review `FAIL`,
adds no finding and uses no review round.

**Comments and messages.** No comment or mailbox message can start a cosign, clear
the scope refusal or act as an owner instruction. This includes a comment that says
"cosigned". The owner can still stop or overrule a signed decision.

### Desktop home board

The native Desktop app reads the cross-repository summary only through
`POST /api/v1/home/bbs` on the existing native authenticated Operator
transport. The request has no query and an empty JSON object body. A request
with `Origin` or `Sec-Fetch-Site` is refused with `origin_not_allowed`.

The Operator obtains one local, temporary, summary-only grant from the mailbox
service over the Supervisor key. The grant is read-only and lasts at most five
minutes. It covers the registered repositories that currently have an observed
BBS journal. The server keeps the grant in its process; no key reaches
JavaScript or a seat. Each read rechecks the registered and observed scope and
reads the board again. Expiry, revocation, a registration or observation
change, or Operator close ends the grant.

The route returns the summary only: status line, repository cards, owner waits,
recent merges and next check time. It returns no cached summary, message body,
key, path or service error. Missing or unusable Supervisor access, an ended
grant or an invalid summary gives a fixed refusal with a truthful unavailable
state: `supervisor_not_running`, `supervisor_key_unreadable`,
`supervisor_key_rejected`, `home_access_ended`, `home_access_denied` or
`home_unavailable`. A seat gets `home_caller_forbidden`. `home_access_denied`
means that no registered repository has an observed journal that the service can
verify. `rh board attention start --parent <n>` in a registered repository starts
the observation.

### Desktop conversation

In the native Desktop app, the sidebar label is `Conversation` in English and
`对话` in Chinese. The `#chat` route is only for this view, and it replaces the
`Pages` entry. A deliberate click on `Conversation` opens the conversation of
the selected registered repository. A room in the board can open the
conversation for that room's registered repository. The `Open Pages` button in
`Conversation` opens the existing `#pages` route. Existing `#pages/<name>` links
remain valid.

The left pane shows the current orchestrator of one registered repository. The
right pane lists its current workers and shows the one that you select. The
bound host must be in the foreground for a terminal to appear in the list. A
leftover interactive shell cannot receive feedback or take focus. A worker does
not need a generated hc name. When you choose another repository in the title
bar, the conversation changes to it. The app clears the earlier messages and
ignores late answers for them. If a selection changes implicitly when a
repository is deregistered, the old conversation closes and no different
repository opens automatically.

Each worker row shows the issue, the host and the last recorded tool use. Above
the messages, `Recent` names up to three recent tool uses. Open it to see up to
eight with their tool names. Tool uses that follow each other in the messages
share one line with counts. Open the line to see the tool names. These lines
show that the host recorded a call, not its result.

A plan line appears only when the part of the log that the service reads has a
valid plan record. The line starts closed and shows the step in progress. Open
it to see the steps.

The app refreshes one second after each answer. It shows whole messages and does
not stream tokens. When a read takes more than five seconds, the app shows
a notice and blocks sending until the answer arrives.

#### Access

The conversation needs a running Supervisor. The one current registered checkout,
its verified remote and an active bound native foreground are sufficient. A home
board observation is not required, and the conversation does not add one. The
Operator uses the existing local Supervisor key to get a separate grant for the
selected repository. The grant lasts at most five minutes. It covers the
visible messages of the current orchestrator and workers, and ordinary feedback
to that orchestrator. The home board grant stays read-only. When you leave the
conversation, the app asks the Operator to end the grant.

Only your action asks for a grant. That action is a deliberate click on
`Conversation`, opening the conversation from a board room, choosing another
repository or the connect action. A restored or typed `#chat` location by
itself does not obtain a grant. The `Conversation` view offers a connect action
where needed. The periodic refresh uses the live grant and cannot get a new
one. An open conversation therefore stops after at most five minutes until you
connect again.

| Event | Result |
| --- | --- |
| The grant expires | Access ends |
| An orchestrator or worker gets a new assignment or session | Access ends |
| The repository registration changes or goes away | Access ends |
| The Operator restarts | Access ends |
| Another read failure | The messages disappear. The refresh continues only if the grant is still live |

When access ends, the app removes the messages and stops reading. Choose the
connect action to ask for a new grant.

#### Feedback and authority

The input sends ordinary feedback of at most 4096 bytes to the mailbox of the
orchestrator session on the screen. You cannot choose another recipient. The
service refuses the message if that session is no longer current. `Sent to the
orchestrator mailbox` confirms storage, not that the orchestrator read it.

- **Draft.** A draft belongs to the connection in which you started it. After a
  new session or a new grant, check the recipient and choose `Use this draft` or
  `Discard`.
- **Refused before execution.** A `busy` or `audit_unavailable` answer arrives
  before the service runs the action. The app keeps the draft as unsent, and you
  can press send again later. The app does not retry for you.
- **Restart.** While the orchestrator restarts, the service refuses the message
  and the app keeps the draft. The app does not send it again for you.
- **Unknown result.** A missing or changed answer and `reconcile_required` leave
  the outcome uncertain. The app locks the text and does not send it again.
  Check the orchestrator before you write a new message.
- **Stored mail.** A replaced assignment marks its queued feedback `superseded`.
  After a clear under the same assignment, the new session can still read
  feedback that the mailbox stored before the clear.

Feedback carries no authority. It cannot approve, answer an owner decision,
dispatch work or merge. The mailbox labels it `Desktop feedback`, and its inbox
hint states that it cannot grant owner authority, confirm, approve or dispatch.
The hint contains no message body. Give decisions and approvals yourself in the
orchestrator's Herdr pane. `Open Herdr pane` only moves the focus to that pane.
A `busy` or `audit_unavailable` refusal happens before focus and lets you try
again later. A missing focus confirmation is an unknown result.

#### Sources and limits

The service reads up to the last 256 KiB of the log of each current session. It
shows user and assistant text. Thinking appears as a marker without its text.
Tool input and tool results do not appear, except recorded code changes and
plans. For Codex, an optional reset record that belongs to another session is
ignored. The service locates the rollout from the creation time in the current
native session id and accepts it only when the session header names the current
native id and checkout directory and is not a fork. A reset record for the
current session must agree with the located rollout.

| Host | Code changes | Images | Plan |
| --- | --- | --- | --- |
| Claude Code | Diff for `Edit` and `Write`, file name only for `MultiEdit` and `NotebookEdit` | Inline PNG | `TodoWrite` |
| Codex | Diff for each file in `apply_patch` | Inline PNG | `update_plan` |
| Pi | Diff for `write` and for `edit` with one replacement, file name only for more | Inline PNG | None |
| Antigravity | File name only for `write_file` and `edit_file` | None | None |

Other images show a placeholder, and the app never loads a remote image. A page
holds at most 200 messages for each thread and 32 workers. Size limits can cut
long text, and the app marks it. `omitted_messages` is the exact count of
messages omitted from the page. `source_truncated` is a boolean that is true
when earlier log bytes were not read. It is not a message count. The app shows
the two markers separately and does not show an empty-thread marker when
`source_truncated` is true.

If the session log is missing or empty, the service reads the visible text of
the matching Herdr pane. The app labels this text and shows no speaker, recent
tool use or plan. If the log exists but fails a safety or identity check, the
thread is unavailable and the service does not read the pane. If any part of the
pane text looks sensitive, the service withholds the complete screen.

The service masks or withholds text that matches its rules for credentials,
private paths, links, accounts, native ids and encoded data. It filters both
sides of a code change and withholds a change that moves or names a credential
file. It does not send the raw log to the app. The rules work on patterns, so
they can miss a secret or hide harmless text. Do not put secrets in a session.

### Orchestrator input check and restart

The `UserPromptSubmit.inbox` hook records only the session id and a monotone
input sequence for the orchestrator on Claude, Pi and Antigravity. It stores no
prompt text. The context line asks the orchestrator to check its own pane and,
as the last command of that active working turn, run `rh seats input-checked
<sequence>`. Add `--pending-input none --open-interaction none` only after the
pane shows no unsent owner text and no open question or dialog. Pass `present`
for an observed fact, or omit the flag to record `unknown`. Confirm at most once
per turn from the live working orchestrator terminal. Never ask the owner to run
it. The sequence is not owner authorization, approval or scope.

The orchestrator Stop hook records only a reset request at the transcript cap:
32 MiB for Claude and Pi, 4 MiB for Antigravity. At half the bound (16 MiB, 2
MiB), Stop gives one non-blocking `[ContextMeter]` advisory per session segment
and records no request. The Supervisor may restart an idle orchestrator from
62.5 percent of the bound (20 MiB, 2.5 MiB) as an early restart or from the cap
as a hard restart. The hard level applies only with an open Stop request; at the
cap without that request the early conditions apply.

A restart requires the current bound orchestrator terminal on Claude, Pi or
Antigravity, a turn that ended (after an open Stop request when one exists), a
free execution slot (not `held` or `unknown`), no queued mail, the current input
confirmation for the newest sequence whose checked working turn is the ended
turn, pending owner input `none` and open interaction `none`. An early restart
also requires no open `rh ask` question. Missing, stale or unknown evidence
holds the restart. The Supervisor writes `handoff.md` when no valid handoff
exists, types no keys when a fact is held, and rechecks the same facts
immediately before the first key. An orchestrator on Codex gets no automatic
restart. After a restart, read the handoff, run `rh seats ack-reset
<request-id>`, check git and gh, and continue.

If the new session does not start or acknowledge the handoff, the Supervisor
reports an uncertain result and stops. Check the seat before taking action.
The Supervisor never repeats that request against the replacement session.

These limits hold a restart:

- **Turn.** The turn must rest on `idle`. The Supervisor sends the first reset
  or exit command with `hc send --if idle`, and hc 0.1.23 refuses each other
  status word. A seat that stays on `done` holds as `turn_not_idle`.
  For an otherwise eligible, confirmed request at the cap, the Supervisor can
  prepare the handoff during this hold. It writes one line with
  `kind=restart_held` and `reason=turn_not_idle` to the local
  `reset-log.jsonl` for each request, session and turn, and it sends no key and
  no message. When the same turn reports `idle`, the restart can continue after
  the ordinary rechecks. A bare `done` or a stale input confirmation starts no
  automatic action.
- **Prompt.** The Supervisor types no reset command while the seat is `working`
  or `blocked`, or while its prompt is not verified. The input confirmation must
  state both pane facts as `none`: pending owner input and open interaction.
- **Mail.** `rh mail ack` proves receipt only. An acknowledged message that is
  not `processed` still holds the restart as queued mail. The bound orchestrator
  verifies the recipient and evidence, acknowledges receipt, finishes handling
  against authoritative state, and only then explicitly runs `rh mail processed
  <message-id>`. It never auto-marks a message to force a restart. ACK-only
  remains held, and the current execution-slot lease outlives both ACK and
  `processed`. Neither ACK nor processed releases the execution slot or
  exercises release authority. The Supervisor releases a slot only after a
  confirmed turn end for a delivered wake.

A relaunch registers a new mailbox assignment, which gets none of the old mail.
In the same step as the exit command, the Supervisor reserves the relaunch. From
then on, the service refuses new messages to the exiting assignment with
`mail_recipient_relaunching` and stores nothing. The reservation ends when the
new assignment registers, or when hc proves that it did not type the exit
command. An unknown outcome keeps the reservation, also after a Supervisor
restart. An in-process `/clear` or `/new` keeps the assignment and reserves
nothing. See [the retry rules](#seat-mailbox).

#### On-demand handoff

`rh seats handoff` records a reset request for the current orchestrator session and
prints the steps. `rh seats handoff --write` reads the Markdown from stdin, checks
the required sections, replaces `handoff.md` and prints
`HANDOFF-WRITTEN <path> <sha256>`. Send this line to no seat.

The request lowers no threshold: below 62.5 percent of the bound, no restart
follows. At the cap, it counts as the Stop request. The Supervisor uses a valid
handoff of the seat and writes one only when none is valid. Write the handoff again
when the board state changes. A new `rh seats handoff` request makes the earlier
handoff stale. When no restart follows, continue on the next prompt or wake.

## Reviewing work

Execution facts and acceptance are separate authorities: a passing
`verify-contract` run proves a command ran, not that the work is accepted.
Acceptance is its own typed receipt.

Agents read source artifacts before derived summaries:

| Agent reads first | Human reviews first |
| --- | --- |
| Current user prompt and referenced files | PR description |
| `AGENTS.md` / `CLAUDE.md` | Changed files and diff |
| The GitHub issue and PR | Verification Plan execution records and run trace |
| Latest claim status comment on the issue | Residual risks and rollback |

If it disagrees with the issue, PR, checks, or handoff, the source artifacts win.

Runtime-heavy validators (Unity, browser E2E, mobile simulators, hardware rigs,
staging smoke tests) can publish external verification manifests under the
ignored run-evidence surface — a manual convention today, not an automatic
`repo-harness check` gate. See
[external tooling](reference-configs/external-tooling.md#external-verification-evidence).

## Skills

The manifest in `assets/skill-commands/manifest.json` owns skill names, source
paths, audiences, profiles and invocation policy. Bot skills select scope,
workers and acceptance decisions. Worker skills execute assigned steps.
Both hosts keep the same skill names. Load only the selected technical reference.
List the load groups with `bun scripts/skill-surface-select.ts audience-sources bot`
or `bun scripts/skill-surface-select.ts audience-sources worker`. These groups
control context loading. They do not add a host permission boundary.

| Skill | Group | Purpose |
| --- | --- | --- |
| `repo-harness` | Bot | Route explicit harness actions |
| `repo-harness-check` | Bot | Plan scoped work, review plans, assess recorded checks |
| `repo-harness-product` | Bot | Requested PRD drafting or Goal preparation |
| `repo-harness-issue-flow` | Bot | Issue and PR driven multi-agent development: split by module, dispatch workers, follow PRs and CI |
| `repo-harness-ship` | Bot | Explicit-only publication and cleanup decisions |
| `repo-harness-sharpen` | Bot | Explicit-only prompt sharpening: deeper, not bigger |
| `repo-harness-reframe` | Bot | Explicit-only problem reframing: domain terms and analogies |
| `repo-harness-autopilot` | Bot | Explicit-only local auto-pilot start, stop, status and watcher check |
| `obsidian-memory` | Bot | Explicit-only memory recall or persistence |
| `repo-harness-cross-review` | Bot | Generic review; direct advisory runtime retired |
| `repo-harness-setup` | Worker | Assigned install, migration, repair or scaffold |
| `repo-harness-test` | Worker | Source tests and real fixtures |
| `repo-harness-architecture` | Worker | Explicit-only model, projection or diagram work |
| `repo-harness-archimap` | Worker | Draw or refresh the human-facing architecture map `docs/architecture/archimap.html` |
| `windows-python-first` | Worker | Native Windows file, text and shell work through Python |
| `colab-gpu-runner` | Worker | Optional `colab` plugin. Google Colab GPU jobs and compute-unit controls |
| `colab-video-gen` | Worker | Optional `colab` plugin. Video generation, rendering and upscaling |

Planning is merged into `repo-harness-check`. No separate planning alias remains.
`repo-harness-ship`, `repo-harness-sharpen`, `repo-harness-reframe` and
`repo-harness-autopilot` install
with `core`; `obsidian-memory` installs with `strategy-memory`, and
`repo-harness-architecture` installs with `architecture`. Both host switches
prohibit implicit invocation, so a model runs an explicit-only skill only when
the operator names it.
`mermaid` is an external skill for diagram review. rh stages it, records its
copies and projects its host links, and does not edit its content. The three
fleet roles (`explorer`, `deep-reasoner`, `harness-evaluator`) remain separate
from skills.
Ordinary tasks use a scoped brief and PR description. PRD/Sprint/Goal are optional
product workflows. `merge-gate` is a CLI judge and has no packaged SKILL.md.

`rh init` is for an existing repo; `repo-harness-setup`'s scaffold mode
creates a new project or module. `hooks-init` and `docs-init` are internal
steps, not public commands. Per-mode routing
boundaries: [`agentic-development-flow.md`](reference-configs/agentic-development-flow.md)
and `rh docs show harness-overview`.

## Maintainer reference

Editing the package itself needs a source checkout:

```bash
git clone https://github.com/aimpact-inc/repo-harness.git ~/Projects/repo-harness
cd ~/Projects/repo-harness && bun src/cli/index.ts update
```

That checkout is the only editable source of truth; local Claude/Codex skill
paths are symlink-backed runtime entrypoints rebuilt by
`scripts/sync-codex-installed-copies.sh`.

`bun run check:ci` is the single CI-equivalent gate. `bun run check:release` adds
the npm unpublished-version preflight, then runs the `release` lane: the
expensive-gated tests and the tarball install smoke. It is not a second full
suite and not the CI gate; a release depends on green CI for the release SHA.
Runtime routing regressions stay in affected tests. The old routing eval gate is retired. The skill-routing aggregate in `evals/skill-routing/routing-aggregate.json` is advisory evidence, not a merge gate: the provider harness passes the raw corpus prompt with no routing preamble, so the run measures direct model answers, not skill discovery. The aggregate sets `advisory: true` and records the reason; its `overall_pass` and floors stay reported metrics. A follow-up will add the routing preamble and reconsider gating.

```bash
bun run check:ci                    # the whole gate
rh docs list              # runtime reference docs, resolved from the package
rh docs show harness-overview
```

Hook handler changes go to `src/cli/hook/`. Operator helpers live in
`scripts/` and run through `rh run <helper>`. Reference docs are canonical under
`assets/reference-configs/` and projected into `docs/reference-configs/`;
`bun run check:reference-configs` verifies that projection.

## Optional strategic reflection

`rh strategy status|context|validate` exports project-local evidence
and validates inert proposals. It is off by default and never dispatches work.
The optional Skill needs an explicit `strategy install-skill` command. See
[Strategy and progressive memory](reference-configs/strategy.md).

## Acknowledgements and dependency shape

`repo-harness` is built around a small set of external skills, repos, and agent
runtimes that shaped the workflow contract. They are not ordinary bundled
dependencies.

| Tool or repo | Used for | Dependency shape |
| --- | --- | --- |
| `mermaid` | Authoring and readability review for Mermaid architecture and system-flow source | Runtime-referenced review skill, not vendored into generated repos and never an HTML artifact generator |
| [herdr](https://herdr.dev/) (`hc`, herdr-core) | Required peer-terminal runtime: notification dispatch, peer collaboration, and hosting the persistent acceptance reviewer | Externally installed `hc` binary, pinned in the package file `src/core/terminal/herdr-core-pin.json` (`min_version` floor and checksum-verified CI release asset); replaces the retired tmux runtime |
