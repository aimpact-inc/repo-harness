# Host Invariants

The host chooses when to wake, which native agents to dispatch, and how to schedule them. repo-harness supplies the upstream admission and closeout contract: authorized scope, isolated ownership, durable workflow authority, and acceptance of the exact subject. Scheduling belongs to the host; repo-harness ships no scheduler as part of this contract. Follow [Long-Run Continuation](https://github.com/aimpact-inc/repo-harness/blob/main/docs/reference-configs/long-run-continuation.md) for branch selection and closeout recovery. The package does not ship that file, so this link points to the source repository.

These requirements apply to Claude Code, Codex and Pi. The tables distinguish what a host must do from what the current repository actually enforces. A host must not infer enforcement from a policy field, an injected sentence, a tool annotation, or a successful exit code.

## Enforcement Levels

| Level | Meaning |
|---|---|
| **E** | Mechanically enforced by the cited code or hook, within the stated path. It does not cover calls that bypass that path. |
| **P** | Declared in policy/configuration, but no enforcing code was found for the complete requirement in the inspected path. |
| **G** | Guidance only. The host or operator must uphold it; the inspected integration does not enforce it. |

The grades describe repository boundaries. The delegation rows use evidence from 2026-10-16. The other rows retain their 2026-09-30 evidence. An **E** helper remains enforced when called from any host. That does not make all of that host's native operations enforced.

## Invariants

| Requirement | Level | Current boundary and evidence | Source of truth |
|---|---|---|---|
| Check each recorded host before removing released root rules. | **E** | `rh upgrade` requires both balanced blocks before it changes the repository. It checks Git HEAD and the index and saves a vault copy. A cloud session needs the Claude cloud install in its setup script. | `src/cli/commands/upgrade.ts` and [harness workflow](harness-workflow.md). |
| Assign a single writer per directory; never give concurrent agents overlapping write ownership. | **G** | The user-level [harness workflow](harness-workflow.md) puts each task in `/tmp/<repo>-wt-<slug>` or the Windows temporary directory. No hook renders a single-writer rule, and no code acquires a directory-wide edit lease. | The harness workflow and the active task's allowed paths and ownership brief. |
| Run parallel writers only in separate worktrees from a clean source. Never silently drop isolation when worktree creation fails. | **G** | This is the upstream host requirement. The inspected start helper creates a Git worktree and rejects residual state with `--fresh`, but has no source-clean check in its start path (`scripts/contract-worktree.sh#start_worktree`). Do not describe the complete requirement as enforced. | Active contract's worktree boundary; `docs/researches/20260930-pi-harness-packages-extraction.md`, section 6.4. |
| Refuse reuse when the caller requests a fresh contract worktree. | **E** | `--fresh` refuses an already-linked tree and existing metadata, path, worktree, or branch; it is an explicit option, not the default (`scripts/contract-worktree.sh#require_fresh`). | `rh worktrees start --fresh`. |
| Child agents default to fresh task context and do not spawn further children. | **G** | The Codex install guidance asks for `fork_turns="none"` (`docs/reference-configs/install-profiles.md#fork_turns`). No hook or policy key sets spawn depth or validates the child's inherited transcript. `SubagentStart` records the native role observation and refuses no spawn (`src/cli/hook/subagent-context.ts#persistNativeRoleRoutingEvidence`). | Host-native spawn configuration. |
| Accept the exact subject with its evidence, rather than treating exit code zero as acceptance. | **E** | Acceptance parsing refuses stale subject and contract evidence on its own: `validateAcceptanceReceiptAgainstPolicy` refuses a stale repository root, campaign, admission or goal, and `inspectAcceptanceCurrentBinding` refuses a stale semantic subject, verification evidence or observation (`src/effects/review/acceptance-receipt.ts#validateAcceptanceReceiptAgainstPolicy`, `src/effects/review/acceptance-receipt.ts#inspectAcceptanceCurrentBinding`). Scope: the receipt-backed completion gate. | Acceptance Policy in the active contract; the `repo-harness-issue-flow` skill (`references/acceptor.md`); AcceptanceReceipt and prepared verification evidence. |
| After an interrupted managed push/PR/merge, recover explicitly with `recover reconcile`; never automatically replay the external effect. | **E** | Managed ship refuses unfinished closeout re-entry (`scripts/ship-worktrees.sh#closeout_journal_guard_reentry`). Reconcile requires an already-landed push and completes the missing phases without pushing again (`scripts/ship-worktrees.sh#recover_ship`). Normal first execution may perform the effect; before it lands, recovery uses `abort`. | `long-run-continuation.md`, Crash Recovery; the worktree-scoped closeout journal. |
| Apply the same explicit-recovery discipline to external effects outside managed closeout. | **G** | The inspected closeout helpers do not intercept arbitrary host shell commands. A host must not replace the managed recovery protocol with its own retry loop. | `long-run-continuation.md`, Crash Recovery; the operation's authorization. |
| Missing metadata means unknown; absence alone never authorizes destructive cleanup. | **G** | This is a host-wide rule, not a universal metadata gate (`docs/researches/20260930-pi-harness-packages-extraction.md`, section 6.4). Resolve authoritative Git/store state and ownership before cleanup. | Host guidance; the operation's cleanup/recovery authority. |
| Refuse managed worktree cleanup when merge proof or readable, clean, unlocked worktree state is unavailable. | **E** | Cleanup requires merge proof and refuses unreadable status, a locked worktree, or dirty content. Runtime metadata absence does not replace these checks (`scripts/contract-worktree.sh#cleanup_worktree`). Scope: real cleanup, not a dry-run preview. | `rh worktrees cleanup`; Git topology, merge proof, and worktree status. |

## Host Landing

| Host | Native execution and repo-harness landing | Enforcement boundary |
|---|---|---|
| Claude Code | Use the host's native subagent surface. The shared route registry attaches `PreToolUse` edit and subagent routes; the `Task`/`Agent` handler appends a return contract to the prompt (`src/cli/hook/route-registry.ts#ROUTES`, `src/cli/hook/return-channel.ts#runReturnChannel`). | **E** for installed typed-hook behavior and invoked CLI/MCP gates only. Appended instructions do not make writer ownership, fresh context, or spawn depth mechanically enforced. The Codex-only `SubagentStart.context` route does not run here. |
| Codex | Use native `spawn_agent` with the installed role and a self-contained task packet. The registry selects the Codex-only `SubagentStart.context` route; the handler emits the child scope context (`src/cli/hook/route-registry.ts#ROUTES`, `src/cli/hook/subagent-context.ts#runSubagentContext`). | **E** for the installed route's handling. SubagentStart records the native role observation and refuses no spawn. Fresh-context and depth requirements remain **G**; scope text is guidance, not a filesystem lock. |
| Pi | Load `src/pi/extension.ts` through the package's `pi.extensions` entry. Map native edit, write and bash calls, including codemode nested calls, to the typed guards. Pi has no built-in subagent route. | **E** within the extension's `tool_call` path. A failed capability probe blocks these tools in an opted-in repository. Other write paths remain outside this boundary. |

Install and trust the user-level hook adapters before relying on their routes. Read the active contract for scope; use the receipt-backed gate for acceptance and the journal-backed helper for closeout. Native process/session state is an observation, not permission to change workflow authority.

### Pi hook boundary

`src/pi/compat.ts` owns `MIN_PI_VERSION` and the capability probe. There is no upper version bound. At `session_start`, an opted-in Git repository must pass the version check and load Pi's own `resolveToCwd` function from `getPackageDir()/dist/core/tools/path-utils.js`. The extension does not copy Pi's path grammar. A failed capability probe sets `unavailable` and blocks edit, write and bash with `PI_HOST_UNSUPPORTED_VERSION` or `PI_HOST_PATH_RESOLVER_UNAVAILABLE`. A successful Git repository probe without `.ai/harness/policy.json` stays `inactive` and calls no hooks. Git exit 128 with `not a git repository` or `detected dubious ownership` also means `inactive`. A timeout, missing Git binary, any other failed exit, or malformed root output sets `unknown`, blocks edit, write and bash with `PI_HOST_REPO_PROBE_FAILED`, and reports that code once per session as a hidden message. A new session or reload probes again.

SessionStart runs once at `session_start`. The first `before_agent_start` delivers its context as a hidden custom message. Every `before_agent_start` also requests the inbox notice and creates a fresh run ID. `agent_settled` calls Stop with `aborted`; `agent_end` does not call Stop. Session IDs come from Pi's session manager. Tool results bind to `toolCallId`. Session replacement drops late results, and shutdown cancels only the extension's hook children.

Both the opt-in probe and hook child remove inherited repository-selecting Git variables through `withoutRepositorySelectingGitEnv` in `src/effects/git/runner.ts`. Other Git configuration remains inherited.

The bridge starts this package's `dist/hook-entry.js` with Bun. It removes inherited `HOOK_*`, `REPO_HARNESS_SOURCE_ROOT`, `REPO_HARNESS_HELPER_SOURCE_PATH` and `REPO_HARNESS_TARGET_REPO_ROOT`, then sets `HOOK_HOST=pi`. Other configuration variables, including `REPO_HARNESS_HOME`, pass through as they do for Claude and Codex. Every route has a 30-second deadline. Input is limited to 16 MiB and stdout to 1 MiB. The bridge accepts one protocol-1 object. A block, nonzero hook exit, malformed response, timeout or child failure blocks the mapped mutation. The bridge does not retry. Hook stdout stays inside the bridge; Pi stdout receives no hook log.

Pi's `powershell` tool on Windows is out of scope and is not mapped to the Bash guard. The extension also does not cover `!`/`!!` user shell commands, writes from other extensions, or third-party MCP writes. Bash coverage is the safety hook's shell word reader; a script or a target built at run time can bypass it. This is not an OS sandbox. Later Pi extensions can mutate tool arguments; this integration does not establish a final gate after all extensions. If a hook returns `permission.updatedInput`, the extension blocks with `PI_HOST_UPDATED_INPUT_UNSUPPORTED`. Input mutation remains an open problem.

The resolver is a private SDK file. An upstream public export is still needed. When Pi exports it, replace the private import and remove that path in one change. `tests/pi-extension.test.ts` uses the real SDK, real tools and a scripted provider fixture. It proves the covered boundary without making a real-provider acceptance claim.

## Non-Goals

- No `FleetRuntimeAdapter`, fleet scheduler, host timer, or replacement agent loop.
- No changes to skill invocation flags, SessionStart provider budgets, authorization, audit durability, or existing runtime behavior.
- No removal of existing fleet/engineer code based on this document. A later responsibility trace must distinguish scheduling from admission, evidence, and closeout before any removal is designed.
