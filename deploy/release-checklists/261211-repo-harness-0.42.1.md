# repo-harness 0.42.1 publication record

## Release scope

- Release date: 2026-12-11. The release includes `repo-harness` only.
- Parent release: `v0.42.0` at `800eadbf2e60d2e8949a5b7ad2f9ef98da67a9eb`. Base source: `ae5a29723` (main after PR #4250). Git lists 12 commits in this range, without the prep PR.
- Reason: ship the Claude Code trust write for registered repositories so Claude seats in task worktrees no longer stop at the trust prompt (#4250), accept SHA-256 object ids on the merge, board and evidence paths (#4249), adopt archctx 0.20.0 built-in code facts (#4236), and cut the desktop operator console to five pages (#4241–#4247).
- Version: patch bump (`0.42.1`). The `rh` CLI surface is unchanged; the removed items are desktop pages and desktop-only operator routes.
- Changelog: 12 fragments assembled. Five fragments (`4235.fixed.md`, `4236.changed.md`, `4236.upgrade.md`, `4239.documentation.md`, `4250.fixed.md`) were added in this prep PR.

| PR | Commit | Change |
|---|---|---|
| [#4250](https://github.com/aimpact-inc/repo-harness/pull/4250) | `ae5a29723` | fix(board): keep Claude seats from stopping at the trust prompt in task worktrees (#4250) |
| [#4247](https://github.com/aimpact-inc/repo-harness/pull/4247) | `4a5beaa71` | refactor(desktop): five-page shell, title bar repository switch and Home summary (#4247) |
| [#4246](https://github.com/aimpact-inc/repo-harness/pull/4246) | `7b7e5ac47` | refactor(desktop): slim the architecture page to map and history (#4246) |
| [#4249](https://github.com/aimpact-inc/repo-harness/pull/4249) | `e24626628` | fix(publication): accept SHA-256 object ids on the merge and board paths (#4249) |
| [#4245](https://github.com/aimpact-inc/repo-harness/pull/4245) | `60775332b` | refactor(desktop): remove the Worktrees page and its cleanup backend (#4245) |
| [#4244](https://github.com/aimpact-inc/repo-harness/pull/4244) | `f74a7c54f` | refactor(desktop): merge the agent environment pages into one Environment page (#4244) |
| [#4243](https://github.com/aimpact-inc/repo-harness/pull/4243) | `ec4cd7322` | refactor(desktop): rename the board page to Progress and drop its seats tab (#4243) |
| [#4242](https://github.com/aimpact-inc/repo-harness/pull/4242) | `b5d86c945` | refactor(desktop): remove System and Tests pages (#4242) |
| [#4241](https://github.com/aimpact-inc/repo-harness/pull/4241) | `554e6ed8c` | refactor(desktop): remove CLI, Tools and Rules pages (#4241) |
| [#4240](https://github.com/aimpact-inc/repo-harness/pull/4240) | `cd2d0e1e7` | docs(operator-console): sync design brief to 5 pages and add environment chat (#4240) |
| [#4239](https://github.com/aimpact-inc/repo-harness/pull/4239) | `1b8f39f6e` | docs(prd): cut operator console to 5 pages per 2026-12-10 subtraction plan (#4239) |
| [#4236](https://github.com/aimpact-inc/repo-harness/pull/4236) | `615abe658` | build(arch): adopt archctx 0.20.0 built-in code facts (#4236) |

## Upgrade

- Hosts on `0.42.0` run `bun add -g repo-harness@0.42.1 --no-cache && rh update --version 0.42.1`.
- A repository whose `docs/architecture/.projection-manifest.json` is still v4 gets `projection-manifest-upgrade-required` from archctx 0.20.0. Re-baseline it to v5 with `archctx docs apply --approved --profile <profile>`.

## Acceptance environment

ACCEPTANCE_PLACEHOLDER

## Verification

VERIFICATION_PLACEHOLDER

## Owner steps

Prerequisite: a passing upgrade rehearsal (`probe.yml`, `lane=release-rehearsal`, `runner=ubuntu-latest`) is recorded in `## Acceptance environment` above before first publish. After that rehearsal passes and the prep PR merges, on the owner's host in the repo-harness checkout:

```
git fetch origin && RELEASE_REMOTE=origin bash scripts/release-owner-steps.sh run 0.42.1
```

If `run` stops before step 6 passes, follow the continuation rules printed at the top of that saved run plan. Once a publish step may have run, keep the saved plan and its bound SHA, run `bash scripts/release-owner-steps.sh wait repo-harness 0.42.1` first, and run each remaining step one at a time. Advance to `bun add -g repo-harness@0.42.1 --no-cache && rh update --version 0.42.1` only after `check tagged` passes.

## Rollback

Before publication, close the prep PR or run `git revert <squash-commit>` after merge. After publication, keep the tag and release a corrective patch.
