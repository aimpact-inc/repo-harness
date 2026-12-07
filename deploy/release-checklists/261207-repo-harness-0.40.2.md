# repo-harness 0.40.2 publication record

## Release scope

- Release date: 2026-12-07. The release includes `repo-harness` only.
- Parent release: `v0.40.1` at `9621f753a5151f79361e451f02f29bd73ccd5e16`. Base source: `a123d2032` (main after PR #4123). Git lists 3 commits in this range, without the prep PR.
- Reason: ship the statusless ADR/template/downstream-SOP contract (#4124), the deterministic `AdrContract` CI rule and `Medium` review floor for `docs/adr/**` PRs (#4125), and per-host `codegraph_retired` ledger markers (#4122, PR #4123).
- Version: patch bump (`0.40.2`), keeping `0.41.0` reserved for #4102 (owner decision 2026-12-07 06:29 UTC).
- Changelog: 3 fragments assembled (`4122.added.md`, plus `4124.changed.md` and `4125.added.md` added in this prep PR), plus the Upgrade subsection.

| PR | Commit | Change |
|---|---|---|
| [#4124](https://github.com/aimpact-inc/repo-harness/pull/4124) | `5a6615d16` | docs(workflow): remove prose status fields and harden downstream ADR lifecycle SOPs |
| [#4125](https://github.com/aimpact-inc/repo-harness/pull/4125) | `3a450d94b` | feat(ci): add deterministic AdrContract rule and raise docs/adr PRs to Medium tier |
| [#4123](https://github.com/aimpact-inc/repo-harness/pull/4123) | `a123d2032` | feat(host-config): record a per-host CodeGraph retirement marker (#4122) |

## Upgrade

- Run `rh update` on each host after installing `0.40.2` to record the durable `codegraph_retired` host-config marker, then run `rh doctor` and confirm `codegraph-retirement` reports `recorded for <host> (0.40.2)`. If `rh doctor` warns `missing retirement marker for: <host>`, fix the entry reported by `rh update` and run `rh update` again (#4122). [0.40.2 upgrade instructions](../../docs/CHANGELOG.md#0402---2026-12-07)
- Run `rh upgrade --scope project --apply` in adopted repositories to refresh unmodified root `AGENTS.md` and `CLAUDE.md` with the in-force ADR lifecycle and conflict-precedence rules; user-edited root files remain preserved (#4124).
- Run `rh rules check AdrContract --base HEAD --all` in full clones of adopted repositories (shallow clones are rejected) to audit `docs/adr/` files for missing `archcontext.adr/v1` frontmatter, invalid `appliesTo` node IDs, prose `status` fields, or stacked `## Amendment` sections (#4125).

## Acceptance environment

- Upgrade rehearsal workflow (`gh workflow run probe.yml --ref chore/release-0.40.2 -f lane=release-rehearsal -f runner=ubuntu-latest`): passed on `chore/release-0.40.2` at `c99bfc43c` ([run 47825702506](https://github.com/aimpact-inc/repo-harness/actions/runs/47825702506)) with `[rehearsal] OK: 0.40.1 -> 0.40.2` and `TARBALL SERVED repo-harness 0.40.2`.
- Consumer architecture smoke: covered by `tests/hook-runtime.test.ts` ("a registry consumer without code facts or a projection manifest gets one architecture line (#850)").

## Verification

Local checks ran on 2026-12-07 on macOS arm64 in `/tmp/repo-harness-wt-release-prep-0.40.2` on the prep branch (`chore/release-0.40.2`).

| Command | Result |
|---|---|
| `git diff --check origin/main...HEAD` | Pass (exit 0) |
| `bun run check:type` | Pass (exit 0) |
| `bun run check:state-boundaries` | Pass (exit 0) |
| `bun run check:cli-manifest` | Pass (exit 0) |
| `bun scripts/check-skill-version.ts` | Pass (`repo-harness=0.40.2, template=0.40.2`) |
| `bun scripts/check-changelog-released-sections.ts --base origin/main` | Pass (exit 0) |
| `bun scripts/check-archimap-links.ts` | Pass (`{"dead":[],"missing":[]}`) |
| `bun scripts/check-released-managed-values.ts` | Pass (exit 0) |
| `bash scripts/check-context-files.sh` | Pass (`[ContextScan] SAFE`) |
| `bun run check:reference-configs` | Pass (`projection OK: 23 docs`) |
| `bun src/cli/index.ts rules check AdrContract --base origin/main --all` | Pass (`7 files, 0 findings, 0 carried`) |

`Required / CI` on the ready head is the CI record. The npm registry has no `repo-harness@0.40.2`, and the remote has no `v0.40.2` tag. Skill eval evidence (`full_test_count`, `dry_run_ratio`, `grader_pass_rate`, `effectiveness_authority`) is unavailable: no skill eval ran for this release.

## Owner steps

After the prep PR merges, on the owner's host in the repo-harness checkout:

```
git fetch origin && RELEASE_REMOTE=origin bash scripts/release-owner-steps.sh run 0.40.2
```

`run` resolves the latest release commit on `origin/main` (the prep PR squash commit or any later same-version amendment), prints the numbered plan bound to that SHA, asks for confirmation, and runs steps 1–6 (worktree setup, `guard`, `npm publish --auth-type=web`, `wait` and `check published`, tag push, GitHub Release, and `check tagged`).

If `run` stops before step 6 passes, follow the continuation rules printed at the top of that saved run plan (or `RELEASE_REMOTE=origin bash scripts/release-owner-steps.sh plan 0.40.2` before publish) instead of pasting unguarded commands or hard-coding the original squash SHA:

- Before `repo-harness@0.40.2` is on npm, if a newer same-version amendment supersedes the bound SHA or `/tmp/repo-harness-wt-release-0.40.2` is at another SHA, remove the stale worktree and regenerate the plan with `git fetch origin && RELEASE_REMOTE=origin bash scripts/release-owner-steps.sh plan 0.40.2` (or rerun `run 0.40.2`).
- Once a publish step may have run, keep the saved plan and its bound SHA (`plan` refuses after publish or tagging): run `bash scripts/release-owner-steps.sh wait repo-harness 0.40.2` first to settle npm, skip steps already done, and run each remaining `&&`-chained step from that plan one at a time, stopping at the first failure.
- Advance to the post-release update (step 7 of the printed plan: `bun add -g repo-harness@0.40.2 --no-cache && rh update --version 0.40.2`) only after step 6 (`bash scripts/release-owner-steps.sh check tagged 0.40.2 <bound-sha>`) passes.

## Rollback

Before publication, close the prep PR or run `git revert <squash-commit>` after merge. After publication, keep the tag and release a corrective patch.
