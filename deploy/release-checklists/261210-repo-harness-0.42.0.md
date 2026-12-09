# repo-harness 0.42.0 publication record

## Release scope

- Release date: 2026-12-10. The release includes `repo-harness` only.
- Parent release: `v0.41.0` at `f5a285caa9c513a0e51dc46905eddb39a5969f70`. Base source: `4033d2781` (main after PR #4233). Git lists 30 commits in this range, without the prep PR.
- Reason: ship three-tier worker routing and offline dispatch-input packets (#4181–#4189, #4225), enforce context-file budgets and declarative `CodeBoundaries` rules (#4162, #4164), add the lessons-derived regression benchmark and ablation runner (#4166), harden layered secret redaction across five pure modules (#4213, #4231, #4232), add review guardrails and dual Round-3 delta checks (#4230), fix `resolveRepositorySpace` live-seat cross-checking and same-workflow CI check superseding (#4174, #4178), and memoize path-value expansion (#4218, #4222).
- Version: minor bump (`0.42.0`). New user-facing CLI rules (`CodeBoundaries`), harness worker tiers, benchmark profiles, and Stop hook advisories.
- Changelog: 28 fragments assembled. Fifteen fragments (`4156.tests.md`, `4181.changed.md`, `4182.added.md`, `4183.added.md`, `4184.fixed.md`, `4185.documentation.md`, `4186.added.md`, `4187.added.md`, `4188.added.md`, `4189.added.md`, `4190.documentation.md`, `4213.fixed.md`, `4218.fixed.md`, `4225.added.md`, `4230.fixed.md`) were added in this prep PR.

| PR | Commit | Change |
|---|---|---|
| [#4233](https://github.com/aimpact-inc/repo-harness/pull/4233) | `4033d2781` | chore(projection): refresh generated architecture outputs for main@b1cb4c6cddff (#4233) |
| [#4232](https://github.com/aimpact-inc/repo-harness/pull/4232) | `b1cb4c6cd` | fix(security): harden layered secret scanner against #4213 gaps (#4232) |
| [#4231](https://github.com/aimpact-inc/repo-harness/pull/4231) | `acaf343bd` | refactor(security): split secret-patterns into layered pure modules (prep for #4213) (#4231) |
| [#4230](https://github.com/aimpact-inc/repo-harness/pull/4230) | `b87420124` | fix(review): add review guardrails, search scope guard, error detection, and dual Round-3 delta check (#4230) |
| [#4225](https://github.com/aimpact-inc/repo-harness/pull/4225) | `1d392c5ac` | feat(harness): align three-tier worker framing, Stop meter, friction audit, and benchmark fairness (#4225) |
| [#4223](https://github.com/aimpact-inc/repo-harness/pull/4223) | `edb7265ac` | fix(ci): bound cyclic path evaluation and index lexical lookups (#4222) (#4223) |
| [#4220](https://github.com/aimpact-inc/repo-harness/pull/4220) | `f13d8bbc6` | fix(ci): memoize recursive path-value expansion (#4218) (#4220) |
| [#4217](https://github.com/aimpact-inc/repo-harness/pull/4217) | `d237f0aa2` | feat(evals-checks): add worker A/B benchmark profiles (#4188) (#4217) |
| [#4216](https://github.com/aimpact-inc/repo-harness/pull/4216) | `ad8a52d7e` | docs(action-commands): codify issue-flow routing and dispatch input (#4185) (#4216) |
| [#4215](https://github.com/aimpact-inc/repo-harness/pull/4215) | `ee6dc444e` | feat(board): pre-bundle offline dispatch-input and emit tier-aware worker packets (#4183) (#4215) |
| [#4212](https://github.com/aimpact-inc/repo-harness/pull/4212) | `1275169dc` | feat(evals-checks): check added comments for hygiene (#4189) (#4212) |
| [#4209](https://github.com/aimpact-inc/repo-harness/pull/4209) | `8a81072bc` | feat(evals-checks): add declarative CodeBoundaries rule to rh rules check and policy.json (#4164) (#4209) |
| [#4210](https://github.com/aimpact-inc/repo-harness/pull/4210) | `89080401a` | fix(execution-primitives): cross-check live seats and terminal cwds in resolveRepositorySpace (#4174) (#4210) |
| [#4206](https://github.com/aimpact-inc/repo-harness/pull/4206) | `62f7929cc` | feat(evals-checks): add lessons-derived regression benchmark manifest and single-rule ablation support (#4166) (#4206) |
| [#4205](https://github.com/aimpact-inc/repo-harness/pull/4205) | `7ce0a2c6c` | feat(board): slim worker seat launches (#4182) (#4205) |
| [#4202](https://github.com/aimpact-inc/repo-harness/pull/4202) | `f489828ee` | fix(contract-assets): slim and cap managed global working rules (#4184) (#4202) |
| [#4198](https://github.com/aimpact-inc/repo-harness/pull/4198) | `9b7bef6d9` | feat(board): remove gpt-6.2-sol from deep routing and split Fast into Tier A and Tier B (#4181) (#4198) |
| [#4193](https://github.com/aimpact-inc/repo-harness/pull/4193) | `ec4b8023c` | feat(evals-checks): add compact local verification receipts (#4187) (#4193) |
| [#4176](https://github.com/aimpact-inc/repo-harness/pull/4176) | `ec5bf0e72` | refactor(architecture): consolidate host CLI probe launchers and enforce HOST_CLI_DIRECT_SPAWN (#4163) (#4176) |
| [#4196](https://github.com/aimpact-inc/repo-harness/pull/4196) | `a138016fe` | feat(hook-adapters): add soft-watermark Stop advisories and Pi batch pruning (#4186) (#4196) |
| [#4191](https://github.com/aimpact-inc/repo-harness/pull/4191) | `29ab9efa9` | fix(publication): supersede older same-workflow Actions check runs (#4178) (#4191) |
| [#4194](https://github.com/aimpact-inc/repo-harness/pull/4194) | `2f1e4e789` | docs(evidence-ledger): slim invariant comments (#4190) (#4194) |
| [#4173](https://github.com/aimpact-inc/repo-harness/pull/4173) | `712ef023f` | refactor(workflow-state): extract pure worktree sweep scheduler and add model-based simulation tests (#4165) (#4173) |
| [#4169](https://github.com/aimpact-inc/repo-harness/pull/4169) | `7ad10c6d5` | test(evals-checks): retire stale 3.0 contract evals (#4160) (#4169) |
| [#4170](https://github.com/aimpact-inc/repo-harness/pull/4170) | `293632ac8` | fix(hook-adapters): tighten inline-interpreter-exec matching and add property tests (#4161) (#4170) |
| [#4168](https://github.com/aimpact-inc/repo-harness/pull/4168) | `afadd1efb` | feat(contract-assets): enforce context file budgets (#4162) (#4168) |
| [#4158](https://github.com/aimpact-inc/repo-harness/pull/4158) | `4a0612580` | test(smoke): cloud profile tarball smoke expects no Claude hook settings (#4156) (#4158) |
| [#4159](https://github.com/aimpact-inc/repo-harness/pull/4159) | `e79196de9` | chore(projection): refresh generated architecture outputs for main@abd5a0c4813f (#4159) |
| [#4155](https://github.com/aimpact-inc/repo-harness/pull/4155) | `abd5a0c48` | docs: remove stale cloud-bridge hook claim, route count and geju step (#4154) (#4155) |
| [#4153](https://github.com/aimpact-inc/repo-harness/pull/4153) | `cc6d196e6` | docs: rewrite README for the cloud/local bridge product at 0.41.0 (#4152) (#4153) |

## Upgrade

- No new upgrade prerequisite is added in `0.42.0`. Local hosts still on `0.34.x` to `0.40.1` remain subject to the `0.40.2` CodeGraph retirement gate introduced in `0.41.0`. Hosts already on `0.41.0` run `bun add -g repo-harness@0.42.0 --no-cache && rh update --version 0.42.0`.

## Acceptance environment

- macOS tarball smoke on the owner's Mac mini (macOS 26.5, Bun 1.4.5, Node v24.22.1, npm 11.19.1) at `7320b6ae9`: `bash scripts/check-tarball-install-smoke.sh` passed (`core unpacked size: 17046130 bytes`) with `[tarball-smoke] OK: repo-harness-0.42.0.tgz installs, serves the packaged Operator, and packaged CLI bins start.`
- Upgrade rehearsal workflow (`probe.yml`, `lane=release-rehearsal`, `runner=ubuntu-latest`) on the prep branch at `40ccaa140`: passed ([run 48377312559](https://github.com/aimpact-inc/repo-harness/actions/runs/48377312559)) with `[rehearsal] OK: 0.41.0 -> 0.42.0`, `TARBALL SERVED repo-harness 0.42.0`, and `[rehearsal] archctx link: 0.19.1 -> 0.19.1`.
- Consumer architecture smoke: covered by `tests/hook-runtime.test.ts` ("a registry consumer without code facts or a projection manifest gets one architecture line (#850)").

## Verification

Local checks ran on 2026-12-10 on macOS 26.5 (Bun 1.4.5, Node v24.22.1, npm 11.19.1) in `/tmp/repo-harness-wt-release-prep-0.42.0`.

| Command | Result |
|---|---|
| `git diff --check` | Pass (exit 0) |
| `bun run check:type` | Pass (exit 0) |
| `bun run check:state-boundaries` | Pass (743 TypeScript files) |
| `bun run check:cli-manifest` | Pass (exit 0) |
| `bun scripts/check-skill-version.ts` | Pass (`repo-harness=0.42.0, template=0.42.0`) |
| `bun scripts/check-changelog-released-sections.ts --base origin/main` | Pass (147 released sections) |
| `bun scripts/check-archimap-links.ts` | Pass (`{"dead":[],"missing":[]}`) |
| `bun scripts/check-released-managed-values.ts` | Pass (123 release tags, including `v0.42.0`) |
| `bash scripts/check-context-files.sh` | Pass (`[ContextScan] SAFE`) |
| `bun run check:reference-configs` | Pass (`projection OK: 23 docs`) |

`Required / CI` on the ready head is the CI record. The npm registry has no `repo-harness@0.42.0`, and the remote has no `v0.42.0` tag. Skill eval evidence (`full_test_count`, `dry_run_ratio`, `grader_pass_rate`, `effectiveness_authority`) is unavailable: no skill eval ran for this release.

## Owner steps

Prerequisite: a passing upgrade rehearsal (`probe.yml`, `lane=release-rehearsal`, `runner=ubuntu-latest`) is recorded in `## Acceptance environment` above before first publish (`scripts/check-release-upgrade-rehearsal.sh` refuses a candidate that is already on npm). After that rehearsal passes and the prep PR merges, on the owner's host in the repo-harness checkout:

```
git fetch origin && RELEASE_REMOTE=origin bash scripts/release-owner-steps.sh run 0.42.0
```

`run` resolves the latest release commit on `origin/main`, prints the numbered plan bound to that SHA, asks for confirmation, and runs steps 1–6 (worktree setup, `guard`, `npm publish --auth-type=web`, `wait` and `check published`, tag push, GitHub Release, and `check tagged`).

If `run` stops before step 6 passes, follow the continuation rules printed at the top of that saved run plan (or `RELEASE_REMOTE=origin bash scripts/release-owner-steps.sh plan 0.42.0` before publish) instead of pasting unguarded commands:

- Before `repo-harness@0.42.0` is on npm, if a newer same-version amendment supersedes the bound SHA or `/tmp/repo-harness-wt-release-0.42.0` is at another SHA, remove the stale worktree and regenerate the plan with `git fetch origin && RELEASE_REMOTE=origin bash scripts/release-owner-steps.sh plan 0.42.0` (or rerun `run 0.42.0`).
- Once a publish step may have run, keep the saved plan and its bound SHA (`plan` refuses after publish or tagging): run `bash scripts/release-owner-steps.sh wait repo-harness 0.42.0` first to settle npm, skip steps already done, and run each remaining `&&`-chained step from that plan one at a time, stopping at the first failure.
- Advance to the post-release update (step 7 of the printed plan: `bun add -g repo-harness@0.42.0 --no-cache && rh update --version 0.42.0`) only after step 6 (`bash scripts/release-owner-steps.sh check tagged 0.42.0 <bound-sha>`) passes.

## Rollback

Before publication, close the prep PR or run `git revert <squash-commit>` after merge. After publication, keep the tag and release a corrective patch.
