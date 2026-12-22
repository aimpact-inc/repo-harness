# repo-harness 0.44.0 release preparation

## Release scope

- Prepare the npm package `repo-harness@0.44.0`. The previous release is `v0.43.0` at `@PARENT_SHA@`. The source before this preparation is `@SOURCE_SHA@`.
- The minor release adds the seat mailbox and its Supervisor, worker seats named by model with four priority lists, and the Desktop console with Home, Office, Conversation, Pages and Environment on live reads. It removes the advisor seat, `rh review round` and the OAR package. See [the changelog](../../docs/CHANGELOG.md) for the full list.
- The archctx and archctx-contracts pins stay at 0.21.3. The type packages and the bootstrap use Bun 1.5.0.
- This change prepares the release. Publication and the Git tag remain owner actions.

## Upgrade

Do these steps in this order on each host.

1. Let each worker terminal finish, or close it. `rh update` writes no seat configuration while a live terminal has an old worker id.
2. Stop the running `rh board supervisor` process and each advisor timer. Close each advisor terminal.
3. Run `rh update --version 0.44.0`. It saves the old configuration with a `.bak-` name, moves the worker seats and lists to the new form, and removes the advisor fields. Check `rh --version`.
4. Update the Desktop app at the same time. An older app cannot read the new protocols.
5. Start `rh board supervisor` again. Until then Home says that the message service did not answer correctly, and Conversation says that the access ended.
6. Start the orchestrator and one watcher for each active parent again. The changelog has the commands.
7. Change the `route:important_deep`, `route:important_fast`, `route:simple_deep` and `route:simple_fast` label of each open issue to `route:deep`, `route:normal` or `route:fast`.

## Acceptance environment

Run the upgrade rehearsal on a disposable GitHub-hosted runner. The rehearsal serves a locally packed candidate to the published parent through a loopback registry. It checks the CLI version and the managed archctx link.

@REHEARSAL@

## Verification

@VERIFICATION@

## Not verified

- No live model has completed a mailbox round trip on a Claude seat or an agy seat. The owner approved one run on each after this release is installed (#4459). Both hosts use the Herdr `[rh-wake]` fallback.
- No product path delivers a waiting message to an agy seat that was started again. The message becomes `superseded` (#4459).

## Owner steps

After merge, run the read-only preflight from the release checkout.

```sh
git fetch origin
RELEASE_REMOTE=origin bash scripts/release-owner-steps.sh plan 0.44.0
```

Check the bound commit and the upgrade notes. Only the owner starts publication. Keep the saved plan if a publication step stops. Check npm before retrying any step that might have completed.

## Rollback

Before publication, revert the release amendments in reverse order, then revert the release preparation squash commit. After publication, keep the tag and issue a corrective patch. A host that goes back to 0.43.0 must stop `rh board supervisor`, delete `~/.repo-harness/mailbox/bbs.json` and restore the saved configuration.
