---
schemaVersion: archcontext.adr/v1
title: Repository settings and state live under the harness home, not in the repository
decidedAt: 2026-12-22
appliesTo:
  - capability.workflow-engine.workflow-state
  - capability.workflow-engine.contract-assets
  - capability.public-surface.adoption
  - capability.runtime-harness.global-runtime-reconciliation
---

# ADR-0009: Repository settings and state live under the harness home, not in the repository

## Context

A standard `rh init` of an empty repository plans 62 operations: 27 directories,
34 files and one `.gitignore` block. Fourteen of the files are empty
placeholders. The checkout then also collects run records, evidence and logs. The
primary checkout of this repository holds 151 MB under `.ai/`.

The local state of one repository is in five places:

- `<repo>/.ai/harness/`
- `<repo>/.repo-harness/`
- `<git common dir>/repo-harness/`
- `~/.repo-harness/config/repos/<key>/` and `~/.repo-harness/gates/<key>/`
- `~/.repo-harness/{lifecycle,board,projection-writer,operator}/`, each with its
  own repository key

A person cannot tell which file owns a setting, and no single directory shows or
removes what repo-harness knows about one repository.

## Decision

### Three scopes

| Scope | Location | Holds |
| --- | --- | --- |
| Global | `~/.repo-harness/config.json` | Settings of the person and the machine: seats, agents, security, architecture provider. |
| Repository, local | `~/.repo-harness/repos/<key>/` | Settings and state of one repository on this machine. |
| Repository, tracked | `<repo>/.ai/harness/policy.json` | Only facts that the team shares and that a reader takes at a git ref. |

Each key has one scope. No scope overlays another, and no reader falls back from
one scope to another.

The account-level `registered-repos.json` owns this developer's explicit
repository registrations and revisions. `rh fleet` operates on those rows;
registering a checkout or pruning a row does not scan a workspace, delete
repository files, or change shared GitHub issue/PR authority. The registry
effects own normalization, locking and expected-revision checks.

A key belongs in the tracked file only when one of these is true:

- CI or the merge executor reads it at a base commit, so a pull request cannot
  change the rule that measures it.
- Two clones of the repository must give the same answer.

Everything else goes to the local repository scope, or to the global scope when it
does not change between repositories.

### Repository directory

`<key>` is `hostConfigRepositoryKey`: the SHA-256 of the git common directory. All
worktrees of one clone share it, and the managed-entry ledger already uses it.

```text
~/.repo-harness/repos/<key>/
  config.json                  local settings of this repository
  ledger.json                  managed host entries, from config/repos/<key>/
  state/                       autopilot, last dispatch, digest and timer state
  artifacts/                   operator pages and seat input files
  worktrees/<worktree key>/    runs, evidence, checks, failures, gates
```

`<worktree key>` is `gatesDirectoryName`: the SHA-256 of the worktree root. The
evidence log stays one log for each worktree.

A seat sandbox can write `state/`, `artifacts/` and its own worktree directory of
its own repository. It cannot write `config.json` or `ledger.json`, or the
directory of another repository. `repoHarnessHome` resolves the root for every
reader and writer, so `REPO_HARNESS_HOME` moves all of it.

### Placement of the current files

| Current path | Target | Reason |
| --- | --- | --- |
| `.ai/harness/policy.json`: `publication`, `rules`, `review`, `worktree_strategy`, `security.reviewed_findings`, `internal_pr_authors`, `context.capability_source`, `documentation.language`, `project_profile`, `operations.deploy_sql`, `external_sources`, `minimum_harness_version` | Stays tracked | Read at a git ref, or the same for every clone. |
| `.ai/harness/policy.json`: `external_tooling.agent_fleet` | Removed | The fleet belongs to the host: `rh install` and `rh update` install the packaged list. No other registered repository set the keys, and the list equaled the packaged one. |
| `.ai/harness/policy.json`: `information_lifecycle.retention` | `repos/<key>/config.json` | It sets how long one machine keeps files. It moves with the directories that it governs. |
| `.ai/harness/policy.json`: `tasks.research_dir`, `context.map_file`, `harness.runs_dir`, `planning.pending_orchestration_file` | Removed | All 12 registered policies hold the default or no value, and other writers hard-code the same paths. |
| `.ai/harness/workflow-contract.json` | Writer retired; existing consumer copies preserved pending cleanup | `policy.json` is the opt-in marker and holds `minimum_harness_version`. Hooks installed by 0.43.0 and earlier test only the old file and exit without a guard when it is absent, also on the host of a teammate who did not update. The edit and shell guards refuse a repository that has only the old file and name `rh init --repo <path>`, because a package update changes the hook before any command can migrate the repository. |
| `.ai/context/capabilities.json` | Stays tracked, only for `capability_source: registry` | The capability authority of repositories without archctx. |
| `.ai/context/context-map.json`, `.ai/harness/brain-manifest.json` | Removed | No reader. The capability authority holds the same data. |
| `.ai/context/capability-source-map.json` | Not written by `init` | Nothing writes it since `rh capability` was removed. |
| `.ai/harness/{runs,evidence,checks,failures,events.jsonl}` | `repos/<key>/worktrees/<worktree key>/` | Local run state. |
| `.gitkeep` placeholders, an empty `events.jsonl`, `failures/latest.jsonl` | Removed | A writer makes its own directory and file. |
| `.repo-harness/artifacts`, `.repo-harness/<seat input>` | `repos/<key>/artifacts/` | Local files. `rh` creates no `.repo-harness/` in a repository. |
| `<git common dir>/repo-harness/*` | `repos/<key>/state/` | One place for local state. |
| `~/.repo-harness/config/repos/<key>`, `~/.repo-harness/gates/<key>` | `repos/<key>/` | One directory for each repository. |
| `docs/reference-configs/*.md` copies, `.claude/templates/*`, `docs/spec.md`, `docs/researches/README.md`, `tasks/lessons.md`, `deploy/**` placeholders | Not written by `init` | The package holds the reference documents and the templates. A project makes a file when it has content for it. |
| `CLAUDE.md`, `AGENTS.md`, `GEMINI.md` at the repository root | Repository-owned | rh writes no rules here. The user-level `harness-workflow` block applies only when the repository has `.ai/harness/policy.json`. The project's rules win. |
| `package.json` | Repository-owned | `rh init` leaves the scripts and the publication setting to the project. Existing scripts can have CI callers. |

`rh init` writes `policy.json`, the managed block of `.gitignore` and, for a
registry repository, `capabilities.json`. It no longer generates the former
`workflow-contract.json` marker. It leaves `package.json`
and all root context files unchanged.

### Repository write and recovery boundary

Adoption previews and applies the same operation model. `planAdoption` reads
without writing; `applyAdoptionPlan` preflights then rechecks expected absence
or content identity under its target lock. Repository ledger writers share the
runtime transaction lock. A recorded apply stops at the first failed operation
and rolls back only effects it owns, preserving changed entries and unresolved
backups rather than overwriting later user edits. Retirement of a tracked file
requires matching index bytes and the exact committed-seed proof when the
operation requires it; a staged edit keeps both the file and its index entry.
Failure recovery restores the exact original index entry, not the current
working-tree bytes. `rh config restore --repo` is the
recorded recovery entrypoint, not a historical transaction-manifest reader.

The policy reader decodes the tracked file without a persistent state mirror;
`updatePolicy` uses the same hash-checked write boundary. Outside Git, adoption
requires an explicit project target and may only create new entries (no ledger
exists to undo edits). HOME, subdirectory writes within a worktree, and
self-host apply remain refused at their existing boundaries. These contracts
are implemented by `src/effects/fs-transaction.ts`,
`src/effects/state/policy-update.ts` and the adoption CLI, not by a second
workflow-state store.

### Migration

Each slice moves one row group. The slice changes the writer and all readers
together and removes the old path. `rh init` and `rh upgrade --registered --apply`
move the existing files of a repository one time. They refuse a file that does not
match its recorded identity or a released value, and report that file.
After a copy to the vault, rh replaces or removes text between its own balanced
markers without an identity match. `rh update`
changes no repository; it reports the repositories that have pending changes.
No release reads two locations.

Order:

1. Remove the four relocatable path keys from the policy schema.
2. Make `policy.json` the opt-in marker of the hook adapters. Stop writing placeholders, projections
   and copies. `rh upgrade` removes only bytes that a release wrote, and a
   generated file only when Git HEAD holds the same bytes.
3. Add `repos/<key>/` with its sandbox grant. Move the ledger, the gates and the
   git common directory state.
4. Move `.repo-harness/` pages and seat input files.
5. Move runs, checks, failures and evidence, with the policy section that sets their retention. CI writes JUnit files to its own
   temporary directory.
6. Remove the agent fleet keys from the policy schema.
7. Retire the former marker writer in `rh init`. The minimum supported host hook version for policy-only projects is 0.44.0; hosts on earlier releases must run `rh update` and start a fresh session. Keep the marker-only refusal and historical hook recognizer for manual recovery, not as a second opt-in. Existing consumer copies remain until every host can serve a policy-only repository and their ownership is verified.
8. Install `harness-workflow` beside `global-working-rules` on each selected
   host before retiring the repository copies and the package manifest writes.
   Require balanced blocks on every recorded host before removing released
   root rules. Keep project text and existing package settings. Ship both
   changes in the same release.

Slices 3 and 4 touch files that the Supervisor work
([ADR-0008](ADR-0008-seat-mailbox-supervisor.md)) changes. Start each one after
the open Supervisor change on the same files is merged.

## Consequences

- The Environment page can show a repository from one directory, and unregistering
  a repository can name everything that stays on the machine.
- A new clone, or a clone moved to another path, has a new key and starts with
  empty local settings. The tracked policy still applies.
- A worktree removal no longer removes its run records. Retention must also
  delete the directories of worktrees that git no longer lists.
- A tool that reads `.ai/harness/runs` directly must use the `rh` command that
  prints the path.
