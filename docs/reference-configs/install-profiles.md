# Install State and Plugin Selection

`rh install` is the host-runtime authority. It installs core and a
selection of plugins, and records both in `~/.repo-harness/install-state.json`
(install state protocol 5). Core is always installed. A plugin is installed
only when the selection includes it.

## Core and Plugins

`src/core/skill-surface/plugin-manifest.ts` owns the plugin IDs and their tiers.
Each skill package in `assets/skill-commands/manifest.json` names one `owner`,
either `core` or a plugin ID. Core skills are hard dependencies. Other managed
skills take their tier from their plugin. The installer maps the other surfaces
through `ownerForInstallPath`.

| Owner | Surfaces |
|---|---|
| `core` | The CLI, the Claude and Codex hook adapters with every hook route, the agent fleet files, the root router `repo-harness`, `repo-harness-check`, `repo-harness-test`, `repo-harness-issue-flow`, `repo-harness-autopilot`, the Herdr skill, and Mermaid. `repo-harness-setup`, `merge-gate` and `herdr` are explicit-only. |
| `architecture` | `repo-harness-architecture` and `repo-harness-archimap`. |
| `cross-review` | `repo-harness-cross-review`. |
| `operator` | The guarded commands `operator`, `worktrees` and `catch-up`. No host file. |
| `peer-runtime` | The guarded commands `herdr` and `events`. Available on every target. `repo-harness-herdr-portal` installs on Claude only. No owner probe row. |
| `pi` | The Pi package registration and the Pi skill root (`~/.pi/agent/skills/`), for `--target both` only. |
| `platform` | `windows-python-first`. |
| `product` | `repo-harness-product` and `repo-harness-feature-tree`. |

Every hook route is core. `src/cli/hook/route-registry.ts` is the authority:
Claude and Antigravity get seven routes, Pi gets six and Codex gets five. Cross-review skills sync when the
selection includes `cross-review` or `peer-runtime`.

A plugin is unavailable on this host in three cases:

- Its host program is absent. `pi` is a host plugin, and repo-harness does
  not install its host program. The program is absent when `pi` is not on
  `PATH`. Any other read error fails closed.
- A skill plugin has no host for its skills: none of its owned skills lists
  a host in `--target`. Command plugins do not need a skill host.
- `pi` with `--target claude` or `--target codex` gives
  `--target <target> does not include the Pi host`.

`windows-python-first` is a package-owned toolbox Skill for native Windows file
and text operations. It prefers Python with explicit encoding and keeps simple
shell commands. It does not apply Windows shell rules to macOS, Linux, or WSL.
It installs the Skill only. It does not install Python or change PowerShell
settings.

## Selection

| Command | Recorded `selection` | Installed plugins |
|---|---|---|
| `rh install` | `"all"` | Every hard-dependency plugin that the host can run. |
| `rh install --plugins <ids>` | the sorted list, for example `["platform","product"]` | Exactly the listed ids. |
| `rh install --no-plugins` | `[]` | None (core only). |

Select an optional plugin with `--plugins <ids>`. Include every plugin you want to
keep in that list. With no flag, `install` reports each unavailable hard
dependency. A missing host program gives:

```text
[plugins] skipped pi: pi is not on PATH; to add it later, install the host program, then run: rh update
```

A target without the host gives:

```text
[plugins] skipped pi: --target codex does not include the Pi host; to add it later, run: rh install --target both
```

`--plugins <ids>` takes a comma-separated list of known ids. An unknown id
fails with `install_plugin_unknown`. An unavailable plugin in an explicit list
fails closed with `install_plugin_unavailable` before any write. `--plugins`
and `--no-plugins` cannot be combined with `--state`, `--rollback` or
`--location`.

A selection change removes only package-owned surfaces of the dropped plugins.
Unknown or changed canonical or facade directories fail closed before any
write. User content is kept.

Inspect and restore:

```bash
rh install --dry-run --json   # the plan: requested and current plugins, install, keep, remove, skipped, selection
rh install --state --json     # the recorded state with its probes and drift status
rh install --rollback         # restore the previous state and its selection
```

The dry-run text starts with `[plugins] selection=<all|ids|(core only)>`.
`rh status` prints the same value in its `Install state:` section as
`selection: ...`, beside `core:` and `plugins:`.

`--rollback` restores the previous plugin set and its `selection`, and records
`previous: null`, so a second rollback has nothing to restore. It first
projects the previous state's managed Skills and host routes. It commits the
restored state only when that runtime transaction passes and every owner
probe finds its surfaces. Otherwise it fails with
`rollback projection is incomplete: missing=<owner>(<checks>); surface_drift=<paths>`,
which names each missing owner.

## Cloud Profile

`rh install --target claude --profile cloud` installs repo-harness in a hosted
agent container, for example Claude Code on the web. Such a container is
Linux, starts fresh from a setup script, reaches the network only through an
HTTPS proxy, and has no Herdr, no local gateway and no provider accounts. The
proxy refuses the herdr-core release host (HTTP 403), so a local-profile install
fails at `ensure herdr-core (hc)` there.

The install state records `profile`. `rh install` without `--profile` keeps the
recorded profile; a host with no state installs `local`. `rh update` and the
candidate runtime keep the recorded profile. `--profile local` switches back.

| Profile | Target | Plugins | Herdr |
|---|---|---|---|
| `local` | any | the selection | `hc` and the Herdr skill are core |
| `cloud` | `claude` only | `architecture,product`; `--plugins` and `--no-plugins` are refused | not installed; remote-only |

The cloud profile installs the CLI, the agent fleet, the core skills,
Mermaid, `repo-harness-product`, and the architecture skills. It installs no
hook adapters. A switch from `local` to `cloud` reverts only the Claude
hook entries and status line proved by a ledger write or an exact
configuration receipt. A protocol-3 manifest hash records a projection
observed during install. It cannot establish who wrote those hooks.
Unproved and user-edited entries stay in place. This includes Claude system
hooks and blocks where an rh command shares the block with a user command.
Unreadable or invalid Claude settings or ledger data stop the switch.
`rh update` follows the recorded profile. Run `rh install --target claude
--profile local` to install the hooks again.

A host that switches from `local` to `cloud`
keeps its Herdr skill copy and `hc`; the cloud profile only stops installing
them.

Each command declares its environment (`local`, `cloud`, or `both`) at its
Commander registration site in `src/cli/commands/` or `src/cli/index.ts`. On
the `cloud` profile, `local`-only commands fail closed with `remote_only` before
any action or plugin guard. On the `local` profile (or with no recorded state),
`cloud`-only commands fail closed with `cloud_only`. Run `rh commands --json`
to inspect every command's `environment` and `plugin`, or `rh doctor --json`
to read the collapsed `install-profile.remote_only` list.

On the cloud profile, `rh doctor` reports retained repo-harness Claude
hook entries and their settings file. There is no targeted `rh` removal
command for those entries. Doctor shows `na` for the Claude adapter when
no such entries are present. It reports Antigravity hook checks, `magpie`,
`herdr-notify-relay` and `board-attention-watcher` as `na`. The switch preserves any existing Codex adapter. Doctor checks
that adapter when configured and reports `na` when it is absent.
`rh init` reports the Herdr skill readiness as skipped.

A council with Claude seats only is not a cloud substitute: `seats council`
runs on the local host, which keeps the cross-vendor seats (owner decision,
#3875). Codex cross-review and `rh review collect` also stay on the local host.

### Claude Code on the Web

The environment setup script runs in each new container:

```bash
set -euo pipefail
bun --version >/dev/null 2>&1 || { curl -fsSL https://bun.sh/install | bash; export PATH="$HOME/.bun/bin:$PATH"; }
bun add -g repo-harness@<version> --no-cache   # pin; upgrade through a PR
rh install --target claude --profile cloud --report-language zh-CN
rh doctor
```

Measured on 0.38.4 plus this change in a Claude Code on the web container:
`bun add -g` 4 s, `rh install --profile cloud` 10 s, `rh update` passes. The
proxy serves the npm registry and GitHub.

GitHub access uses the token that the container already injects for the
Claude GitHub App, scoped to the repositories that the session attaches. Do
not add a personal access token, a Codex, Gemini or magpie credential, or a
Keychain credential to the environment (owner decision, #3875).

The proxy refuses GitHub GraphQL from these sessions (HTTP 403, "use the REST
API"). Board, review, and publication operations use GitHub REST (#3880),
including `rh publication merge` and `rh board merge`. Hand off `rh board post
disposition` to the local Mac host: it checks the PR target with `gh pr view`.

These commands use REST only when the install state records the cloud profile.
Without that record, readiness reports `provider_unavailable` and names the
install command.

On the cloud profile, the merge reads the closing issues from two REST sources:
the keywords that GitHub marks in the rendered PR body, and the active
Development sidebar connections. The commit message must name the same issues,
as on the local profile. The merge stops before any GitHub write when REST
cannot prove the set, for example when the PR has a closing keyword and its
base changed. Then run the merge on the local host.
Above round 5, `rh review publish` accepts an owner record on the PR or on an
issue with a verified active Development sidebar connection. When REST
cannot prove that connection, run the step on the local host or connect to
that host through Remote Control.

## Update

`rh update` takes no selection. It reads the recorded selection.

- `"all"` adds runnable hard-dependency plugins. A hard dependency that is new
  in this version or whose host program just became available can be added. An
  unavailable hard dependency that the state does not record gets a skip line.
- An explicit list keeps its selected plugins, including optional plugins. An
  unavailable plugin in the list fails closed
  with `install_plugin_unavailable`. Update prints one line for the command
  plugins that the list omits, with one command that keeps the list and adds
  them:

  ```text
  [plugins] not selected operator, peer-runtime: an explicit list does not grow; to add them, run: rh install --plugins operator,peer-runtime,product
  ```

- Under `"all"`, a recorded hard dependency that becomes unavailable (its host
  program disappears, or the target has no host for it) stays in the record. Update
  does not run its setup and prints:

  ```text
  [plugins] kept pi: pi is not on PATH; update keeps the recorded plugin; to remove it, run: rh install --plugins <the other plugins>
  ```

  To remove a recorded hard dependency, select the plugins to keep explicitly
  or run `rh uninstall`.
- A partial refresh (`update --no-sync-skill` or `update --no-hooks`) never
  grows the set. It records only the recorded plugins and prints, for each
  plugin that a full update would add:

  ```text
  [plugins] not added <id> in a partial refresh; run: rh update
  ```

When the set to record changes, update commits a new state, with the old
state as `previous`, under the same install transaction. A failure restores
every byte. An install or update that changes nothing writes nothing: the
state bytes and `previous` stay, so `--rollback` still restores the last real
change.

With no install state, update fails before any write with
`install_state_missing`. Run `rh install` first. Adapter-only
`install --location` validates any recorded state before it writes. It does
not change the selection.

A repository whose `.ai/harness/policy.json` sets
`context.capability_source: archcontext` while the selection has no `architecture`
fails with `install_plugin_unavailable`, and the error names the install
command that adds `architecture`.

Update also reconciles the installed runtime dependency closure. It requires
exact package-local `archctx` and `archctx-contracts` versions, ArchContext's
exact pinned `@vscode/tree-sitter-wasm` grammar dependency, Node `>=22.22 <27`, and a successful
archctx `capabilities --json` handshake. `rh install` fetches the external
Mermaid skill by default. Use `--no-external-skills` to skip it. `rh update`
refreshes it only with `--with-external-skills`.

The installed candidate verifies its own dependency and in-process ArchContext
capability contracts before it writes host surfaces. The parent owns the transaction
and restores the prior CLI and host state when candidate verification fails. Registry installs ignore
Bun's manifest cache. Package channels resolve to an exact version first.

The candidate request is protocol 2 and has no `profile` field. A candidate
refuses a protocol 1 request from an older parent before any write with
`candidate_request_protocol_retired`, and prints the bootstrap
`bun add -g repo-harness@<version> --no-cache && rh update`. An old
parent re-reads the install state after the candidate returns and cannot read
protocol 3, so the cutover cannot run under it.

The published 0.21.2 updater checks new dependencies in the old process and
rejects the 0.22.x renderer. Bootstrap once with a direct install, then run the
installed CLI. On a host with Desktop, run the Desktop installer again instead:
`bun add -g repo-harness` there replaces the package link of the app.

```bash
bun add -g repo-harness@latest --no-cache
rh update
```

## Explicit-Only Skills

Two manifest fields control discovery and installation.
`discoverability: "explicit-only"` keeps a skill installed and blocks implicit
model invocation: `core` installs `repo-harness-test` and
`repo-harness-autopilot`, and a model runs one only when the operator names it.
`explicitOnly: true` keeps a skill out of every selection:
`repo-harness-setup`, `merge-gate` and `herdr` hold it.

## Global Working Rules

`install` and `update` refresh [global-working-rules](global-working-rules.md)
and [harness-workflow](harness-workflow.md) together in each selected file.
Claude uses `~/.claude/CLAUDE.md`, Codex uses `~/.codex/AGENTS.md`, Pi uses
`~/.pi/agent/AGENTS.md` and Antigravity uses `~/.gemini/config/AGENTS.md`.
Only the first block records the reporting language. The workflow applies
only with `.ai/harness/policy.json`. Repository instructions take precedence.

Sync overwrites edits inside balanced markers. Uninstall removes both blocks.
Keep your rules outside the markers. Outside the blocks, only unmarked
sections that match a release can go. Before sync replaces an edited block
or uninstall removes it, rh copies the whole file to the vault and records
the copy in the ledger. The notice gives the copy path. A failed copy or
unbalanced markers stop the write for that file.

Sync reads the language from the block, then from the block in the ledger.
If the file has no language, use `--report-language`. On an update without
this flag, selected Pi uses the language recorded by Claude, then Codex.
With no recorded language, Pi reports `skipped-not-opted-in`. Set a language once with

```bash
rh update --report-language zh-CN
```

The values are `follow` (the language of the user) and the ids in
`src/core/host-config/reporting-languages.ts`; `rh update --help` lists them.
The Environment page of the desktop app sets the language of each host
separately.

Without a language the run continues. The rules step marks the file as
`skipped` and gives the command above. A file without rules needs the
flag to opt in unless Pi can use a recorded language. Claude and Codex
follow user links to regular files.
Pi and Antigravity refuse links. The install transaction covers these files.
`rh setup check` names each selected host with missing or stale blocks.
Both blocks must match their templates for an `ok` result.

## State File

```json
{
  "protocol": 5,
  "core": { "version": "0.34.0" },
  "plugins": [{ "id": "architecture", "version": "0.34.0" }],
  "selection": "all",
  "profile": "local",
  "transaction_id": "…",
  "applied_at": "…",
  "previous": null
}
```

The reader is strict. `plugins` holds the enabled plugins only, sorted and
unique. Each plugin version equals the core version. `selection` is required:
`"all"`, or a sorted list that equals the `plugins` ids. `profile` is
`"local"` or `"cloud"`; each install writes it. A state without the key is
`local`: releases before the cloud profile wrote none. The key does not change
the protocol, because parents and candidates from 0.35.2 on hand off the same
protocol 5 file and ignore the key. Any other shape fails
with `install_state_invalid`. An older protocol, or a version before 0.46.0,
fails with `install_state_protocol_retired` (see "Oldest direct upgrade").

Host path ownership lives in the host-config ledger
(`~/.repo-harness/config/ledger.json`, protocol 5), not in the state. Each
path record has an `owner` (`core` or an enabled plugin), a `host` (`claude`,
`codex`, `pi`, `staged` or `bin`, from the path before links are followed), a
`kind` (`created`, or `user_managed` for a fleet file that the user keeps), a
`baseline`, and `committed`: the file hash, the link text, the tree hash, or
the Herdr marker proof. The key is the path with its parent links followed and
the leaf kept. A record outside the root of its host fails closed. `--state`
prints the records as `ownership: [{ path, owner, host, kind, type, current }]`
and verifies them. A selection change and a rollback remove only `created`
records that are still current; a `user_managed` file is never removed.
Pre-existing or changed external Skills stay untouched. Repository changes
stay under the adoption transaction and Git rollback. Secrets and provider
state are never included.

The host-runtime transaction snapshots the install state and the external
Skills registry before any write. The registry path follows the Skills CLI
rule: `$XDG_STATE_HOME/skills/.skill-lock.json` when `XDG_STATE_HOME` is set,
else `~/.agents/.skill-lock.json`. A failed owner probe, route projection or
state commit restores every touched managed path and both metadata files.
Staging discovery and host discovery are separate: a Skill only under
`.agents/skills` does not satisfy a Codex or Claude host probe, and a host
Skill must resolve to the selected staging entry. A selection change removes a
registry entry only when this transaction owns the staging surface.

The ledger never records a shared config file as a whole file. Each recorded
host (`codex`, `claude`, `antigravity`) passes install and update only when its
ledger carries `codegraph_retired.<host>` and holds no intact `rh`-recorded
architecture MCP or permission entry; an unmarked host or a host with an intact
or unmigrated record fails closed before any write. Preserve the existing host
and project data and review the recorded configuration paths before a fresh
install in a clean host environment. No historical bridge runs.

Install and benchmark transactions must bind `BUN_INSTALL` to the selected
host home. `HOME` alone does not isolate the Bun global install when the
caller exports `BUN_INSTALL`; the inherited path changes the operator's real
global package.

## Typed Errors

| Code | Cause | Next step |
|---|---|---|
| `install_state_missing` | `update` found no install state. | `rh install` |
| `install_state_home_missing` | Neither `HOME` nor `USERPROFILE` is an absolute path, so a command that needs the install selection cannot read it. `--version` and `--help` still run. | Set `HOME` (or `USERPROFILE` on Windows) to an absolute path. |
| `install_state_protocol_retired` | A release before 0.46.0 wrote the state. | A fresh install in a clean host environment. |
| `install_state_invalid` | Malformed state, unknown plugin id, wrong version, or invalid `selection` or `profile`. | `rh install --state` |
| `install_plugin_unknown` | `--plugins` names an unknown id. | Use an id from the table above. |
| `install_plugin_unavailable` | An explicit plugin is unavailable (no host program, or no host for its skills in the target), or `context.capability_source: archcontext` without `architecture`. | Install the host program, choose a target with its host, or drop the plugin. |
| `remote_only` | A `local`-only command runs on the cloud profile. | Run the command on a local host with Herdr, for example through Remote Control. |
| `cloud_only` | A `cloud`-only command runs on a local host. | Run the command in a cloud-profile container. |
| `command_environment_undeclared` | A command has no declared environment (`local`, `cloud`, or `both`). | Declare the command environment at its Commander registration site. |
| `candidate_request_protocol_retired` | An older parent sent a protocol 1 candidate request. | `bun add -g repo-harness@<version> --no-cache && rh update` |

## Project PM cutover from a native orchestrator

The logical project PM replaces the old native coordinator; it does not resume
that coordinator's session. A clean project with no active legacy assignment or
outstanding mail can activate its PM inbox automatically once configured. An
existing project may need reconciliation before activation.

Before changing the project PM, the owner should pause new coordinator dispatch
and check actual open issues, PR heads, ongoing workers and unresolved effects.
Keep the old private mailbox, worktrees and uncommitted changes intact. In a
still-current, bound legacy orchestrator seat, inspect its own messages with
`rh mail read --all --json` or `rh mail read <message-id>`. Receipt, processing
and completion are separate: acknowledge only actual receipt, and mark processed
only after the action or its outcome has genuinely been handled and verified.
Do not replay an uncertain effect or copy old messages into the new inbox.
If the old seat is no longer bound, a worker question or approval is unresolved,
or the actual outcome cannot be reconciled, stop and retain the evidence.

Verify independently that the exact legacy owning-machine process has exited;
an empty mailbox or a changed seat configuration does not prove process
reclamation. Configure the logical PM in the project's settings and observe the
mailbox route. A `legacy_reconciliation_pending` route reports the active legacy
assignments, queued or acknowledged-but-unprocessed messages, execution slots,
unresolved wakes, and unresolved relaunch actions (including replaced legacy
assignments). A
`identity_mismatch` means the existing route belongs to a different registered
checkout. Neither status is a successful transition.

After independently verifying the exact old process exited and resolving its
unread messages, pending owner inputs, questions, execution slots, wakes and
relaunch outcomes, use `rh operator pm cutover-preview` from the registered
project. A ready preview supplies an exact SHA-256 token. Only the owner may
use `rh operator pm cutover --preview-sha256 <digest> --attest-exited-and-cleared`.
This is a manual attestation, not a machine proof of process reclamation.
The Supervisor rechecks the exact project, configuration, binding and pending
records and refuses if they changed or a restart is in flight. The transaction
revokes only that old assignment and activates the logical inbox; it does not
delete mail, histories, or old execution evidence. If the response is lost,
reuse the printed operation ID with `--operation-id <uuid>` and the exact same
preview token. An unknown result or refused preview requires reconciliation,
not replacing the old seat, editing the database, manufacturing acknowledgements,
or reinstalling to erase it. No automatic replay or bulk migration is performed.

The logical inbox retains only a bounded, project-scoped digest of the old
history and hashes of attempted note IDs and their original short titles for
note suppression. A verified absent history is recorded distinctly from an
unreadable or unresolved history. A previously attempted note is not a
completed PM input. After this transfer, the note cycle uses the durable
hashes, not the old transcript; an edited short title can be observed as a new
note. This transfers deduplication facts only. It does not claim the PM has
distilled the old conversation into canonical sources or authorize deleting
the raw transcript. Leave that history intact until verified distillation and
a separate exact retirement operation are available.

## Oldest Direct Upgrade

0.46.0 is the oldest installation supported by the current install/update
chain. An installation is unsupported when its recorded version is older, its
install state or ledger uses protocol 1 to 4, or a retired ownership receipt
contains an active or interrupted configuration change.

The current commands stop before writing and require a fresh install in a clean
host environment. Preserve existing data and configuration; there is no
automatic migration and no bridge release. A versionless adapter-only protocol 5
ledger cannot establish the version of its writer; recorded ownership and
retirement checks still apply.

Do not scan historical release recipes to infer ownership in a project. The PM
reviews historical project data and distils important intent before any exact
generated-file retirement. User-edited and unverified data stays.

A source `git revert` does not restore a user's ledger.

## Install Surfaces and Refresh Commands

`rh install` is the first-run global bootstrap. It installs the
current npm package as the global CLI, refreshes repo-harness Skill aliases,
and records the plugin selection. The local profile installs user-level hook
adapters. Repo-local workflow files are applied by `rh init`.

```bash
# Refresh the user-level CLI and runtime pieces after a package update.
rh update

# Read-only repair guidance, no writes.
rh setup check

# Preview and remove owned user configuration; preserve user edits and history.
rh uninstall --dry-run
rh uninstall

# Install only the host hook adapters (adapter-only surface).
rh install --target both --location global

# Refresh repo-local workflow files in an adopted repository.
rh init --repo /path/to/repo
```

## Read-Only Bootstrap Audit

`rh setup check --json` is the Agent-owned, read-only bootstrap audit;
add `--check-updates` for version and adopted-repo refresh advisories. It is not
a runtime hook: it does not write user-level files, install updates, run `init`,
or register adapters. It emits `agent_actions` entries carrying the reason, risk,
target files, an optional command, and the verification surface, so the Agent
executes each one deliberately. An unreadable state, a retired protocol
included, gives the action `install-state.repair` with the typed error.

## Codex Delegation Authority

Adapter installation has no delegation-mode prompt or config write. Codex fleet
delegation is explicit. Authorization comes from the current user turn,
applicable `AGENTS.md`, or an explicitly invoked skill. No hook answers
`/delegate` or `/parallel`. Hook prompt classification and SessionStart
standing authorization are not authorities.

At runtime, Codex uses native `spawn_agent` with the exact installed
`agent_type` and `fork_turns="none"`. Missing or mismatched native role/model
evidence fails closed without an App-thread, `codex-exec`, or main-thread fleet
fallback. Existing `delegation.mode` keys in user config are inert because the
runtime no longer reads them; no compatibility parser or migration shim is kept.

### One-time legacy PM recovery after attested cutover

After verifying the old native process exited and all old pending records are reconciled, send the new project PM: `Run the one-time legacy PM recovery for this project.` It loads `rh docs show legacy-pm-recovery` only for that request and distills enduring facts through the existing project tools. A pending or unknown extraction does not release the old-note hold. Fresh projects with no prior resident history need no recovery turn. No automatic file deletion or historical row migration takes place.

### One-time account audit activation

The operator uses one SQLite audit authority at `operator/audit.sqlite` under
`REPO_HARNESS_HOME`. No account initializes this implicitly. Existing JSONL accounts are **not** imported by an install, launch,
background PM, or write attempt. Before starting the new runtime, stop every old
RH CLI, Desktop, and Supervisor writer using this account home, including any
process already executing an admitted action. Independently verify that they
have exited. Then, from the new local CLI, explicitly run:

`rh operator audit-activate --attest-all-old-writers-stopped`

For a genuinely new account where the owner independently verifies no prior
audit effects ever existed, add `--attest-new-account-no-prior-audit`. It is
not an escape hatch for an existing account with a missing or unreadable old
log. A current install ledger cannot prove account identity or audit history:
its home can differ from `REPO_HARNESS_HOME`. An absent log without explicit
fresh-account attestation stays unavailable.

The command cannot prove arbitrary old binaries have stopped; the flag is an
owner attestation, not a process-discovery mechanism. A still-live or
unverified target-lock owner also refuses activation, even when the audit lock
is idle; a proven dead owner does not erase its unresolved intent. It strictly imports the
entire ordered old log, including unresolved intent-only requests, and checks
readback of the exact records before activation. The receipt includes the source
SHA-256 and record, request and unresolved counts. It preserves the original
bytes at `operator/audit.legacy.jsonl`; the former `audit.jsonl` path becomes a
non-JSON activation marker that old audit admission refuses. A missing or
changed marker, missing database, malformed historical log, or interrupted
activation is not fresh state. Stop and preserve all source, archive, marker,
database and stage files for explicit recovery; do not delete or fix them to
force activation. The archive has no automatic retention or deletion.
