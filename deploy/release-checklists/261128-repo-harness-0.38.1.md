# repo-harness 0.38.1 publication record

## Release scope

- Release date is 2026-11-29 (amends the 2026-11-28 prep from `#3666` before publication; no `v0.38.1` tag or npm package exists yet). The release includes `repo-harness` and `repo-harness-operator-web`.
- The parent release is 0.38.0, tagged `v0.38.0` at `08e0d594f5de2b659359872fce10e3d223cc89a3`. The base source is `e4858a8d5c521efcfa4a28a853482dd3dc572920`. The range `v0.38.0..e4858a8d5` has 30 commits. Each commit below was read back from Git on 2026-11-29 and its PR number came from the commit's associated pull request.

| PR | Commit | Change |
|---|---|---|
| [#3660](https://github.com/aimpact-inc/repo-harness/pull/3660) | `16a1698ae` | Record the 0.38.0 released managed values |
| [#3659](https://github.com/aimpact-inc/repo-harness/pull/3659) | `46129ba90` | Refresh the zh-CN README summary, add `README.tr.md` and the Türkçe switcher |
| [#3658](https://github.com/aimpact-inc/repo-harness/pull/3658) | `b0d29a489` | Refresh the ja, fr and es README summaries and add the Türkçe switcher |
| [#3663](https://github.com/aimpact-inc/repo-harness/pull/3663) | `a02bfddf2` | Verify the Windows archctx launcher pair in `rh update` (`#3661`, `#3567`) |
| [#3664](https://github.com/aimpact-inc/repo-harness/pull/3664) | `231a21d36` | Opt-in Pi Gemini App Neon route and the `gemini_app` quota account (`#3662`) |
| [#3666](https://github.com/aimpact-inc/repo-harness/pull/3666) | `bb1045a1e` | Initial 0.38.1 release prep (`package.json`, `packages/operator-web/package.json`, `assets/skill-version.json`, `README.md`, initial CHANGELOG and filing) |
| [#3669](https://github.com/aimpact-inc/repo-harness/pull/3669) | `90ce9ab53` | Require and verify `pi-antigravity-acp-provider@0.1.23` in install, update, and doctor (`#3667`) |
| [#3671](https://github.com/aimpact-inc/repo-harness/pull/3671) | `c84267daa` | Switch Pi Antigravity routes, defaults, presets, and migration from `magpie/agy-cli/*` to `antigravity-acp/*` (`#3668`) |
| [#3679](https://github.com/aimpact-inc/repo-harness/pull/3679) | `b40cbbf42` | Default `rh seats council --members carbon` to `pi` + `antigravity-acp/gemini-4-carbon` (`#3677`) |
| [#3678](https://github.com/aimpact-inc/repo-harness/pull/3678) | `454029e82` | Upgrade `@botiverse/oar` to `0.140.0` with Pi SDK `1.7.0` (`#3670`) |
| [#3680](https://github.com/aimpact-inc/repo-harness/pull/3680) | `4b5b109f4` | Deliver native Antigravity seat briefs and edit/question guards via hooks, and prepare legacy `rh-*` agent retirement (`#3673`) |
| [#3681](https://github.com/aimpact-inc/repo-harness/pull/3681) | `a7057853b` | Add Operator loopback API routes for `pi-antigravity-acp-provider` status, install, permission mode, and login (`#3675`) |
| [#3687](https://github.com/aimpact-inc/repo-harness/pull/3687) | `db76312d8` | Set 30-minute `PI_ANTIGRAVITY_BINDING_IDLE_MS` and ACP tool-batching brief for `antigravity-acp/*` Pi seats (`#3682`) |
| [#3690](https://github.com/aimpact-inc/repo-harness/pull/3690) | `f9502e64d` | Expose Antigravity ACP `tool_activity` status and guarded write route in the Operator API (`#3683`) |
| [#3689](https://github.com/aimpact-inc/repo-harness/pull/3689) | `ba31d7b87` | Launch native `agy` seats with the default agent (no `--agent`, 1x quota), add anchored `PreToolUse.seat-tools` hook, enforce `agy >= 1.5.8`, and activate `rh update` legacy agent retirement (`#3674`) |
| [#3691](https://github.com/aimpact-inc/repo-harness/pull/3691) | `ac8fc38e3` | Add bilingual `rh-app` `#antigravity-acp` setup workspace (`#3676`) |
| [#3688](https://github.com/aimpact-inc/repo-harness/pull/3688) | `6d4d4dab8` | Refresh generated architecture projections for `main@ac8fc38e30c5` (`archctx/projection`) |
| [#3692](https://github.com/aimpact-inc/repo-harness/pull/3692) | `0daaf59b5` | Add Antigravity ACP `Tool activity` setting control to `rh-app` `#antigravity-acp` (`#3684`) |
| [#3693](https://github.com/aimpact-inc/repo-harness/pull/3693) | `0f1c05585` | Amend 0.38.1 CHANGELOG, consume changelog fragments, and record upgrade rehearsal run `46180969380` (`#3665`) |
| [#3695](https://github.com/aimpact-inc/repo-harness/pull/3695) | `33fb34a3b` | Reset superseded `#3666` 0.38.1 version stamps before release cut (`#3665`) |
| [#3696](https://github.com/aimpact-inc/repo-harness/pull/3696) | `c9f088f93` | Prior 0.38.1 release cut superseded by `#3694` hold (`#3665`) |
| [#3697](https://github.com/aimpact-inc/repo-harness/pull/3697) | `b053ad9d6` | Prioritize native `agy` defaults for Antigravity seats and `council` Carbon, and enforce Antigravity Hosts enablement across `runDispatch`, `rh quota`, and `rh seats council --dry-run` (`#3694`) |
| [#3699](https://github.com/aimpact-inc/repo-harness/pull/3699) | `daeb4c36f` | Amend `0.38.1` CHANGELOG and filing for `#3694` and `#3678`, consume `3694.changed.md`, and reset superseded `0.38.1` version stamps before final cut (`#3665`) |
| [#3700](https://github.com/aimpact-inc/repo-harness/pull/3700) | `ef38e002b` | Prior `0.38.1` release cut superseded by `#3701` native `agy` hardening (`#3665`) |
| [#3707](https://github.com/aimpact-inc/repo-harness/pull/3707) | `1e18e03a5` | Guard Antigravity `Stop` hooks against `fullyIdle: false`, `ERROR`, and subagent lineage while preserving `/resume` and `/fork` (`#3703`) |
| [#3709](https://github.com/aimpact-inc/repo-harness/pull/3709) | `2210a12fd` | Prefer validated sibling `transcript_full.jsonl` over compacted `transcript.jsonl` in `withAntigravityTranscript` (`#3704`) |
| [#3710](https://github.com/aimpact-inc/repo-harness/pull/3710) | `6792bb787` | Enforce `AGY_CLI_DISABLE_AUTO_UPDATE=true` and strip API-key env vars in Setup `agent-runtime-probe.ts` (`#3706`) |
| [#3708](https://github.com/aimpact-inc/repo-harness/pull/3708) | `64e94060f` | Retire `agy -p /usage` polling, `agy_saving_below_remaining` (`rh update` migration), `agyReserved`, and Carbon advisor auto-downgrade; exempt `unavailable` accounts from auto-pilot unknown-quota blocking (`#3702`) |
| [#3711](https://github.com/aimpact-inc/repo-harness/pull/3711) | `17dabb71b` | Pin `AGY_DISABLE_AUTO_UPDATE_ENV=true` on Board native `agy` launches and probes, keep API keys stripped, and forward value-validated credential-free routing env in `agyProbeEnv` (`#3705`) |
| [#3712](https://github.com/aimpact-inc/repo-harness/pull/3712) | `e4858a8d5` | Amend `0.38.1` CHANGELOG and filing for `#3701` (`#3702`–`#3706`) and reset superseded `0.38.1` version stamps before final cut (`#3665`) |

This prep PR changes no architecture document or product code. `docs/architecture/modules/**` and `docs/architecture/archimap.html` reflect `#3688` (`6d4d4dab8`), and any follow-up projection stays with the rolling `archctx/projection` PR.

## Upgrade

- Run `rh update` once on each host after installing 0.38.1. When Pi is enabled, `rh update` installs `pi-antigravity-acp-provider@0.1.23` and migrates stored `magpie/agy-cli/*` seat routes, active `seat_overrides`, and Pi fleet entries to `antigravity-acp/*` with a pre-migration `config.json.bak-*` backup; across all hosts, `rh update` also atomically strips retired `codex_hyper_at_or_above_remaining` and `agy_saving_below_remaining` thresholds under the same backup transaction and fails closed with `seats_config_invalid` on malformed legacy values. Any legacy model with no ACP equivalent (for example `magpie/agy-cli/claude-opus-5-5`) stops the migration fail-closed so the operator selects a supported route (such as native `agy` `claude-opus-5-5-high` or `claude` `opus`) and retries `rh update`.
- Hosts using Pi `antigravity-acp/*` seats sign in once via `/login antigravity-acp` in Pi (or Trigger Login in `rh-app` `#antigravity-acp`).
- Hosts using native `agy` seats need `agy` `1.5.8` or later and must run `rh update --target antigravity` so `~/.gemini/config/hooks.json` installs `PreToolUse.seat-tools` plus the Antigravity `Stop` hook guards (`#3703`) and retires unchanged core-owned legacy `rh-*` `agent.md` files.
- Fresh installs without a stored `~/.repo-harness/config.json#seats` section (or with `seats.council: null`) default Antigravity seats and `council` Carbon to native `agy`; stored `seats` sections remain untouched. When Antigravity is disabled in Hosts, `runDispatch` and `rh quota` skip disabled native `agy` seats cleanly and Settings save, seat launch, and `rh seats council --dry-run` fail closed with `seat_runtime_not_enabled`.
- Cancel any review created before upgrading to 0.38.1 that has not started yet and stores the old bundled Pi host path (`rh review cancel`), then recreate it with a fresh campaign and grant (`#3678`). Running seats are unaffected. The generic tarball upgrade rehearsal does not prove recovery of this pre-upgrade state.
- A native Windows host on Node 26 needs this release: 0.38.0 fails `rh update` with `RH_ARCHCTX_BIN_READBACK` and rolls back.
- The Gemini App Neon route (`gemini-app/gemini-neon`) remains opt-in; its `gemini_app` quota account reports `unknown` (`no Gemini App quota reader`).
- See the full [0.38.1 upgrade instructions](../../docs/CHANGELOG.md#upgrade).

## Verification

The cut branch `release/0.38.1-recut-3701` starts at `e4858a8d5`. Verification commands below are recorded on 2026-11-29 (macOS arm64, Bun 1.4.3).

| Command | Result |
|---|---|
| `bun run check:type` | pass (exit 0) |
| `bun run check:reference-configs` | pass (`projection OK: 22 docs`) |
| `bun scripts/check-changelog-released-sections.ts --base origin/main` | pass (135 released sections keep their bytes; 0.38.1 holds no tag) |
| `bun scripts/check-skill-version.ts` | pass (`repo-harness=0.38.1, template=0.38.1`) |
| `bun scripts/check-archimap-links.ts` | pass (`{"dead":[],"missing":[]}`) |
| `bun scripts/check-released-managed-values.ts` | pass (`assets/released-managed-values.v1.json matches 110 release tags`) |
| `bash scripts/check-context-files.sh` | pass (`[ContextScan] SAFE`) |

`Required / CI` runs on the prep PR. The prep did not run `check:release`, the release lane, or the full suite; step 1 of the owner command list runs `check:release` in the release worktree.

## Acceptance environment

The prior upgrade rehearsal passed for the pre-`#3701` release set (`#3700`, ref `release/0.38.1-recut` at `7b56240ba07777f3e98f5ee68ab1180b00477d9e`, run https://github.com/aimpact-inc/repo-harness/actions/runs/46220238023, superseding pre-`#3694` run `46180969380`). A fresh post-`#3701` `release-rehearsal` runs on the follow-up `0.38.1` cut PR (`release/0.38.1-recut-3701`). The prior job log holds these lines:

- `[probe] head 7b56240ba07777f3e98f5ee68ab1180b00477d9e`
- `[rehearsal] parent 0.38.0 -> candidate 0.38.1 (archctx pin 0.18.5)`
- `[rehearsal] OK: 0.38.0 -> 0.38.1`
- `TARBALL SERVED repo-harness 0.38.1`
- `TARBALL SERVED repo-harness-operator-web 0.38.1`

Additional host-specific evidence recorded on the merged issues:

- Daily full CI (`schedule`, `main@b053ad9d65d49723f72aa74f321d6e3bacc3d396`, including `#3694` / PR `#3697`): passed in run https://github.com/aimpact-inc/repo-harness/actions/runs/46207214607 (2026-11-29T00:36:45Z, conclusion `success`).
- Native Windows (`#3661`, PR `#3663`): staged M2 run recorded in `#3567` comment 7235449689 (Windows 11, Node 26.13.0, Bun 1.4.4, `rh update --no-cli --version 0.38.0` exited 0, `archctx --version` 0.18.5). `#3567` stays open until M2 upgrades to published `0.38.1`.
- Signed-in native `agy 1.5.19` (`#3674`, PR `#3689`): live end-to-end smoke recorded in `#3672` comment 7244160152 at `main@ac8fc38e3` (conversation `33b59550-cc0f-4d85-a368-1b32709ebeb5`, `agentScript=false`, `--settings.permissions.deny` parsed with `write_file(*)` and `mcp(*)`, `SessionStart` delivered `council seat`, `PreToolUse.seat-tools` blocked `schedule` and `invoke_subagent`).
- Local tarball install on macOS arm64 (`ac8fc38e3`): `repo-harness@0.38.1` + `repo-harness-operator-web@0.38.1` installed globally, `rh update --target antigravity --no-cli --no-sync-skill --no-codegraph` refreshed `~/.gemini/config/hooks.json`, `rh doctor` reported `ok` on all Antigravity hook/version/package checks (`9` typed hook routes), and live `rh seats argv` passed with zero `--agent` across `worker-opus` (`agy`/`claude-opus-5-5-high`), `worker-neon`, `worker-deep`, and `advisor` (`pi`/`gemini-4-neon`).
- Consumer architecture smoke: covered by `tests/hook-runtime.test.ts` ("a registry consumer without code facts or a projection manifest gets one architecture line (#850)").

## Order of the owner steps

After the prep PR merges, run `git fetch origin` and then `bash scripts/release-owner-steps.sh plan 0.38.1` from the main checkout. Keep the plan. It binds each command to the merged release commit.

1. Create the detached release worktree at the commit from the plan. Run `bun install --frozen-lockfile` and `bun run check:release` there.
2. Run the plan's guard and publish `repo-harness-operator-web@0.38.1` from `packages/operator-web`.
3. Wait for npm to show the Operator Web version. Run the guard again and publish `repo-harness@0.38.1` from the release worktree root.
4. Wait for npm to show the core version. Run `bash scripts/release-owner-steps.sh check published 0.38.1` to verify both packages.
5. Create the annotated tag `v0.38.1` at the release commit and push the tag.
6. Extract the notes with `bash scripts/release-owner-steps.sh notes 0.38.1`. Create the GitHub Release from those notes and the verified tag.
7. Run `bash scripts/release-owner-steps.sh check tagged 0.38.1`.
8. Run `bun scripts/check-released-managed-values.ts --write`. Submit the generated index in one Low PR.

If a step stops, use the saved plan's resume checks to determine which steps already succeeded.

## Publication

Release merge SHA is pending.

| Order | Name | Shasum | Integrity | File count |
|---|---|---|---|---|
| 1 | `repo-harness-operator-web@0.38.1` | pending | pending | pending |
| 2 | `repo-harness@0.38.1` | pending | pending | pending |

Tag `v0.38.1` and the GitHub Release are pending.

## Post-publish checks

- Record the package and tag readbacks from steps 4 and 7. Record the released managed values PR from step 8.
- After step 7 passes, install `0.38.1` and run `rh update` on the seat hosts (`rh update --target antigravity` on native `agy` hosts).
- On the native Windows M2 host (Windows 11, Node 26.13.0), run `rh update` to the published 0.38.1 and record the exit code, `rh --version`, `archctx --version` and the install ledger. This closes `#3567`, and the staged tarball comes off that host.
- On a macOS or Linux host, run `rh update` and confirm that `pi-antigravity-package` (`0.1.23`), `antigravity-native-activation`, `typed-hook-routes`, and the archctx symlink target proof pass.

## Rollback

Before publication, close the prep PR or run `git revert <squash-commit>` after merge. After publication, keep the tag and release a corrective patch.

Version 0.38.0 fails a Windows `rh update` with `RH_ARCHCTX_BIN_READBACK` and rolls back, routes Pi Antigravity seats through retired `magpie/agy-cli/*` and native `agy` seats through `--agent` (4x quota), and lacks the `#antigravity-acp` console workspace. Keep 0.38.1 on upgraded hosts; if you must return to 0.38.0 on macOS or Linux, restore the pre-migration `~/.repo-harness/config.json.bak-*` backup, reinstall 0.38.0, and run `rh update`.
