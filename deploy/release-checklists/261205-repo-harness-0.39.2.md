# repo-harness 0.39.2 publication record

## Release scope

- Release date: 2026-12-05. The release includes `repo-harness` only.
- Parent release: `v0.39.1` at `c1a8e851ce05e26ad6f33752d2b1a71711771d67`. Base source: `137233c40` (main after PR #4025). Git lists 11 commits in this range.
- Reason: `rh update` from `0.38.5` to `0.39.1` failed and rolled back three times on the owner's Mac mini (2026-12-05, about 17:50, 17:53 and 18:17 UTC). The host has skill links from older releases: unrecorded package links under `~/.codex/skills`, `~/.claude/skills` and `~/.gemini/config/skills`, and recorded links whose identity changed after a move and restore. PR #4025 (#4023) adopts both shapes and keeps every other entry refused.
- Version: patch bump. No command, protocol or install-state format changes incompatibly.
- Changelog: fragments of #3937, #3953, #3954, #3974, #3975, #3976, #4018 and #4023 are assembled. The root-instruction shrink (#4002), the desktop contract import (#3995) and the architecture model fix (#4022) change no shipped behavior and have no entry.

| PR | Commit | Change |
|---|---|---|
| [#4006](https://github.com/aimpact-inc/repo-harness/pull/4006) | `655036a68` | board: add cloud claim and collaborator permission rules (#3974) |
| [#4007](https://github.com/aimpact-inc/repo-harness/pull/4007) | `8f0ce65ab` | feat(cli): declare per-command environment (local, cloud, both) (#3975) |
| [#4002](https://github.com/aimpact-inc/repo-harness/pull/4002) | `603f63f7f` | docs: shrink root CLAUDE.md and AGENTS.md and tighten size budget |
| [#3995](https://github.com/aimpact-inc/repo-harness/pull/3995) | `48135ccf7` | desktop: import operator contracts from src/core directly (#3981) |
| [#4010](https://github.com/aimpact-inc/repo-harness/pull/4010) | `4be6f032a` | feat(capacity): private-repo hourly snapshot (#3976) |
| [#4021](https://github.com/aimpact-inc/repo-harness/pull/4021) | `c0809452d` | board: show cloud boundary questions in openQuestions (#4018) |
| [#4022](https://github.com/aimpact-inc/repo-harness/pull/4022) | `67c206227` | arch: point board collect sink at collectBoardAsync (#4019) |
| [#3991](https://github.com/aimpact-inc/repo-harness/pull/3991) | `c6d1d71fd` | feat(worktrees): one authority for the merged-worktree proof (#3953) |
| [#3964](https://github.com/aimpact-inc/repo-harness/pull/3964) | `231e365af` | fix(windows): remove remaining task-session ps and slash splits (#3954) |
| [#3992](https://github.com/aimpact-inc/repo-harness/pull/3992) | `d50fe2eb8` | fix(windows): verify cleanup write targets on Windows (#3937) |
| [#4025](https://github.com/aimpact-inc/repo-harness/pull/4025) | `137233c40` | fix(update): adopt projected per-skill package links during rh update (#4023) |

## Upgrade

- Run `rh update` once on each host after installing `0.39.2`. [0.39.2 upgrade instructions](../../docs/CHANGELOG.md#0392---2026-12-05)
- macOS rehearsal of the owner host's state passed on PR #4025 head `36f5c4a05` (scratch HOME, APFS, `bun pm pack` tarball): 76 skill links rebuilt with the same target and a new inode (76 of 76 records stale) across codex, claude, gemini and pi, 7 owners, the router links and the gemini Waza links into `~/.agents/skills`. Released `0.39.1` `rh update` exits 1 with the owner's two errors. The candidate exits 0 twice, with 76 links before and after, 0 removed, 0 retargeted and 0 stale records ([PR #4025](https://github.com/aimpact-inc/repo-harness/pull/4025)).

## Verification

Local checks ran on 2026-12-05 in a Claude Code on the web container (Linux x86_64) on the prep branch.

| Command | Result |
|---|---|
| `git diff --check` | Pass (exit 0) |
| `bun run check:type` | Pass (exit 0) |
| `bun run check:state-boundaries` | Pass (710 TypeScript files) |
| `bun run check:cli-manifest` | Pass (exit 0) |
| `bun scripts/check-skill-version.ts` | Pass (`repo-harness=0.39.2, template=0.39.2`) |
| `bun scripts/check-changelog-released-sections.ts --base origin/main` | Pass (142 released sections keep their bytes) |
| `bun scripts/check-archimap-links.ts` | Pass (`{"dead":[],"missing":[]}`) |
| `bun scripts/check-released-managed-values.ts` | Pass (matches 118 release tags) |
| `bash scripts/check-context-files.sh` | Pass (`[ContextScan] SAFE`) |
| `bun run check:reference-configs` | Pass (`projection OK: 23 docs`) |

The npm registry returned HTTP 404 for `repo-harness@0.39.2`. The remote `v0.39.2` tag was absent. Skill eval evidence (`full_test_count`, `dry_run_ratio`, `grader_pass_rate`, `effectiveness_authority`) is unavailable: no skill eval ran for this patch.

## Owner steps

After the prep PR merges, on the owner's host in the repo-harness checkout:

```
git fetch origin
git worktree add /tmp/repo-harness-wt-release-0.39.2 <release commit>
cd /tmp/repo-harness-wt-release-0.39.2 && bun install --frozen-lockfile
npm publish --auth-type=web
git tag -a v0.39.2 <release commit> -m "repo-harness 0.39.2" && git push origin v0.39.2
bash scripts/release-owner-steps.sh notes 0.39.2 <release commit> > /tmp/notes-0.39.2.md
gh release create v0.39.2 --repo aimpact-inc/repo-harness --verify-tag --title "repo-harness 0.39.2" --notes-file /tmp/notes-0.39.2.md
rh update
```

`npm publish` runs `prepack` (it builds `dist/`) and `prepublishOnly`. `scripts/release-owner-steps.sh run` still flushes the architecture projection before publish until #4020 merges, so this release uses the plain path. The prep PR records `v0.39.2` in `assets/released-managed-values.v1.json`.

## Rollback

Before publication, close the prep PR or run `git revert <squash-commit>` after merge. After publication, keep the tag and release a corrective patch.
