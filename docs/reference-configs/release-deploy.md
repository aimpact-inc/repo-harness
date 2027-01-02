# Release Process & Deployment Reference

> Repo-harness-managed release rules and the owner release gate.

## Repo Role

This repo keeps deployment contract surfaces under `deploy/` and private runtime
state under ignored `_ops/`.

Release prep is one PR. Commit the CHANGELOG section, the version bumps and the
release checklist. The v0.46.0 cutover fingerprints are fixed; release prep does
not replay tags or accumulate historical values. Amending an unpublished release's notes or checklist needs no
version-stamp reset or re-cut. The changelog check treats a `## [x.y.z]` heading on the base as
released, even without a tag, except the newest heading while no `v<x.y.z>` tag
holds it. A section merged earlier cannot be edited in the release prep PR.

Each PR writes its entry in `docs/changelog.d/<issue>.<category>.md`. Release
prep runs `bun scripts/changelog-fragments.ts assemble --version <x.y.z> --date <YYYY-MM-DD>`
to move those entries into `## [x.y.z]` and delete the fragment files.

Before final validation, fetch `origin` and compare the SHA from
`bash scripts/release-owner-steps.sh plan <version>` with the intended candidate.
A fix to code or tests alone does not move the release SHA. To include a later
fix, amend the checklist for that version in a PR. After merge, run the plan
again and validate the selected commit. Record results outside the checklist
to keep the selected commit fixed.

A release depends on green CI for the release SHA. The daily functional CI
lane runs the tarball install smoke. Pull requests
run no macOS, Windows or Desktop package job, so the daily runs of `ci.yml` and
`desktop.yml` are the only evidence for them. `ci.yml` must be green on the
release SHA. `desktop.yml` must be green on a commit with the same Git tree (see
below). When the last daily run is older than the release SHA, start one with
`gh workflow run ci.yml --ref main` and `gh workflow run desktop.yml --ref main`. Use
`bun run check:release` to repeat those checks locally on an unpublished
candidate when needed.

`npm publish --auth-type=web` publishes `repo-harness`. Its `prepublishOnly`
hook checks helper drift and the Desktop versions, and verifies that the version
is unpublished.
After publishing, `check:release-published` verifies the registry tarball
and latest tag, the Git version tag, and the core runtime receipt.

## Desktop Is the Main Release

A release ships Desktop. Desktop holds the same version of the CLI and its own
Bun. `scripts/check-skill-version.ts` keeps `desktop/nsh.json` and
`desktop/package.json` at the version of `package.json`. The npm package gets
the same version in the same release, because `rh update` and the cloud setup
script read npm. It is never published alone (owner, 2026-12-30).

Each GitHub Release holds four archives, each with a `.sha256` file:

- `repo-harness-desktop-macos-arm64.tar.gz`
- `repo-harness-desktop-macos-x64.tar.gz`
- `repo-harness-desktop-linux-x64.tar.gz`
- `repo-harness-desktop-windows-x64.zip`

The release remote must be the repository that `package.json` names. The script
refuses a fork.

`desktop.yml` must build and upload the archives; the PR for #4545 adds the macOS arm64
archive and the `.sha256` files. A release commit without them stops in step 1,
before any local setup or publish. The release takes them from a green run whose commit
has the same Git tree as the release commit. A squash merge keeps the tree when
the release branch contains the newest `main`. So build on the release branch
before its merge with `gh workflow run desktop.yml --ref <release branch>`, and
merge when the run is green. If `main` moves first, run it again. A pull request
run does not count. GitHub keeps the archives of a run for 7 days.

The macOS app has an ad hoc signature and no notarization. The terminal
installer of #4545 works with it. macOS blocks an archive that a browser downloaded.

## Owner Release GO

The life cycle stops at the merged release PR. One path releases it: the host
command list of `bash scripts/release-owner-steps.sh plan <version>`. It runs
from the release worktree `/tmp/repo-harness-wt-release-<version>`. On the
owner's explicit word for one release, the owner-authorized operator runs the
whole list.
The owner confirms the npm login in the browser, because each publish uses
`npm publish --auth-type=web`. No npm token exists.

Keep the printed list and mark a step when its command exits 0. A marked step
is done and never runs again. An unmarked step is unknown in a continued run.
`plan` refuses once a package is on npm or the tag exists, so a continued run
uses the list that the first `plan` printed. The list serves a first run and a
continued run. Stop at the first failure and report it. A host publish has no
npm provenance statement.

Settle npm first. A continued run first runs
`bash scripts/release-owner-steps.sh wait <package> <version>` for each package
whose publish step has no mark, and only then reads the states of steps 1 and
2. In this settle, a wait that ends without the version means the package is not
published: its publish step runs, and this is not the stop at the first failure.

1. Desktop and worktree: `git fetch origin && RELEASE_REMOTE=origin bash <launcher-checkout>/scripts/release-owner-steps.sh desktop <version> <sha> && git worktree add --detach /tmp/repo-harness-wt-release-<version> <sha> && cd /tmp/repo-harness-wt-release-<version> && bun install --frozen-lockfile`.
   `desktop` downloads the archives to `/tmp/repo-harness-wt-release-<version>.desktop`.
   Its `manifest` binds them to the repository of the release remote, the
   release tree, the run and the file digests. A second run checks them again.
   After an amendment, remove that directory and run `desktop` again.
   Done state: a package of this version is on npm. Step 1 passed on `<sha>` before the
   first publish, so a continued run skips it and runs only
   `cd /tmp/repo-harness-wt-release-<version>`. When step 1 is not done and
   the worktree exists at `<sha>`, skip the `git worktree add`.
2. Publish: when `npm view repo-harness@<version> version` prints the version,
   skip this step. If it does not, run this command from the worktree root:
   `RELEASE_REMOTE=origin bash <launcher-checkout>/scripts/release-owner-steps.sh guard <version> <sha> && npm publish --auth-type=web`
   Run `guard` from the launcher checkout script, not the worktree copy. An
   older release commit does not have the tag destination check.
   Before the publish, `guard` also stops if `release_commit` moved to a
   newer same-version amendment; regenerate the plan and replace the release
   worktree. It also stops when the Desktop files do not match
   their manifest or the release tree.
3. `bash scripts/release-owner-steps.sh wait repo-harness <version> && RELEASE_REMOTE=origin bash scripts/release-owner-steps.sh check published <version>`
4. Tag: run `git ls-remote --tags origin "refs/tags/v<version>" "refs/tags/v<version>^{}"`.
   No output: run `RELEASE_REMOTE=origin bash <launcher-checkout>/scripts/release-owner-steps.sh tag <version> <sha>` from the worktree root.
   If local tag `v<version>` already peels to `<sha>`, this command skips tag creation and retries only the push.
   If local tag `v<version>` points elsewhere, this command stops before pushing.
   A `^{}` line that names `<sha>`: the tag is done; skip.
   Any other output: stop and report.
5. GitHub Release: `RELEASE_REMOTE=origin bash <launcher-checkout>/scripts/release-owner-steps.sh release <version> <sha>`
   It creates a draft, uploads the Desktop files, compares the digests that
   GitHub reports with the manifest and only then publishes the draft.
   After an interruption, run the same command again. It adds the missing files
   and publishes the draft. It never deletes or replaces a file. It stops before
   any write when the release has another title, other notes or a file of another
   build. For an unfinished upload it prints the command that removes it. When
   the Desktop directory is gone, run `desktop` first.
6. `RELEASE_REMOTE=origin bash scripts/release-owner-steps.sh check tagged <version> <sha>`
   It reads the tag and the GitHub Release, and compares the release files with
   the manifest of step 1.

`wait` polls `npm view <name>@<version> version` every 10 s for 15 minutes. A
wait that ends without the version fails with the package name. Inside step 3,
the wait follows publishes that exited 0: run the same step again later; do not
publish again. The settle above is the other case.

`bash scripts/release-owner-steps.sh plan <version>` runs read-only preflight
and prints `Release GO`, the release commit, this command list, and the host
post-release steps. `bash scripts/release-owner-steps.sh run <version>` prints
the bound plan and asks for owner confirmation before fetching, setting up
the worktree, or installing dependencies. The rolling
`archctx/projection` PR follows its own schedule and merges on green CI.

Confirm the host post-release steps explicitly on the release issue: `rh update`
on the owner host and the Upgrade steps of the release notes.

## Webapp Release Shape

- For a SaaS webapp with public SEO/SSR plus authenticated workspace, prefer one
  TanStack Start + Vite Cloudflare Worker under `apps/web`.
- Route `/` as SSR/prerender-capable public landing; route `/app` as client-only
  with route-level `ssr: false` when it owns auth, WebGL, or browser-only state.
- Deploy Start/Workers apps with `cf deploy` (Cloudflare CLI). Do not use
  `wrangler pages deploy`.
- Keep API, Agent, MCP, queue, and storage Workers separate only when they own
  distinct runtime authority; static `apps/marketing` Pages is legacy/rollback
  or content scope, not the default SEO/SSR webapp shape.

## Release Filings

Release filing documents live under `deploy/release-checklists/` and must use a
`YYMMDD-<package>-<version>.md` filename, for example
`260531-repo-harness-0.1.3.md`. The filing records the exact release scope,
source commit, verification, publish status, and any hold reason. Skill eval
evidence must record `full_test_count`, `dry_run_ratio`, `grader_pass_rate`, and
`effectiveness_authority`; full-test evidence is authoritative, dry-run-heavy
evidence is non-authoritative, and missing eval evidence must be called out as
unavailable. Readiness yellow flags from `repo-harness-check` must be recorded
with either the accepted reason or the concrete repair command. This includes
non-authoritative skill eval evidence. Do not rely only on npm or GitHub release
metadata for this local audit trail.

Historical filings retired from the old archive remain in the exact Git tree
at [9c97cb9a](https://github.com/aimpact-inc/repo-harness/tree/9c97cb9a846c91b0071a7f13d4170d1a71580043/deploy/release-checklists/archive).
To read a retired filing locally, use
`git show 9c97cb9a846c91b0071a7f13d4170d1a71580043:deploy/release-checklists/archive/<filename>`.
They retain their original recorded evidence and are not current release
instructions. Unresolved records and current release filings remain available.

Use [Owner Release GO](#owner-release-go) for the filing's "Owner steps"
section. The sequence ends with verification of the tag and GitHub Release.

For the 0.46 cutover, the release agent runs both upgrade rehearsals on
the same release prep head using published repo-harness@0.46.0 (not npm latest).
The candidate version must be absent from npm. Desktop packaged-install
rehearsal remains separate.

```sh
gh workflow run probe.yml --ref "$release_prep_branch" -f lane=release-rehearsal -f runner=ubuntu-latest
gh workflow run probe.yml --ref "$release_prep_branch" -f lane=release-rehearsal -f runner=macos-15-intel
```

Run `scripts/check-release-upgrade-rehearsal.sh` only in this lane. GitHub
discards each runner after the job. The script changes the parent install
before the update.

| Host state | Runners |
| --- | --- |
| Claude hook entries with a different JSON member order | Both |
| One skill link without a ledger record and another recreated with the same target | Both |
| A previously managed agent file without a ledger record | Both |
| A different device number in the remaining recorded identities | macOS |
| A user hook, a line outside the managed block in `CLAUDE.md` and a user agent file | Both |

The update must preserve the user content. No failed `rh doctor --json`
check may name a changed path. A second update must leave those paths
untouched. A PR that fixes an `rh update` failure adds the host state that caused it to the rehearsal.

In "Acceptance environment", record both run URLs. For each run, include
the state lines, `TARBALL SERVED repo-harness <candidate>` and
`[rehearsal] OK: <parent> -> <candidate>`.

The filing also records the consumer architecture smoke. A new consumer with a
capability registry, no code facts, no projection manifest and a branch
that adds an unowned path must show one architecture line at SessionStart or
Stop, not silence. The automated evidence is the `tests/hook-runtime.test.ts`
test "a registry consumer without code facts or a projection manifest gets
one architecture line (#850)".
