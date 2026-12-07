# repo-harness 0.40.0 publication record

## Release scope

- Release date: 2026-12-07. The release includes `repo-harness` only.
- Parent release: `v0.39.2` at `29d80fd4f6228fb25cb3eb59a9f09d2b27bfa29a`. Base source: `115ba1a35` (main after PR #4105). Git lists 44 commits in this range, without the prep PR.
- Reason: owner request, 2026-12-07 04:20 UTC (#4103). The range ships the attention engine (#3900, #3901), native-first seat routing (#3970, #4031), the CodeGraph removal (#4055 to #4059), the Waza retirement (#4075 to #4078), herdr-core 0.1.23 with OSC 7577 daemon resume (#4046, #4047), the cloud profile without hook adapters (#4072) and closeout and reap fixes.
- Version: minor bump. `--space` (#4067), `rh operator capture` (#4050) and `rh arch codegraph` (#4058) are removed, and Pi seats that route Claude or Antigravity models through Magpie are refused (#3970).
- Changelog: 36 fragments are assembled. Thirty of them were added in this prep PR, because most PRs in the range had no fragment. Internal changes with no shipped behavior have no entry: the file splits of #4051 (#4088, #4089, #4091), the OS seat sandbox profile of #4049 (#4079, not wired to seat launch yet), the generated projection (#4037, #4099) and the Waza external docs in #4078 beyond the contract fields.
- Prep fix: `scripts/check-released-managed-values.ts` records the retired gitignore rules per header and rule list. #4059 added two retired rules under the same header, and the extractor refused to record `v0.40.0`.

| PR | Commit | Change |
|---|---|---|
| [#4105](https://github.com/aimpact-inc/repo-harness/pull/4105) | `115ba1a35` | test(ci): probe seats argv worker under a host fixture in the tarball smoke (#4101) |
| [#4092](https://github.com/aimpact-inc/repo-harness/pull/4092) | `4f4206dd3` | fix(install): cloud profile installs no hook adapters (#4072) |
| [#4100](https://github.com/aimpact-inc/repo-harness/pull/4100) | `c77422828` | refactor(workflow): retire legacy Waza contract routing (#4078) |
| [#4098](https://github.com/aimpact-inc/repo-harness/pull/4098) | `ac9ebadd5` | perf(board): batch local GraphQL reads, dedup cloud REST reads, and switch watchAttention to async (#4051) |
| [#4097](https://github.com/aimpact-inc/repo-harness/pull/4097) | `905f5096a` | refactor(action-commands): retire Waza catalog packages (#4077) |
| [#4099](https://github.com/aimpact-inc/repo-harness/pull/4099) | `92106e72a` | chore(projection): refresh generated architecture outputs for main@2f244b2e06c5 |
| [#4096](https://github.com/aimpact-inc/repo-harness/pull/4096) | `2f244b2e0` | feat(architecture): upgrade archctx to 0.19.1, drop @colbymchenry/codegraph, and remove CodeGraph bootstrap (#4059) |
| [#4094](https://github.com/aimpact-inc/repo-harness/pull/4094) | `67e028641` | refactor(tooling): retire Waza and Codex automation detectors (#4076) |
| [#4095](https://github.com/aimpact-inc/repo-harness/pull/4095) | `21ac7c506` | perf(terminal): batch hc terminal list reads over hc connect JSON-RPC (#4051) |
| [#4093](https://github.com/aimpact-inc/repo-harness/pull/4093) | `8e3232048` | fix(board): any binding.gyp blocks the install receipt (#4044) |
| [#4070](https://github.com/aimpact-inc/repo-harness/pull/4070) | `31cd1925d` | feat(board): prove node_modules removable by an install inventory digest |
| [#4090](https://github.com/aimpact-inc/repo-harness/pull/4090) | `a9ca18ab8` | refactor(codegraph-readiness): remove CodeGraph CLI, port, doctor, policy, and retire capability (#4058) |
| [#4091](https://github.com/aimpact-inc/repo-harness/pull/4091) | `88579e906` | refactor(board): split collect into gh, github, parent, pull-requests, and board assembly modules (#4051) |
| [#4089](https://github.com/aimpact-inc/repo-harness/pull/4089) | `c022d2abc` | refactor(board): split advisor-timer into subdomain modules (#4051) |
| [#4085](https://github.com/aimpact-inc/repo-harness/pull/4085) | `135d338a6` | runtime-harness/hook-adapters: stop Waza skill/rule writes and add one-shot ledger retirement in rh update |
| [#4079](https://github.com/aimpact-inc/repo-harness/pull/4079) | `d0991a84a` | feat(security): add unified OS seat sandbox profile and Seatbelt/bwrap/Landlock builders |
| [#4088](https://github.com/aimpact-inc/repo-harness/pull/4088) | `bb5bbf28f` | refactor(terminal): split herdr-core into labels, transport, app layout, and board ports (#4051) |
| [#4086](https://github.com/aimpact-inc/repo-harness/pull/4086) | `c9c44d77c` | fix(board): check the foreground checkout on every pane-close path |
| [#4083](https://github.com/aimpact-inc/repo-harness/pull/4083) | `0c112e40c` | fix(seats): keep trailing spaces in checkout paths; name the checkout for a separate .git dir (#4081) |
| [#4053](https://github.com/aimpact-inc/repo-harness/pull/4053) | `1c2f0954c` | fix(board): close a merged PR's seat panes without a head worktree; reap seats of merged PRs |
| [#4069](https://github.com/aimpact-inc/repo-harness/pull/4069) | `0006eda8d` | fix(seats): rh selects the Herdr space from the seat folder's repository (#4067) |
| [#4073](https://github.com/aimpact-inc/repo-harness/pull/4073) | `10b1584fb` | feat(architecture): add rh arch slice, snapshot-diff, and fitness commands |
| [#4068](https://github.com/aimpact-inc/repo-harness/pull/4068) | `c519a7fc4` | refactor(board): remove review CodeGraph sync, closeout server stop, and .codegraph topology entries (#4056) |
| [#4066](https://github.com/aimpact-inc/repo-harness/pull/4066) | `c701d2364` | feat(hook-adapters): stop CodeGraph host MCP writes and add one-shot retirement in rh update (#4057) |
| [#4064](https://github.com/aimpact-inc/repo-harness/pull/4064) | `308ed75ee` | feat(terminal): register OSC 7577 daemon resume and remove SessionStart timer spawn |
| [#4065](https://github.com/aimpact-inc/repo-harness/pull/4065) | `dce90f74b` | refactor(mcp): remove CodeGraph reader adapter, index wire fields, and refresh_repo_index (#4055) |
| [#4063](https://github.com/aimpact-inc/repo-harness/pull/4063) | `5bc6d5dc1` | refactor(operator): retire Python PTY and native capture stack in favor of herdr-core |
| [#4062](https://github.com/aimpact-inc/repo-harness/pull/4062) | `613725710` | feat(seats): confirm seat reset via rh seats ack-reset and SessionStart record |
| [#4061](https://github.com/aimpact-inc/repo-harness/pull/4061) | `7d2c575bb` | deps(herdr-core): raise required hc floor to 0.1.23 |
| [#4060](https://github.com/aimpact-inc/repo-harness/pull/4060) | `c67b26637` | docs(hook-operations): project route table from ROUTES and fix drift |
| [#4041](https://github.com/aimpact-inc/repo-harness/pull/4041) | `fdbaeba70` | feat(seats): resolve native-first default routes from the detected hosts |
| [#4042](https://github.com/aimpact-inc/repo-harness/pull/4042) | `d31324cc9` | fix(board): reap worktrees that hold only known runtime files; rotate merge retries |
| [#4036](https://github.com/aimpact-inc/repo-harness/pull/4036) | `c891f01f7` | fix(host-config): match recorded entries across device renumbering |
| [#3996](https://github.com/aimpact-inc/repo-harness/pull/3996) | `1698d4597` | feat(seats): native-first routing; refuse Claude and Antigravity through Magpie (#3970) |
| [#3955](https://github.com/aimpact-inc/repo-harness/pull/3955) | `df5a33aad` | feat(board): run auto-pilot merge, worker relay, mark-ready, closeout and reap in attention watcher (#3901) |
| [#4040](https://github.com/aimpact-inc/repo-harness/pull/4040) | `95db2c9af` | fix(review): publish one row per dual-review seat |
| [#4037](https://github.com/aimpact-inc/repo-harness/pull/4037) | `ab70abd62` | chore(projection): refresh generated architecture outputs for main@bf69014c6a9c |
| [#4035](https://github.com/aimpact-inc/repo-harness/pull/4035) | `b971b0641` | docs(release): run the release guard from the launcher checkout |
| [#4024](https://github.com/aimpact-inc/repo-harness/pull/4024) | `bf69014c6` | release: remove the architecture projection flush from the publish path (#4020) |
| [#4027](https://github.com/aimpact-inc/repo-harness/pull/4027) | `65ecb3086` | fix(github): read cloud closing issue references over REST (#3880) |
| [#4028](https://github.com/aimpact-inc/repo-harness/pull/4028) | `abf592506` | fix(desktop): require a matching Board Protocol at startup (#4026) |
| [#3994](https://github.com/aimpact-inc/repo-harness/pull/3994) | `be54bb365` | docs(host): draft rh command allowlist and deployment gh api denies for owner approval (#3978) |
| [#3945](https://github.com/aimpact-inc/repo-harness/pull/3945) | `30ef1bc48` | feat(board): run one attention engine tick per wake (#3900) |
| [#4029](https://github.com/aimpact-inc/repo-harness/pull/4029) | `f31850362` | fix(windows): render the Antigravity hook as a CMD command on win32 (#3939) |

## Upgrade

- Run `rh update` once on each host after installing `0.40.0`. [0.40.0 upgrade instructions](../../docs/CHANGELOG.md#0400---2026-12-07)
- `rh update` removes the unchanged CodeGraph MCP and permission entries (#4057) and the unchanged Waza rule files (#4075) that rh recorded. It keeps user-edited and unrecorded entries. Waza skills stay on disk; install and update Waza with its own tools.
- `hc` must be 0.1.23 or later (#4046). `rh update` installs it.
- macOS checks on prep head `5c81161ad` (Darwin arm64, Bun 1.4.5, Node 24.18; later prep commits change only a test and this checklist):
  - `bun install --frozen-lockfile` and `bun pm pack`: exit 0 (`repo-harness-0.40.0.tgz`, 7.1 MB).
  - `scripts/check-tarball-install-smoke.sh` on the packed tarball, with no `claude`, `codex`, `pi` or `agy` on `PATH`: exit 0 (MCP 35 modules with all and 0 with selection `[]`, Operator 83 modules with all and refused with `[]`, Antigravity install, hooks, doctor and uninstall OK).
  - `scripts/check-release-upgrade-rehearsal.sh` with a disposable HOME: exit 0, `OK: 0.39.2 -> 0.40.0`, archctx link `0.18.6 -> 0.19.1`.
  - A variant seeded `~/.claude/settings.json` with an unrecorded legacy rh `Stop` entry and a user `Stop` entry, then ran 0.39.2 `install --target claude` with CodeGraph and `update --version 0.40.0`: update exit 0, `rh --version` 0.40.0, 0 CodeGraph ledger records and 0 CodeGraph mentions in `~/.claude.json`, `~/.claude/settings.json` and `~/.codex/config.toml` after the update; the user `Stop` entry stays and the rh entry holds the 0.40.0 managed command; `rh doctor` exit 0 (warnings only for `magpie` not on `PATH`, no Codex trust hashes and the user hook).
  - Not covered: the Waza retirement (the rehearsal installs no external skills) and npm provenance.
- A long HOME path can stop `hc` 0.1.22 -> 0.1.23 during `rh update` on macOS: the `hc` socket path must stay within 103 bytes. The rehearsal used a short HOME.

## Verification

Local checks ran on 2026-12-07 in a Claude Code on the web container (Linux x86_64) on the prep branch.

| Command | Result |
|---|---|
| `git diff --check origin/main...HEAD` | Pass (exit 0) |
| `bun run check:type` | Pass (exit 0) |
| `bun run check:state-boundaries` | Pass (727 TypeScript files) |
| `bun run check:cli-manifest` | Pass (exit 0) |
| `bun scripts/check-skill-version.ts` | Pass (`repo-harness=0.40.0, template=0.40.0`) |
| `bun scripts/check-changelog-released-sections.ts --base origin/main` | Pass (143 released sections keep their bytes) |
| `bun scripts/check-archimap-links.ts` | Pass (`{"dead":[],"missing":[]}`) |
| `bun scripts/check-released-managed-values.ts` | Pass (matches 119 release tags, `v0.40.0` included) |
| `bun run test:files tests/released-managed-values.test.ts` | Pass (12 pass, 0 fail) |
| `bash scripts/check-context-files.sh` | Pass (`[ContextScan] SAFE`) |
| `bun run check:reference-configs` | Pass (`projection OK: 23 docs`) |

`Required / CI` on the ready head is the CI record. The npm registry has no `repo-harness@0.40.0`, and the remote has no `v0.40.0` tag. Skill eval evidence (`full_test_count`, `dry_run_ratio`, `grader_pass_rate`, `effectiveness_authority`) is unavailable: no skill eval ran for this release.

## Owner steps

After the prep PR merges, on the owner's host in the repo-harness checkout:

```
git fetch origin
RELEASE_REMOTE=origin bash scripts/release-owner-steps.sh run 0.40.0
rh update
```

`run` finds the release commit (the squash commit of the prep PR), asks for confirmation, prepares the pinned release worktree, installs frozen dependencies, runs the guard, publishes with npm web auth, tags the commit, creates the GitHub Release and verifies them (#4020 removed the projection flush). If `run` stops, the plain path is, with `<release commit>` the squash commit of the prep PR:

```
git worktree add /tmp/repo-harness-wt-release-0.40.0 <release commit>
cd /tmp/repo-harness-wt-release-0.40.0 && bun install --frozen-lockfile
npm publish --auth-type=web
git tag -a v0.40.0 <release commit> -m "repo-harness 0.40.0" && git push origin v0.40.0
bash scripts/release-owner-steps.sh notes 0.40.0 <release commit> > /tmp/notes-0.40.0.md
gh release create v0.40.0 --repo aimpact-inc/repo-harness --verify-tag --title "repo-harness 0.40.0" --notes-file /tmp/notes-0.40.0.md
```

## Rollback

Before publication, close the prep PR or run `git revert <squash-commit>` after merge. After publication, keep the tag and release a corrective patch.
