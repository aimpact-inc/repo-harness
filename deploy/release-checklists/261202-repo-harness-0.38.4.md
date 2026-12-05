# repo-harness 0.38.4 publication record

## Release scope

- Release date: 2026-12-02. The release includes `repo-harness` and `repo-harness-operator-web`.
- Parent release: `v0.38.3` at `003c38e6c51bbebb4c47756eafa59c71d3894418`. Base source: `76db50689df6e3181d0c7b16ac7eac41b461bc25`. Git lists 8 commits in this range. The merge commits in the PR records match the Git history.

| PR | Commit | Change |
|---|---|---|
| [#3753](https://github.com/aimpact-inc/repo-harness/pull/3753) | `fea66b066` | Record the 0.38.3 released managed values |
| [#3751](https://github.com/aimpact-inc/repo-harness/pull/3751) | `b2667e065` | Stop the tarball install smoke from starting `herdr-core` (`#3748`) |
| [#3755](https://github.com/aimpact-inc/repo-harness/pull/3755) | `1ffd404ad` | Cut the acceptance-receipt fixture cost and split the heaviest cases (`#3754`) |
| [#3758](https://github.com/aimpact-inc/repo-harness/pull/3758) | `e1b24f080` | Trigger control-seat reset only by transcript size (`#3757`) |
| [#3764](https://github.com/aimpact-inc/repo-harness/pull/3764) | `1f535d8b7` | Name the PR recorded base in `--base` and drop the rebase requirement (`#3760`) |
| [#3766](https://github.com/aimpact-inc/repo-harness/pull/3766) | `80a7d247c` | Dispatch up to 5 busy writers and add the resident advisor-plan timer (`#3761`, `#3762`) |
| [#3768](https://github.com/aimpact-inc/repo-harness/pull/3768) | `31f4f042f` | Match advisor instructions and the timer tick to the edit tool grant (`#3767`) |
| [#3769](https://github.com/aimpact-inc/repo-harness/pull/3769) | `76db50689` | Fail closed when a labeled Pi seat exits right after launch (`#3759`) |

## Upgrade

- Run `rh update` once on each host after installing `0.38.4`. End or restart a `rh board attention --watch --deliver` process that started before the update. It keeps the old code and can send the old advisor ticks. [0.38.4 upgrade instructions](../../docs/CHANGELOG.md#0384---2026-12-02)

## Verification

Local checks ran on 2026-12-02 on macOS arm64 26.5 with Bun 1.4.3 and Node 24.22.1, on this branch's first head.

| Command | Result |
|---|---|
| `git diff --check` | Pass (exit 0) |
| `git diff --check origin/main...HEAD` | Pass (exit 0) |
| `bun run check:type` | Pass (exit 0) |
| `bun scripts/check-skill-version.ts` | Pass (`repo-harness=0.38.4, template=0.38.4`) |
| `bun scripts/check-changelog-released-sections.ts --base origin/main` | Pass (138 released sections keep their bytes) |
| `bun scripts/check-archimap-links.ts` | Pass (`{"dead":[],"missing":[]}`) |
| `bun scripts/check-released-managed-values.ts` | Pass (`assets/released-managed-values.v1.json matches 113 release tags`) |
| `bash scripts/check-context-files.sh` | Pass (`[ContextScan] SAFE`) |
| `bun run check:reference-configs` | Pass (`projection OK: 22 docs`, `sha256:dcecbd378e5b2eb29531da86ff2c8974b79cb05a01abb0d333efcb18d4f9190a`) |
| `bun run test:files tests/hook-runtime.test.ts --test-name-pattern "a registry consumer without code facts or a projection manifest gets one architecture line" --timeout 60000 --max-concurrency 1` | Pass (1 pass, 24 filtered out, 0 fail, 14 assertions) |

The npm registry returned HTTP 404 for `repo-harness@0.38.4` and `repo-harness-operator-web@0.38.4`. The remote `v0.38.4` tag was absent. `Required / CI` runs on the prep PR. The owner runs `bun run check:release` on the merged release commit. Skill eval evidence for this cut is unavailable.

## Acceptance environment

The upgrade rehearsal passed on GitHub-hosted `ubuntu-latest` (`probe.yml`, `release-rehearsal`, branch `feat/3770-release-prepare-0-38-4`, commit `684848b39609e6d0a96ac36ccc217a6f31121292`). [Run 46769858178](https://github.com/aimpact-inc/repo-harness/actions/runs/46769858178)

```text
[rehearsal] OK: 0.38.3 -> 0.38.4
TARBALL SERVED repo-harness 0.38.4
TARBALL SERVED repo-harness-operator-web 0.38.4
```

- Consumer architecture smoke passed locally. The real hook entry test in `tests/hook-runtime.test.ts` verified the SessionStart notice and unowned path for a registry consumer with neither code facts nor a projection manifest (#850). One test passed with 14 assertions.

## Owner steps

After the prep PR merges, fetch `origin` and run `bash scripts/release-owner-steps.sh plan 0.38.4`. Keep the printed command list bound to the merge commit. Follow it to run the release checks, publish Operator Web and core in one consecutive step, verify both package versions, then create and verify the tag and GitHub Release. After verification, rebuild the released managed values in a separate Low PR. [Release process](../../docs/reference-configs/release-deploy.md#owner-release-go)

## Publication

Release merge SHA, tag `v0.38.4`, and GitHub Release are pending.

| Order | Name | Shasum | Integrity | File count |
|---|---|---|---|---|
| 1 | `repo-harness-operator-web@0.38.4` | Pending | Pending | Pending |
| 2 | `repo-harness@0.38.4` | Pending | Pending | Pending |

## Rollback

Before publication, close the prep PR or run `git revert <squash-commit>` after merge. After publication, keep the tag and release a corrective patch. After a rollback of an installed `0.38.4`, also end each live advisor-timer hc terminal.
