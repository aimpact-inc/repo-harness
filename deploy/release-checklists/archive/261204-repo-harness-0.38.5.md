# repo-harness 0.38.5 publication record

## Release scope

- Release date: 2026-12-04. The release includes `repo-harness` and `repo-harness-operator-web`.
- Parent release: `v0.38.4` at `aed8560ea11de8a9d499971541c66401c1ffda85`. Base source: `543df62e7254ccab5c953ed5f490ff561d2bda5b`. Git lists 41 commits in this range. The merge commits in the PR records match the Git history.
- Changelog gap: 10 changelog fragments existed at `373d8b046`. The prep PR adds one for #3827 (PR #3834), the reason for this release, and one entry for #3880 (PR #3883, first REST slice, merged after the first prep head). The other commits in this range have no fragment, so `## [0.38.5]` does not list them.

| PR | Commit | Change |
|---|---|---|
| [#3772](https://github.com/aimpact-inc/repo-harness/pull/3772) | `446131d7c` | chore(release): record 0.38.4 released managed values |
| [#3778](https://github.com/aimpact-inc/repo-harness/pull/3778) | `9c46db6ac` | fix(board): let independent PRs pass parked dependencies (#3776) |
| [#3775](https://github.com/aimpact-inc/repo-harness/pull/3775) | `21095a1bc` | fix(board): keep auto-pilot moving past parked items (#3773) |
| [#3783](https://github.com/aimpact-inc/repo-harness/pull/3783) | `9c01f87ac` | fix(seats): let peers release open reset requests (#3779) |
| [#3787](https://github.com/aimpact-inc/repo-harness/pull/3787) | `edb279b63` | feat(quota): read Antigravity account usage (#3784) |
| [#3785](https://github.com/aimpact-inc/repo-harness/pull/3785) | `91527215b` | fix(board): surface free auto-pilot worker slots (#3780) |
| [#3790](https://github.com/aimpact-inc/repo-harness/pull/3790) | `dad8e1764` | chore(projection): refresh generated architecture outputs for main@91527215b7d0 |
| [#3791](https://github.com/aimpact-inc/repo-harness/pull/3791) | `0c6da92ff` | Support native Antigravity for the primary gatekeeper |
| [#3792](https://github.com/aimpact-inc/repo-harness/pull/3792) | `a8f92d07f` | feat(seats): offer agy models and add a light gatekeeper (#3781) |
| [#3801](https://github.com/aimpact-inc/repo-harness/pull/3801) | `cb544c44c` | feat(seats): offer native Astra and default advisor to Neon xhigh (#3793) |
| [#3803](https://github.com/aimpact-inc/repo-harness/pull/3803) | `2c756b4c3` | feat(board): narrow auto-pilot owner park and support SHA-bound park release (#3788) |
| [#3804](https://github.com/aimpact-inc/repo-harness/pull/3804) | `207d31591` | feat(board): event-driven advisor-timer, board-SSOT plan delivery, and bounded advisor_in_reset (#3794) |
| [#3802](https://github.com/aimpact-inc/repo-harness/pull/3802) | `712ead438` | feat(hook-adapters): transcript_bytes-only reset, deny schedule, allow agy research subagent, and enforce cross-host edit scope (#3795) |
| [#3807](https://github.com/aimpact-inc/repo-harness/pull/3807) | `9527380a8` | fix(review): include writer attribution and bind receipt sessions (#3805) |
| [#3812](https://github.com/aimpact-inc/repo-harness/pull/3812) | `4bb6a0fff` | feat(board): resilient hcEvents attention watcher, stage-seat A22, cross-seat escalation, and R9 (#3796) |
| [#3817](https://github.com/aimpact-inc/repo-harness/pull/3817) | `c469ec90e` | fix(board): restore I2 ship-worktrees owner-park paths and claimed manual reset blocking (#3813, #3814) |
| [#3818](https://github.com/aimpact-inc/repo-harness/pull/3818) | `1fd496444` | fix(board): list open review-publish thread IDs in delta review packets (#3789) |
| [#3815](https://github.com/aimpact-inc/repo-harness/pull/3815) | `ce1828185` | feat(board): prefix-safe advisor CLI, board-SSOT posts, and advisor_plan/decision projection (#3797) |
| [#3822](https://github.com/aimpact-inc/repo-harness/pull/3822) | `5a356fd8a` | perf(git): deduplicate per-call Git identity spawns (#3754) |
| [#3808](https://github.com/aimpact-inc/repo-harness/pull/3808) | `9ecf36706` | docs(issue-flow): sync skills, reference configs, and root rules for board-SSOT, batching, and transcript_bytes-only reset (#3798) |
| [#3835](https://github.com/aimpact-inc/repo-harness/pull/3835) | `73bcbceb2` | fix(board): workers waiting for CI or review do not hold live slots (#3831) |
| [#3834](https://github.com/aimpact-inc/repo-harness/pull/3834) | `2316da406` | fix(board): auto-pilot reviews a Medium PR with one cross-family seat and keeps the round-1 carry (#3827) |
| [#3851](https://github.com/aimpact-inc/repo-harness/pull/3851) | `4bfd0b59e` | feat(tools): recommend optional Cua Driver for computer use |
| [#3811](https://github.com/aimpact-inc/repo-harness/pull/3811) | `deb5cd6e4` | chore(projection): refresh generated architecture outputs for main@4bfd0b59ebf2 |
| [#3832](https://github.com/aimpact-inc/repo-harness/pull/3832) | `786b6668c` | feat(publication): add single-confirmation release run and weekly release-train cadence (#3821) |
| [#3845](https://github.com/aimpact-inc/repo-harness/pull/3845) | `79d013f6f` | chore(release): bind pending managed-values ledger and release tags to version prep |
| [#3850](https://github.com/aimpact-inc/repo-harness/pull/3850) | `5203d7bb9` | feat(board): deliver issue-change advisor ticks, standalone auto-intake, and dispatch-order enforcement |
| [#3852](https://github.com/aimpact-inc/repo-harness/pull/3852) | `c516f3388` | feat(board): owner_question timed defaults, default bundling, and R9 sequential direct merge (#3820, #3823, #3824) |
| [#3853](https://github.com/aimpact-inc/repo-harness/pull/3853) | `1f5403911` | feat(board): board-fingerprint unchanged skip, auto-pilot stall escalation, and doctor skip reporting (#3828, #3829) |
| [#3857](https://github.com/aimpact-inc/repo-harness/pull/3857) | `e899d6f24` | chore(projection): refresh generated architecture outputs for main@1f5403911ac8 |
| [#3858](https://github.com/aimpact-inc/repo-harness/pull/3858) | `e3c2ae799` | feat(ci,board): run fast checks on draft PRs and defer full CI until review passes |
| [#3860](https://github.com/aimpact-inc/repo-harness/pull/3860) | `89adcb485` | feat(board): add owner inbox, morning/evening digest, and human-channel immediate push gating (#3819) |
| [#3865](https://github.com/aimpact-inc/repo-harness/pull/3865) | `d27f14a04` | chore(projection): refresh generated architecture outputs for main@89adcb485bd1 |
| [#3872](https://github.com/aimpact-inc/repo-harness/pull/3872) | `7a7e2c3af` | feat(board,review): add offline review-input packet and round-3 fix checks (#3861, #3862) |
| [#3868](https://github.com/aimpact-inc/repo-harness/pull/3868) | `3c1f77105` | feat(board): enforce PR acceptance checklist and scope growth gates before review (#3863, #3864) |
| [#3876](https://github.com/aimpact-inc/repo-harness/pull/3876) | `fa448bdaf` | feat(install): add the cloud install profile for hosted agent containers (#3875) |
| [#3874](https://github.com/aimpact-inc/repo-harness/pull/3874) | `dd22535ce` | fix(arch): add daily rolling projection publish window and harden release flush (v6) |
| [#3877](https://github.com/aimpact-inc/repo-harness/pull/3877) | `0bffd8301` | chore(projection): refresh generated architecture outputs for main@fa448bdafada |
| [#3881](https://github.com/aimpact-inc/repo-harness/pull/3881) | `a541156a8` | docs(issue-flow): split gh-only coordinator path from Herdr seats (#3879) |
| [#3882](https://github.com/aimpact-inc/repo-harness/pull/3882) | `373d8b046` | Add repo-harness-cloud-bridge skill and cloud-profile skill selection (#3878) |
| [#3883](https://github.com/aimpact-inc/repo-harness/pull/3883) | `543df62e7` | fix(board): read board parents, board read and publication merge over REST (#3880) |

## Upgrade

- Run `rh update` once on each host after installing `0.38.5`. On a Claude Code on the web container, install with `rh install --target claude --profile cloud`. [0.38.5 upgrade instructions](../../docs/CHANGELOG.md#0385---2026-12-04)

## Verification

Local checks ran on 2026-12-04 in a Claude Code on the web container (Linux x86_64, Bun 1.4.4, Node 22.23.5) on commit `ac2862334`.

| Command | Result |
|---|---|
| `git diff --check origin/main...HEAD` | Pass (exit 0) |
| `bun run check:type` | Pass (exit 0) |
| `bun scripts/check-skill-version.ts` | Pass (`repo-harness=0.38.5, template=0.38.5`) |
| `bun scripts/check-changelog-released-sections.ts --base origin/main` | Pass (139 released sections keep their bytes) |
| `bun scripts/check-archimap-links.ts` | Pass (`{"dead":[],"missing":[]}`) |
| `bun scripts/check-released-managed-values.ts` | Pass (`assets/released-managed-values.v1.json matches 115 release tags`) |
| `bash scripts/check-context-files.sh` | Pass (`[ContextScan] SAFE`) |
| `bun run check:reference-configs` | Pass (`projection OK: 22 docs`, `sha256:30180b122c3cad13d9fb5b3cf53e67a356fb549f4405f0cf16ad7d86bf788774`) |

The npm registry returned HTTP 404 for `repo-harness@0.38.5` and `repo-harness-operator-web@0.38.5`. The remote `v0.38.5` tag was absent. `Required / CI` runs on the prep PR. The owner host runs `bun run check:release` on the merged release commit (step 1 of `release-owner-steps.sh run`). Skill eval evidence for this cut is unavailable. The consumer architecture smoke did not run for this cut.

## Acceptance environment

The upgrade rehearsal passed on GitHub-hosted `ubuntu-latest` (`probe.yml`, `release-rehearsal`, branch `claude/project-thread-dnk564`) on both prep heads: commit `6566802b1c7313325e0acc0fd86fbda055eec2fa` ([run 47326299397](https://github.com/aimpact-inc/repo-harness/actions/runs/47326299397)) and the merged-base head `1a206b1d4fa1aafb5cf2e01d067aea9e864972de` ([run 47330391675](https://github.com/aimpact-inc/repo-harness/actions/runs/47330391675)).

```text
[rehearsal] OK: 0.38.4 -> 0.38.5
TARBALL SERVED repo-harness 0.38.5
TARBALL SERVED repo-harness-operator-web 0.38.5
```

## Owner steps

After the prep PR merges, update the owner's main checkout to the merge commit (`git checkout main && git pull`; a fetch alone leaves the `v0.38.4` script without `run`) and run `bash scripts/release-owner-steps.sh run 0.38.5` on the owner's host. It binds the plan to the merge commit, asks for one `yes`, runs the release checks, publishes Operator Web and core in one consecutive step (browser npm login), verifies both package versions, then creates and verifies the tag and GitHub Release. The prep PR already records `v0.38.5` in `assets/released-managed-values.v1.json`, so no follow-up ledger PR is needed. [Release process](../../docs/reference-configs/release-deploy.md#owner-release-go)

## Publication

Release merge SHA: `91115a71b16799f0e0a505e6dfa0cae2e56fb837` ([#3889](https://github.com/aimpact-inc/repo-harness/pull/3889), merged 2026-12-04 13:41 UTC). Tag `v0.38.5` names that commit. GitHub Release: [v0.38.5](https://github.com/aimpact-inc/repo-harness/releases/tag/v0.38.5). The owner reported the publication at 2026-12-04 14:58 UTC; the values below are from the public npm registry.

| Order | Name | Shasum | Integrity | File count |
|---|---|---|---|---|
| 1 | `repo-harness-operator-web@0.38.5` | `71841acff174774472c1a30cc4086795e863c257` | `sha512-uiUAhjispEMk0CNJS+x1V8oDQrBp6kMSBaYocCg5b97e6303rFilmw9ndy5SM9EhSi3PabXNZQHXAcmTtMEJKg==` | 129 |
| 2 | `repo-harness@0.38.5` | `b73670d2e7bb8aac5e76a5fd74936effb27ced4c` | `sha512-kkuk2Q9dyngQ8FuiI7WI9eeehbt7L0RJdlyFF5oI+TH7SHb7B+l67GWzHAcGncfnpGH2j1WMhqvkGTF58E6Rig==` | 924 |

## Rollback

Before publication, close the prep PR or run `git revert <squash-commit>` after merge. After publication, keep the tag and release a corrective patch.
