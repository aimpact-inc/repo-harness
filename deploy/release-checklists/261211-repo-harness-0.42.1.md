# repo-harness 0.42.1 publication record

## Release scope

- Release date: 2026-12-11. The release includes `repo-harness` only.
- Parent release: `v0.42.0` at `800eadbf2e60d2e8949a5b7ad2f9ef98da67a9eb`. Base source: `340b08a44` (main after PR #4265). Git lists 17 commits in this range, including the first prep PR #4254; this amendment PR is not counted.
- Reason: ship the Claude Code trust write for registered repositories so Claude seats in task worktrees no longer stop at the trust prompt (#4250), accept SHA-256 object ids on the merge, board and evidence paths (#4249), adopt archctx 0.20.0 built-in code facts (#4236), cut the desktop operator console to five pages (#4241–#4247) and add its environment chat on OAR 0.147.0 (#4248), retire the `antigravity-acp` Pi provider so Pi reaches Gemini only through `google-ai-ultra` with Pi 1.9.0 as the minimum and let owner-approved seat overrides skip the native-route rule (#4265), bound the seat handoff per host (#4251), and allow Claude Code's `~/.claude.json` temp-sibling write in the Claude Seatbelt profile (#4259).
- Version: patch bump (`0.42.1`), kept after the amendment by owner decision (2026-12-11). The `rh` CLI commands are unchanged; the removed items are desktop pages, desktop-only operator routes and the retired `antigravity-acp` Pi route.
- Changelog: 17 fragments assembled. The first prep PR #4254 added `4235.fixed.md`, `4236.changed.md`, `4236.upgrade.md`, `4239.documentation.md` and `4250.fixed.md`. This amendment rebuilt the section with `4251.changed.md` and `4238.fixed.md` added, plus the merged `4248.added.md`, `4257.changed.md` and `4257.upgrade.md`.

| PR | Commit | Change |
|---|---|---|
| [#4265](https://github.com/aimpact-inc/repo-harness/pull/4265) | `340b08a44` | feat(seats): retire antigravity-acp; Pi reaches Gemini only through google-ai-ultra (#4257) (#4265) |
| [#4259](https://github.com/aimpact-inc/repo-harness/pull/4259) | `a77bd7acf` | fix(security): allow ~/.claude.json atomic temp-sibling writes in Claude Seatbelt profile (#4259) |
| [#4251](https://github.com/aimpact-inc/repo-harness/pull/4251) | `470aa754a` | fix(seats): hand off Antigravity seats before its own lossy compaction (#4251) |
| [#4254](https://github.com/aimpact-inc/repo-harness/pull/4254) | `6d01c56ad` | release: prepare 0.42.1 (#4254) |
| [#4248](https://github.com/aimpact-inc/repo-harness/pull/4248) | `e409af0ad` | feat(operator): environment chat on OAR 0.147.0 with Ask agent to fix (#4248) |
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

- Update the PATH Pi to 1.9.0 or later and run `pi auth login google-ai-ultra` on each machine that runs Pi seats (the sign-in expires every 7 days).
- Hosts on `0.42.0` run `bun add -g repo-harness@0.42.1 --no-cache && rh update --version 0.42.1`. `rh update` migrates stored `antigravity-acp/gemini-4-*` seat models to `google-ai-ultra/gemini-4-*` and removes the `pi-antigravity-acp-provider` entry that rh recorded.
- A repository whose `docs/architecture/.projection-manifest.json` is still v4 gets `projection-manifest-upgrade-required` from archctx 0.20.0. Re-baseline it to v5 with `archctx docs apply --approved --profile <profile>`.

## Acceptance environment

- macOS tarball smoke on the owner's Mac (macOS 26.5, Bun 1.4.5, Node v24.22.1, npm 11.19.1) at `3f623d4c1` (amended prep), with `HOME` and `BUN_INSTALL` in a temporary directory: `bash scripts/check-tarball-install-smoke.sh` passed (`core unpacked size: 16764812 bytes`) with `[tarball-smoke] OK: repo-harness-0.42.1.tgz installs, serves the packaged Operator, and packaged CLI bins start.`
- Upgrade rehearsal workflow (`probe.yml`, `lane=release-rehearsal`, `runner=ubuntu-latest`) on the amended prep branch at `3f623d4c1`: passed ([run 48645786143](https://github.com/aimpact-inc/repo-harness/actions/runs/48645786143)) with `[rehearsal] OK: 0.42.0 -> 0.42.1`, `TARBALL SERVED repo-harness 0.42.1`, and `[rehearsal] archctx link: 0.19.1 -> 0.20.0`.
- Pi 1.9.0 `google-ai-ultra` sign-in: `pi auth check --provider google-ai-ultra --json --no-refresh` reports `ready` on the owner's Mac and on mini-cf, both on Pi 1.9.0.
- Claude Code trust write (#4250): an end-to-end probe on the Mac with Claude Code 2.1.341 in a temporary HOME wrote the key for a registered repository, then Claude started in a linked worktree with no trust prompt.

## Verification

Local checks ran on 2026-12-11 on macOS 26.5 (Bun 1.4.5, Node v24.22.1, npm 11.19.1) in `/tmp/repo-harness-wt-release-prep-0.42.1b` on the amended prep.

| Command | Result |
|---|---|
| `git diff --check origin/main...HEAD` | Pass (exit 0) |
| `bun run check:type` | Pass (exit 0) |
| `bun run check:state-boundaries` | Pass (727 TypeScript files) |
| `bun run check:cli-manifest` | Pass (exit 0) |
| `bun scripts/check-skill-version.ts` | Pass (`repo-harness=0.42.1, template=0.42.1`) |
| `bun scripts/check-changelog-released-sections.ts --base origin/main` | Pass (148 released sections) |
| `bun scripts/check-archimap-links.ts` | Pass (`{"dead":[],"missing":[]}`) |
| `bun scripts/check-released-managed-values.ts` | Pass (124 release tags) |
| `bash scripts/check-context-files.sh` | Pass (`[ContextScan] SAFE`) |
| `bun run check:reference-configs` | Pass (`projection OK: 23 docs`) |
| `bun run check:pi-package` | Pass (`repo-harness@0.42.1`) |

`Required / CI` on the ready head is the CI record. The npm registry has no `repo-harness@0.42.1`, and the remote has no `v0.42.1` tag. Skill eval evidence is unavailable: no skill eval ran for this release.

## Owner steps

Prerequisite: a passing upgrade rehearsal (`probe.yml`, `lane=release-rehearsal`, `runner=ubuntu-latest`) is recorded in `## Acceptance environment` above before first publish. After that rehearsal passes and the prep PR merges, on the owner's host in the repo-harness checkout:

```
git fetch origin && RELEASE_REMOTE=origin bash scripts/release-owner-steps.sh run 0.42.1
```

If `run` stops before step 6 passes, follow the continuation rules printed at the top of that saved run plan. Once a publish step may have run, keep the saved plan and its bound SHA, run `bash scripts/release-owner-steps.sh wait repo-harness 0.42.1` first, and run each remaining step one at a time. Advance to `bun add -g repo-harness@0.42.1 --no-cache && rh update --version 0.42.1` only after `check tagged` passes.

## Rollback

Before publication, close the prep PR or run `git revert <squash-commit>` after merge. After publication, keep the tag and release a corrective patch.
