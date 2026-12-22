# repo-harness 0.44.1 release preparation

## Release scope

- Prepare the npm package `repo-harness@0.44.1`. The previous release is `v0.44.0` at `dc99e9b9a408f9bd279764da07d53a7d7213a6f2`.
- Reason: `rh update` to 0.44.0 stops on a Mac whose volume got a new device number after a restart. The fleet installer reported `drift` on `~/.codex/agents/explorer.toml`, a file that rh wrote. 0.44.0 changes that file, so each such Mac fails at this update (#4492).
- The patch release has one product change (#4494) and one documentation change, the live mailbox results (#4493).
- The owner asked for this release on 2026-12-23, after the merge of #4494.
- This change prepares the release. Publication and the Git tag remain owner actions.

## Upgrade

- From 0.44.0: `rh update --version 0.44.1`. The release has no migration.
- From 0.43.0: do the upgrade steps of 0.44.0 in [its checklist](261223-repo-harness-0.44.0.md), with version 0.44.1.
- A host whose update to 0.44.0 stopped with `drift` runs `rh update --version 0.44.1`. The option `--force` is not necessary.

## Acceptance environment

Run the upgrade rehearsal on a disposable GitHub-hosted runner: lane `release-rehearsal` of `probe.yml`, on Ubuntu. The release PR has the run link, the tested revision, the line `[rehearsal] OK: 0.44.0 -> 0.44.1` and the line `TARBALL SERVED repo-harness 0.44.1`.

## Verification

- `Required / CI` on the release PR, and a full daily run of `CI` on the release commit before the publish. The release PR has the links.
- The new Darwin test in `tests/install-agent-fleet.test.ts` fails without the fix and passes with it. CI runs that file on Linux, where the test is skipped, so the macOS result is from the owner's Mac (#4494).
- `bun scripts/check-released-managed-values.ts` matches the release entries, including the candidate.
- `bun scripts/check-changelog-released-sections.ts --base origin/main` keeps the bytes of the earlier sections.
- Skill eval evidence is unavailable: no skill eval ran for this release.

## Not verified

- The changes in `external-skills.ts` and `upgrade.ts` have no test of their own for a new device number (#4494).
- No update ran on a Mac between two real device numbers. The test changes the recorded number.

## Owner steps

After merge, run the read-only preflight from the release checkout.

```sh
git fetch origin
RELEASE_REMOTE=origin bash scripts/release-owner-steps.sh plan 0.44.1
```

Check the bound commit and the upgrade notes. Only the owner starts publication. Keep the saved plan if a publication step stops. Check npm before retrying any step that might have completed.

## Rollback

Before publication, revert the release preparation squash commit. After publication, keep the tag and issue a corrective patch. A host can go back to 0.44.0 with `rh update --version 0.44.0`.
