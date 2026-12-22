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

Before publication, revert the release amendments in reverse order, then revert the release preparation squash commit. After publication, keep the tag and issue a corrective patch. A host that goes back to 0.43.0 must stop `rh board supervisor` and restore the saved configuration. 0.43.0 does not read `~/.repo-harness/mailbox/`.
