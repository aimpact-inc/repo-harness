# repo-harness 0.43.0 release preparation

## Release scope

- Prepare the npm package `repo-harness@0.43.0`. The previous release is `v0.42.1` at `b504d60dcc95f9e97f758e40a7ac6100e895b3a4`. The source before this preparation is `1eacfd9a347e4d37069cb5e24405951fc39af557`.
- The minor release adds contract drift checks, the Architecture Steward panel, stack-based project creation and a quota reset command. It updates the board and seat workflows. See [the changelog](../../docs/CHANGELOG.md) for the full list.
- The CLI pins archctx and archctx-contracts to 0.21.3. Desktop uses the same contracts. See the [upstream compatibility notes](https://github.com/Ancienttwo/arch-context/blob/0a2847f9673a04c40b12965d020197e3c0be585b/deploy/release-checklists/archctx-0.21.3.md).
- This change prepares the release. Publication and the Git tag remain owner actions.

## Upgrade

1. If you run archctx 0.21.1, finish any pending `docs apply` with that CLI. Stop a running 0.21.1 or 0.21.2 daemon with `archctx daemon stop` before you upgrade.
2. After publication, run `rh update --version 0.43.0` from a 0.42.1 installation. Check `rh --version` and the managed archctx link.
3. For archctx versions before 0.21.2, run `rh arch index seed --json` once in each repository that uses the architecture plugin. Keep existing 0.21.2 `builtin-v4` indexes. Check selectors with `rh arch flows check`.

## Acceptance environment

Run the upgrade rehearsal on a disposable GitHub-hosted Ubuntu runner. Use Node 24 and Bun 1.4.4. The rehearsal serves a locally packed candidate to the published parent through a loopback registry. It checks the CLI version and managed archctx link. Keep the run links and the tested revision in the release PR.

## Verification

- [Clean-room integration](../../docs/verification/axr5-archctx-clean-room-readback.json) verified packaged 0.21.3 from upstream commit `0a2847f9`, a matching render and zero writes on the second apply.
- [Desktop](https://github.com/aimpact-inc/repo-harness/actions/runs/48976967179) passed all 74 tests on each of Linux, Windows and macOS. All three builds passed.
- [Linux package smoke](https://github.com/aimpact-inc/repo-harness/actions/runs/48977059786/job/150640880864) confirmed that the cloud doctor used the pinned Pi 1.9.0 on #4303.
- [Managed value generation](https://github.com/aimpact-inc/repo-harness/actions/runs/48977190813/job/150641294991) reproduced 125 release entries, including the candidate.
- Check the release PR for the final `Required / CI`, release gate, assembled notes, architecture freshness and upgrade rehearsal results.

## Owner steps

After merge, run the read-only preflight from the release checkout.

```sh
git fetch origin
RELEASE_REMOTE=origin bash scripts/release-owner-steps.sh plan 0.43.0
```

Check the bound commit and the upgrade notes. Only the owner starts publication. Keep the saved plan if a publication step stops. Check npm before retrying any step that might have completed.

## Rollback

Before publication, revert the release amendments in reverse order, then revert the release preparation squash commit. After publication, keep the tag and issue a corrective patch.
