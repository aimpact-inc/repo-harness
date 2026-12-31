# repo-harness 0.46.0 release preparation

## Release scope

Previous release: `v0.45.0` at `d8fd32eb236a9ad6c5336e76b660cf2605264400`. Owner requested the release on 2026-12-30 and approved the lean workstation scope on 2027-01-01 HKT. Source main: `f012ae261e57e784b8224a8a8b9aad1e7c8bae13`, tree `bfbda01d773b34032649ca43614187213307329c`.

- Whiteboard, feature tree, architecture view, notes and owner-directed PM conversation. The PM uses RH commands under existing acceptance and green CI; public issue text can influence the PM but is not owner authorization. (#4620, #4687, #4698, #4699, #4702)
- Direct Development and EDD guidance, one acceptance record, no new compulsory gate. (#4605, #4744)
- Retire RH sandbox wrappers, command/edit hooks, redundant scans and injected tool guards; host-native permissions apply. Fingerprint reports identity; existing RH pre-push and explicit protected-path checks remain. (#4710, #4713, #4718, #4724, #4727, #4749)
- Remove retired CLI surfaces and skills (`rh state`, `rh mcp`, `rh capability`, `rh strategy`), not `rh mail mcp`; remove unused running-unit absorption, not live dispatch. (#4643, #4646, #4652, #4664, #4755)
- Separate draft checks from protected Required CI, skip empty affected shards and narrow only proven dependency/tested-merge-parent selection. Risk-based independent review and Required CI remain; automated GitHub Codex review is advisory. (#4747, #4750, #4753, #4754)
- Terminal installer verifies Desktop archive, supplies CLI and Bun, migrates global Bun CLI with rollback, prunes only recorded old backups after success. Include Rust, npm, font and Bun license material. (#4545, #4662, #4705)
- Keep `archctx` and `archctx-contracts` at `0.22.0`. New SDK/back end, permanent project PM/OAR execution, Persona Tester and optimizer are design/future work, not shipped implementations. (#4732, #4740, #4741, #4742)

See [changelog](../../docs/CHANGELOG.md). Historical environment-chat masking fixes are not assurance that PM conversation text cannot contain credentials. Keep credentials out of prompts/public content.

## Why a minor version

Adds project direction and terminal Desktop installer; removes obsolete RH tool-interception and CLI surfaces. Host runtime controls its permissions; acceptance and explicit verification boundaries remain.

## Upgrade

1. Match Desktop archive and checksum to public 0.46.0 GitHub Release. Raw-main installer cannot fetch them before publication. Existing standalone CLI remains available for hosts without Desktop.
2. Standalone CLI: `rh update --version 0.46.0` from 0.38.0 or later; older hosts follow the bridge through 0.40.2. On 0.44.1, preview `rh upgrade --registered` if a repository retains pre-0.38.0 files.
3. For Desktop migration/replacement, rerun the platform terminal installer pinned to 0.46.0. If interruption leaves `rh` missing, rerun it. Confirm app/CLI version, `rh doctor`, `rh setup check`, app launch/CLI readback and newest installer-recorded backup. Preserve other backups; follow printed recovery/PATH instructions.
4. `rh update` without `--no-hooks`, reload agents and inspect native permissions. In Codex, `/hooks` and trust only expected managed inbox change; restart Claude Code sessions.
5. Replace removed CLI callers (`rh status --json` or `rh doctor --json` for `rh state`; other replacements in changelog); remove manually registered retired `rh mcp` if applicable. Follow printed `pi remove` instruction if `pi-antigravity-acp-provider` still exists. Edited retired skills remain and are named.
6. Republish older two-comment review records for open PRs. Existing acceptance is not waived.

## Acceptance environment

Owner carried prior installer review on 2027-01-01 HKT. Installer squash `2d5d2ab83968ddaa4d1287306cc28e4583c2d6d2` push CI passed; backup-cleanup candidate `41cb2a8098a8b737ac599fde35979589a9584d0c` same tree as source main passed [Required CI 53019179422](https://github.com/aimpact-inc/repo-harness/actions/runs/53019179422) and Desktop Linux UI/type/test; main push CI [53020068372](https://github.com/aimpact-inc/repo-harness/actions/runs/53020068372) passed. These are not release native package receipts.

| Evidence | Status |
| --- | --- |
| Exact release prep Required CI and final main daily/full CI | Pending |
| `desktop.yml` exact release tree, four archives + SHA-256 files | Pending |
| `probe.yml` release-rehearsal Ubuntu + macOS Intel, same unpublished candidate | Pending |
| Local archive installation, app launch, CLI readback, one-backup outcome and post-publication downloader smoke | Pending |
| Consumer #850 architecture smoke (`tests/hook-runtime.test.ts`) | Pending exact release evidence |
| Skill eval full_test_count / dry_run_ratio / grader_pass_rate / effectiveness_authority | Evidence unavailable |

Rehearsals must record state lines, `TARBALL SERVED repo-harness 0.46.0` and `[rehearsal] OK: 0.45.0 -> 0.46.0`. Check `bun scripts/check-released-managed-values.ts`, `bun scripts/check-changelog-released-sections.ts --base origin/main`, `bun run check:release`; record readiness yellow flags/repair commands. Verify archive license material and checksums. Historical packaging and Desktop PR CI are not current release build evidence.

## Risks and limits

- Raw-main installer needs matching public assets. Old released CLI path remains available until 0.46.0 publication; do not manually delete backups the installer does not own.
- Rehearsals start from 0.45.0 while candidate is absent from npm. Owner checks local installation's actual version before updating from older releases.
- Public issue text is untrusted, not grant of action authority; no transcript redaction guarantee. Whiteboard trial used simulated files, not measured user-attention or conversion evidence.
- Persistent PM/OAR execution, Persona Tester, optimizer and new ArchContext SDK consumer are not shipped. Projection follows normal rolling generation.

## Owner steps

The owner runs publication locally following [Owner Release GO](../../docs/reference-configs/release-deploy.md#owner-release-go), after evidence is green on the bound release tree. Dot has not published npm, tag or GitHub Release.

## Rollback

Before publication revert release prep; if terminal cutover itself must be withdrawn, revert installer and backup-cleanup commits in reverse order. After publication keep tag and issue corrective patch.
