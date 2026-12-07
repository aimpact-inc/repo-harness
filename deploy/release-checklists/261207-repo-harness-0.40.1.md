# repo-harness 0.40.1 publication record

## Release scope

- Release date: 2026-12-07. The release includes `repo-harness` only.
- Parent release: `v0.40.0` at `9b4921dc123e5dcd16030937875c0d7df17ab617`. Base source: `64b246ff1` (main after PR #4116). Git lists 4 commits in this range, without the prep PR.
- Reason: owner request, 2026-12-07 06:27 UTC (#4120). The owner's `rh update` from 0.39.2 to 0.40.0 rolled back at "install agent fleet" (#4108). After the workaround, no seat launched, because 0.40.0 refuses the stored orchestrator route (#4112). `rh upgrade` also listed 4 absent files as leftovers (#4109).
- Version: patch bump. The release also ships the OS seat sandbox for managed seat launches (#4049, PR #4106), which merged to main from the AGY line before the cut.
- Not in this release: #4102 (PR #4117). Owner decision 2026-12-07 06:29 UTC: it ships in 0.41.0, so 0.39.x hosts can still update straight to 0.40.1.
- Changelog: 4 fragments are assembled. The #4049 fragment was added in this prep PR, because PR #4106 had none. The Upgrade section was written in this prep PR.

| PR | Commit | Change |
|---|---|---|
| [#4116](https://github.com/aimpact-inc/repo-harness/pull/4116) | `64b246ff1` | fix(seats): doctor seats check and update refusal name an invalid seat route (#4112) |
| [#4113](https://github.com/aimpact-inc/repo-harness/pull/4113) | `e81de6c2c` | fix(fleet): adopt unrecorded fleet files that equal a released render; name refused files in the failed step (#4108) |
| [#4115](https://github.com/aimpact-inc/repo-harness/pull/4115) | `03661daa9` | fix(upgrade): skip absent retired paths and paths under a live package skill link (#4109) |
| [#4106](https://github.com/aimpact-inc/repo-harness/pull/4106) | `b3ecb792a` | feat(security): wrap seat launches in OS sandbox and compose Codex outer Seatbelt (#4049) |

## Upgrade

- Run `rh update` once on each host after installing `0.40.1`. [0.40.1 upgrade instructions](../../docs/CHANGELOG.md#0401---2026-12-07)
- A host that rolled back at "install agent fleet" during the 0.40.0 update can update again. 0.40.1 refreshes the unedited fleet files that a release wrote and keeps a vault copy of each.
- `rh update` stops before it commits when the stored seats section does not decode, and names the key and the repair command.
- macOS checks (Darwin arm64, disposable HOME for each; `710ca37c9` changes only the rehearsal script from `393149e88`; later prep commits change only this checklist):
  - `bun install --frozen-lockfile` and `bun pm pack` on `393149e88`: exit 0 (`repo-harness-0.40.1.tgz`).
  - `scripts/check-tarball-install-smoke.sh` on the packed tarball, with no `claude`, `codex`, `pi` or `agy` on `PATH`: exit 0 (Operator, Antigravity install, hooks, doctor and uninstall OK).
  - `scripts/check-release-upgrade-rehearsal.sh` on `710ca37c9`: exit 0, `OK: 0.40.0 -> 0.40.1`, archctx link `0.19.1 -> 0.19.1`. On `393149e88` it failed at the parent install (`unknown option '--no-codegraph'`, a flag that 0.40.0 removed); `710ca37c9` drops the flag.
  - #4108 path: published `repo-harness@0.39.2` pinned, unedited 0.39.2 `explorer.md` and `explorer.toml` (the same sha256 as on the owner's host), all 6 fleet path records removed, then `update --version 0.40.1` against the packed candidate: exit 0, `OK: 0.39.2 -> 0.40.1`, archctx `0.18.6 -> 0.19.1`. Both explorer files refreshed with `replaced` core records and 2 vault copies; the other 4 fleet files stayed up to date with no record. `rh uninstall` (dry run and run) restored both files from the vault, and `shasum -a 256 -c` matched the original 0.39.2 bytes.
  - Seat sandbox (#4049) on `710ca37c9` with the real host logins: `rh seats argv` for orchestrator (claude), worker-opus (claude), worker (codex), gatekeeper (pi) and worker-neon-deep (agy) returns argv that starts with `/usr/bin/sandbox-exec -f <policy>` and sets `REPO_HARNESS_SEAT_SANDBOX=darwin`. In a HOME with no host logins every seat refuses with `seat_provider_unavailable` (fail closed). One `rh seats launch` of an agy seat started under `sandbox-exec`, read `README.md` and `package.json` (0.40.1) in the worktree, reported `REPO_HARNESS_SEAT_SANDBOX=darwin` and made no edits.
  - Not covered: the Linux bwrap/Landlock path and npm provenance.

## Verification

Local checks ran on 2026-12-07 in a Claude Code on the web container (Linux x86_64) on the prep branch.

| Command | Result |
|---|---|
| `git diff --check origin/main...HEAD` | Pass (exit 0) |
| `bun run check:type` | Pass (exit 0) |
| `bun run check:state-boundaries` | Pass (727 TypeScript files) |
| `bun run check:cli-manifest` | Pass (exit 0) |
| `bun scripts/check-skill-version.ts` | Pass (`repo-harness=0.40.1, template=0.40.1`) |
| `bun scripts/check-changelog-released-sections.ts --base origin/main` | Pass (144 released sections keep their bytes) |
| `bun scripts/check-archimap-links.ts` | Pass (`{"dead":[],"missing":[]}`) |
| `bun scripts/check-released-managed-values.ts` | Pass (matches 120 release tags, `v0.40.1` included) |
| `bash scripts/check-context-files.sh` | Pass (`[ContextScan] SAFE`) |
| `bun run check:reference-configs` | Pass (`projection OK: 23 docs`) |

`Required / CI` on the ready head is the CI record. The npm registry has no `repo-harness@0.40.1`, and the remote has no `v0.40.1` tag. Skill eval evidence (`full_test_count`, `dry_run_ratio`, `grader_pass_rate`, `effectiveness_authority`) is unavailable: no skill eval ran for this release.

## Owner steps

After the prep PR merges, on the owner's host in the repo-harness checkout:

```
git fetch origin
RELEASE_REMOTE=origin bash scripts/release-owner-steps.sh run 0.40.1
rh update
```

`run` finds the release commit (the squash commit of the prep PR), asks for confirmation, prepares the pinned release worktree, installs frozen dependencies, runs the guard, publishes with npm web auth, tags the commit, creates the GitHub Release and verifies them. If `run` stops, the plain path is, with `<release commit>` the squash commit of the prep PR:

```
git worktree add /tmp/repo-harness-wt-release-0.40.1 <release commit>
cd /tmp/repo-harness-wt-release-0.40.1 && bun install --frozen-lockfile
npm publish --auth-type=web
git tag -a v0.40.1 <release commit> -m "repo-harness 0.40.1" && git push origin v0.40.1
bash scripts/release-owner-steps.sh notes 0.40.1 <release commit> > /tmp/notes-0.40.1.md
gh release create v0.40.1 --repo aimpact-inc/repo-harness --verify-tag --title "repo-harness 0.40.1" --notes-file /tmp/notes-0.40.1.md
```

## Rollback

Before publication, close the prep PR or run `git revert <squash-commit>` after merge. After publication, keep the tag and release a corrective patch.
