# repo-harness 0.39.0 publication record

## Release scope

- Release date: 2026-12-05. The release includes `repo-harness` only. #3922 retired `repo-harness-operator-web`; its last version stays `0.38.5`.
- Parent release: `v0.38.5` at `91115a71b16799f0e0a505e6dfa0cae2e56fb837`. Base source: `3712be76319f8b1b95e16717509752d0e5d27b67`. Git lists 23 commits in this range.
- Reason: the owner asked on 2026-12-05 07:38 UTC (project thread) to release now, so that hosts get `archctx` `0.18.6` (#3929, PR #3930) while the Mac mini disk fills. Engine PRs (#3900, #3901) stay out. Open batch PRs go in the next release.
- Version: minor bump, because #3922 changes the operator handshake to Protocol 4 and removes the Operator Web package.
- Changelog: the prep PR adds fragments for the user-visible commits that merged without one. CI, test and projection commits (#3923, #3924, #3906) and the 0.38.5 filing (#3913) have no entry.

| PR | Commit | Change |
|---|---|---|
| [#3917](https://github.com/aimpact-inc/repo-harness/pull/3917) | `c6330e10c` | fix(hook-adapters): pass agy tool calls in a conversation with no workspace |
| [#3919](https://github.com/aimpact-inc/repo-harness/pull/3919) | `1b30493fd` | perf(hook-adapters): run the architecture notice only at SessionStart |
| [#3920](https://github.com/aimpact-inc/repo-harness/pull/3920) | `d59c9d2cc` | fix(hook-adapters): skip deleted agy workspace folders instead of refusing every call |
| [#3921](https://github.com/aimpact-inc/repo-harness/pull/3921) | `fc6b5bdb5` | fix(board): name REST workflow runs by workflow, not run name |
| [#3905](https://github.com/aimpact-inc/repo-harness/pull/3905) | `a58d57ac8` | fix(board): release start marker when Pi review seat exits at startup (#3903) |
| [#3909](https://github.com/aimpact-inc/repo-harness/pull/3909) | `0a5693cb1` | fix(board): reuse REST merge readiness for unchanged open PRs (#3891) |
| [#3908](https://github.com/aimpact-inc/repo-harness/pull/3908) | `5871eae5f` | perf(board): reuse dispatch pool probes and quota read in seat launch (#3896) |
| [#3907](https://github.com/aimpact-inc/repo-harness/pull/3907) | `e8cbdfd78` | feat(locking): allow N concurrent affected slots in host test queue (#3897) |
| [#3912](https://github.com/aimpact-inc/repo-harness/pull/3912) | `aeed47dff` | fix(review): enforce one review and one record per receipt (#3904) |
| [#3910](https://github.com/aimpact-inc/repo-harness/pull/3910) | `2311f75e9` | feat(board): merge every eligible PR with board merge --all (#3895) |
| [#3924](https://github.com/aimpact-inc/repo-harness/pull/3924) | `bdcb3d80d` | test(ci): bound documentation consumer discovery fixture (#3916) |
| [#3911](https://github.com/aimpact-inc/repo-harness/pull/3911) | `a44aa3113` | feat(board): reuse one locked board read per attention watcher window (#3893) |
| [#3922](https://github.com/aimpact-inc/repo-harness/pull/3922) | `37f03a740` | feat(operator): cut over to native protocol 4 and retire operator-web |
| [#3906](https://github.com/aimpact-inc/repo-harness/pull/3906) | `58f8af153` | chore(projection): refresh generated architecture outputs for main@37f03a740742 |
| [#3926](https://github.com/aimpact-inc/repo-harness/pull/3926) | `48b3c41f3` | perf(board): cache closed PR reads and parallelize gh calls (#3892) |
| [#3923](https://github.com/aimpact-inc/repo-harness/pull/3923) | `8deb9399e` | ci: size PR shards to 4x4, cache Windows bun install, and combine OAR legs (#3899) |
| [#3930](https://github.com/aimpact-inc/repo-harness/pull/3930) | `a5f8939c7` | fix(archctx): bump archctx and archctx-contracts to 0.18.6 (#3929) |
| [#3913](https://github.com/aimpact-inc/repo-harness/pull/3913) | `147c74b77` | docs(release): record 0.38.5 publication and fix filing review notes (#3888) |
| [#3918](https://github.com/aimpact-inc/repo-harness/pull/3918) | `8f96384b6` | fix(board): fix rounds rerun only the failing seat; two reviews only on I1/I2; diff sets the Low floor |
| [#3928](https://github.com/aimpact-inc/repo-harness/pull/3928) | `dcf8b72da` | feat(board): wake attention when Required / CI changes (#3894) |
| [#3944](https://github.com/aimpact-inc/repo-harness/pull/3944) | `9a47c1400` | fix(worktrees): support worktree listing on Windows (#3934) |
| [#3946](https://github.com/aimpact-inc/repo-harness/pull/3946) | `99f3d5cde` | fix(windows): resolve setup and quota probe launchers (#3936) |
| [#3949](https://github.com/aimpact-inc/repo-harness/pull/3949) | `3712be763` | fix(windows): use native task and seat process probes (#3933) |

## Upgrade

- Run `rh update` once on each host after installing `0.39.0`. [0.39.0 upgrade instructions](../../docs/CHANGELOG.md#0390---2026-12-05)

## Verification

Local checks ran on 2026-12-05 in a Claude Code on the web container (Linux x86_64, Bun 1.4.4) on commit `69508ce55`.

| Command | Result |
|---|---|
| `git diff --check origin/main...HEAD` | Pass (exit 0) |
| `bun run check:type` | Pass (exit 0) |
| `bun scripts/check-skill-version.ts` | Pass (`repo-harness=0.39.0, template=0.39.0`) |
| `bun scripts/check-changelog-released-sections.ts --base origin/main` | Pass (140 released sections keep their bytes) |
| `bun scripts/check-archimap-links.ts` | Pass (`{"dead":[],"missing":[]}`) |
| `bun scripts/check-released-managed-values.ts` | Pass (matches 116 release tags) |
| `bash scripts/check-context-files.sh` | Pass (`[ContextScan] SAFE`) |
| `bun run check:reference-configs` | Pass (`projection OK: 22 docs`) |

The npm registry returned HTTP 404 for `repo-harness@0.39.0`. The remote `v0.39.0` tag was absent. `Required / CI` and the upgrade rehearsal run on the prep PR. The owner host runs `bun run check:release` on the merged release commit (step 1 of `release-owner-steps.sh run`).

## Owner steps

After the prep PR merges, update the owner's main checkout to the merge commit (`git checkout main && git pull`) and run `bash scripts/release-owner-steps.sh run 0.39.0` on the owner's host. It binds the plan to the merge commit, asks for one `yes`, runs the release checks, publishes `repo-harness` (browser npm login), verifies the package version, then creates and verifies the tag and GitHub Release. The prep PR already records `v0.39.0` in `assets/released-managed-values.v1.json`. [Release process](../../docs/reference-configs/release-deploy.md#owner-release-go)

## Rollback

Before publication, close the prep PR or run `git revert <squash-commit>` after merge. After publication, keep the tag and release a corrective patch.
