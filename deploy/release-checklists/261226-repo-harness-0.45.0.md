# repo-harness 0.45.0 release preparation

## Release scope

- Prepare the npm package `repo-harness@0.45.0`. The previous release is `v0.44.1` at `44566f4426f993e8f6860cfd74b2642880644c13`. The source before this preparation is `5d126182fec094d161587975145b54fe04d9567e`.
- The release is a minor version, not 0.44.2, because it breaks two contracts: `rh update` refuses a host older than 0.38.0, and `rh upgrade` and `rh init` know only the repository files of releases from 0.38.0 onward (#4505).
- It also moves saved seats off GPT-6.2 Sol and GPT-6.1 Terra to GPT-6.3 Astra (#4512, #4517), makes `rh doctor` report Codex hooks that are not trusted (#4514), and builds the Desktop app with NSH 0.11.0 (#4521). See [the changelog](../../docs/CHANGELOG.md) for the full list.
- The archctx and archctx-contracts pins stay at 0.21.3. `oxc-parser` 0.164.0 is a new runtime dependency (#4503).
- The owner asked for this release on 2026-12-26. This change prepares the release. Publication and the Git tag remain owner actions.

## Upgrade

Do these steps in this order on each host.

1. On 0.44.1, run `rh upgrade --registered` and read the preview. Then run the `Apply` command that it prints. 0.45.0 does not know repository files that only a release before 0.38.0 wrote.
2. Let each worker terminal on GPT-6.2 Sol or GPT-6.1 Terra finish, or close it. `rh update` stops while a live terminal has an old worker id.
3. Run `rh update --version 0.45.0`. Read the seat changes that it prints. Check `rh --version`.
4. Run `rh doctor`. If it names Codex hooks that are not trusted, open `codex`, run `/hooks` and trust them.
5. Update the Desktop app at the same time. The conversation protocol is now 2, and an older app refuses it.

A host older than 0.38.0 goes to 0.40.2 first. `rh update` changes nothing there and prints the commands.

## Acceptance environment

The upgrade rehearsal ran at `4fbaf78a9ab8068f780fd319b6c4034251ecf846`. Later commits of the release PR change only this checklist.

- Ubuntu, lane `release-rehearsal` of `probe.yml`: [pass](https://github.com/aimpact-inc/repo-harness/actions/runs/51917747403), with `TARBALL SERVED repo-harness 0.45.0` and `[rehearsal] OK: 0.44.1 -> 0.45.0`.
- `macos-15-intel`, the same lane: [no result](https://github.com/aimpact-inc/repo-harness/actions/runs/51917749207). The image does not have `~/.local/bin` on `PATH`, so the parent 0.44.1 stopped at `ensure herdr-core` before the candidate started.
- The owner's Mac, in a disposable HOME, with the packed candidate from a loopback registry: pass. `rh update --version 0.45.0` exited 0, `rh --version` gave 0.45.0, and `rh doctor` had 0 failures. Two worker seats on GPT-6.2 Sol moved to GPT-6.3 Astra at the same effort: one merged into an existing worker, one got a new id. A second update left the configuration, the install state and the hooks byte for byte the same. This is a hand-made run and it does not replace the lane.

## Verification

- The scheduled full daily run of `CI` passed on the source commit: [run](https://github.com/aimpact-inc/repo-harness/actions/runs/51864001089). It runs all tests, the expensive release cases and the package install smoke. Run it again on the release commit before the publish.
- `Required / CI` on the release PR.
- `bun scripts/check-released-managed-values.ts` matches the release entries, including the candidate.
- `bun scripts/check-changelog-released-sections.ts --base origin/main` keeps the bytes of the earlier sections.
- The consumer architecture smoke is the test "a registry consumer without code facts or a projection manifest gets one architecture line (#850)" in `tests/hook-runtime.test.ts`.
- #4523 had no changelog fragment, so this preparation writes its entry. It also adds the upgrade step of #4505.
- Skill eval evidence is unavailable: no skill eval ran for this release.

## Not verified

- The rehearsal updates a fresh machine. `rh update` failed on used hosts after 0.39.0, 0.39.1, 0.40.0 and 0.44.0, and the rehearsal did not find those failures. #4528 adds used-host states to it and is not in this release. After such a failure `rh update` goes back to the old version.
- The disposable HOME on the Mac had no `codex`, `claude` or `pi`. The Codex hook trust check, the Pi package, the move of an orchestrator seat or an owner route, and the stop on a live worker terminal have only their unit tests.
- The generated architecture documents of six modules are behind `main` (#4522). The npm package does not contain them.

## Owner steps

After merge, run the read-only preflight from the release checkout.

```sh
git fetch origin
RELEASE_REMOTE=origin bash scripts/release-owner-steps.sh plan 0.45.0
```

Check the bound commit and the upgrade notes. Only the owner starts publication. Keep the saved plan if a publication step stops. Check npm before retrying any step that might have completed.

## Rollback

Before publication, revert the release preparation squash commit. After publication, keep the tag and issue a corrective patch. `rh update` saves the old seat configuration with a `.bak-` name; a host that goes back to 0.44.1 restores it.
