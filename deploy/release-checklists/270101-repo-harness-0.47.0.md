# repo-harness 0.47.0 release preparation

## Scope

Previous release: v0.46.0. Source main: `c89a273aa0a24bb6d13ddf20f8aba218873c9269`, tree `1e1be228662c9a108bc73355e9eee217f37ae373`.
The owner requested 0.47 with old RH fences removed, one persistent PM Bot per project, and published ArchContext 0.24.0 in this version.

- Persistent PM Supervisor, one durable Main Thread, fresh Brain/context per accepted input; #4820 and #4916 exact owner reconciliation of unknown outcomes without replay, false completion, false mail acknowledgement or inferred native approval.
- Feature Tree has an independent Inspector and progressive specification, with actual evidence distinct from delivery state (#4834, #4839, #4840). Per-PR mandatory cross-model review retired (#4837); actual authorization and risk-based independent review remain. Night Shift is a design, not an active execution mode.
- Project-isolated Board/Feature Tree/architecture/ADR and BBS; actual source observations, bounded polling and native permission relay. #4914 batches background proof reads and reduces redundant API polling; field request rate not measured.
- One authoritative SQLite operator audit after the approved **one-time offline cutover** (#4917, exact Required CI passed). No silent creation for ambiguous missing legacy, no dual writer. Preserve legacy bytes and unresolved intents. Hot-journal recovery is SQLite's native rollback, not a replay.
- Verified history and explicit durable unsent draft recovery (#4846/#4915); scoped Tools facts (#4918) including observed/declared native plugin metadata, unknown distinct from empty. Remaining Worker side Thread, actual cleanup/archive, whole Code mode, account-connected/child plugin inventory and model-first static document retirement are next-version scope in Whiteboard P56 and existing feature contracts. Do not claim all original feature scenarios complete.
- ArchContext 0.24.0 official npm packages and exact GitHub tag upstream 3d0e66f8d1c0d12dfe0df5acb57a5f2d8d6fb331, upstream 34/34 release Verify, archive integrity verified. RH #4919 exact [published-package integration receipt](https://github.com/aimpact-inc/repo-harness/actions/runs/53142901552/artifacts/18401719600) passed. Native pilot Mac ARM64, verified WASM fallback elsewhere; no claimed RSS decrease or arbitrary heap limit.
- Remove old HTML projection output, obsolete office shell, stale evals and historical CI false advisories; actual native/architecture/installation responsibility retained. Software Factory Line/Campus preview evidence bounded to verified events.
- Windows NSH Setup v0.1.2 pinned compiler (#4847) remains opt-in unsigned installer preview, official four archive set unchanged until real Windows install/update/uninstall evidence.

## Upgrade and explicit cutover

1. Use the normal terminal installer / owner release assets or standalone `rh update --version 0.47.0` from published 0.46.0. Verify the exact downloaded archive integrity, inherited user files and backup/recovery rules.
2. Before first use of the changed audit authority, **stop all old RH CLI/desktop/Supervisor writers**; once the new CLI is available, the Owner runs `rh operator audit-activate --attest-all-old-writers-stopped` on the actual account. Only for a truly new account with no previous audit effects, add `--attest-new-account-no-prior-audit`. Never use the fresh attestation to skip lost or malformed audit history. No repeat activation on startup; do not alter archived bytes or unresolved intent. If activation reports incomplete/unknown, stop and reconcile the existing marker/archive/staged files instead of deleting them.
3. Verify actual installed PM identity, readback of prior history, unresolved input preservation, correct project binding, native approval and cleanup status, and explicit owner continuation only after evidence. Closing a UI pane does not imply stopping/archiving a worker.
4. Verify `rh doctor`, `rh setup check`, packaged app launch and version readback, architecture readiness and emitted actionable repair reason. No claim that old generated docs were retired.

## Release evidence (pending exact release SHA)

| Evidence | Status |
| --- | --- |
| #4917 and #4919 exact Required CI and specific merge acceptance | Passed: [#4917](https://github.com/aimpact-inc/repo-harness/actions/runs/53141807838), [#4919](https://github.com/aimpact-inc/repo-harness/actions/runs/53142901552); both merged |
| Exact release prep PR, version consistency, historical CHANGELOG unchanged except new section, registry version unpublished | Pending |
| Exact main full CI dispatch and same-tree Desktop package run, four official archives and SHA-256 | Pending |
| Desktop carrot ICNS/ICO/Linux launcher actual package evidence (#4774) | Pending |
| NSH Setup v0.1.2 Windows preview unsigned .exe + checksum + notices, real Windows install/update/uninstall | Pending / preview not official release asset |
| probe.yml release-rehearsal Ubuntu + macOS Intel, published v0.46.0 -> unpublished 0.47.0 | Pending |
| #4761 actual architecture writer/ownership/freshness result | Pending; don't represent old human-action as fixed without evidence |
| Skill eval full_test_count / dry_run_ratio / grader_pass_rate / effectiveness_authority | Evidence unavailable; no claim of measured effectiveness |

## Owner steps

Wait for the bound release tree evidence. Owner runs `bash scripts/release-owner-steps.sh plan 0.47.0` and the printed steps in their local release worktree. Dot does not publish or create tag/release.

## Rollback

Before publication revert the release preparation PR. After publication preserve immutable release artifacts and issue a corrective release. The audit cutover is an explicit local authority change: never restore a legacy writer automatically or pretend reverting Git rolls back the external effects or audit database.
