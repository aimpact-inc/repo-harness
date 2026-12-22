# repo-harness 0.44.0 release preparation

## Release scope

- Prepare the npm package `repo-harness@0.44.0`. The previous release is `v0.43.0` at `9c69ae4584758cca0b328d036640722746a7b83f`. The source before this preparation is `c0fb6b7bcfdcf3ac9e18fa832f77802d04144ff2`.
- The minor release adds the seat mailbox and its Supervisor, worker seats named by model with four priority lists, and the Desktop console with Home, Office, Conversation, Pages and Environment on live reads. It removes the advisor seat, `rh review round` and the OAR package. See [the changelog](../../docs/CHANGELOG.md) for the full list.
- The archctx and archctx-contracts pins stay at 0.21.3. The type packages and the bootstrap use Bun 1.5.0.
- This change prepares the release. Publication and the Git tag remain owner actions.

## Upgrade

Do these steps in this order on each host.

1. Let each worker terminal finish, or close it. `rh update` writes no seat configuration while a live terminal has an old worker id.
2. Stop each advisor timer and close each advisor terminal.
3. Run `rh update --version 0.44.0`. It saves the old configuration with a `.bak-` name, moves the worker seats and lists to the new form, and removes the advisor fields. Check `rh --version`.
4. Update the Desktop app at the same time. An older app cannot read the new protocols.
5. Start the orchestrator and one watcher for each active parent again. The changelog has the commands. The first one starts `rh board supervisor`, which is new in 0.44.0. Until it runs, Home and Conversation say that the message service does not run.
6. Change the `route:important_deep`, `route:important_fast`, `route:simple_deep` and `route:simple_fast` label of each open issue to `route:deep`, `route:normal` or `route:fast`.

## Acceptance environment

Run the upgrade rehearsal on a disposable GitHub-hosted runner. The rehearsal serves a locally packed candidate to the published parent through a loopback registry. It checks the CLI version and the managed archctx link. Lane `release-rehearsal` of `probe.yml` runs it on Ubuntu and macOS.

The release PR has the run links, the tested revision, the line `[rehearsal] OK: 0.43.0 -> 0.44.0` and the line `TARBALL SERVED repo-harness 0.44.0`.

## Verification

- A full daily run of `CI` on `main` runs all tests, the expensive release cases, the package install smoke and the architecture freshness check. Run it on the source commit before the merge, and on the release commit before the publish. The release PR has the links.
- `bun scripts/check-released-managed-values.ts` matches 126 release entries, including the candidate.
- `bun scripts/check-changelog-released-sections.ts --base origin/main` keeps the bytes of the 150 earlier sections.
- The seat migration ran on a copy of a real 0.43.0 configuration. It moved 12 worker seats and the four lists, and it wrote no other file.
- The consumer architecture smoke is the test "a registry consumer without code facts or a projection manifest gets one architecture line (#850)" in `tests/hook-runtime.test.ts`.
- Five changelog entries were corrected in this preparation, because a later change of the same release replaced what they said: #4340, #4354, #4357, #4368 and #4388. The upgrade entries of #4482 and #4483 are now one entry.

## Not verified

- A complete live mailbox round trip is not proved on a Claude seat or an agy seat. The owner approved one run on each after this release is installed (#4459). Both hosts use the Herdr `[rh-wake]` fallback.
- No product path delivers a waiting message to an agy seat that was started again. The message becomes `superseded` (#4459).

## Owner steps

After merge, run the read-only preflight from the release checkout.

```sh
git fetch origin
RELEASE_REMOTE=origin bash scripts/release-owner-steps.sh plan 0.44.0
```

Check the bound commit and the upgrade notes. Only the owner starts publication. Keep the saved plan if a publication step stops. Check npm before retrying any step that might have completed.

## Rollback

Before publication, revert the release amendments in reverse order, then revert the release preparation squash commit. After publication, keep the tag and issue a corrective patch. A host that goes back to 0.43.0 must stop `rh board supervisor` and restore the saved configuration. 0.43.0 does not read `~/.repo-harness/mailbox/`.
