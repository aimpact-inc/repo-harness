# Hook Operations Reference

## Hook Authority Map

There is one host-event runtime. The observable path is:

1. `~/.claude/settings.json` and `~/.codex/hooks.json` send host events to
   `repo-harness-hook`.
2. The runtime checks the opt-in file `.ai/harness/policy.json` and resolves the
   repository root.
3. The route registry matches `(event, routeId, matcher)` and invokes exactly
   one typed in-process handler.
4. The handler returns a structured result; the runtime applies host-safe output
   shaping and records the route trace. A route never dispatches to a second
   handler or to a shell runtime.

The stable route tuple is the adapter contract. Handler identities are internal
authority names and are not selected by installation location or host provider.
The runtime checks that a route is installed for the host before a handler
runs. Handlers do not check the host.
Codex runs a hook of `~/.codex/hooks.json` only after the user trusts it: start
`codex`, enter `/hooks`, and review the hooks. All managed entries use a 30-second deadline.
Stop has no deferred work: it publishes the evidence
checkpoint, requests a seat handoff reset when a reset seat reaches the
transcript size bound, and reports protected path changes. Stop does not run
the architecture notice or projection and does not record architecture drift.

Measure `Stop.default` using
`.ai/harness/runs/hook-events.jsonl` `elapsed_ms`. The terminal's Working
time is the whole turn, not the duration of its currently displayed hook.

<!-- hook-routes:table:begin -->
This table is the one route inventory. It lists the 10 entries of `ROUTES` in `src/cli/hook/route-registry.ts`, in registry order. The Host column follows the `hosts` field of each route: Claude installs 8 routes, Pi uses 6, Codex installs 5 and Antigravity installs 7. Other documents link here. They do not copy this table.

| Route | Matcher | Host | Typed handler | Responsibility |
| --- | --- | --- | --- | --- |
| `SessionStart.default` | all sessions | Claude, Codex, Pi, Antigravity | `session-context` | Emit the Effective State section first, then edit-guard-scope, optional Antigravity seat brief, and architecture-debt under one budget; record reset-seat session state. |
| `PreToolUse.edit` | `Edit\|Write` (Antigravity: `write_file\|edit_file`) | Claude, Codex, Pi, Antigravity | `mutation-guard` | Safety hook: enforce seat edit scope and block an `Edit`, `Write`, Codex `apply_patch`, or Antigravity `write_file`/`edit_file` removal or overwrite of an existing user file outside the worktree and temp roots (I2), or input without a parseable target path. See [Safety hook coverage](#safety-hook-coverage). |
| `PreToolUse.subagent` | `Agent` | Claude | `return-channel` | Append the return-channel contract and standing orders to a Claude `Agent` prompt. |
| `PreToolUse.bash` | `Bash` (Antigravity: `run_command`) | Claude, Pi, Antigravity | `bash-mutation-guard` | Safety hook: deny a credential read (I1), a removal or overwrite of an existing user file outside the worktree and temp roots (I2), and whole-repository recursion (`git clean -x`, `find -delete`, `rm -r` of the root). |
| `PreToolUse.question` | `AskUserQuestion` (Pi: `ask_user_question`, Antigravity: `ask_question`) | Claude, Pi, Antigravity | `question-guard` | Deny blocking question modals (`AskUserQuestion`, `ask_user_question`, `ask_question`) only when `REPO_HARNESS_SEAT=orchestrator`, so the orchestrator asks the owner in plain text instead of blocking asynchronous notices. |
| `PreToolUse.seat-tools` | `^(?:invoke_subagent\|define_subagent\|manage_subagents\|send_message\|run_workflow\|swarm\|schedule)$` | Antigravity | `antigravity-seat-tools` | Enforce Antigravity native seat tool scope when `REPO_HARNESS_SEAT` is set: permit only research `invoke_subagent` with unset or `inherit` workspace on orchestrator and non-light worker seats, and deny all other matched delegation and `schedule` tools. |
| `UserPromptSubmit.inbox` | all prompts (Antigravity: `PreInvocation`) | Claude, Codex, Pi, Antigravity | `inbox` | Record the orchestrator session id and monotone input sequence without the prompt text, prepend the new mailbox message delta for this seat with a cursor, settle an id-addressed owner answer in the worker or orchestrator pane, recover the asking seat unfinished questions and deliver ordinary card answers to workers, and keep the Antigravity soft-watermark Stop advisory in the same context output. The tuple stays installed: removing it changes the Codex adapter order, which asks for trust again. |
| `SubagentStart.context` | subagent start | Codex | `subagent-context` | Record the native role and model observation. Add the bounded child context and standing orders. |
| `Stop.default` | session stop | Claude, Codex, Pi, Antigravity | `stop` | Publish the evidence checkpoint, request a seat handoff reset when a reset seat reaches the transcript size bound, and report protected path changes. |
| `PostToolBatch.mail-hint` | after tool batch | Claude | `mail-hint` | Prepend the new mailbox message metadata delta after a tool batch with a separate hint cursor, skipping unbound sessions and subagents; never exits 2 or blocks the loop. |
<!-- hook-routes:table:end -->

After upgrading the package, reinstall the host adapters. Codex skips a hook whose
content changed until the user trusts it again. `rh update` prints this step when it
changes the hooks, and `rh doctor` (`codex-trust-state`) asks Codex for the trust
status of each repo-harness hook. rh never writes a trust entry.
Old adapters invoke removed routes and get exit 2.
`repo-harness hook` is removed. Use `repo-harness-hook` for direct hook calls.
Doctor reports projection mismatch and a missing hook bin. The new runtime
returns exit 2 for a removed tuple or an unsupported host route.

Publication-command architecture and `[PostBash]` advisories no longer reach
the Agent. Every host gets the architecture notice once, at SessionStart. No
route observes `PostToolUse`.

## Standing orders

The standing-orders register is adapted from pstack (cursor/plugins, MIT, Lauren Tan).
The user or parent edits `.ai/harness/standing-orders.md` in each checkout.
Git ignores this file. Use consecutive `N. text` lines from 1, with no headings.
Missing, empty, invalid or unreadable files add no block and cause no error.
Both routes above use one renderer and preserve the register text verbatim.
The block starts with `[repo-harness:standing-orders]` and is at most 1500 UTF-8
bytes, including the marker and any truncation line.
A truncated block ends with `... (truncated; read .ai/harness/standing-orders.md)`.
Claude appends it after the return-channel text.
Codex includes it in `additionalContext`.
Claude skips the block when its prompt already has the marker.
Codex adds one block to the fresh context it builds for each `SubagentStart` event.

## Host Output

The runtime alone writes to the host. Handlers return text; they never write to
a host file descriptor.

- Exit 0: handler stdout is advice for the Agent. The runtime writes it as one
  `{"hookSpecificOutput":{"hookEventName":"<event>","additionalContext":"..."}}`
  envelope on Claude and Codex. Output that is already a decision or an
  envelope goes out unchanged. Neither host gives plain stdout of `PreToolUse`,
  `PostToolUse` or `Stop` to the model, and Codex reads no plain stdout.
- Codex `Stop` writes no bytes. Codex Desktop renders Stop JSON as
  "Unsupported content type".
- stderr is for operators. No host gives stderr of a successful hook to the
  model. A failed debt observation writes one diagnostic line and keeps exit 0.
- A non-zero exit keeps its refusal channel. Claude reads stdout and stderr.
  Codex gets both on stderr.

No shell operator library exists. Product changes to handler behavior belong
in `src/cli/hook/` and its tests. Run packaged helpers with
`rh run <helper>`. `summarize-failures` reads the same
`FAILURE_LOG_FILE` that the edit guard writes.

Init and upgrade preserve an old `.ai/hooks/lib/workflow-state.sh`, including
edits. No command reads, reports or removes it. Change its callers to
`rh run <helper>`. Test the callers. Back up the old file before
manual removal. Review local changes first.

No hook answers `/delegate` or `/parallel`. `.ai/harness/delegation/` holds
only the native-role evidence.

`SessionStart` resolves Effective State once, read-only. It writes no state,
and its `state_version` is the last version that `rh state resolve`
published. The `[HarnessState]` section, or
`[HarnessStateUnavailable]` when the resolution fails, comes first and always.
The `architecture-debt` section follows at priority 2 and is mandatory when
present. Its 800-byte limit keeps it bounded. `pending-plan-capture` remains
optional. Each section names its source. SessionStart does not
inject the resume body. `references.resume` points to its file. Effective
State carries no sprint pointer or task contract evidence. A provider that
throws becomes one `[SessionContextProviderFailed] <id>` line.
One budget of 1,500 estimated tokens applies to the whole payload. Mandatory
sections stay. An optional section that does not fit becomes
`[ContextRef:<id>] <source>`.

`SessionStart` runs no security scan, no tooling update check and no worktree
sweep. It writes no run identity and never spawns a process. Run `rh security scan --json` or
`rh setup check --check-updates --json` when a task needs them.
`rh worktrees start` runs the managed worktree sweep.

The hook identity is the payload `session_id`, `run_id` and `turn_id`. A missing
value stays null. No hook mints an id. The seat session record copies the session
id that the host supplies.

`UserPromptSubmit.inbox` runs `inbox` and prepends the new mailbox message delta for the seat with a cursor; it also settles an id-addressed owner answer in the worker or orchestrator pane and recovers the asking seat's unfinished questions (see [Worker question answers](#worker-question-answers)), and keeps the Antigravity soft-watermark Stop advisory in the same output. `PostToolBatch.mail-hint` runs `mail-hint` on Claude Code after each tool batch to emit a mid-turn mail hint with a separate hint cursor (see [Mid-turn mail hints](#mid-turn-mail-hints)). `PreToolUse.edit`
blocks invalid edit targets and enforces seat edit scope. `PreToolUse.bash`
blocks credential reads and known protected write targets. `PreToolUse.question`
denies blocking question modals (`AskUserQuestion`, `ask_user_question`,
`ask_question`) only when `REPO_HARNESS_SEAT=orchestrator`.
`PreToolUse.seat-tools` denies disallowed Antigravity delegation and `schedule`
tools in seat sessions. No policy mode changes them. Stop never spawns an LLM
or a long-running worker.

### Orchestrator judgment card

`SessionStart.default` adds one `[OrchestratorCard]` section for an orchestrator
seat. Every host gets the same text. The proof of the seat depends on the host.

- Claude, Pi and Antigravity use the seat label. The label is
  `REPO_HARNESS_SEAT=orchestrator` together with a positive integer in
  `REPO_HARNESS_SEAT_REPOSITORY`. An Antigravity child conversation inherits the
  label and gets no card.
- Codex clears the launch labels, so it uses the result of the `bind_session`
  request that SessionStart already sends to the mailbox service. The returned
  assignment must name the orchestrator role, the orchestrator thread, a valid
  repository id and the current session id. An absent, failed or stale binding
  gives no card. This includes a nested startup that gets the session id of its
  parent. Codex never falls back to the labels. A label that is present and does
  not match the assignment also stops the card.

Every other session gets no card. This covers a session without its proof and
the worker, council, gatekeeper and reviewer seats.

The state section, or its unavailable notice, comes first. The edit guard scope
comes second and the card comes third. On Antigravity the seat brief follows and
omits the text that the card states. The architecture notice comes last.

The card is short and counts toward the one SessionStart budget. The mandatory
sections count first, so the card never removes a guard or a notice.

- On Claude, Codex and Pi the card is optional. If it does not fit, the session
  gets `[ContextRef:orchestrator-card] repo-harness-issue-flow references/orchestrator.md`.
  The launch arguments of these hosts already hold the full seat brief.
- On Antigravity the card is mandatory and stays verbatim, because the launch
  arguments hold no seat brief.

The card names rules and commands. It computes no verdict and grants no
authority. `rh board can-merge` answers for one PR and `rh board next` names the
next unit of the approved plan. Section 8.2 of `references/orchestrator.md` in
the `repo-harness-issue-flow` skill describes both reads.

`ORCHESTRATOR_CARD` in `src/core/board/orchestrator-card.ts` is the only source of
the card text. `ORCHESTRATOR_MERGE_RULE` in the same file is the merge rule that
the card and every orchestrator launch brief show. Change the text there and do
not copy it into a document.

The card asks for `rh seats input-checked <sequence>` only when rh issued an input
sequence in that turn. `UserPromptSubmit.inbox` records every sequence silently
below the 62.5 percent soft-restart watermark and prompts only at or above that
watermark, with an open reset or handoff request, or when session or transcript
size facts are unavailable. Codex has no automatic restart.

The hook tests check the hook output. They do not prove that a live host shows the
card to its model.

### Codex orchestrator session record

On Codex, `SessionStart.default` also saves one local record for a bound
orchestrator. It reuses the `bind_session` answer that proves the judgment card.
It sends no second request and reads no further key. A session without that proof
gets no record.

The record is `/tmp/repo-harness-seats/<repository-id>/orchestrator/session.json`.
It holds the session ID, the transcript path, the startup source, the startup time
and the host. It holds no prompt or transcript text, and the model and effort stay
null. The hook creates missing directories with mode 0700. It refuses a linked
path, a relative transcript path and a path with control characters. A failure
prints one fixed line without a path.

`rh board cosign` uses the record to find the current orchestrator session. The
record alone proves nothing. The command also checks the mailbox assignment, the
live terminal, the session ID of the calling shell and the Codex session log. It
refuses when they disagree.

The record opens no reset request. Codex still has no automatic restart. A session
that started before this hook was installed has no record, so the cosign is
refused. rh does not restart that session.

Claude and Pi use their existing session record. An Antigravity orchestrator
cannot start a cosign because its log does not confirm the session ID.

### Worker question answers

`UserPromptSubmit.inbox` answers an open question in the worker or orchestrator
pane before it runs question recovery. Every answer starts with the short
question id that `rh ask` prints, on every host, for example `q-ab12c ship it`.
Any other prompt settles nothing; with an open question the hook adds one
context line that lists the open ids. An `<hc ...>` envelope, an `<fb-inbox ...>`
block, `[rh-wake]` text, notices and slash commands do not start with an id and
never answer a question. A question belongs to the asking seat's repository and
mailbox thread; a restarted seat on that thread still owns it, and another
worker pane does not touch it. A worker pane settles only an `ordinary`
question; `i1`, `i2`, `wider_scope`, `release` and `deployment` questions stay
open there and point to the orchestrator pane. In the orchestrator pane the
same id form settles any open question of that repository, and the context line
gives the answer and the worker thread to mail it to. A card answers only an
`ordinary` question. After the answer step, the route recovers the asking
seat's unfinished questions only, so a prompt without unfinished questions makes
no extra mailbox request or store write. A failure adds one line with its error
code to the context and never blocks the prompt. An Antigravity pane cannot
answer because its `PreInvocation` payload has no prompt text; the owner answers
in the orchestrator pane on Claude, Codex or Pi, or on an ordinary card.

### Mid-turn mail hints

A busy seat learns of new mail at the next eligible point without waiting for
turn end. Every host that supports mid-turn hints follows one contract:

- **Arrival:** `created_at` of the mailbox message.
- **Next eligible point:** the end of the tool batch running at arrival, before
  the next model request. A hint cannot stop a tool call or alter a batch that
  already runs.
- **Long call:** the hint waits for the end of the call. Report that wait
  separately from delivery delay.
- **Three separate facts:** hint shown, `rh mail ack`, and `rh mail processed`
  are distinct states. A hint proves neither acknowledgement nor processing.
- **Hint state:** a hint claims no wake, takes no execution slot, and sends no
  acknowledgement. An ignored or failed hint leaves the message queued for the
  normal wake. An acknowledged message causes no redundant wake.
- **Content:** the metadata lines of `formatMailboxInboxDelta` (never message
  bodies). The recipient reads message bodies on demand with `rh mail read`.
- **M2 stays open:** M2 asks for notice before the next tool call. This contract
  meets it only for calls in a later batch, not inside the running batch.

Per-host behavior:

| Host | Entrypoint | Hint cursor | Behavior and limits |
| --- | --- | --- | --- |
| Claude Code | `PostToolBatch.mail-hint` (`mail-hint`) | Separate file (`repo-harness-mailbox-hint`) | Installed for `claude` only, with no matcher. The installed shell command checks `REPO_HARNESS_SEAT_MAILBOX_KEY` first so an unbound session exits 0 in the shell without starting the hook runtime. Emits `hookSpecificOutput.additionalContext` (`hookEventName: "PostToolBatch"`). Leaves the `UserPromptSubmit.inbox` cursor untouched so the next `UserPromptSubmit` still lists an unacknowledged message once. Returns empty output and exit code 0 for a subagent (`agent_id` in input), an unbound session, an unreachable mailbox service, a timeout, or any error or refusal; never exits 2 or blocks the loop. |
| Pi | Pi extension (`src/pi/extension.ts`) | Separate in-extension cursor | Checks `list_inbox` at the tool-batch boundary and delivers queued metadata with `deliverAs: 'steer'` before the next model request, without moving the `UserPromptSubmit.inbox` cursor, claiming a wake, taking an execution slot, or acknowledging the message. |
| Antigravity | `PreInvocation` → `UserPromptSubmit.inbox` (`inbox`) | Shared `UserPromptSubmit.inbox` cursor | Fires before each model invocation, including between a finished tool call and the next model call in a real turn, injecting queued metadata via `injectSteps` while leaving the message `queued`. Because `PreInvocation` runs the existing `inbox` route without a separate hint cursor, a mid-turn delivery advances the seat's inbox cursor; an ignored message still stays `queued` for the normal wake, and later `PreInvocation` calls do not repeat it. |
| Codex | None | None | Out of scope. Codex documentation does not define when the model reads mid-turn hook output. The Codex route tuple and entry order stay unchanged. |

### Claude status line and quota capture

`repo-harness-hook statusline` is the Claude Code
[status line](https://code.claude.com/docs/en/statusline) command. It is not a
hook event and has no route, so it runs in any directory. It copies the
documented stdin `rate_limits` object, unchanged, to
`~/.repo-harness/quota/claude.json` (mode 0600) with a new `observed_at`, and
prints one line such as `5h 12% · 7d 30%`. Stdin without `rate_limits` writes
nothing and prints an empty line. `rh quota` reads this file and
marks a capture older than 30 minutes `unknown`.

`rh install --target claude` sets this entry only when
`~/.claude/settings.json` has no `statusLine`:

```json
"statusLine": { "type": "command", "command": ": repo-harness-managed-hook-v1; exec '/absolute/path/to/bun' '/absolute/bun/install/global/node_modules/repo-harness/dist/hook-entry.js' statusline" }
```

Install resolves the Bun runtime from `process.execPath` and the bundle from
`<bunGlobalPackageRoot(env)>/dist/hook-entry.js`. It quotes both absolute paths.
The bundle comes from the global install, including when install runs through
`bunx` or a task worktree. A missing global bundle stops installation before
host configuration writes. Repair it with `bun add -g repo-harness`, then rerun
`rh install --location global`.

The managed tag is the ownership proof, as for the managed hook commands.
Install refreshes the entry only while its command has the tag, and uninstall
removes it only then. A user edit removes the tag, so the entry is then the
user's. Install does not change an existing status line. To keep it and also
capture quota, set its command to:

```sh
input=$(cat); printf '%s' "$input" | repo-harness-hook statusline >/dev/null; printf '%s' "$input" | <your status line command>
```

## Reviewed security findings

Run `rh security scan --json` to get the fields for a reviewed exception. Then record the
findings that you reviewed with `rh security review --file <json>`. The file is a JSON array.
Each entry has `filePath`, `ruleId`, `commandSha256` and `reason`, and also `group` when the
finding has one. The command writes to `~/.repo-harness/config.json` and sets `reviewedAt`. It
accepts only an active `warn` finding that has a `commandSha256`. `--dry-run` checks the
entries and writes nothing. The Environment page chat uses the same command: it records only
the list that it previewed, after you confirm it in a later message.

You can also edit the settings by hand. Add an entry to the `security.reviewed_findings`
array in `~/.repo-harness/config.json` or the repository's `.ai/harness/policy.json`. Each
entry needs `filePath`, `ruleId`, and `reason`. Paths can be absolute, relative to the
repository root, or start with `~/`. The fields `reviewedAt` and `reviewedBy` are optional.

For a hook command, copy the `commandSha256` value or supply the exact `command` text. If
you supply both, the scan uses `commandSha256`. Antigravity reports omit command text, so use
`commandSha256` for these hooks. If you set `group`, it must match the reported group.
A command edit invalidates its exception.
Only `warn` findings can move to `reviewedFindings`. A shell wrapper such as `/bin/sh -c`
warns in a user-level hook when no higher-risk pattern matches. Inline interpreter
execution, higher-risk patterns, and suspicious commands in project-level hooks or
VS Code tasks still fail the scan.

## Hook Failure Playbook

When a hook blocks work:

1. Read the terminal output. A denial writes one `[<Guard>] <reason>` line and
   one `Fix:` line to stderr.
2. Read `.ai/harness/failures/latest.jsonl` for the durable failure record. It
   carries the payload run id, or null.
3. Read `.ai/harness/runs/hook-events.jsonl` for the route, exit code, reason
   and elapsed time of each hook event.
4. Use the external runbook for extended examples and historical failure modes.

Safety hook guards:

- `CredentialGuard` (I1): a call prints or sends a credential store: an SSH
  private key or the `.ssh` directory, `auth.json`, `*credentials*.json`, a
  `.env*` file other than `.env.example`, `.env.sample` or `.env.template`, a
  keychain dump (`security dump-keychain`, `security find-*-password -w` or
  `-g`), or the whole environment (`env` with no command, `printenv` with no
  name). The hook judges the file operands that each program reads, after
  quote removal and brace expansion. A glob counts when it can match a
  credential name in its directory. A curl `@file`, `field=@file` or
  `field=<file` value is a send. Programs that read no file content (`ls`,
  `stat`, `test`, `chmod`, `rm`, `mv`, `cd`, `echo`, `source`, `ssh-add` and
  similar), a grep pattern (also `-e` and `--regexp`), a `cp` destination, a git
  path filter (`git status`, `ls-files`, `log` without `-p`), an `--env-file`
  value and an `ssh -i` identity pass. Secret redaction stays as the second
  layer.
- `UserFileGuard` (I2): a call removes or overwrites an existing file outside
  the worktree, the managed worktree root (`/tmp` on POSIX unless
  `REPO_HARNESS_WORKTREE_ROOT` moves it), the system temp directory and the
  host agent's own memory and plan directories (Claude
  `~/.claude/projects/*/memory` and `~/.claude/plans`, Codex
  `~/.codex/memories`; the rest of `~/.claude`, `~/.codex` and `~/.pi` stays
  protected), and the host-config ledger (`~/.repo-harness/config/ledger.json`) has no `created`
  path record of the file, or of a directory tree above it. A create or an append
  passes everywhere. A removal (`rm`, `unlink`, `shred`, `truncate`, each `mv`
  operand, `sed -i`, `find -delete`) whose target is not known before the
  command runs is refused; an overwrite with an unknown target passes. A
  target with a glob or a parameter is judged by its literal directory before
  the first such character (a leading `$HOME` or `~` is literal): inside an
  allowed root it passes, and an existing directory outside them takes the
  outside rule. The hook checks every simple command, also after `then`, `do`, `else`, `&&`,
  `||`, `;`, `|`, a newline and inside a subshell. A `cd` narrows the working
  directory only when `&&` follows it, `||` does not come before it and its
  directory exists; after any other `cd` the working directory is not known. A target resolves as the kernel
  resolves it: each symlink before the `..` after it, and the existing child
  that a `cp` or redirect into a directory writes. In a
  Claude session whose `permission_mode` is not `bypassPermissions` or
  `dontAsk`, the hook returns the host's ask decision and the user answers
  locally. A bypass or `dontAsk` session (the owner's own bypass sessions
  included), a payload without a mode, Codex and the Pi bridge get the deny;
  the bridge renders an ask as a block. The deny names every allowed root and
  the step the user can take: the exact `! <command>` line for a one-line Bash
  command, or the target path that the user can edit themselves. When the
  target is in a linked Git worktree (a `.git` file) outside the roots, the
  fix tells the agent to create the task worktree at
  `<managed root>/<repo>-wt-<slug>`. The prompt,
  stderr and the failure record get the reason and fix after secret
  redaction; a command that holds a secret shows its redacted form, or no
  command when the redaction leaves a secret.
- `RecursiveDeleteGuard`: `rm -r`, `find -delete` or `find -exec` with a program
  that is not a reader, or `git clean -x`/`-X` starts at the repository root, an
  ancestor of it, or a start that is not known.
- `ApplyPatchScopeGuard`: Codex `apply_patch` input has no parseable target
  path.
- `EditScopeGuard`: an `Edit` or `Write` call has no `tool_input.file_path`.

### Safety hook coverage

`PreToolUse.edit` matches `Edit|Write` (and Antigravity `write_file|edit_file`).
On Codex it also reads `apply_patch` input: `Add File` and `Move to` create or
replace a file, `Update File` and `Delete File` need an existing file. Claude,
Pi, and Antigravity also run the safety hook on `PreToolUse.bash`. Codex shell
tools have no Bash route. Bash writes get no `[CapabilityOwner]` line. #764
and #766 removed `PostToolUse.bash` after each call paid about 5 seconds. That
route stays absent.

The Bash handler reads the command line without Effective State, Git or owner
resolution. It is a shell word reader, not a shell interpreter. It reads quotes,
substitution bodies, heredocs, redirects and `cd` before each simple command.
It recognizes `>`, `>|` and `&>` redirects, `rm`, `unlink`, `shred`, `truncate`,
`mv`, `cp`, `ln -f`, `tee` without `-a`, `sed -i`, `dd of=`, `find -delete`, and
literal Python `open`/`Path`/`os.remove` and Node file-write or unlink calls in
`-c`/`-e` source or a heredoc. `$HOME` and `~` resolve to the home directory;
other parameters, `~user` and `~-` are not known. A glob removes entries below
its literal directory, so that directory decides. Paths under `/dev/` pass.

The threat model is accidents. A target built at run time for an overwrite, a
script or binary that writes, `xargs`, `eval` and `sh -c` can skip the hook. A
handler failure on the Bash route exits 1 and does not block.

The `edit-guard-scope` SessionStart section tells the Agent this scope on every
host, also when Effective State is unavailable.

Stop reports a change under `_ops/` or `_ref/` after the fact. Agent edits,
Bash, scripts and the person can all change these directories. The report
cannot tell which one. It does not block.

- Stop walks `_ops/` and `_ref/` with `lstat`. It does not follow symbolic links.
  It records the size and mtime of each entry in the Git-ignored
  `.ai/harness/state/protected-paths.json`. A state path that Git does not
  ignore gets no write and one stderr diagnostic.
- Stop compares the walk with the manifest of the previous Stop, and reports
  added, modified and deleted paths. The first Stop records the baseline and
  reports nothing. When both directories are absent, the baseline is an empty
  manifest, so the first file that Bash creates there is reported. An empty
  baseline on a state path that Git does not ignore is skipped without a
  diagnostic. An unchanged manifest is not rewritten.
- The dedupe key is SHA-256 of JSON `[branch, sorted changed paths]`. Stop keeps
  only the last reported key. The same path set on the same branch is not
  reported again until a different path set is reported, also when a script
  writes the same log again. The key has no change kind, so a delete that
  follows a reported change of the same path is not reported.
- More than 5,000 entries, or an I/O or Git failure, gives no report, no state
  write and one stderr diagnostic at exit 0.
- Claude gets one `[ProtectedPathChange]` block in `additionalContext` (at most
  five paths and 800 bytes) and one human `systemMessage`. Codex Stop writes no
  stdout, so Codex gets one `repo-harness: Protected paths: ...` line on stderr
  for the operator. The Codex model does not see it.
- A continued Stop (`stop_hook_active`) skips the check.

### Git boundary

`rh run check-protected-paths` checks staged changes. It rejects root
`_ops` and `_ref` entries and their descendants, including deletions and rename
sources. Other directories with those names are outside this boundary. Paths
come from NUL-delimited Git output, scoped to the protected roots, with rename
detection disabled. Output above Git's 1 MiB capture bound fails closed; unrelated
repository paths do not consume this bound.

A repository can call this command from its own `pre-commit` hook. Repo-harness
does not install a Git hook or replace an existing hook. CI runs
`bun scripts/check-protected-paths.ts --tracked` before coverage selection and
in daily governance. This checks the index tree, so committed private paths
cannot pass because the staged diff is empty. Ignore negations do not grant an
exception. Ignored local files that are not tracked or staged pass.

Only `REPO_HARNESS_ALLOW_PROTECTED_PATHS=1` permits flagged paths for that
invocation. The check prints the override on stderr. An agent must have human
authorization before setting it. No override is set by installation or CI.
Violations exit 1. Invalid arguments or Git inspection failures exit 2.

## Architecture Drift and Parity

Hooks do not record architecture drift. They keep no queue and no drift cursor,
and they run no projection or LLM work. Architecture updates are explicit:

- Agents read architecture documents on demand, fix debt, and update the model and human prose. The archctx rolling writer publishes generated regions and the manifest.

`rh state resolve --json` reports `capability_ownership`. It is a
projection of the ownership answer that state resolution already computed:
`review_base`, `capability_ids`, each capability's `module_document` and owned
`paths`, and `unowned_paths`. It is `null` when ownership was not computed: no
implementation path, an absent registry, an ownership blocker, or capability
ids that the caller declared.

`agent-notice.ts` selects and formats architecture notices. Only
`SessionStart.default` calls `collectArchitectureNotice(..., 'session-start')`,
on every host (`Claude`, `Codex`, `Pi`, `Antigravity`). It reuses Effective State
`capability_ownership` when state resolution succeeds. `Stop.default` and
`UserPromptSubmit.inbox` (`inbox`) make no ownership lookup, checkpoint call, or
architecture notice.

Notice queries use the hook environment. Automatic `checkpoint` and `prepare`
hook calls strip `ARCHCONTEXT_LOCAL_STORE_PATH` and `ARCHCONTEXT_STATE_DIR`
so user diagnostic stores stay untouched. The `session-start` notice pass has a
shared 3 s deadline across ownership lookup, Git review-base diff,
`checkpoint`, and optional issue-branch `prepare` (skipped when fewer than
1,500 ms remain). Other ownership callers keep their 10 s default.
The effect intersects owned paths with Git changes against the
merge-base of `review_base`, including staged, unstaged and untracked paths.
No changed owned path means no checkpoint call. The old manifest history subject
in `state resolve` stays unchanged; it does not set the notice base.

The package-local `checkpoint --changed-path <path>... --json` has a 3 s deadline.
It needs no code-facts index. Scoped ownership (`unowned-path`, `ambiguous-owner`),
citation (`stale-anchor`), and state-machine (`state-machine-rule`,
`state-machine-stale`) debt items reach the session. Checkpoint receives only
owned changed paths. An ambiguous owner stops the ownership resolve before
checkpoint runs. Dependency and flow debt stay in the PR lane. Checkpoint has
no base classification or severity field. Partial coverage does not prove that
all architecture debt is absent.

Known limits:

- A session receives the architecture notice once at `SessionStart`. Debt or
  Archimap staleness introduced during a session reaches the next session or
  the PR lane (`rh arch debt --json`).
- Under archcontext, checkpoint receives only owned changed paths, so new
  unowned files reach the CI lane, not the session.
- `new` means a new delivery id set, not newly introduced debt.

The text starts with `[ArchitectureDebt] N new in <capability>`. Each item names
the capability, model field and command. At most three items fit within 800
UTF-8 bytes. An overflow line gives the remaining count and
`rh arch debt --json`. A line that cannot fit stays in that
count; commands are never cut. No debt means no model text.

The marker `.ai/harness/state/agent-notice` must be Git-ignored. It stores
SHA-256 keys derived from JSON `[branch, sorted item ids, sorted unowned paths]`
for `unowned` and `checkpoint` blocks, and `.ai/harness/state/agent-notice-archimap`
tracks `[branch, archimap paths]`. archctx calls the stable identity field
`id`. All sessions share the marker. A manifest refresh does not renew an
unchanged set. Hooks never project or apply architecture.

Registry repositories also get `[ArchitectureDebt] N unowned changed path(s)`
from the registry ownership answer, with no checkpoint call. A branch that is
not ahead of its review base gets ownership from the last projection manifest
commit, so that answer can list paths that main changed. Like checkpoint, the
notice keeps only the paths that differ from the review-base merge-base. Under archcontext,
the unowned judgment stays with archctx, because it counts only paths inside
declared source roots. A repository without a declared capability authority gets no
architecture text.

A setup state gives one `[Architecture] inactive: <cause>` line and one human
`systemMessage` at `SessionStart` even without a diff. The causes are a missing
`.archcontext/manifest.yaml` (the archctx checkpoint precondition; no checkpoint
runs), a missing global architecture configuration, and archctx setup errors
such as `AC_MODEL_ADOPTION_REQUIRED` or `AC_CODE_FACTS_NOT_READY`. An
explicit `projection_provider=disabled` gives no line. Another failure gives one
`[Architecture] notice unavailable (<code>)` line and keeps the one-line stderr
diagnostic at exit 0. A timeout or `runtime-writer-owned` lock contention gives
no model notice and one fixed stderr line per hook run that names no command;
the next `SessionStart` measures again. A failed unowned-path filter in a setup
state keeps the setup state, and only stderr gets the error. The Git-ignored
marker `.ai/harness/state/agent-notice-status` dedupes these lines: once per
cause, and once per branch and code for a failure. A working notice records an
active key, so a returning cause prints again. A failure never writes the debt
marker. A marker that cannot be written drops only its own text and adds to the
stderr diagnostic.

When Git does not ignore `.ai/harness/state/`, no marker can record a delivery.
`SessionStart` checks all three markers (`agent-notice-status`, `agent-notice`,
`agent-notice-archimap`) even when it writes none. It then emits one
`[Architecture] notice unavailable: .ai/harness/state/ is not Git-ignored`
line and one human `systemMessage`. This line replaces undeduplicable marker
deliveries so unignored state does not hide or repeat across sessions. `Stop`
and `UserPromptSubmit` never run `collectArchitectureNotice`. Run `rh init` to
register the repository, then `rh update`; it writes the runtime-state block to
the repository's `.git/info/exclude`.

| Point | Hosts | Behavior |
| --- | --- | --- |
| `SessionStart.default` | Claude, Codex, Pi, Antigravity | Runs `collectArchitectureNotice(..., 'session-start')` once per session using Effective State ownership; emits `[ArchitectureDebt]`, `[Archimap]`, or status notices under the 800-byte notice cap and 1,500-token session budget, including worker sessions |
| `PreToolUse.edit` | Claude, Codex | Emits `[CapabilityOwner]` on allowed edits; makes no debt or checkpoint call |
| `UserPromptSubmit.inbox` | Claude, Codex, Pi, Antigravity | Bound to `inbox`; injects mailbox message lines, settles an id-addressed owner answer in the worker or orchestrator pane, recovers the asking seat's unfinished questions, and carries the Antigravity soft-watermark advisory; makes no ownership lookup, checkpoint, or notice output (the installed tuple stays in place to keep Codex adapter entry order stable) |
| `Stop.default` | Claude, Codex, Pi, Antigravity | Makes no ownership lookup, checkpoint, or architecture notice call |
| `PostToolBatch.mail-hint` | Claude | Bound to `mail-hint`; emits a mid-turn mailbox metadata hint after a tool batch using a separate hint cursor; makes no ownership lookup, checkpoint, or architecture notice call |

Claude receives one human `systemMessage` from the same `SessionStart` notice:
count, first capability and one command. Multi-capability notices append
`(+K capabilities)` to the first capability in both the header and human line.
An item without capability ids uses the first scope capability, then `unowned`.
Codex omits `systemMessage`, and Codex `Stop` writes no stdout. Antigravity
joins `additionalContext` and `systemMessage` into `injectSteps` at
`SessionStart`, and Pi injects `additional_context` on the first turn.

CI and operators use the full debt comparison:

```bash
rh arch debt --json --base origin/main
```

ArchContext compares the debt at HEAD and at the resolved base. It reports
introduced and resolved items when the corresponding check on the other side
has complete coverage. A valid comparison exits 0, including when code facts
are unavailable or another check has a coverage gap. The JSON lists the gaps
in `head.debt.coverageReasonCodes` and `base.coverageReasonCodes`. An unresolvable
base or a failed comparison exits 1 and reports the reason on stderr.

Agents author semantic snapshots and diagrams. Hooks do not spawn LLM agents or
long-running commands. Deterministic execution belongs in explicit CLI commands
such as `rh board review`.

Validate the typed route registry with `bun test` and
`rh init --repo . --dry-run`.

## Evidence Retention

`.ai/harness/runs/` holds these records. Only the run summary is disposable
history:

| File | Writer | Retention owner |
| --- | --- | --- |
| `${runId}.json` carrying the resolved projection paths | none now; Stop and the shell `prepare-handoff` writer wrote it | `evidence-gc` deletes this shape for one release |
| `${runId}-${contractSlug}.json` (`schema: repo-harness-run-trace.v1`) | `verify-sprint.sh` | none; a checks projection reads it back at acceptance finalization |
| `verification-${executionId}.json` / `.log` | `verification-execution.ts` | none; immutable, bound by sha256 in the evidence ledger |
| `hook-events.jsonl` | hook telemetry | `segmented-log.ts`, on rotation: 8 MB segments, 256 MB or 32 archived segments |
| ad-hoc `*.json` reports | operator scripts | none; each report owns its own file |

Evidence checkpoints under `.ai/harness/evidence/checkpoints/` are owned by
`checkpoint-store.ts`, which keeps only the checkpoint the published marker
names and prunes inside every successful publish.

The unowned rows are not leaks. Operator reports own their own files; the
other two are durable evidence. A frozen acceptance
snapshot shares the run summary's `run-` prefix, and a missing verification
record makes `readValidRunResult` report an absent baseline, which fails a
`baseline_with_delta` criterion permanently because a rerun only mints a new
execution id. The one-release cleanup therefore deletes only records with the
run-summary shape -- a `run_id` plus `handoff_file`, `policy_file`, and
`context_map_file` -- and leaves every other shape to its owner.
The shape, not `reason`: that field is free-form operator text.

Checkpoint retention was added in 0.19.0. A repository upgraded from an earlier
version carries a checkpoint per Stop, each one a whole-ledger snapshot -- on a
long-running repository that reaches multiple gigabytes. The next successful Stop
after the upgrade prunes the entire backlog on its own, so no action is normally
required.

Run `rh run evidence-gc` when that Stop will not come:

```bash
rh run evidence-gc --repo . --dry-run   # report reclaimable bytes
rh run evidence-gc --repo .             # apply the same policies now
```

It applies the checkpoint policy above and never defines its own. Use it for a
repository whose ledger was reset (publication skips quietly with no ledger), one
that no longer runs the harness, or when the space is needed before the next
Stop. It exits non-zero and names every entry it could not reclaim.

For one release, `evidence-gc` also runs two cleanups. It deletes the run
summaries that Stop no longer writes. It deletes the circuit-breaker state file
that nothing writes now. Both cleanups go away in the next release.

## Verification Checklist

After handler or workflow-contract changes, run:

```bash
bun test
bash scripts/check-ci.sh governance
```

That lane also runs the state boundary check, the helper projection check and
`rh init --repo . --dry-run` (`scripts/check-ci.sh#governance`).
