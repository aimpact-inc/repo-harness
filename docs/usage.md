# repo-harness usage guide

The [README](../README.md) is the landing page. This guide holds the operational
detail: install in depth, update and cleanup, cross-session work, acceptance
review, hooks, the operator console, skills and maintainer notes.

## Contents

- [Install in depth](#install-in-depth)
- [Update and remove](#update-and-remove)
- [Long-running product loops](#long-running-product-loops)
- [Work across sessions](#work-across-sessions)
- [Persistent acceptance review](#persistent-acceptance-review)
- [Bot merge](#bot-merge)
- [Hooks](#hooks)
- [Local operator console](#local-operator-console)
- [Seat mailbox](#seat-mailbox)
- [Reviewing work](#reviewing-work)
- [Skills](#skills)
- [Maintainer reference](#maintainer-reference)

## Install in depth

### 1. Install Desktop or the CLI

Prerequisites: a Git working tree and `hc` (herdr-core) >= the `min_version` in the package file `src/core/terminal/herdr-core-pin.json` for host readiness; macOS/Linux also require `bash`,
while Windows requires Git for Windows (including its Bash and `usr/bin`
tools). `jq` is optional.

The terminal installer installs Desktop, which includes Bun and the CLI. It moves
a CLI from `bun add -g` aside and restores it if the installation fails. See
[Desktop installation](../desktop/README.md#install).

```bash
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/install.sh | sh

# Windows (PowerShell)
irm https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/install.ps1 | iex
```

For a host without Desktop, such as a cloud session or Linux on arm64, install
only the CLI. This needs Bun >= 1.4.0. Package-manager-owned Bun installs fail
closed with the matching upgrade command (`brew upgrade bun`) instead of
overwriting manager-owned files.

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

The Desktop installer runs this step. Run it yourself after an installation of
only the CLI, or to change the selected plugins.

```bash
rh install
```

Pi is an optional host under the default `--target both`. When `pi` is on
PATH, install and update register the installed repo-harness directory with
`pi install <package-directory>`. An existing user package entry is retained.
Missing Pi skips this step. Preview with `rh install --dry-run --json`.
The minimum Pi version is [MIN_PI_VERSION](../src/pi/compat.ts); there is no upper bound.
`rh setup check` reports the version,
package entry and skill projection.

Catalog skills use `${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/skills` and the
same profile selection and ownership rules as the other hosts. Uninstall removes
only owned package entries and unchanged owned skills. Package commands use Pi's
CLI; repo-harness does not write Pi settings, credentials or trust files.
The Pi extension provides session context, mailbox notices, turn lifecycle and
context pruning. Native file writes and shell permissions stay with Pi.

On Windows, keep Git for Windows on the install/update `PATH`. That explicit
ceremony validates and pins `git.exe`, its matching `bash.exe`/`usr/bin`, and
the install account's absolute `TEMP` directory plus native `System32` tools in the OS account's
`~/.repo-harness/config.json#protectedHelperRuntime`. Protected workflow
helpers do not rediscover tools from a caller's `PATH`; rerun
`rh update` after relocating or replacing Git for Windows.

The global bootstrap: installs the npm package as the global CLI (Desktop
supplies its own CLI and skips this part), refreshes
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

### Open your first project in Desktop

1. In **Repo Harness**, choose **Open repository** or **New project**.
   If the folder setup dialog appears, review it and choose **Set up and open**.
2. Choose the project PM Brain (the discovered runtime and model). Other
   projects may inherit this choice or select their own.
3. Optionally choose Worker routing priorities and reviewer brains, or select
   **Keep current preferences**. This step starts no seat.
4. Choose **Start project introduction**, review or edit the proposed message,
   then send it. The PM reads the project and asks for the decisions it needs;
   the introduction does not authorize dispatch or publication.

GitHub sign-in and other developer tools are optional for a local project.
Connect them in **Tools** when needed. To create another project, use **New project** in the title bar (or Code’s project list), choose a name and parent folder, and open its PM. The stack commands are optional reference; no command is required to create a local project. GitHub Issues, PRs and the shared
Whiteboard require the GitHub-backed project; missing access is reported as
unavailable, not as a completed setup. Use **Environment** to inspect or repair
the local setup, and the current PM to discuss project-specific changes.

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

In a new repository, init writes `.ai/harness/policy.json` and a managed
`.gitignore` block. The policy is the only current opt-in marker. Install the current version and
start a fresh session. A repository with only an obsolete generated marker is
not adopted; initialize it to write the current policy. Existing user files
remain untouched.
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
`--- External Tooling ---` readiness block. Durable product intent belongs in
the Whiteboard, Feature Tree and active ADRs; the architecture model describes
implementation. Shared work and evidence belong in the GitHub issue, claim
comments and PR. If the dry run looks wrong, stop and read
[`hook-operations.md`](reference-configs/hook-operations.md) first.


## Update and remove

For Desktop, rerun the same installer from [Install in depth](#install-in-depth).
The app does not update itself. `rh update` refreshes the selected host
integrations; it does not replace an installed Desktop app.

```bash
rh update          # reconcile CLI, mandatory deps, and profile tooling
rh setup check     # read-only repair guidance, no writes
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

Install and update reconcile the current host, not every registered project.
The PM reviews old project records and transfers important intent into their
canonical whiteboard, feature tree and ADR records before obsolete data is
retired. Preserve user edits and unknown ownership. Project refresh remains
an explicit operation in the selected checkout.

## Long-running product loops

The project PM keeps the goal and open hypotheses on the Whiteboard. When an
outcome is agreed, it maintains the Feature Tree and active ADRs with links to
evidence; do not keep a second durable copy in a finished planning draft.
Workers receive the current Issue Brief and Work Intent, including scope,
limits and observable acceptance. Feedback and real verification can change
the next decision. The PM coordinates independent work, and the Owner decides
material changes of direction and publication.
See [the engineering workflow](reference-configs/agentic-development-flow.md)
and [Feature Tree authoring](../assets/skills/repo-harness-feature-tree/references/pm-authoring.md).

## Work across sessions

Keep the shared issue, exact claim, branch or PR and verification evidence
current. Re-read the relevant Issue Brief and later scope changes before
resuming. The project PM is a durable Bot with its own main Thread, rather
than a terminal session. Workers have separate native executions and
project-scoped threads. A native session or local worktree is not a shared
GitHub work record; separate developers need not expose their private
sessions to one another.

### Board of a parent issue

```bash
rh board --parent <n> --json
```

The board reads the sub-issues, pull requests, plan block and hc seat terminals
of one parent issue. The read itself does not claim work or start a Worker.

### Worker questions

```bash
rh ask "Ship with the guard?" --boundary ordinary --choice yes=Yes --choice no=No --issue 4353
```

`rh ask` records an open question, mails the project PM inbox, and tells the
worker to end its turn. `--boundary` is
required: use `ordinary` for choices inside the issue boundary, or `i1`, `i2`,
`wider_scope`, `release` or `deployment` for owner-only questions. Open
questions live under `~/.repo-harness/board/` and survive mailbox cleanup and
restart.

For a current logical PM question, the project PM can answer an ordinary
question within its existing authority; a restricted boundary requires the
Owner's decision. In Desktop, the repository's question card shows an offered
choice or the explicit decision text entry when needed. Select or record the
decision for that exact question. The first answer stays; delivery to the
asking Worker is shown separately as pending, queued or acknowledged. A
stored answer does not prove the Worker has resumed or the work is accepted.

A credential, release, deployment or irreversible operation still needs
the native harness's actual authority. Ordinary PM conversation, a question
answer and a native tool permission are separate decisions. Do not send an
unknown result again without checking the stored question and delivery.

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
PRD or Goal work, `rh board` and the project PM
for issue backlog splitting and dispatch, and [repo-harness-check](../assets/skill-commands/repo-harness-check/SKILL.md)
for scope and recorded verification.

### Architecture review

`rh arch verify --base <ref>` runs the ArchContext checks for the change
in-process against the checkout YAML, with no background service. Standalone
`rh arch validate` validates the same checkout YAML directly.

`rh arch snapshot-diff --base <ref>` compares the committed architecture model and identifies baseline consumer impacts. `rh arch slice --capability <id> --ref <rev> --format json` reads the selected model scope and its declared contracts.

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

For ordinary project work, choose independent review when the risk and actual
evidence warrant it. See [Review by risk](reference-configs/agentic-development-flow.md#review-by-risk).

External Bot admissions are a separate boundary. Before using that integration,
configure the repository's `external_sources` policy (off by default) and
provider access. The trusted upstream Bot authenticates the human and supplies
the authorized scope to
`rh review admit --repo <execution-checkout> --request <authorized-request.json>`.
The request contains `{admission, approval, expectedRevision}` and its explicit
`execution_mode` (`contract` or `inline`). A planning draft or a comment cannot
supply authorization. A waiver needs a separate authorized decision.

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
gives the reason. Both record one COMMENT PR review and one self-contained
acceptance record through the same path. `rh review admit` and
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

The Owner decides publication from the exact current evidence. Use the native
`rh publication merge` command only with explicit current-task authority.
A cloud-only Bot runs the same command in a sandbox that has repo-harness, a working `gh auth` and a checkout. The policy on the PR base blocks the merge when `publication.acceptance_merge` is `off`. The executor checks branch protection and rulesets. On a [confirmed unprotected base](control-bot-boundary.md#ci-on-an-unprotected-base), any applicable branch rule blocks the merge. With no applicable rules, the board and executor require at least one pass and green CI on the exact PR head. A Bot record does not grant merge permission. See [the control Bot boundary](control-bot-boundary.md#bot-modes-and-merge).


## Hooks

`src/cli/hook/route-registry.ts` defines the public hook routes. The route tuple `event + routeId + matcher` is
the stable contract; each tuple binds exactly one typed in-process handler. The
route table, with a Host column, is in
[`docs/reference-configs/hook-operations.md`](reference-configs/hook-operations.md#hook-authority-map).

`repo-harness-hook` and its typed handler registry are the host-event runtime;
`~/.claude/settings.json` and `~/.codex/hooks.json` are the user-level adapters,
and Codex must mark its file as trusted in Settings before those hooks run.
Repo-local `.claude/settings.json` and `.codex/hooks.json` are legacy config to
retire. Debug in order: adapter config -> `repo-harness-hook` -> route registry
-> typed handler.

RH does not intercept shell commands or file edits. Read the host output and
`.ai/harness/runs/hook-events.jsonl` for the remaining hook events.
Full playbook:
[`docs/reference-configs/hook-operations.md`](reference-configs/hook-operations.md).

## Local operator console

Desktop starts its local Operator service for the adopted repositories. This
is the native app's loopback-only data and action service, not a browser UI.
Use the app to open the repository, PM conversation, Worker threads, Home,
Progress, Architecture, Docs, Environment and Tools.

For a local integration or development use, the command is:

```bash
rh operator serve
```

It prints a startup JSON object containing the local URL, write token and
protocol. Keep the write token private. Desktop manages its own transport;
update Desktop and its bundled Operator together. A parent can hold a dedicated
stdin pipe and use `--exit-on-stdin-close` to end the server on EOF.

`rh operator`, `rh worktrees` and `rh catch-up` need the `operator` plugin.
Without it the command reports the missing plugin; an explicit selection can
add it with `rh install --plugins <your plugins>,operator`.
`rh seats`, `rh quota` and `rh bots` are available without that plugin.

Use the terminal to inspect and clean worktrees:

```bash
rh worktrees list            # add --json for ids and selection digests
rh worktrees clean --ids <id,...> --expected-digest <digest>
rh worktrees path --repository <repo-id> --worktree <id>
```

A native write checks the registered target, the transport authority and
the operation's preconditions; the audit records what actually happened.
Host installation and cleanup retain their native commands. PM requests and
Worker execution use their current project and task identity, not an
unbound shell or browser request.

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

## Seat mailbox

The seat mailbox service is one local Supervisor process for each
`REPO_HARNESS_HOME`. A bound native seat launch requires it; a trusted local
launcher ensures the service is running. Dry runs and `rh seats argv` do not
start it. Seat context cannot start the service or read its key.

An operator can start the service in the foreground outside a seat:

```bash
rh board supervisor
```

The service prints the socket path when ready. Ctrl+C or SIGTERM stops it
without deleting stored messages. A second service for the same home refuses
to start. It coordinates the persistent PM input queue and current native
Worker bindings; it does not grant Owner authority.

The service wakes bound seats that have queued mail. Codex uses its native
queue, Pi its managed extension, and Claude/Antigravity the Herdr wake
fallback when a live pane is available. Without a usable wake, mail stays
queued. A wake submission is not a delivered answer or completed action.

Current Worker and review seats use these commands:

```bash
rh mail read --state queued --json
rh mail send --repository-id <id> --thread-id <thread> --role worker --purpose coordinate --body "Update" --message-id <id>
rh mail send-pm --repository-id <id> --purpose report --body '<report>' --message-id <id>
rh mail ack <message-id>
```

For an activated project PM inbox, report and review results use
`rh mail send-pm` (the MCP tool is `mail_send_pm`); a review seat uses
`--purpose review_result`. The Supervisor verifies the current sender and
project, accepts the message into the PM queue once, and records processing
only with the exact completed PM receipt. There is no recipient native PM
session. Replacement of the PM preserves unread mail. A native Worker can
send `coordinate` mail to a current Worker in the same verified project
with the exact recipient thread. Worker threads are `issue:<issue>` or
`issue:<issue>:<qualifier>` when bound with a qualifier.

Choose and retain the exact message ID before first send. It must match
`/^[A-Za-z0-9._:-]{1,128}$/`. Without it the command creates a fresh UUID.
The mailbox binding belongs to the current assignment generation. A stale
session cannot reuse its revoked key. A replaced Worker assignment supersedes
old queued native messages; it is not a new PM task or an accepted result.

- A proved pre-admission refusal such as an unavailable mailbox daemon may
  be retried with the same message ID and content after repair.
- On timeout or other unknown send result, preserve the ID and evidence and
  reconcile the original action. Do not send it with a new ID or replay the
  work. A sender cannot query its sent message by ID through native recipient
  `rh mail read`.
- The same stored ID and content returns the existing record. Different
  content under the same ID is a conflict.

Store, delivery, ACK and confirmed PM handling are distinct facts; none is
acceptance. The Supervisor releases a native execution slot only on the
matching confirmed turn end. Closeout must retain a held or unknown slot.

### Board context and tag match

The project PM reads the verified project BBS through its `read_bbs` tool. The following native seat reads use the current bound seat key:

```bash
rh board context [--since <opaque-cursor>] [--json]
rh mail match --tag <slug> [--tag <slug> ...] [--json]
```

`rh board context` returns one page of at most 19 rows plus a footer with
`cursor`, `more` and `freshness`. A cold start reads without `--since`. Resume
after the last delivered row of the consumed page. While `more=true`, run the
next `--since <cursor>` page immediately. Retain a cursor only after you consume its page. A cursor that expired, names another repository or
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
owner approval or a mailbox destination from a match or tag. Native reads require the current verified seat binding in that repository.
A foreign repository, stale or missing binding fails closed with
`mail_caller_unbound` or `mail_scope_denied`. The project PM uses its own
verified project tool.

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
verify.

### Desktop day of the factory

The Desktop Home reads the day of all registered projects through
`GET /api/v1/factory/day?date=YYYY-MM-DD`. The answer comes from records on this
computer only: the changes between the saved Dev Activity snapshots, the recorded
worker starts and the registry. The route never reads GitHub, and one request
covers all projects.

The snapshots come from the background reads of Dev Activity, which share the
one GitHub pace of the app. Home adds no read to them, so a project without
current work can be up to one hour behind.

The Operator keeps the changes in
`~/.repo-harness/operator/factory-record.json` for 8 days. A merge, an opened pull
request and a check have the time that GitHub gives for them. The times of the
checks come with the answer that the app reads for their state, so they cost no
more requests. A new commit and a review have no time in that answer: they
change the state of the work from the time of the answer, and the day shows no
moment for them. A project that cannot be read keeps its record. Checks and
reviews are recorded from the first run of this version on. Merges of the last
7 days come with the first snapshot. `previous` names the last earlier day with a
record. `merges_complete` is true when an answer of GitHub proves that the day holds each
merge of the owner's own pull requests: for a finished day an answer from after
its end, for today one from the last 90 minutes. Today is counted up to each
project’s own answer, and `merges_read_at` names its time. Home gives the observed
sum and labels the oldest update, not a common cutoff. A local-only project does
not certify a finished day. It proves nothing about checks,
reviews, worker starts or other authors. A worker start that names only an issue
has no end, because no record proves one.

### Desktop conversation

Open a registered repository in **Bot** mode to talk to its persistent project
PM. A press on the project in the sidebar opens it. The PM's main Thread is
the page; the panel at the right lists that project's current Worker and
review seat observations, and you can drag its width. Select a Worker to
read its current transcript or quote its evidence back to the PM. A Worker
whose source cannot be verified is shown as unavailable. Switch to **Code**
to work with the actual native terminals; return to **Bot** for the project
PM. Navigating or closing a transcript view does not stop a Worker.

The PM can work on a local project without GitHub sign-in. Its shared Issue,
PR and board actions require the corresponding verified GitHub access.
Developer tools and connectors are optional and do not create authorization.

#### Access

The stable project PM configuration and main Thread are not a native Worker
session. A Worker transcript view opens a project-scoped read lease only
after the user selects the thread. Ending the view releases that lease;
assignment changes, unavailable source or revocation stop the stale view.
A native session's execution and the project PM conversation are separate.
The Home summary has a separate read-only grant.

The current local PM also has a terminal entry point, independent of the
Desktop transcript viewer:

```bash
rh operator pm config read --project <root>
rh operator pm send <message-file> --project <root>
rh operator pm status <request-id> --project <root>
rh operator pm history --project <root>
```

Send returns the durable request ID, not a completed result. Use the same
request ID only for the same input, and inspect its exact status before an
uncertain retry. History reads a bounded page of the project main Thread.

#### Feedback and authority

Type feedback and requests in the current PM's main Thread. Read its options
and evidence before authorizing a material change. Its response can recommend
a next action but is not a native merge or release receipt. Native approval
requests retain their own authority; the Owner records restricted logical
Worker questions on the current project question card. Use the native
publication entry point only for explicitly authorized delivery.

Pending or uncertain submissions are not completed work. Keep the exact
request and read its disposition rather than dispatching or sending the same
work again. A quote, report, comment or ordinary message supplies evidence,
not permission to act outside the current task.

#### Sources and limits

The following limits describe the native Worker transcript viewer, not the
persistent PM main Thread. The service reads bounded native session logs and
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

### Retired coordinator installations

Do not launch or recreate a retired native Orchestrator. For old installations,
use the [clean reinstall and PM transition instructions](reference-configs/install-profiles.md#starting-a-project-pm-after-retiring-the-old-coordinator).
Reconcile actual unresolved external effects first and retain the durable
decisions in the current project records. A historical receipt is not a new
permission or a new task.

## Reviewing work

Execution facts and acceptance are separate authorities. A passing project
check or `rh verify` result is evidence of that run, not proof of user acceptance.
When independent acceptance is required by the actual risk, preserve its receipt
for the exact tested head.

Agents read source artifacts before derived summaries:

| Agent reads first | Human reviews first |
| --- | --- |
| Current user prompt and referenced files | PR description |
| `AGENTS.md` / `CLAUDE.md` | Changed files and diff |
| The GitHub issue and PR | Verification Plan execution records and run trace |
| Latest claim status comment on the issue | Residual risks and rollback |

If a derived summary disagrees with the issue, PR or actual checks, the source artifacts win.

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
| `repo-harness-feature-tree` | PM / Worker | PM maintains the outcome contract; Workers read it, verify their task and propose corrections |
| `repo-harness-setup` | Worker | Assigned install, migration, repair or scaffold |
| `repo-harness-test` | Worker | Explicit-only source tests and real fixtures |
| `repo-harness-architecture` | Worker | Explicit-only model, projection or diagram work |
| `windows-python-first` | Worker | Native Windows file, text and shell work through Python |

Planning is merged into `repo-harness-check`. No separate planning alias remains.
`repo-harness-test` installs
with `core`; `repo-harness-architecture` installs with `architecture`. Both host switches
prohibit implicit invocation, so a model runs an explicit-only skill only when
the operator names it.
`mermaid` is an external skill for diagram review. rh stages it, records its
copies and projects its host links, and does not edit its content.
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
Runtime routing regressions stay in affected tests. Retired eval results remain in Git history, not in the current workflow.

```bash
bun run check:ci                    # the whole gate
rh docs list              # runtime reference docs, resolved from the package
rh docs show harness-overview
```

Hook handler changes go to `src/cli/hook/`. Operator helpers live in
`scripts/` and run through `rh run <helper>`. Reference docs are canonical under
`docs/reference-configs/`; `package.json` lists the shipped subset.
`bun run check:reference-configs` verifies the generated regions.

## Acknowledgements and dependency shape

`repo-harness` is built around a small set of external skills, repos, and agent
runtimes that shaped the workflow contract. They are not ordinary bundled
dependencies.

| Tool or repo | Used for | Dependency shape |
| --- | --- | --- |
| `mermaid` | Authoring and readability review for Mermaid architecture and system-flow source | Runtime-referenced review skill, not vendored into generated repos and never an HTML artifact generator |
| [herdr](https://herdr.dev/) (`hc`, herdr-core) | Required peer-terminal runtime: notification dispatch, peer collaboration, and native Worker and review seats | Externally installed `hc` binary, pinned in the package file `src/core/terminal/herdr-core-pin.json` (`min_version` floor and checksum-verified CI release asset); replaces the retired tmux runtime |
