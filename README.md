<div align="center">

# repo-harness

### Drive agent work from the cloud. Run it on your own machine. Review the PR.

<img src="docs/images/repo-harness-hook-carrot.png" alt="repo-harness hooks leading Codex and Claude forward with repo-local workflow state" width="820">

[![npm version](https://img.shields.io/npm/v/repo-harness.svg)](https://www.npmjs.com/package/repo-harness)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Runtime: Bun](https://img.shields.io/badge/runtime-Bun%20%E2%89%A5%201.4.0-black.svg)](https://bun.sh)
[![Hosts](https://img.shields.io/badge/hosts-Claude%20%C2%B7%20Codex%20%C2%B7%20Antigravity%20%C2%B7%20Pi-6b4fbb.svg)](#supported-hosts)

[English](README.md) | [简体中文](README.zh-CN.md) | [日本語](README.ja.md) | [Français](README.fr.md) | [Español](README.es.md) | [Türkçe](README.tr.md)

[Quick start](#quick-start) · [Cloud and local](#cloud-and-local) · [How it works](#how-it-works) · [Commands](#command-cheat-sheet) · [Usage guide](docs/usage.md) · [Changelog](docs/CHANGELOG.md)

</div>

---

`repo-harness` (`rh`) is the bridge between cloud-first agent development and
your local machine. You drive the work from a Claude cloud thread, often from
a phone or a tablet. Your local machine supplies what the cloud does not have:
your secrets, your signed-in agent CLIs (Claude, Codex, Antigravity, Pi) and
their compute. The GitHub issue and its PR carry the task between the two.

`rh` is a CLI, a set of hooks and a set of skills. It wraps an existing
repository, so agents can do long-running work across sessions, machines and
worktrees. Each change ends as a PR with evidence that a human can review in
minutes. The human job is one decision: **accept the change or not.**

## Why

| Without a harness | With repo-harness |
| --- | --- |
| Context lives in a chat thread and dies with it. | The **GitHub issue and PR** own the task. A new session re-reads them and continues from the next step. |
| The cloud agent cannot reach your keys, your accounts or your other agents. | The **local profile** runs seats in Herdr panes on your machine. The **cloud profile** hands local work to it and fails closed on local-only commands. |
| "Done" means "the agent said it is done." | The PR carries **changed files, executed checks, residual risk and rollback**. Execution evidence and acceptance are separate records. |
| Agents wander outside the repo or read credentials. | **Typed hooks** guard each tool call. A block prints one `[Guard] reason` line and one `Fix:` line. Seats also run in an **OS sandbox**. |

## Quick start

Install Repo Harness Desktop to get the app, Bun, the global `rh` command and user-level Agent integration. Use a Git working tree. macOS and Linux need Bash. Windows needs Git for Windows. The local profile also uses [Herdr](https://herdr.dev/). The installer verifies the platform archive before it changes your installation.

```bash
# 1. Install Desktop and the Agent adapters
curl -fsSL https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/install.sh | sh
```

```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/install.ps1 | iex
```

Rerun the terminal installer to replace Desktop and its bundled CLI. Set
`REPO_HARNESS_VERSION` to pin a release. A release must include the native
archive and its SHA-256 file. If the installer reports a PATH instruction,
apply it before using `rh` in a new shell. Review pending hooks in your Agent.

The default
install has core and every hard-dependency plugin that your host can run. Use
`--plugins <ids>` to set an exact list. `rh update` keeps that list.
[Install profiles](docs/reference-configs/install-profiles.md)

Run `rh update --report-language follow` to install `global-working-rules` and
`harness-workflow` in the selected hosts' user files. The workflow applies only
in repositories with `.ai/harness/policy.json`. Project rules take precedence.
Keep personal instructions outside the markers. Check each host with `rh setup check`.

```bash
# 2. From the root of the repository you want to adopt: preview, then apply
rh init --dry-run   # reports every file it would write; writes nothing
rh init
```

Init ends with a `=== Migration Report ===` and an `--- External Tooling ---`
readiness block. Open an agent in the repo and give it an issue.

> **Upgrade from 0.40.1 or older:** go through 0.40.2 first.
> `bun add -g repo-harness@0.40.2 --no-cache && rh update --version 0.40.2`,
> then install the current release and run `rh update`. A host that skips
> 0.40.2 stops before any write and prints these steps. The current release
> no longer reads the records of a release before 0.38.0.

<details>
<summary><b>What <code>init</code> adds to your repository</b></summary>

From a `rh init --dry-run` on a fresh repository (abridged):

```text
your-repo/
├── .ai/
│   ├── context/capabilities.json       # capability registry, only without archctx
│   └── harness/
│       ├── policy.json                 # repository policy; it also opts the repo in
│       └── workflow-contract.json      # former marker, for hooks of 0.43.0 and earlier
└── .gitignore                          # one managed block appended
```

The repository owns `AGENTS.md`, `CLAUDE.md`, `GEMINI.md` and `package.json`.
Init leaves these files alone. To retire old rules, run `rh update --report-language follow`,
preview with `rh upgrade`, then run `rh upgrade --apply`. The upgrade checks
both blocks on each recorded host. It removes released copies or matching
sections only when Git HEAD and the index hold the worktree bytes.

No helper script, reference document or empty directory is copied in. Repos call
`rh run <helper>` and read shared standards with `rh docs show <doc id>`.
`rh config restore --repo <worktree>` undoes an init.

</details>

> Upgrade, uninstall, Pi and Windows tool pinning are in the
> [usage guide](docs/usage.md#install-in-depth).

## Cloud and local

`rh` keeps two install profiles apart. The install state records the profile,
and each command declares where it runs (`local`, `cloud` or `both`).

| | Local profile (default) | Cloud profile |
| --- | --- | --- |
| Where | Your Mac, Linux or Windows machine | A hosted agent container, for example a Claude cloud thread |
| Install | `rh install` | `rh install --target claude --profile cloud` |
| Hooks | Claude, Codex, Antigravity and Pi adapters | None |
| Plugins | Your selection | `architecture,product` only |
| Herdr and seats | `hc`, Herdr skill, seats, board dispatch, review seats, auto-pilot | Not installed. Local commands fail with `remote_only` |
| GitHub | `gh` with batched GraphQL reads | REST only. `rh publication merge` refuses before any write |
| Secrets | Stay on this machine | Not added to the container |

A cloud session hands local work to your machine through Remote Control, with
the `repo-harness-cloud-bridge` skill. Two commands let the cloud see local
capacity without a connection: `rh capacity publish` writes an hourly
snapshot of the provider quota windows to a private control repository, and
`rh capacity show` reads it over GitHub REST.

```bash
rh commands --json   # every command with its plugin and environment
rh doctor --json     # install-profile.profile and the remote_only list
```

## How it works

```mermaid
flowchart TB
  Owner["Owner<br/><sub>cloud thread · phone</sub>"] --> Issue["GitHub issue<br/><sub>scope · deps · acceptance</sub>"]
  Issue --> Dispatch["rh board dispatch<br/><sub>local machine</sub>"]
  subgraph Seat["Seat in a Herdr pane (Claude · Codex · Antigravity · Pi)"]
    direction LR
    Start["SessionStart hook<br/><sub>effective state + context</sub>"] --> Work["Bounded work<br/><sub>task worktree, OS sandbox</sub>"]
    Work --> Guard["Tool-call guards<br/><sub>I1 credentials · I2 user files</sub>"]
    Guard --> Verify["Typecheck +<br/>affected tests"]
    Verify -->|fail| Work
  end
  Dispatch --> Start
  Verify -->|pass| PR["Pull request<br/><sub>changes · checks · risk · rollback</sub>"]
  PR --> Review["Review seat<br/><sub>when risk requires it</sub>"]
  Review --> Merge["Merge<br/><sub>policy-gated</sub>"]
  Merge --> Closeout["rh board closeout<br/><sub>close seats, remove worktree</sub>"]
  Work -. Stop hook .-> Checkpoint["Evidence checkpoint"]
```

Three layers, each with one owner:

| Layer | What lives there | Owner |
| --- | --- | --- |
| **Task authority** | Scope, claims, status, dependencies, review evidence | The GitHub issue and its PR |
| **Repo context** | `docs/spec.md`, `docs/prds/`, `docs/reference-configs/`, `tasks/lessons.md`, `.ai/context/`, `.ai/harness/` | Your repository (written by `rh init`) |
| **Runtime** | CLI, typed hook handlers, helpers (`rh run <helper>`), skills, seat config | The globally installed package. It is never vendored into your repo |

User-level adapters (`~/.claude/settings.json`, `~/.codex/hooks.json` and the
Antigravity and Pi equivalents) route host events into `repo-harness-hook`.
In a repository that has not opted in, the hook exits silently.

### Seats

A seat is one agent session in a Herdr pane on the local machine. The
orchestrator seat splits a parent issue and dispatches units. Worker seats do
the work in task worktrees. Review seats accept or reject PRs. `rh seats council`
opens up to three read-only council panes for one issue.

- Seats take native routes first: the official `claude`, `codex` and `agy`
  CLIs. `rh seats pool` shows which models this machine can serve.
- Managed seat launches run inside the OS seat sandbox (macOS Seatbelt,
  Linux bwrap and Landlock). `rh seats argv <seat>` prints the exact command.
- `rh quota` reads the rate-limit windows of each provider account, so the
  orchestrator can route work by remaining quota.
- With local auto-pilot on (`rh autopilot start`), the attention watcher
  relays CI failures to worker seats and merges one eligible PR per tick under
  the same merge bar.

### One task, two sessions

A session can end in the middle of a task. The next session, on another day,
host or agent, continues from the branch, the issue and the PR, not from the
old chat. No local handoff file is written:

```mermaid
sequenceDiagram
  autonumber
  participant I as GitHub issue + PR
  participant A as Session A (Codex)
  participant R as Repo files
  participant B as Session B (Claude)
  A->>I: Read scope, claims, linked PRs
  A->>R: Work on a branch, run checks
  A->>I: Push commits, write result and next step in the PR
  Note over A: Session ends (context limit, reboot)
  A-->>R: Stop hook publishes the existing evidence checkpoint
  B->>R: SessionStart emits Effective State<br/>(issue + branch from the branch name)
  B->>I: Re-read issue, latest claim, PR
  B->>R: Continue from the step the PR names
  B->>I: Final checks, risk and rollback in PR
```

## Design principles

- **Cloud first, local for trust.** The owner drives from the cloud. Secrets,
  accounts and agent compute stay on the local machine. Each command declares
  where it runs. A command for one profile fails closed in the other.
- **Files over chat.** Durable truth lives in the issue, the PR and repo files.
  Chat history, transcripts and agent memory are caches.
- **Evidence over narration.** A passing check proves that a command ran.
  Acceptance is a separate receipt. Reviewers read the PR description first,
  then the diff and the trace.
- **Guards, not decisions.** Hooks guard tool calls and load context. They
  never make product decisions, merge, publish or bypass review.
- **One source per rule.** Each rule, route and command list has one
  authority in code. `rh commands --json` and `rh doctor` read it; docs do not
  copy it.

## What you get

| | |
| --- | --- |
| **Session continuity** | The branch names the issue. The issue and PR carry scope and the next step, so any agent continues without the original chat. |
| **Cloud and local profiles** | One CLI with a recorded profile. Local-only commands fail closed in the cloud with `remote_only`. |
| **Seats** | Orchestrator, worker, review and council seats in Herdr panes, with native routes and the OS seat sandbox. |
| **Safety hooks** | `CredentialGuard` (I1), `UserFileGuard` (I2), `RecursiveDeleteGuard`, `EditScopeGuard`, `SeatEditScopeGuard`, `ApplyPatchScopeGuard`, `WindowsCommandGuard`. |
| **Issue board** | `rh board` reads a parent issue, dispatches ready units, starts reviews, merges eligible PRs and closes out seats and worktrees. |
| **Acceptance review** | A read-only review seat checks the PR head; receipts publish as acceptance claims and records. |
| **Architecture context** | ArchContext projection, module review prompts, slices, fitness rules and measured refactor findings. |
| **Operator console and desktop app** | A loopback-only board for tasks, repos, agents, skills, hooks and architecture, in a browser or a native desktop app. |
| **MCP sidecar** | A local MCP client reads real repo state and writes PRDs, with no source-code write access by default. |

## Command cheat sheet

| Goal | Command |
| --- | --- |
| Install or reconcile the global runtime | `rh install` · `rh update` |
| Install in a cloud container | `rh install --target claude --profile cloud` |
| Read-only health check | `rh doctor` · `rh setup check` · `rh status` |
| List every command and where it runs | `rh commands --json` |
| Adopt a repository | `rh init --dry-run` → `rh init` |
| Run a workflow helper | `rh run <helper>` |
| Read a parent issue board | `rh board --parent <n> --json` · `rh board parents --json` |
| Dispatch and review on the local machine | `rh board dispatch --parent <n>` · `rh board review` |
| Clean up after a merge | `rh board closeout --pr <n>` |
| Ask the owner without blocking | `rh ask "<question>" --boundary ordinary` |
| Seats and quota | `rh seats pool` · `rh seats argv <seat>` · `rh quota` |
| Capacity snapshot for the cloud | `rh capacity publish` (local) · `rh capacity show` |
| Local auto-pilot | `rh autopilot start\|stop\|status` |
| Acceptance review | `rh board review` · `rh review publish\|collect` ([details](docs/usage.md#persistent-acceptance-review)) |
| Merge an accepted PR | `rh publication merge` ([policy](docs/control-bot-boundary.md#bot-modes-and-merge)) |
| Architecture facts and review prompt | `rh arch module list --json` · `rh arch module review-prompt <capability> --json` |
| Refactor findings | `rh arch refactor recommendations` · `rh arch refactor decide <id> accept\|defer\|reject --reason "…"` |
| Local console | `rh operator serve` |
| Worktrees | `rh worktrees list` → `rh worktrees clean --ids … --expected-digest …` |
| MCP sidecar | `rh mcp serve --repo . --profile planner` · `rh mcp doctor --repo .` |
| Reference docs | `rh docs list` · `rh docs show harness-overview` |
| Remove leftovers or uninstall | `rh upgrade [--apply]` · `rh uninstall --dry-run` |

## Reviewing agent work

Start with the PR description: goal, scope, changes, commands that passed,
external acceptance, residual risk and rollback. Then read the diff, then the
latest run trace. Accept only when checks pass and external acceptance is
`pass`, `not_required` or an explicit override.

| Agents read first | Humans review first |
| --- | --- |
| The current prompt and referenced files | PR description |
| `AGENTS.md` / `CLAUDE.md` | Changed files and diff |
| The GitHub issue and PR | Verification records and run trace |
| Latest claim status on the issue | Residual risk and rollback |

When a summary disagrees with the issue, the PR or the checks, the source
artifacts win.

Execution evidence and acceptance are separate authorities. A green check is
not an approval, and a reviewer record is not a merge permission:

```mermaid
flowchart LR
  Checks["Checks ran<br/><sub>execution evidence</sub>"] --> Receipt
  Review["Acceptance review<br/><sub>pass · not_required · override</sub>"] --> Receipt
  Receipt["Acceptance receipt<br/><sub>bound to the final content</sub>"] --> Gate{"Base-branch policy<br/>acceptance_merge = on?"}
  Gate -->|yes| Merge["publication merge"]
  Gate -->|no| Human["Human merges"]
```

## Operator console and desktop app

`rh operator serve` starts a local board on loopback only. It shows what needs
you, what to continue, stage counts and today's merges across every
registered repository. The desktop app in [`desktop/`](desktop/README.md)
starts the same server and shows it in a native window on macOS, Windows and
Linux.

<img src="docs/images/operator-console/console-home.png" alt="repo-harness operator console home page with Needs you, Continue, Stages and Today panels" width="900">

The document viewer reads committed files. Change product intent and decisions
through a PR. In Environment, configure enabled runtimes and review assignments.
Run `rh update` to migrate retired document settings. See the
[usage guide](docs/usage.md#local-operator-console).

## Skills

All hosts get the same skill names, unless the table names a host. **Bot**
skills choose scope, workers and acceptance. **Worker** skills carry out
assigned steps.

| Skill | Group | Purpose |
| --- | --- | --- |
| `repo-harness` | Bot | Route explicit harness actions |
| `repo-harness-check` | Bot | Plan scoped work, review plans, assess recorded checks |
| `repo-harness-product` | Bot | PRD drafting and Goal preparation |
| `repo-harness-issue-flow` | Bot | Issue and PR driven multi-agent development: split, dispatch, follow CI |
| `repo-harness-orchestrator` | Bot | Start the orchestrator seat (Claude, Antigravity) |
| `repo-harness-seat-handoff` | Bot | Write the handoff of the current orchestrator seat (Claude, Antigravity) |
| `repo-harness-cloud-bridge` | Bot | Cloud profile: map available and `remote_only` commands, hand off to the local machine (Claude) |
| `repo-harness-ship` | Bot | Explicit-only publication and cleanup decisions |
| `repo-harness-sharpen` | Bot | Explicit-only prompt sharpening: deeper, not bigger |
| `repo-harness-reframe` | Bot | Explicit-only problem reframing: domain terms and analogies |
| `repo-harness-autopilot` | Bot | Explicit-only local auto-pilot start, stop, status and watcher check |
| `repo-harness-cross-review` | Bot | Persistent deep-reasoner acceptance review in Herdr |
| `obsidian-memory` | Bot | Explicit-only memory recall or persistence |
| `repo-harness-setup` | Worker | Install, migration, repair or scaffold |
| `repo-harness-test` | Worker | Source tests and real fixtures |
| `repo-harness-architecture` | Worker | Explicit-only model, projection or diagram work |
| `repo-harness-archimap` | Worker | Refresh the architecture map `docs/architecture/archimap.html` |
| `windows-python-first` | Worker | Native Windows file and shell work through Python |

The manifest at `assets/skill-commands/manifest.json` is the source of truth.
`merge-gate` is a CLI judge and has no packaged SKILL.md. `hooks-init` and
`docs-init` are internal init steps, not public commands. More in the [usage guide](docs/usage.md#skills).

## Supported hosts

`src/cli/hook/route-registry.ts` owns the hook routes. `rh status` shows the
route coverage of each host.

| Host | Hook routes | Notes |
| --- | --- | --- |
| **Claude** | 7, via `~/.claude/settings.json` | Session context, edit, bash, subagent, question and Stop. No hooks on the cloud profile |
| **Codex** | 5, via `~/.codex/hooks.json` | Session context, edit (`apply_patch`), subagent context and Stop. Trust the hooks in Codex with `/hooks` |
| **Antigravity** | 7, via `rh install --target antigravity` | Adds the seat tool-scope guard |
| **Pi** | 6 | Optional. Registered when `pi` is on `PATH` |

## What repo-harness is not

- Not a hosted agent gateway, product runtime or database service.
- Not a way around provider terms: rh refuses a seat that routes a Claude or
  Antigravity model through a third-party gateway.
- Not a replacement for your repo's build, test, deploy or release process.
- Not vendored: downstream repos call `rh run <helper>`. No helper scripts are
  copied into them.

## Documentation

| Topic | Where |
| --- | --- |
| Install in depth, update, upgrade cleanup, uninstall, rollback | [`docs/usage.md`](docs/usage.md) |
| Install profiles, plugins and the cloud profile | [`install-profiles.md`](docs/reference-configs/install-profiles.md) |
| Harness overview: flow, roles, tools | [`harness-overview.md`](docs/reference-configs/harness-overview.md) |
| Hook routes, guards and debugging | [`hook-operations.md`](docs/reference-configs/hook-operations.md) |
| Agentic development flow (P1/P2/P3, PRDs) | [`agentic-development-flow.md`](docs/reference-configs/agentic-development-flow.md) |
| Bot integration and merge policy | [`control-bot-boundary.md`](docs/control-bot-boundary.md) |
| `rh` command allowlist for Claude Code | [`rh-command-allowlist.md`](docs/reference-configs/rh-command-allowlist.md) |
| MCP sidecar | [`general-repo-mcp.md`](docs/reference-configs/general-repo-mcp.md) |
| External tooling (Herdr, Mermaid) | [`external-tooling.md`](docs/reference-configs/external-tooling.md) |
| Architecture map | [`docs/architecture/archimap.html`](docs/architecture/archimap.html) |
| Product spec | [`docs/spec.md`](docs/spec.md) |

## Contributing

```bash
git clone https://github.com/aimpact-inc/repo-harness.git ~/Projects/repo-harness
cd ~/Projects/repo-harness && bun src/cli/index.ts update
bun run check:ci   # the single CI-equivalent gate
```

Hook handlers live in `src/cli/hook/`, helpers in `scripts/`, canonical
reference docs in `assets/reference-configs/` (projected into
`docs/reference-configs/`). Each PR adds one changelog fragment under
`docs/changelog.d/`. See the [maintainer reference](docs/usage.md#maintainer-reference)
for release lanes and skill sync.

## Built on

| Tool | Used for |
| --- | --- |
| [herdr](https://herdr.dev/) (`hc`) | Peer-terminal runtime on the local machine: seats, notices, the acceptance reviewer |
| `mermaid` | Authoring and readability review for architecture diagrams |
| ArchContext (`archctx`) | The architecture model, projection and code facts behind `rh arch` |

None of these are vendored into your repository. See
[external tooling](docs/reference-configs/external-tooling.md) for how each is installed.

## Release & license

- npm: `repo-harness@0.45.0` · workflow stamp `repo-harness@0.45.0+template@0.45.0`
- History: [`docs/CHANGELOG.md`](docs/CHANGELOG.md)
- License: MIT — see [`LICENSE`](LICENSE)
