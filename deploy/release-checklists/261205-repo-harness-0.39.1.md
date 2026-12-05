# repo-harness 0.39.1 publication record

## Release scope

- Release date: 2026-12-05. The release includes `repo-harness` only.
- Parent release: `v0.39.0` at `28b5975e3ae7c5d8e63f31880ba72b465eceb9e3`. Base source: `ad92acc73` (main after PR #4017). Git lists 24 commits in this range.
- Reason: `rh update` from `0.38.5` to `0.39.0` fails on a host whose Claude hooks rh wrote earlier (#3984). The owner's Mac mini stays on `0.38.5`. PR #4005 fixes the Claude hook cause. #3984 also recorded two refusals of `~/.codex/skills/repo-harness` and `~/.gemini/config/skills/repo-harness` as unrecorded symlinks to the global package. PR #4017 (#4015) fixes them: rh records or replaces such a link.
- Version: patch bump. No command, protocol or install-state format changes incompatibly.
- Changelog: the prep PR adds fragments for the user-visible commits that merged without one. The desktop move (#3959) changes no file in the npm package, the retired-docs deletion (#3999) changes no shipped behavior, and the Windows CI lane (#3950) changes CI only; none has an entry.

| PR | Commit | Change |
|---|---|---|
| [#3959](https://github.com/aimpact-inc/repo-harness/pull/3959) | `55c663f85` | desktop: move the NSH desktop console into desktop/ (#3952) |
| [#3947](https://github.com/aimpact-inc/repo-harness/pull/3947) | `b599edc16` | fix(board): report missing hc in the seats route (#3931) |
| [#3951](https://github.com/aimpact-inc/repo-harness/pull/3951) | `20c5d7bba` | fix(windows): protect Herdr notify and Slack credential files (#3938) |
| [#3961](https://github.com/aimpact-inc/repo-harness/pull/3961) | `8e1b95d95` | feat(windows): bootstrap compatible Node for archctx on Windows (#3940) |
| [#3957](https://github.com/aimpact-inc/repo-harness/pull/3957) | `449a109b1` | fix(operator): make native runtime capture Windows-safe (#3941) |
| [#3962](https://github.com/aimpact-inc/repo-harness/pull/3962) | `e739d7232` | docs(issue-flow): keep one source for review round and merge-bar rules (#3886) |
| [#3979](https://github.com/aimpact-inc/repo-harness/pull/3979) | `0e5718f4f` | seats: refuse to launch workers into another repository's Herdr space (#3973) |
| [#3980](https://github.com/aimpact-inc/repo-harness/pull/3980) | `bd9513fa8` | feat(quota): add shared TTL cache, freshness output, and single seat-quota reader (#3971) |
| [#3982](https://github.com/aimpact-inc/repo-harness/pull/3982) | `a86b94913` | release: require GitHub Environment approval for production deploys (#3977) |
| [#3960](https://github.com/aimpact-inc/repo-harness/pull/3960) | `522b6aa13` | feat(runtime): run maintenance-triage in-process without bash (#3935) |
| [#3990](https://github.com/aimpact-inc/repo-harness/pull/3990) | `8f9719b48` | fix(board): count helper-runner and agy/Claude hook guard files as I1/I2 review paths (#3985) |
| [#3943](https://github.com/aimpact-inc/repo-harness/pull/3943) | `b39a150ca` | fix(seats): use available pool routes when providers fail (#3925) |
| [#3997](https://github.com/aimpact-inc/repo-harness/pull/3997) | `e83aceb44` | fix(windows): support PATH delimiter, PATHEXT, and .cmd probes in cli inventory (#3932) |
| [#4008](https://github.com/aimpact-inc/repo-harness/pull/4008) | `3e194fa89` | fix(windows): Slack review collector reads its private DACL on Windows (#4004) |
| [#4005](https://github.com/aimpact-inc/repo-harness/pull/4005) | `aecb30639` | fix(host-config): rh update accepts reformatted recorded hooks and restores host files on rollback (#3984) |
| [#3999](https://github.com/aimpact-inc/repo-harness/pull/3999) | `cc1fcc625` | docs: delete retired and unreferenced docs (#3986 split a) |
| [#4001](https://github.com/aimpact-inc/repo-harness/pull/4001) | `62e79b722` | chore: add script typecheck, boss-command AST lint, CLI manifest checks, and doctor agy env (#3986 split c) |
| [#3998](https://github.com/aimpact-inc/repo-harness/pull/3998) | `2f642b9a6` | feat(seats): support custom worker seats and rh seats add/set/remove (#3958) |
| [#4011](https://github.com/aimpact-inc/repo-harness/pull/4011) | `8a5637455` | feat(seats): rank worker candidates by quota state (#3972) |
| [#4012](https://github.com/aimpact-inc/repo-harness/pull/4012) | `eb78330a6` | fix(github): move board, review and publication calls to REST (Refs #3880) |
| [#3965](https://github.com/aimpact-inc/repo-harness/pull/3965) | `9e2e496dc` | ci: run #3942 Windows-path tests on windows-latest (#3950) |
| [#4009](https://github.com/aimpact-inc/repo-harness/pull/4009) | `c905c0e8a` | fix(windows): enforce Antigravity hook guards on native Windows (#3989) |
| [#4003](https://github.com/aimpact-inc/repo-harness/pull/4003) | `7617b345a` | feat(hook-adapters): render native Windows hooks (#3939) |
| [#4017](https://github.com/aimpact-inc/repo-harness/pull/4017) | `ad92acc73` | fix(update): own repo-harness skill links into the global package (#4015) |

## Upgrade

- Run `rh update` once on each host after installing `0.39.1`. [0.39.1 upgrade instructions](../../docs/CHANGELOG.md#0391---2026-12-05)
- The direct update `0.38.5 -> 0.39.1` passed on macOS in an isolated HOME on head `0923a951a`, with reordered Claude hooks and with package skill links ([PR #4014 comment](https://github.com/aimpact-inc/repo-harness/pull/4014#issuecomment-7440480769)). A fresh `0.38.5` HOME records the Codex link itself, so it does not make the owner's unrecorded links; the #4015 tests in `tests/cli/install.test.ts` and `tests/installed-copy-sync.test.ts` build that state.

## Verification

Local checks ran on 2026-12-05 in a Claude Code on the web container (Linux x86_64) on commit `54c333264`; rerun after the main merge of PR #3998 with the same results.

| Command | Result |
|---|---|
| `git diff --check origin/main...HEAD` | Pass (exit 0) |
| `bun run check:type` | Pass (exit 0) |
| `bun scripts/check-skill-version.ts` | Pass (`repo-harness=0.39.1, template=0.39.1`) |
| `bun scripts/check-changelog-released-sections.ts --base origin/main` | Pass (141 released sections keep their bytes) |
| `bun scripts/check-archimap-links.ts` | Pass (`{"dead":[],"missing":[]}`) |
| `bun scripts/check-released-managed-values.ts` | Pass (matches 117 release tags) |
| `bash scripts/check-context-files.sh` | Pass (`[ContextScan] SAFE`) |
| `bun run check:reference-configs` | Pass (`projection OK: 22 docs`) |

| `bun run test:files tests/hook-runtime.test.ts -t '#850'` | Pass (2 pass): consumer architecture smoke, "a registry consumer without code facts or a projection manifest gets one architecture line (#850)" |

The npm registry returned HTTP 404 for `repo-harness@0.39.1`. The remote `v0.39.1` tag was absent. `Required / CI` passed on `45a20ac1e`. Skill eval evidence (`full_test_count`, `dry_run_ratio`, `grader_pass_rate`, `effectiveness_authority`) is unavailable: no skill eval ran for this patch.

## Acceptance environment

- Upgrade rehearsal: [probe run 47533293016](https://github.com/aimpact-inc/repo-harness/actions/runs/47533293016) (ubuntu-latest, `release-rehearsal`, head `45a20ac1e`): `TARBALL SERVED repo-harness 0.39.1` and `[rehearsal] OK: 0.39.0 -> 0.39.1`.
- The rehearsal installs the npm `latest` parent (`0.39.0`). It does not cover `0.38.5 -> 0.39.1` or the macOS hooks of #3984; the macOS check under Upgrade covers them. The owner host runs `bun run check:release` on the merged release commit (step 1 of `release-owner-steps.sh run`).

## Owner steps

After the prep PR merges, run `git fetch origin` and then `bash scripts/release-owner-steps.sh run 0.39.1` on the owner's host. The script's freshness check runs before its own fetch, so a checkout fetched before the merge stops there. The script finds the release commit on `origin/main` and builds its own worktree, so later merges on `main` stay out of the release. It asks for one `yes`, runs the release checks, publishes `repo-harness` (browser npm login), verifies the package version, then creates and verifies the tag and GitHub Release. The prep PR already records `v0.39.1` in `assets/released-managed-values.v1.json`. [Release process](../../docs/reference-configs/release-deploy.md#owner-release-go)

Then run `rh update` on the Mac mini, which is still on `0.38.5`, after the pending macOS check passes.

## Rollback

Before publication, close the prep PR or run `git revert <squash-commit>` after merge. After publication, keep the tag and release a corrective patch.
