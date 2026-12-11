# repo-harness 0.38.2 publication record

## Release scope

- Release date: 2026-11-29. The release includes `repo-harness` and `repo-harness-operator-web`.
- Parent release: `v0.38.1` at `145167f7da60d9807892bb9d4e94b0f3fc60cdd2`. Base source: `d7b36a32559274aed5a048c8b663dcc57c3be146`. Git lists six commits in this range. The merge commits in the PR records match the Git history.

| PR | Commit | Change |
|---|---|---|
| [#3714](https://github.com/aimpact-inc/repo-harness/pull/3714) | `127c05c9e` | Record the 0.38.1 released managed values |
| [#3716](https://github.com/aimpact-inc/repo-harness/pull/3716) | `3b6b3f58e` | Publish Operator Web and core consecutively (`#3715`) |
| [#3698](https://github.com/aimpact-inc/repo-harness/pull/3698) | `e4b2038fc` | Add the explicit-only `repo-harness-autopilot` skill |
| [#3720](https://github.com/aimpact-inc/repo-harness/pull/3720) | `bfe6bf58f` | Split hard dependencies from optional plugins (`#3718`) |
| [#3721](https://github.com/aimpact-inc/repo-harness/pull/3721) | `76fd0fd99` | Add the optional `colab` plugin (`#3719`) |
| [#3723](https://github.com/aimpact-inc/repo-harness/pull/3723) | `d7b36a325` | Avoid Pi SDK probe timeouts in `rh doctor` on Windows (`#3717`) |

## Upgrade

- Run `rh update` once on each host after installing `0.38.2`.
- To use the optional Colab skills, run `rh install --plugins colab`. The `all` selection installs hard-dependency plugins only. [0.38.2 upgrade instructions](../../docs/CHANGELOG.md#upgrade)

## Verification

Local checks ran on 2026-11-29 on macOS arm64 with Bun 1.4.3 and Node 24.22.1, on the release prep inputs based on `d7b36a325`.

| Command | Result |
|---|---|
| `git diff --check` | Pass (exit 0) |
| `bun run check:type` | Pass (exit 0) |
| `bun scripts/check-skill-version.ts` | Pass (`repo-harness=0.38.2, template=0.38.2`) |
| `bun scripts/check-changelog-released-sections.ts --base origin/main` | Pass on `eefdfda2a` (136 released sections keep their bytes) |
| `bun scripts/check-archimap-links.ts` | Pass (`{"dead":[],"missing":[]}`) |
| `bun scripts/check-released-managed-values.ts` | Pass (`assets/released-managed-values.v1.json matches 111 release tags`) |
| `bash scripts/check-context-files.sh` | Pass (`[ContextScan] SAFE`) |
| `bun run check:reference-configs` | Pass (`projection OK: 22 docs`) |
| `bash scripts/release-owner-steps.sh plan 0.38.2` | Exit 1 before merge (`no first-parent commit on origin/main sets package.json version 0.38.2`). Run again after merge. |

The npm registry returned HTTP 404 for both `0.38.2` package versions. The remote `v0.38.2` tag was absent. `Required / CI` runs on the prep PR. The owner runs `bun run check:release` on the merged release commit. Skill eval evidence for this cut is unavailable.

## Acceptance environment

The upgrade rehearsal passed on GitHub-hosted `ubuntu-latest` (`probe.yml`, `release-rehearsal`, branch `release/0.38.2`, commit `eefdfda2a204eae37bafa2a2727d3f6e86f44f1a`). [Run 46273716939](https://github.com/aimpact-inc/repo-harness/actions/runs/46273716939)

```text
[rehearsal] OK: 0.38.1 -> 0.38.2
TARBALL SERVED repo-harness 0.38.2
TARBALL SERVED repo-harness-operator-web 0.38.2
```

- Consumer architecture smoke passed locally. The real hook entry test in `tests/hook-runtime.test.ts` verified the SessionStart notice and unowned path for a registry consumer with neither code facts nor a projection manifest (#850). One test passed with 14 assertions.
- The Windows M2 evidence at the Pi doctor fix head reports `pi-cli-version: 1.6.0 >= 1.5.2` and `pi-capability: ready` on Windows 11. [PR #3723](https://github.com/aimpact-inc/repo-harness/pull/3723)

## Owner steps

After the prep PR merges, fetch `origin` and run `bash scripts/release-owner-steps.sh plan 0.38.2`. Keep the printed command list bound to the merge commit. Follow it to run the release checks, publish Operator Web and core in one consecutive step, verify both package versions, then create and verify the tag and GitHub Release. After verification, rebuild the released managed values in a separate Low PR. [Release process](../../docs/reference-configs/release-deploy.md#owner-release-go)

## Publication

Release merge SHA, tag `v0.38.2`, and GitHub Release are pending.

| Order | Name | Shasum | Integrity | File count |
|---|---|---|---|---|
| 1 | `repo-harness-operator-web@0.38.2` | Pending | Pending | Pending |
| 2 | `repo-harness@0.38.2` | Pending | Pending | Pending |

## Rollback

Before publication, close the prep PR or run `git revert <squash-commit>` after merge. After publication, keep the tag and release a corrective patch.
