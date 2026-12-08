# repo-harness 0.41.0 publication record

## Release scope

- Release date: 2026-12-08. The release includes `repo-harness` only.
- Parent release: `v0.40.2` at `53842d42b7ae572022bffe885d875b26413eb5cf`. Base source: `bb048601b` (main after PR #4149). Git lists 16 commits in this range, without the prep PR.
- Reason: remove the one-shot CodeGraph host-config migration (#4102), move every desktop screen to the `app/ui` kit and delete `app/legacy-ui` (#4110), replace the check-ui class resolver with a strict literal scan (#4144), harden the Windows private-file ACL path (#4140, #4142, #4146), and fix the owner-steps tag-push replay (#4127).
- Version: minor bump (`0.41.0`). It was reserved for #4102 (owner decision 2026-12-07 06:29 UTC).
- Changelog: 8 fragments assembled. `4144.changed.md` and `4102.upgrade.md` were added in this prep PR.

| PR | Commit | Change |
|---|---|---|
| [#4149](https://github.com/aimpact-inc/repo-harness/pull/4149) | `bb048601b` | fix(desktop): replace check-ui class resolver with strict literal scan (#4144) |
| [#4148](https://github.com/aimpact-inc/repo-harness/pull/4148) | `1f0523ab0` | fix(windows): refuse relative ACL paths, settle on close, and harden abort and temp cleanup |
| [#4145](https://github.com/aimpact-inc/repo-harness/pull/4145) | `5e2c704af` | fix(windows): bound native ACL calls with deadlines and allow non-redirecting reparse tags |
| [#4143](https://github.com/aimpact-inc/repo-harness/pull/4143) | `3f038ddb6` | refactor(desktop): delete app/legacy-ui and close the kit migration residuals (#4110) |
| [#4141](https://github.com/aimpact-inc/repo-harness/pull/4141) | `bb2154a4f` | fix(windows): replace PowerShell ACL spawns with native Win32 FFI |
| [#4130](https://github.com/aimpact-inc/repo-harness/pull/4130) | `62fdfbfc7` | feat(desktop): move the board screens to the app/ui kit (#4110) |
| [#4135](https://github.com/aimpact-inc/repo-harness/pull/4135) | `43f01b9c2` | feat(desktop): move the setup and startup error screens to the app/ui kit (#4110) |
| [#4133](https://github.com/aimpact-inc/repo-harness/pull/4133) | `afee03482` | feat(desktop): move the architecture screens to the app/ui kit (#4110) |
| [#4137](https://github.com/aimpact-inc/repo-harness/pull/4137) | `d1c327147` | feat(desktop): move the rules and docs screens to the app/ui kit (#4110) |
| [#4129](https://github.com/aimpact-inc/repo-harness/pull/4129) | `558e9e513` | refactor(host-config): remove the one-shot CodeGraph host-config migration (#4102) |
| [#4128](https://github.com/aimpact-inc/repo-harness/pull/4128) | `d635d7f46` | fix(release): retry only the tag push when the local tag exists (#4127) |
| [#4139](https://github.com/aimpact-inc/repo-harness/pull/4139) | `9ecc3ea85` | feat(desktop): move the system, agent settings, CLI and tools screens to the app/ui kit (#4110) |
| [#4136](https://github.com/aimpact-inc/repo-harness/pull/4136) | `b415af882` | feat(desktop): move the home, repositories, tests, bots and ACP screens to the app/ui kit (#4110) |
| [#4131](https://github.com/aimpact-inc/repo-harness/pull/4131) | `39e7918dd` | feat(desktop): move the board seats screen to the app/ui kit (#4110) |
| [#4132](https://github.com/aimpact-inc/repo-harness/pull/4132) | `b4fcd8a15` | feat(desktop): move worktrees screens to the app/ui kit (#4110) |
| [#4111](https://github.com/aimpact-inc/repo-harness/pull/4111) | `09bd2b046` | feat(desktop): adopt the app/ui kit with Paper & Ink tokens and a full-width title bar |

## Upgrade

- Update to `0.40.2` before `0.41.0` on any local host that runs `0.34.x` to `0.40.1`. Only `0.40.2` runs the CodeGraph host-config retirement and records the `codegraph_retired.<host>` marker that `0.41.0` requires. A host without the marker stops before any host-configuration or ledger write and prints the recovery steps for that host. On a local host with install state the steps are `bun add -g repo-harness@0.40.2 --no-cache && rh update --version 0.40.2`. Other hosts get extra steps in that message. Then install `0.41.0` and run `rh update` (#4102). [0.41.0 upgrade instructions](../../docs/CHANGELOG.md#0410---2026-12-08)

## Acceptance environment

- Upgrade rehearsal workflow (`probe.yml`, `lane=release-rehearsal`, `runner=ubuntu-latest`) on the prep branch at `752f9c0be`: passed ([run 47987234949](https://github.com/aimpact-inc/repo-harness/actions/runs/47987234949)). The earlier run at `792720ffe` also passed ([run 47986145109](https://github.com/aimpact-inc/repo-harness/actions/runs/47986145109)).
- macOS tarball smoke on the owner's Mac mini (macOS 26.5, Bun 1.4.5) at `752f9c0be`, with a clean PATH (Bun, Node, npm and an `hc` link only): `bash scripts/check-tarball-install-smoke.sh` passed with `[tarball-smoke] OK: repo-harness-0.41.0.tgz installs, serves the packaged Operator, and packaged CLI bins start.`
- macOS upgrade rehearsal `0.40.2 -> 0.41.0` on the owner's Mac mini at `752f9c0be`: `scripts/check-release-upgrade-rehearsal.sh` in a disposable short HOME (`/tmp/rh410/hp3`, own `RUNNER_TEMP`, no real HOME state) passed with `[rehearsal] OK: 0.40.2 -> 0.41.0` and `TARBALL SERVED repo-harness 0.41.0`. After the `0.40.2` install and update, the ledger held `codegraph_retired` for codex, claude and antigravity (release `0.40.2`). After the update the markers stayed. `rh --version` gave `0.41.0`, and `rh doctor` gave `8 ok, 3 warn, 0 fail, 19 n/a` (`codegraph-retirement: recorded for codex (0.40.2), claude (0.40.2)`). The 3 warnings come from the scratch HOME: no magpie CLI, no Codex trust hashes, and the legacy project hook adapter finding in the scratch `.claude/settings.json`.
- macOS negative rehearsal `0.40.1 -> 0.41.0` on the owner's Mac mini at `752f9c0be`: the same script with the parent pinned to `0.40.1`, in a second disposable HOME. `update --version 0.41.0` exited 1 at `reconcile installed candidate runtime` with `CodeGraph host-config retirement is incomplete for hosts (codex, claude) ... run: bun add -g repo-harness@0.40.2 --no-cache && rh update --version 0.40.2, then update to this release`. A file snapshot of `.repo-harness`, `.claude`, `.codex`, `.gemini`, `.pi` and `.agents` (49 entries, path and SHA-256) was identical before and after, and `rh --version` still gave `0.40.1`.
- Consumer architecture smoke: covered by `tests/hook-runtime.test.ts` ("a registry consumer without code facts or a projection manifest gets one architecture line (#850)").

## Verification

Local checks ran on 2026-12-08 on Linux in the cloud prep checkout (`claude/project-thread-ausysx`).

| Command | Result |
|---|---|
| `git diff --check` | Pass (exit 0) |
| `bun run check:type` | Pass (exit 0) |
| `bun run check:state-boundaries` | Pass (729 TypeScript files) |
| `bun run check:cli-manifest` | Pass (exit 0) |
| `bun scripts/check-skill-version.ts` | Pass (`repo-harness=0.41.0, template=0.41.0`) |
| `bun scripts/check-changelog-released-sections.ts --base origin/main` | Pass (146 released sections) |
| `bun scripts/check-archimap-links.ts` | Pass (`{"dead":[],"missing":[]}`) |
| `bun scripts/check-released-managed-values.ts` | Pass (122 release tags, including `v0.41.0`) |
| `bash scripts/check-context-files.sh` | Pass (`[ContextScan] SAFE`) |
| `bun run check:reference-configs` | Pass (`projection OK: 23 docs`) |

`Required / CI` on the ready head is the CI record. The npm registry has no `repo-harness@0.41.0`, and the remote has no `v0.41.0` tag. Skill eval evidence (`full_test_count`, `dry_run_ratio`, `grader_pass_rate`, `effectiveness_authority`) is unavailable: no skill eval ran for this release.

## Owner steps

After the prep PR merges, on the owner's host in the repo-harness checkout:

```
git fetch origin && RELEASE_REMOTE=origin bash scripts/release-owner-steps.sh run 0.41.0
```

`run` resolves the latest release commit on `origin/main`, prints the numbered plan bound to that SHA, asks for confirmation, and runs steps 1–6 (worktree setup, `guard`, `npm publish --auth-type=web`, `wait` and `check published`, tag push, GitHub Release, and `check tagged`).

If `run` stops before step 6 passes, follow the continuation rules printed at the top of that saved run plan (or `RELEASE_REMOTE=origin bash scripts/release-owner-steps.sh plan 0.41.0` before publish) instead of pasting unguarded commands:

- Before `repo-harness@0.41.0` is on npm, if a newer same-version amendment supersedes the bound SHA or `/tmp/repo-harness-wt-release-0.41.0` is at another SHA, remove the stale worktree and regenerate the plan with `git fetch origin && RELEASE_REMOTE=origin bash scripts/release-owner-steps.sh plan 0.41.0` (or rerun `run 0.41.0`).
- Once a publish step may have run, keep the saved plan and its bound SHA (`plan` refuses after publish or tagging): run `bash scripts/release-owner-steps.sh wait repo-harness 0.41.0` first to settle npm, skip steps already done, and run each remaining `&&`-chained step from that plan one at a time, stopping at the first failure.
- Advance to the post-release update (step 7 of the printed plan: `bun add -g repo-harness@0.41.0 --no-cache && rh update --version 0.41.0`) only after step 6 (`bash scripts/release-owner-steps.sh check tagged 0.41.0 <bound-sha>`) passes.

## Rollback

Before publication, close the prep PR or run `git revert <squash-commit>` after merge. After publication, keep the tag and release a corrective patch.
