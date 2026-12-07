# repo-harness 0.40.2 publication record

## Release scope

- Release date: 2026-12-07. The release includes `repo-harness` only.
- Parent release: `v0.40.1` at `9621f753a5151f79361e451f02f29bd73ccd5e16`. Base source: `a123d2032` (main after PR #4123). Git lists 3 commits in this range, without the prep PR.
- Reason: ship the statusless ADR/template/downstream-SOP contract (#4124), the deterministic `AdrContract` CI rule and `Medium` review floor for `docs/adr/**` PRs (#4125), and per-host `codegraph_retired` ledger markers (#4122, PR #4123).
- Version: patch bump (`0.40.2`), keeping `0.41.0` reserved for #4102 (owner decision 2026-12-07 06:29 UTC).
- Changelog: 3 fragments assembled (`4122.added.md`, plus `4124.changed.md` and `4125.added.md` added in this prep PR), plus the Upgrade subsection.

| PR | Commit | Change |
|---|---|---|
| [#4124](https://github.com/aimpact-inc/repo-harness/pull/4124) | `5a6615d16` | docs(workflow): remove prose status fields and harden downstream ADR lifecycle SOPs |
| [#4125](https://github.com/aimpact-inc/repo-harness/pull/4125) | `3a450d94b` | feat(ci): add deterministic AdrContract rule and raise docs/adr PRs to Medium tier |
| [#4123](https://github.com/aimpact-inc/repo-harness/pull/4123) | `a123d2032` | feat(host-config): record a per-host CodeGraph retirement marker (#4122) |

## Upgrade

- Run `rh update` once on each host after installing `0.40.2` to record the durable `codegraph_retired` host-config marker (#4122). [0.40.2 upgrade instructions](../../docs/CHANGELOG.md#0402---2026-12-07)
- Run `rh upgrade --apply` in adopted repositories to refresh unmodified root `AGENTS.md` and `CLAUDE.md` with the new ADR authority and conflict-precedence rules (#4124).
- Run `rh rules check AdrContract --base origin/main --all` in adopted repositories to surface missing `archcontext.adr/v1` frontmatter, unknown `appliesTo` node IDs, prose `status` fields, or stacked `## Amendment` sections (#4125).

## Acceptance environment

- Upgrade rehearsal workflow (`gh workflow run probe.yml --ref chore/release-0.40.2 -f lane=release-rehearsal -f runner=ubuntu-latest`): dispatched on this prep branch; see PR # body / Actions run for `[rehearsal] OK: 0.40.1 -> 0.40.2` and `TARBALL SERVED repo-harness 0.40.2`.
- Consumer architecture smoke: covered by `tests/hook-runtime.test.ts` ("a registry consumer without code facts or a projection manifest gets one architecture line (#850)").

## Verification

Local checks ran on 2026-12-07 on macOS arm64 in `/tmp/repo-harness-wt-release-prep-0.40.2` on the prep branch (`chore/release-0.40.2`).

| Command | Result |
|---|---|
| `git diff --check origin/main...HEAD` | Pass (exit 0) |
| `bun run check:type` | Pass (exit 0) |
| `bun run check:state-boundaries` | Pass (exit 0) |
| `bun run check:cli-manifest` | Pass (exit 0) |
| `bun scripts/check-skill-version.ts` | Pass (`repo-harness=0.40.2, template=0.40.2`) |
| `bun scripts/check-changelog-released-sections.ts --base origin/main` | Pass (exit 0) |
| `bun scripts/check-archimap-links.ts` | Pass (`{"dead":[],"missing":[]}`) |
| `bun scripts/check-released-managed-values.ts` | Pass (exit 0) |
| `bash scripts/check-context-files.sh` | Pass (`[ContextScan] SAFE`) |
| `bun run check:reference-configs` | Pass (`projection OK: 23 docs`) |
| `bun src/cli/index.ts rules check AdrContract --base origin/main --all` | Pass (`7 files, 0 findings, 0 carried`) |

`Required / CI` on the ready head is the CI record. The npm registry has no `repo-harness@0.40.2`, and the remote has no `v0.40.2` tag. Skill eval evidence (`full_test_count`, `dry_run_ratio`, `grader_pass_rate`, `effectiveness_authority`) is unavailable: no skill eval ran for this release.

## Owner steps

After the prep PR merges, on the owner's host in the repo-harness checkout:

```
git fetch origin
RELEASE_REMOTE=origin bash scripts/release-owner-steps.sh run 0.40.2
rh update
```

`run` finds the release commit (the squash commit of the prep PR), asks for confirmation, prepares the pinned release worktree, installs frozen dependencies, runs the guard, publishes with npm web auth, tags the commit, creates the GitHub Release and verifies them. If `run` stops, the plain path is, with `<release commit>` the squash commit of the prep PR:

```
git worktree add /tmp/repo-harness-wt-release-0.40.2 <release commit>
cd /tmp/repo-harness-wt-release-0.40.2 && bun install --frozen-lockfile
npm publish --auth-type=web
git tag -a v0.40.2 <release commit> -m "repo-harness 0.40.2" && git push origin v0.40.2
bash scripts/release-owner-steps.sh notes 0.40.2 <release commit> > /tmp/notes-0.40.2.md
gh release create v0.40.2 --repo aimpact-inc/repo-harness --verify-tag --title "repo-harness 0.40.2" --notes-file /tmp/notes-0.40.2.md
```

## Rollback

Before publication, close the prep PR or run `git revert <squash-commit>` after merge. After publication, keep the tag and release a corrective patch.
