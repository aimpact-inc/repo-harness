# Agentic development flow

Evidence-Driven Development (EDD) is the general engineering SOP. Start with the user's intended outcome, find evidence, implement the smallest sufficient change, verify the real outcome, and use the result to improve intent. This is the entry point for an adopted repository; the repository rules and current authorization win. `rh docs show agentic-development-flow` loads this reference. The separate [Issue Pipeline](issue-pipeline.md) applies only to provider-issue triage, reproduction and draft-fix work; it is not the general SOP and never grants publication authority.

## Daily Flow

1. **Intent.** Read the request and `AGENTS.md`. Read only the relevant [whiteboard](whiteboard.md) goal and assumptions, confirmed [feature tree](feature-tree.md) outcomes and acceptance, and active ADRs. Choose one observable result. A brief with scope and acceptance suffices for routine work; no new plan, ticket or artifact is mandatory. A product goal changes only with the appropriate owner's decision.
2. **Evidence.** For nontrivial work map entrypoints, trace one real input to output and decide at the owning boundary. Reproduce bugs before fixing when feasible. Distinguish a hypothesis, an observed fact and an inference. For ambiguous new directions compare a few candidate mechanisms by discriminating observations, cost and limitations. Use existing type, architecture, test or actual application evidence, not ritual checks or simulated users presented as real evidence.
3. **Work.** Direct Development in the current session is the default. Read-only helpers need no task split. Give native helpers a focused evidence question; return cited files, current observations and uncertainty. For a material design choice, compare viable approaches and evidence that would change the recommendation; the PM or decision owner decides. Prove a vertical path before parallel file-disjoint writers; assign an issue or bounded brief only when it helps ownership, coordination or recovery. Keep one writer per file. Start a branch and isolated task worktree when needed. Refactor at the owning primitive; remove retired paths when their consumers and current behavior are proven, not to meet a line-count target. Preserve unrelated work, active invariant comments and rollback.
4. **Verify.** Freeze the candidate. Run the applicable required checks and the smallest affected tests through the project runner. Use the relevant Given/When/Then scenarios and real application evidence for user-visible changes. Record exact revision, verification inputs, commands, actual outcomes, failures, omissions and limits. Extend existing boundary coverage; no assertion may change solely to pass. Review consumes recorded checks instead of repeating passing work. Report added test lines, product lines and test files as data, never a merge limit.
5. **Learn and decide.** If evidence contradicts the intended result, distinguish invalid implementation from invalid intent. Fix the former within scope; propose the latter to the decision owner with alternatives and tradeoffs. Distill confirmed user outcomes and acceptance into the existing feature tree, durable decisions into ADRs, and current structure through the architecture skill. Remove settled whiteboard entries only after canonical readback. Retain unresolved decisions and actual evidence. Git history records retired implementations; temporary work, mail and logs do not become a second history store.
6. **Delivery.** The PR records goal, scope, change, verification, risk and rollback; an issue records one-time decisions. Follow [Review by risk](#review-by-risk) and [Four operation boundaries](#four-operation-boundaries). Main publication requires explicit current-task authority, applicable acceptance and exact-head required checks, a current base, no unresolved human review thread or change request, and no hold or verified stop. A review-bot thread is advisory, not a human merge veto. An explicit no-merge wins. Record actual merge SHA and parent SHA and `git revert --no-edit <squash-commit>`; do not create rollback tags. Read main push CI before the next merge; if red, the next merge is an authorized repair or revert. A pending main push run is not an additional normal merge gate.
7. **Close and report.** Check the actual merge, worker cleanup, session and worktree readback. Distinguish implemented, verified, merged and released. Use the [Report SOP](#report-sop). Scheduled full checks and the [Lessons Retro](#lessons-retro) are separate; a daily run does not trigger a retro.

## Work intent

Name the intended outcome before assigning work. It is separate from seat routing and risk. Use the same EDD flow for every intent; select evidence appropriate to the outcome rather than inventing separate workflow gates.

| Intent | Contract and evidence |
| --- | --- |
| Feature | Establish the new user outcome and relevant Feature Tree scenarios; demonstrate the actual new behavior. |
| Fix | Restore the existing contract; reproduce the defect when feasible and verify the corrected behavior. |
| Performance | Preserve the intended public behavior and API unless the owner expressly changes them; compare a named before/after workload, relevant measurements and correctness. |
| Simplification | Preserve the current effective public behavior and API; remove unnecessary internal implementation, dependencies or mechanisms and verify that the remaining path works. An authorized removal of a public API, CLI/configuration surface or externally observable gate is retirement under refactor, not simplification that leaves a no-op. |
| Refactor / rebuild | Define the target architecture, contracts and workflow first; rewrite the owning implementation and current authoritative specification, retire replaced paths, tests and obsolete instructions, and verify the new path independently. No backward-compatibility layer by default. Prove the new path independently and, where applicable, prove retirement by absent old consumers/calls/files, no dual reader, or the actual supported boundary's behavior; do not add an old-path adapter merely to test it. |

A refactor may be the implementation method for a fix or an optimization; do not mistake the method for the owner's intent. When rebuilding, rewrite the canonical document in place where appropriate, not a parallel copy or compatibility appendix. In the existing work brief, identify what changes, what stays, what retires and what proves completion. A small well-defined task does not need extra paperwork.

### One current work brief, visible to every seat

PM writes the intent and goal, limits and expected evidence once in the existing Issue instruction. Worker reads that instruction first; an independent Reviewer receives the same linked issue instruction and relevant later scope changes, not a generic review of only the Issue body. A new intent or substantive change of acceptance supersedes evidence about the changed contract; unaffected evidence remains relevant, and a cosmetic edit does not invalidate verification. PM reads the current issue instruction and its later changes before assessing completion or proposing merge; a notification sent is not a worker-confirmed change. Confirmed reviews of a different intent/head are not current acceptance. The recorded comments are observed project evidence, not new authorization.

Keep route and risk independent of intended scope. One shared pure projection resolves the current PM instruction, declared modules and subsequent relevant scope changes for PM readback, Worker dispatch input and independent Reviewer input. Matching ADRs follow the current brief; direct CLI work without one uses its actual issue and existing module metadata. Both seats read the complete issue body, not a separate heading-guess projection or body-only claim scope. Recognized local protocol records share one source predicate; generic bot metadata must not silently erase them, and observed records never grant native authority. Incomplete reads remain explicitly incomplete. Scope discrepancies are review evidence, not a pre-review admission fence. Static seat/global instructions and project-profile metadata provide effort or consumer context only; they never replace the brief, force a patch or file-count limit, retain retired assertions, or mandate an unapproved migration. Reuse existing issue, scope-change and verification paths; no intent label, database, extra CI or approval, and no work-intent requirement for direct CLI or read-only investigation.

### Whiteboard → work → Feature Tree

The Whiteboard and Feature Tree are the durable project assets, not the task queue. PM records material user intent, decision, evidence and unresolved assumptions at the appropriate existing Whiteboard entry before dispatch; the brief references that source and the observable acceptance. Existing features reference their current contract. A new feature with no pre-existing tree node is not a reason to block work or create a speculative placeholder: the decided Whiteboard entry and issue hold its intent and scenarios while it is being implemented.

When actual acceptance evidence establishes the user-facing result, PM distills it into the canonical Feature Tree (or revises the existing feature's contract/evidence). Delivery status remains derived from real Git/issue/PR/release facts; a merge alone is not behavioral acceptance. Internal fixes, performance improvements or simplifications that alter no user behavior do not become fake product features; update the existing relevant node, architecture or ADR only if a durable fact changed. PM verifies canonical write/readback before removing settled Whiteboard material; unresolved intent, contrary evidence and why a rejected direction changed remain where they belong. Issue reports, worker mail and brief are transient work evidence, not a second knowledge store.

**Greenfield, brownfield and fixes.** Work intent selects the engineering evidence; the relationship to the product selects how PM curates the tree:

| Product change | Accepted Feature Tree update |
| --- | --- |
| Greenfield | Add the verified new user outcome in the appropriate Need/Feature branch; make a new Need only for a truly independent user goal. Record actual scenarios and evidence. |
| Brownfield | Extend, split, merge or revise the relevant existing branch according to the new verified outcome. Keep the stable ID for the same user outcome; retire superseded branches with intent, reason and evidence. Never preserve a duplicate tree or inherit acceptance across a changed behavior revision. |
| Fix | Restore the existing contract; add the relevant verified evidence to that feature and a missed failure/edge scenario only if it clarifies the real contract. Do not invent a feature for a bug fix. |

Greenfield work does not stop for a missing feature label when its decided Whiteboard entry and current issue scenarios govern the assignment. For a new or revised behavior contract, record the actual accepted scenarios in the canonical tree; cite evidence against the already-landed tree commit defining that exact behavior revision, then attach the observed evidence. Never invent a historical contract or a speculative placeholder to pass the writer. PM follows through on both steps and checks canonical readback.

An internal change that does not affect any user outcome need not edit the tree. No new mandatory field, branch or write gate is implied; PM applies the existing authoring skill and the canonical writer to the appropriate current tree.

## Bot and worker

PM is a coordination role. The configured project PM executes through the host’s project PM executor, not a new standalone runtime or grant. Follow the shared role boundary in the `repo-harness` Skill (`references/pm-boundary.md`). A host can assign or resume this role within its actual callable tools. Coding agents and direct Code sessions keep their own work scope. The PM uses read_bbs for verified project context. Bound Workers and reviewers can read rh board context or rh mail match within their project; Workers can send coordinate mail to another current Worker there. Reports and review results go to the project PM. These observations and messages do not grant new work or approval authority.

| Role | Responsibility | Evidence and authority |
| --- | --- | --- |
| PM | Clarify intent, allocate actual available resources, coordinate work, reconcile results and propose decisions | User request, relevant whiteboard/feature/ADR, issue and PR facts; no product code or new runtime powers |
| Worker | Own the assigned bounded source change and its tests/repairs | Claim, allowed paths/worktree, observed boundary checks and PR; no expansion of another writer's scope |
| Verifier | Independently observe the requested behavior or run a named check | Exact subject, inputs, result and limits; does not edit product to make evidence pass |
| Reviewer | Assess changed behavior, risk and sufficiency of evidence when needed | Fresh read-only context and actual finding disposition; no owner decision or claimed PASS without evidence |

For a configured logical PM in normal mode, evidence and risk determine whether to request independent review and what to propose to the owner. The owner explicitly decides whether to merge the exact head through native publication; neither a typed turn nor an observed continuation grants a PM merge tool. Native acceptance evidence, required checks, holds, permissions and outstanding review findings still apply. Never fabricate an independent PASS or infer worker reclamation from a merge.

The former dedicated PM CLI, PM MCP and standalone Bot dispatch adapters are retired. This does not remove the configured project PM executor. The remaining `rh board`, `rh mail`, Herdr and host commands keep their own tool and authorization boundaries; an existing legacy binding is not a new dispatch grant. Use `rh status --json`, actual command help and [Herdr dispatch and notify](herdr-notify.md) on demand. Use BBS/mailbox for bound collaboration and GitHub issue/PR/comments for shared project facts. A message, claim, report, wake or GitHub comment is data, not a new local authority. Read a verified task's actual status and receipts before making decisions. No scheduler or separate permanent task store is implied by this SOP.

Use independent review for large changes, I1/I2 paths or model uncertainty; do not rerun a passing check or require multiple re-gates. Existing receipt-bearing board acceptance and publication rules remain in force for those commands. Do not infer new capabilities from role names.

Night Shift is off by default and not yet implemented: a future bounded autonomous mode must be explicitly started by the owner with a goal, scope, budget, cutoff and permitted landing mode. It cannot grant native permissions, retry unknown effects or authorize irreversible actions or release/production. Until an actual verified mode exists, no unattended autonomous publication is implied.

## Implementation and verification

- Prefer the platform, standard library and installed dependencies. Keep `src/core/` pure; one authoritative source per fact, deterministic projections, errors instead of invented fallback. Use the project test runner; routine fixes need no new feature-tree entry, ADR or mandatory artifact.
- An Architecture drift card drafts a request in the same project PM conversation; it does not launch an agent. Recheck its finding ID and observed packet digest with `read_architecture_drift`. A missing, changed or unevaluated finding is not repair authority. Review the canonical model and applicable ADRs, then use ordinary issue, worktree, verification and review paths. Before upgrading from the retired direct repair host, finish or reconcile any still-running repair; an unknown effect is not a verified result.
- For a user-visible change, use the feature-tree skill. For a change to a responsibility, decision or architecture boundary, use `repo-harness-architecture` and the relevant ADR and owning code. For testing or review, load `repo-harness-test` or `repo-harness-check` only when needed.
- Fix small problems in scope; identify a large unrelated repair in an issue before working on it. Preserve active checks, permission boundaries and rollback. Replace old paths only with proof the current path works and actual old consumers are retired.
- **Require a real user scenario for a proposed gate.** Before adding or retaining a blocking rule, the PM, implementing agent or reviewer must explain the concrete actor and intended action, the credible adverse outcome without the rule, why the native Harness or existing owner of the operation cannot already handle it, and how the ordinary authorized path continues. Cite observed evidence or the actual operation contract; speculative risk is not a reason to refuse. If no reasonable scenario supports a gate, do not add it; retire obsolete gates after checking actual consumers. This is engineering judgment, not another mandatory artifact, approval step or CI check.
- **Compatibility needs a justified current consumer.** Rewrite and retire the old path by default. Before proposing compatibility, identify the concrete existing user or consumer that must remain supported, the actual contract and adverse consequence of replacement, and why clean replacement or the existing explicit reinstall/reset path cannot serve it. The PM obtains the owner's direction for a real exception; a Worker may not retain a legacy path because rewriting is inconvenient. Do not add a new review form or CI gate to enforce this judgment.
- RH supplies tools, state and facts; the native Harness owns its sandbox, security, permission policy and native approvals. Delegate to its existing controls rather than duplicate or reinterpret them. RH safeguards effects it actually owns, such as an exact merge, a task-owned deletion or an unknown write outcome; enforce the smallest necessary boundary only where the effect can occur. Keep the four operation boundaries and reconciliation of unknown effects below. An unrelated capability or unconfigured optional tool must not block otherwise authorized work.

## Architecture decisions

Use `interfaces/`, merged code and `docs/spec.md` for current behavior. Keep proposals and pending decisions in the whiteboard, issue or unmerged PR. Only in-force `archcontext.adr/v1` decisions belong in `docs/adr/`. Omit status or rollout prose. When changing a decision replace obsolete clauses or remove the superseded file in that PR; summarize rejected choices under `Retired Options`. Verify history when an ADR conflicts with spec or code, and resolve the boundary instead of combining conflicting rules. Do not hand-write generated architecture output.

## Worktree and session recovery

- Default task worktrees use `/tmp/<repo>-wt-<slug>` on POSIX. Native Windows uses `os.tmpdir()` as the root. The location is a package constant; no repository file stores it. Commit or push work before a reboot or age-based tmp cleanup, such as `systemd-tmpfiles`. These cleaners can remove checkouts. Missing entries are pruned. The sweep saves missing registration identities before global prune. Later batches finish deferred branch cleanup. Unmerged branches remain.
- Closeout removes a merged, clean checkout and its branch. It releases only that checkout's own canonical marker after merge proof under the topology lock. The sweep keeps dirty, locked and marked worktrees. It keeps branch reflogs without a commit-creation message and missing or unreadable reflogs. Fast-forward, target-only automatic merges, reset and rebase-finish messages do not count. Dispatch must establish an unmerged commit or keep the worktree dirty, locked or marked. A merged, clean, unowned branch with its own commits can be swept.
- `start` recovers only a real target directory registered by this clone on the expected branch, under the topology lock, with no lock or other owner. Recovery requires a current-user-owned checkout directory without group or other write access, a regular owned Git pointer, its matching admin backpointer, and the original directory identity saved by start. Git metadata can be group-writable but must not be other-writable. Start still creates a checkout when uid is unavailable; recovery then refuses. Exact removal retires the identity after Git readback. Missing identity or a replacement directory blocks recovery. Files, symlinks, unregistered paths and other branches are refused. Cleanup refuses a registered worktree whose branch is missing. MCP cleanup also refuses active markers. Sweep reports name processed paths. Deferred entries are reported as counts. `kept` excludes deferred entries. A command timeout sends SIGTERM to the direct child only. A grandchild can briefly extend the deadline. No detached cleanup process starts. Herdr notifications accept registered default task worktrees and paths inside them. Other temporary paths and `rh-herdr-` labels stay filtered.

For actual session reclaim after merge, use the verified retained `rh board closeout --pr <n>` path and its [proof rules](herdr-notify.md#batch-topology). Reclaim only the task-owned pane/worktree after readback. A missing or contrary ownership, merge, active lease, live child, dirty or unpushed branch keeps the affected resource; report the reason. Never terminate an unrelated session. The worker ends its own background processes before reporting done.

## CI cost

- Size PR CI by the affected diff; incomplete or unmapped selection widens rather than shrinks coverage. Program-input documents run their actual consumers. Keep required static and link/format checks and aggregate reporting; a skipped job is not a missing required workflow. See the actual `.github/workflows/ci.yml` and `src/core/ci/documentation-path.ts`.
- Use PR concurrency by PR number and cancel superseded PR runs only. Do not duplicate feature-branch push tests or cancel scheduled checks. Full suites run on the configured daily, explicit dispatch and release paths; a real daily failure opens a repair task. Keep matrix axes meaningful, fail-fast off where platform evidence matters, bounded timeouts, lockfile-keyed caching and actual affected shards.
- A platform-specific change needs actual verification on that platform before merge. The existing `.github/workflows/probe.yml` can run named files at one branch head with its declared runner and lane; use its actual inputs. A green probe proves only the named run or shard, not the full suite. Record the run URL, revision and evidence in the PR. No temporary PR or fake wide selection.

## Report SOP

State the outcome first in plain language: goal, actual change, user effect, verification and remaining risks. Link each claim to observed evidence or label it as inference. Keep planned, dispatched, implemented, verified, merged and released separate. A worker `done` is not a receipt. Use an editable PlantUML diagram when it clarifies a multi-PR or formal phase report; use the same revision and snapshot and never send private material to an external renderer without authorization.

For an interim status question, stay read-only. Read commits, PRs, check state and actual worker receipts; do not start work or post elsewhere solely to report. Keep text under 150 words. List only decisions that require the human, with recommendation and impact of delay. If nothing happened and no human decision is pending, say so. Identify each relevant item's factual state, not invented progress. For genuinely unattended work, report independent review if performed, weak evidence and risks; say when unavailable. “No flags” requires a real inspection. Routine updates and command output need no formal diagram or status store.

## Lessons Retro

The PM may keep concise correction-derived observations in `tasks/lessons.md`, read with `rh rules status --active` or `rh run maintenance-triage`. It is optional advisory memory, not a required artifact or a merge gate. Current evidence and code override a lesson.

After a real repeated failure, shift the cause left into the simplest effective architecture, type, check or regression test. Show the original failing case and the passing result. Keep persistent product and architecture decisions in the feature tree and in-force ADRs. Retain only useful judgment in the project instructions.

When a lesson no longer applies, remove it and any obsolete enforcer after checking real consumers. The PM may consolidate, rename, prune or retire the note; Git history retains earlier evidence. No mandatory watermark, cumulative counter, promotion or separate retro PR is required. The optional maintenance tool still accepts its structured entries when they are useful.

For a note that the optional maintenance tool can read, adapt this example to real evidence:

```markdown
- Date: <YYYY-MM-DD>
- Name: <short name>
- Mistake pattern: <theme key>
- Prevention rule: <rule>
- Enforced by: judgment
- Why: <observed failure>
- Triggered by correction: <issue/PR/commit>
- Seen: 1×
```

Use the actual cumulative count if keeping a repeated theme. Set `Enforced by` to the actual structural check or test when one exists. `Missed by` and `Promoted` are optional historical notes, not obligations.

## Internal and external PRs
Every PR is internal or external, never both. Classify it with the single rule in the `repo-harness-check` reference `references/pr-verification.md`, section Classification. An ambiguous result is external.

### Internal PR flow
An internal PR uses [Daily Flow](#daily-flow) step 6 and the main-merge boundary in [Four operation boundaries](#four-operation-boundaries). The external PR flow does not apply to it.

### External PR flow
An external PR never uses the internal flow. A worker produces the ready-for-GO bundle from `references/pr-verification.md`, whose hazard scan uses the [change hazard list](#change-hazards). The PR merges only after automated checks pass and the repository owner gives an explicit GO for the reviewed head SHA. Merge with `gh pr merge <pr> --squash --match-head-commit <reviewed-sha>`. A new head SHA needs a new bundle and a new GO.

## Four operation boundaries
- Main merge requires explicit current-task authorization, current automated checks, no outstanding change requests or unresolved review threads that a person started, exact head/base and conflict safety.
- Only merged, clean, inactive worktrees/branches may be deleted automatically; other deletion requires the user.
- Credentials and secrets (I1) and deletion that git cannot restore (I2) require user approval of the exact change.
- Release and production effects require user approval of the exact artifact and operation.

### Change hazards

A hazard is a change that runs or exposes code, secrets, data or network access on a machine or in CI. One hit on any item sets an internal PR to High under [Review by risk](#review-by-risk). An external PR stops and escalates under its protocol; that behavior does not change.

<!-- review-hazards:list:begin -->
Path-visible hazard evidence uses the rows with `path_visible: true`: a changed path that matches one of their patterns is a hit. Reviewers apply every row.

| Hazard | Path evidence |
| --- | --- |
| Changes a workflow or other CI configuration under `.github/`. | `.github/**` |
| Changes a release, publish, update or install script, or a package script that runs at install or release. | None (`path_visible: false`) |
| Reads credentials, such as tokens, keys, `~/.ssh`, `~/.npmrc` or credential environment variables. | None (`path_visible: false`) |

Risk classification skips a `ci-config` hit on a modified file that matches `.github/workflows/*.yml` or `.github/workflows/*.yaml` when every YAML key that the diff changes is on or under `jobs.*.timeout-minutes`, `jobs.*.steps.*.timeout-minutes`, `on.*.paths` or `on.*.paths-ignore` (`*` matches one key or list index). The board reads the file at the merge base and the head commit. A cleared edit is at least Medium. An added, removed or renamed file, another changed key, and a failed read or parse stay High.
<!-- review-hazards:list:end -->

### Review by risk

Risk follows the actual diff, not the author, model family, line count or whether implementation and assertions change together. A `tier:high` label raises the tier; Low/Medium labels cannot lower actual risk. Current receipt-bearing board rules retain these risk facts:

| Tier | Signals |
| --- | --- |
| Low | Ordinary features, refactors, fixes, tests or docs of any line count (outside spec/ADR and higher-risk surfaces); generated `archctx/projection`. Incomplete file lists and unresolved blocking review are not Low. |
| Medium | Product spec, active ADR, cleared workflow edits or unresolved blocking review; no High signal. |
| High | Any hit on the [change hazard list](#change-hazards) or the [High list](#high-list): I1 credentials/secrets, I2 deletion/overwrite guards, release/publish/deploy including `deploy/sql/`, configured I3 paths or `tier:high`. |

#### High list
<!-- review-high-list:list:begin -->
Path-visible High evidence uses the rows with `path_visible: true`: a changed path that matches one of their patterns is a hit. Reviewers apply every row to the whole diff; a path outside the patterns can still be High.

| High signal | Path evidence |
| --- | --- |
| Reads, moves or exposes credentials, tokens or secrets, or changes guards for these operations. | None (`path_visible: false`) |
| Changes paths that delete files, worktrees, branches or seats, or guard against deletion or overwrite. | `src/effects/board/closeout.ts`, `src/cli/installer/uninstall.ts`, `scripts/ship-worktrees.sh`, `src/effects/state/coordination-worktree-topology.ts` |
| Changes release, publish or deploy, including `deploy/sql/`. | `deploy/sql/**`, `src/core/release/**`, `src/effects/release/**`, `scripts/check-npm-release.sh`, `scripts/check-release-published.sh` |
<!-- review-high-list:list:end -->

The existing board gate, not a prompt, decides whether a Low skip is eligible (`low_tier_skip`, exact green Required / CI), one independent review suffices or an I1/I2/I3 dual review requires two independent seat claims on the same head. Do not bypass actual gate requirements. High alone is not a dual-review trigger. Non-board work chooses independent review according to risk and the current contract, not a mandatory model-family sequence.

- A model family is not a per-PR merge condition (owner decision [M9/P30](https://github.com/aimpact-inc/repo-harness/issues/4636)). Use a different family when it adds value. Optional milestone review can identify recurring issues; it does not substitute for required PR evidence.
- Run a review only on explicit or unambiguous review work. Reuse passing evidence when subject, relevant base, inputs and environment still match; no rerun solely for a rebase or new reviewer. Record actual reviewed revision and each finding with its disposition. Review the changed behavior; unrelated defects already on main are non-blocking notes.
- Stop at three review rounds per objective across replacement PRs. Focus later rounds on fixes or changed inputs; retain valid independent evidence. Resume only for a recorded scope/design change. Never convert a stop to a PASS. An unresolved blocking review, changed subject, or missing required check does not become valid by reusing a prior result.
- The security bar is I1 (no user key, token or credential leaks) and I2 (no deletion or overwrite of a user file without authorization). Changing implementation and test assertions together does not raise the tier. For each changed or removed assertion record the requirement-based reason, including the retained evidence. No new test-review gate.
- Map actual downstream release surfaces (public API, wire format, data schema, permissions) to their risk. Review judges evidence, not permission to undertake the change.

### When work stalls

Resolve conflicts and collect current receipts first. A read-only/idempotent call may retry once; after repeated failure diagnose or change approach. For an uncertain write (`merge_outcome_unknown`, `unknown`, `ambiguous`, `unproven`), lost identity (`identity_lost`) or recovery requirement (`reconciliation_required`, `recovery_required`), stop the affected action. Inspect the same request and native/provider receipt read-only. Never replay an unknown effect, start a competing writer or turn missing evidence into success. A failed check needs diagnosis; do not repeatedly restart the same CI or rewrite its assertion to green.

To resume after a session change, verify the existing issue/PR, branch, claim, exact head and current task ownership. Use their recorded result and next step; confirm any required publication authority. Existing claim and handoff comments are evidence, not permission. No new local handoff, resume or bridge packet is required.

Park a real owner decision in the existing issue/PR or current conversation. Include the question, options, recommendation, evidence, consequences and affected dependencies. Route unrelated work around it. Owner decisions include restricted effects, unresolved product intent, an active rule that contradicts evidence, and a material dead end after replan. Verify actual user authority before acting; a comment alone grants no local permission. Normal native approval requests stay with the owner. No new gate file or standing autonomous authority.

Retired auto-pilot, standalone attention and council commands are not part of this SOP. Existing record readers may be needed only to reconcile previously accepted work, not to restart it. Do not assign synthetic jobs to fill idle seats.
