# repo-harness 0.38.3 publication record

## Release scope

- Release date: 2026-12-01. The release includes `repo-harness` and `repo-harness-operator-web`.
- Parent release: `v0.38.2` at `f835b0ca74ca10b157ca8a9640e654d80bdb6d68`. Base source: `15d4276c4ebd7135bd46f6d8fa7fd54ba6043e5e`. Git lists 14 commits in this range. The merge commits in the PR records match the Git history.

| PR | Commit | Change |
|---|---|---|
| [#3725](https://github.com/aimpact-inc/repo-harness/pull/3725) | `e3ab67d6f` | Record the 0.38.2 released managed values |
| [#3722](https://github.com/aimpact-inc/repo-harness/pull/3722) | `40452ffb9` | Refresh the generated architecture outputs for `main@e3ab67d6f` |
| [#3730](https://github.com/aimpact-inc/repo-harness/pull/3730) | `06ead6ced` | Stop retrying review launches after three releases (`#3728`) |
| [#3731](https://github.com/aimpact-inc/repo-harness/pull/3731) | `0a9d6c057` | Review user-level shell wrapper warnings by hash (`#3729`) |
| [#3732](https://github.com/aimpact-inc/repo-harness/pull/3732) | `ddc595fd3` | Honor an exhausted quota until the provider reset (`#3727`) |
| [#3735](https://github.com/aimpact-inc/repo-harness/pull/3735) | `ac37cd44f` | Keep `python3` inline execution `high` (`#3733`) |
| [#3739](https://github.com/aimpact-inc/repo-harness/pull/3739) | `e622d0ea6` | Bind review seats to the launch argv (`#3737`) |
| [#3736](https://github.com/aimpact-inc/repo-harness/pull/3736) | `9719f84df` | Align the worktree sweep preview prune scope and resolve nested missing checkouts (`#3734`) |
| [#3740](https://github.com/aimpact-inc/repo-harness/pull/3740) | `cbe644696` | Record the lessons retro through `ac37cd44f` (`#3726`) |
| [#3741](https://github.com/aimpact-inc/repo-harness/pull/3741) | `8ab8b4e0a` | Refresh the generated architecture outputs for `main@cbe644696` |
| [#3744](https://github.com/aimpact-inc/repo-harness/pull/3744) | `fa0c88435` | Keep in-use worktrees and ignored data in the legacy cleanup (`#3742`) |
| [#3743](https://github.com/aimpact-inc/repo-harness/pull/3743) | `21c7fefb2` | Add `rh board reap` for finished seats whose managed worktree is gone (`#3738`) |
| [#3745](https://github.com/aimpact-inc/repo-harness/pull/3745) | `2bbefbaac` | Refresh the generated architecture outputs for `main@21c7fefb2` |
| [#3747](https://github.com/aimpact-inc/repo-harness/pull/3747) | `15d4276c4` | Read effective GitHub fetch remotes and require `.git` in the reap scan (`#3746`) |

## Upgrade

- Run `rh update` once on each host after installing `0.38.3`. [0.38.3 upgrade instructions](../../docs/CHANGELOG.md#upgrade)

## Verification

Local checks ran on 2026-12-01 on macOS arm64 with Bun 1.4.3 and Node 24.22.1, on the release prep inputs based on `15d4276c4`.

| Command | Result |
|---|---|
| `git diff --check` | Pass (exit 0) |
| `git diff --check origin/main...HEAD` | Pass (exit 0) |
| `bun run check:type` | Pass (exit 0) |
| `bun scripts/check-skill-version.ts` | Pass (`repo-harness=0.38.3, template=0.38.3`) |
| `bun scripts/check-changelog-released-sections.ts --base origin/main` | Pass (137 released sections keep their bytes) |
| `bun scripts/check-archimap-links.ts` | Pass (`{"dead":[],"missing":[]}`) |
| `bun scripts/check-released-managed-values.ts` | Pass (`assets/released-managed-values.v1.json matches 112 release tags`) |
| `bash scripts/check-context-files.sh` | Pass (`[ContextScan] SAFE`) |
| `bun run check:reference-configs` | Pass (`projection OK: 22 docs`) |
| `bun run test:files tests/hook-runtime.test.ts --test-name-pattern "a registry consumer without code facts or a projection manifest gets one architecture line" --timeout 60000 --max-concurrency 1` | Pass (1 pass, 24 filtered out, 0 fail, 14 assertions) |

The npm registry returned HTTP 404 for `repo-harness@0.38.3` and `repo-harness-operator-web@0.38.3`. The remote `v0.38.3` tag was absent. `Required / CI` runs on the prep PR. The owner runs `bun run check:release` on the merged release commit. Skill eval evidence for this cut is unavailable.

## Acceptance environment

The upgrade rehearsal passed on GitHub-hosted `ubuntu-latest` (`probe.yml`, `release-rehearsal`, branch `release/0.38.3`, commit `753669d6b9e1a70b0685128d1c2f621243a8bfdc`). [Run 46588668943](https://github.com/aimpact-inc/repo-harness/actions/runs/46588668943)

```text
[rehearsal] OK: 0.38.2 -> 0.38.3
TARBALL SERVED repo-harness 0.38.3
TARBALL SERVED repo-harness-operator-web 0.38.3
```

- Consumer architecture smoke passed locally. The real hook entry test in `tests/hook-runtime.test.ts` verified the SessionStart notice and unowned path for a registry consumer with neither code facts nor a projection manifest (#850). One test passed with 14 assertions.

## Owner steps

After the prep PR merges, fetch `origin` and run `bash scripts/release-owner-steps.sh plan 0.38.3`. Keep the printed command list bound to the merge commit. Follow it to run the release checks, publish Operator Web and core in one consecutive step, verify both package versions, then create and verify the tag and GitHub Release. After verification, rebuild the released managed values in a separate Low PR. [Release process](../../docs/reference-configs/release-deploy.md#owner-release-go)

## Publication

Release merge SHA, tag `v0.38.3`, and GitHub Release are pending.

| Order | Name | Shasum | Integrity | File count |
|---|---|---|---|---|
| 1 | `repo-harness-operator-web@0.38.3` | Pending | Pending | Pending |
| 2 | `repo-harness@0.38.3` | Pending | Pending | Pending |

## Rollback

Before publication, close the prep PR or run `git revert <squash-commit>` after merge. After publication, keep the tag and release a corrective patch.
