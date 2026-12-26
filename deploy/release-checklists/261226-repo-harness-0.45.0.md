# repo-harness 0.45.0 release preparation

## Release scope

This is one untagged candidate for `repo-harness@0.45.0`. The previous release is `v0.44.1` at `44566f4426f993e8f6860cfd74b2642880644c13`. The owner retains publication and tag creation.

- Direct upgrade starts at 0.38.0. Repository cleanup covers files from that release onward (#4505).
- Sync replaces balanced managed blocks. Uninstall removes them. Both operations save edited files to the vault first (#4524).
- The host now supplies `harness-workflow`. Init leaves root instructions and `package.json` alone. Upgrade removes released rules only after host, Git and backup checks. A migration PR raises the policy minimum to 0.45.0 unless it is already higher (#4525).
- Saved seats move off retired models (#4512, #4517). Workers can use `lean` or `guided` instructions (#4526). The default is `guided`. Test guidance now ties expected outcomes and assertion changes to the requirement (#4527).
- The rehearsal exercises a used installation (#4528). A repeat update preserves current skill links and the ledger (#4532).
- The board collection selector now names `collectBoard`. The architecture freshness issue #4522 is resolved.
- The archctx and archctx-contracts pins stay at 0.21.3. The parser is `oxc-parser` 0.164.0 (#4503). Desktop uses NSH 0.11.0 (#4521). See the [changelog](../../docs/CHANGELOG.md) for the full scope.

## Upgrade

1. For a host older than 0.38.0, follow the printed bridge instructions through 0.40.2. On 0.44.1, preview `rh upgrade --registered` and review the listed repositories before applying any cleanup of files from releases before 0.38.0.
2. Let workers on GPT-6.2 Sol or GPT-6.1 Terra finish and close those terminals. Move personal instructions and ignore rules outside managed markers. Resolve unbalanced markers before updating.
3. Update to 0.45.0. Use `rh update --version 0.45.0 --report-language follow` to opt in when no language is recorded. Review the seat changes, vault copies and removed ignore lines. Update Desktop with the CLI for conversation protocol 2 (#4499).
4. Check `rh --version`, `rh doctor` and `rh setup check`. Review untrusted Codex hooks with `/hooks` (#4514). Confirm both instruction blocks on each selected host. A nonblank Codex `AGENTS.override.md` takes precedence over `AGENTS.md`. Resolve that conflict before migrating.
5. Preview `rh upgrade --registered` again. Update reports pending repositories without writing to them. For reviewed cleanup, use the preview revision with `rh upgrade --registered --apply`. Add `--pr` for a separate refresh PR per repository. Review project text and the policy minimum before merge.

## Acceptance for the combined candidate

Record the exact frozen head and both hosted run URLs in the PR evidence. The following checks still need results for the combined head.

- Verify green `Required / CI`, both I2 reviews and a full CI run with the expensive release cases and package install smoke.
- Run the `release-rehearsal` lane of `probe.yml` on `ubuntu-latest` and `macos-15-intel`. Each disposable runner installs the published parent, changes hook member order, drops a skill and a fleet record and recreates a skill link. macOS also changes recorded device numbers. The script adds `~/.local/bin` to the macOS path for the parent.
- Check one candidate tarball fetch on the first update, the CLI version, the archctx link and the absence of the retired CLI link. Check that the user hook, user instruction and user agent survive. Investigate any doctor failure on a watched path. The second update must preserve content, link targets, identities and modification times for all watched paths.
- Verify `bun scripts/check-released-managed-values.ts` and `bun scripts/check-changelog-released-sections.ts --base origin/main`. The prepared candidate contributes its current managed values. Only released root copies authorize removal.
- Check the consumer architecture case in `tests/hook-runtime.test.ts` that expects one architecture line for a registry consumer without code facts or a projection manifest (#850).

## Earlier evidence

These results cover earlier trees only. The [daily run](https://github.com/aimpact-inc/repo-harness/actions/runs/51864001089) covered the earlier source `5d126182fec094d161587975145b54fe04d9567e`. The first preparation used `4fbaf78a9ab8068f780fd319b6c4034251ecf846` for the rehearsal below. Neither tree includes the complete candidate.

- Ubuntu, lane `release-rehearsal` of `probe.yml`: [pass](https://github.com/aimpact-inc/repo-harness/actions/runs/51917747403), with `TARBALL SERVED repo-harness 0.45.0` and `[rehearsal] OK: 0.44.1 -> 0.45.0`.
- `macos-15-intel`, the same lane: [no result](https://github.com/aimpact-inc/repo-harness/actions/runs/51917749207). The image does not have `~/.local/bin` on `PATH`, so the parent 0.44.1 stopped at `ensure herdr-core` before the candidate started.
- The owner's Mac, in a disposable HOME, with the packed candidate from a loopback registry: pass. `rh update --version 0.45.0` exited 0, `rh --version` gave 0.45.0, and `rh doctor` had 0 failures. Two worker seats on GPT-6.2 Sol moved to GPT-6.3 Astra at the same effort: one merged into an existing worker, one got a new id. A second update left the configuration, the install state and the hooks byte for byte the same. This is a hand-made run and it does not replace the lane.

## Risks and limits

- The earlier Mac run had no Codex, Claude or Pi CLI. Hook trust, Pi setup, owner routing and a live worker blocking migration need separate evidence. No skill evaluation is recorded for this release.
- The hosted rehearsal samples known host states. It excludes external skills, standalone `hc` upgrades and publication. It does not prove the migration on a live project.
- Keep project instructions for people and tools without rh. Cloud setup must install the Claude profile with a reporting language. Cloud sessions have no hook warning. Hooks before 0.44.0 read the former marker.
- Root migration keeps uncommitted files. Review changes to ignored files before staging. If host blocks are missing, unbalanced or shadowed, resolve `global_rules_missing` and repeat the preview.

## Rollback

Before publication, withdraw the candidate and revert the repository migration before the host workflow change. For a migrated repository, review local edits and recover files from the Git commit before migration. The repository vault holds the original bytes. For host edits, use the reported vault copies. A return to 0.44.1 also needs the seat configuration from the `.bak-` copy. After publication, keep the tag and issue a corrective patch.
