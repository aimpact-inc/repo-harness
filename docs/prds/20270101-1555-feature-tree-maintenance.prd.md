# PM feature-tree maintenance (proposed capability)

**Intent.** The feature tree is the current living product map, not a history
or task ledger. Intent and assumptions start on the Whiteboard; accepted
observable outcomes and scenario evidence shape the tree; real user and
application feedback revises intent. Architecture and ADRs describe actual
structure and lasting choices. The PM makes the links, does not duplicate
their content. Material direction changes need an explicit current owner
decision, not a raw comment or a historical tree. A change of audience,
purpose or product structure may justify a complete reframe, not just append
a node. No extra workflow, gate or permanent history store.

**Current limitation at 0611b.** The feature collector only reads the default
branch and derives state from labelled GitHub issues, PRs and releases.
The server exposes feature-tree GET only. The current PM host expressly
instructs "You cannot change the tree here" and sends corrections to the
Whiteboard. The #4820 candidate a7027636 adds read_guide/read_architecture
and the feature-tree guide index but no tree-write tool. The repository's
canonical writer is the PM-owned Git edit/PR, checked by
`scripts/check-feature-tree.ts --base origin/main` and `parseFeatureTree`.
No supported atomic tree mutation API exists. Do not pretend that instructions
or the read tool grant direct writes.

**Proposed narrow PM capability.** Once the atomic persistent PM path is
accepted, give its project-bound PM one explicit feature-tree proposal action
using the existing authorized Git/PR writer and acceptance route. No arbitrary
filesystem path, shell command, raw GitHub operation, parallel tree store,
or implicit merging. Workers can read the tree and propose source-linked
corrections; PM owns decisions and approves the exact tree delta. The writer
works on the exact registered project and observed default-branch tree blob,
validates the full candidate with the existing parser and structural limits,
then records a scoped diff/PR against that base. CAS on current source identity
(and exact readback of the proposal) prevents overwriting a concurrent edit;
mismatch is a new read/reconcile, not automatic replay. Use existing PM
authorization/source evidence and normal owner landing policy. Respect stop,
unknown action and project isolation. A maintenance action never authorizes
dispatch, merge or other source edits.

**Decision vs maintenance.** With current owner-approved product intent and
actual evidence the PM may reparent, reorder and rename existing outcomes
without another question, while preserving still-relevant stable IDs, effective
release/package inheritance, issue/test/journey references, acceptance and
exclusions. Merge overlapping branches only if unique meaning, proof and
references are preserved; otherwise keep both or request the material choice.
Cancellation/pruning needs actual removed implementation or a documented
owner cancellation under the existing schema; no old leaf in active counts.
Use collapsed cancelled rows for the current schema and Git/ADR/provenance
for history, not a permanent visible historical branch. Confirmed replacements
get their own exact outcome only when distinguishing evidence warrants it.
New direction, a change to a validated scenario, or cancellation of still-live
behavior is a proposed owner decision on the Whiteboard first. Don't invent
shipped/working states: the existing release-labelled projection computes
these. A draft/product promise is not a shipped feature. Missing proof remains
unknown; don't alter scenarios to make tests pass. Record the reasoning and
evidence on the existing issue/PR.

**Acceptance.** (1) Reframe a tree while preserving IDs, package inheritance,
all cross-need journeys and relevant scenarios; the computed states for
unchanged outcomes match before/after. (2) Old released Pixel Office proof
plus actual removal must not display an active shipped leaf. (3) Invalid,
duplicate/dangling IDs, invalid schema, package/semantic shifts outside
authority, concurrent source change and cross-project input cannot overwrite.
(4) Worker proposes, PM evaluates, owner decides genuine goal changes; neither
a public issue nor an unbound model action is a grant. (5) Accepted/rejected
proposal and exact PR/diff are shown using existing state; restart or unknown
write reconciles once without duplicates. No new mandatory CI gate, live
provider usage or implementation in this proposal.

## Concrete integration contract (after #4820)

**Read now, not cached.** In candidate `project-pm-executor.ts`,
`pmContextSourceIndex` receives a cached observation from `readFeatureTree`.
The collector's GraphQL `HEAD:docs/feature-tree.yaml` read produces a
state-projected view, not a source blob/parent receipt; `read_document` also
uses an observed local committed ref, not an exact live default-branch
authority. Add `read_feature_tree` to `PM_CHAT_TOOLS` and its guide index:
resolve the current registered project and numeric GitHub identity via the
existing project binding, read the verified actual default ref once, then
exact `docs/feature-tree.yaml` from that commit. Return closed DTO
`{project, branch, base_commit, source_blob, source, collected_at}`, with
bounded UTF-8 regular-file source, no truncated/symlink/unreadable input.
Absent tree is a distinct state (creation requires explicit owner intent).
Keep the current collector as display-only; do not create a tree cache.

**Proposal, not automatic publication.** Expose one
`propose_feature_tree` on the logical PM tool closure only, taking exact
`base_commit/source_blob`, closed kind
`structural_maintenance|owner_direction_change`, replacement canonical YAML
(or structured operations rendering that same file), and bounded decision
and evidence references. Project/branch/path cannot be supplied by the model.
Derive the patch server-side. Use existing `parseFeatureTree`, enforce the
five-level/eight-active-child rule and a complete stable-ID/leaf-kind/journey
and effective-package comparison. Structural moves/renames must preserve
scenario text/exclusions, references, and current release inheritance; semantic
edits, new/cancelled outcomes, duplicate consolidation or altered journeys
need an owner-authorized decision and actual evidence explaining affected IDs.
A cancelled old leaf remains a concise trace (reason, actual removed_by PR,
look_again), not historical code/subtree. Never remove the source or write a
computed state, silently drop a referenced ID, or self-approve a material
semantic change. Keep actual decision/evidence links in the existing PR/issue;
no new arbitrary YAML field. Additional labels/issue repairs are separate
existing authorized operations, not hidden tree writes.

**Authority prerequisite.** Candidate `pmDispatchTools` and
`project-pm-executor` gate tool exposure by typed/goal/work/mail/recovery;
the typed source identifies an operator input, not the semantic grant for
an arbitrary repo write. For this new tool reuse verified owner/local PM
admission with explicit project tree-maintenance scope and actual approved
base/delta (or an owner-authorized bounded structural maintenance request).
Bind it to the request/attempt, and recheck current project, grant/revocation,
source revision and action scope before publishing the proposal. Do not
interpret public Issue text, worker mail, a quoted feature, cached goal or
model-created board entry as owner authorization. Background goal/work/mail
turns can read and recommend; they must not independently publish a material
change. A future explicit Night Shift tree-maintenance grant may permit
bounded structural proposals; no implicit auto-merge. Ordinary owner
structural maintenance does not need a second per-edit confirmation when its
existing grant already covers it. The current typed admission and tree edit
effect are not yet connected in a way that proves this distinction; implement
the structured scope binding rather than relying on prompt wording.

**Reuse real Git delivery.** Candidate `src/effects/operator/pages.ts`
already implements exact origin fetch/push identity, default ref/head preflight,
private temporary Git index, single commit and an absent-ref push lease plus
PR creation. Do not call `publishPage` (it writes artifacts/architecture).
Extract/reuse its narrowly internal Git plumbing for this single fixed path:
base is the verified remote commit, regular blob/mode at the fixed path,
temp index populated from base, read-back changed path set exactly
`docs/feature-tree.yaml`, one parent, deterministic proposal branch from
the existing request identity. Push only new branch with absent-ref lease;
never force-update or touch main, current worktree/index/remote settings,
or worker branches. Create draft PR against actual default branch and read
back exact repository, head, parent and PR identity. If default base changes
before submission, stop and recompute on current source. A main move after
branch publication is a stale proposal, not a lost update; don't claim a
cross-provider atomic main CAS. The existing branch protection/owner acceptance
decides landing. No draft publication before authorization.

**Effect receipts.** Candidate `pmChatTools.audited` already wraps actions
with `runOperatorWrite`, intent/result audit, attempt scope and write
settlement. Its wrapper currently generates a new UUID for each tool call and
has no operation-specific read-only reconcile. Reuse the stable admitted
proposal/request ID for this action, distinguish immutable Git object creation
from visible branch/PR effects, and bind exact base/candidate digest. The
existing audit reference parser accepts same-project issue/pull URLs; resolved
proposal means exact verified PR URL and head evidence, not just a pushed
branch. Ambiguous push/PR response stays unknown. Read the deterministic
branch and closed/open PR by exact head and base; do not resubmit the write
or mint another branch on unknown. A branch without proven PR is a partial
effect, reconcile and surface it, then resume only as a separately proven
authorized action. Extend the existing distillation receipt collection
(`sourceRefs` currently tracks Whiteboard reports only) to distinguish
proposed tree change from merged canonical tree and retain unresolved evidence.
No new audit ledger and never mark a failed proposal as verified/no_change.

**Proof set.** Add pure semantic validator fixtures for reparent/reorder,
retained effective package, all old scenarios and cross-need references,
actual cancellation with old released history, dangling/duplicate/unknown
IDs and forbidden state. Service-entry synthetic Git repo tests verify fixed
path-only commit, mismatched registered repository/push URL, stale base and
branch-exists refusal, successful exact draft readback, lost push/PR receipt,
read-only reconciliation and no duplicate effects or default branch write.
Verify the tool is absent/refused outside its exact PM scope, workers have
only read/proposal mechanisms in RH (not a claim to block native file edits),
typed question vs explicit maintenance admission, stop/revocation and
cross-project. Run official parser/CLI manifest/type/boundary checks plus
affected PM/audit fixtures against the actual combined candidate.

**Why implementation waits:** #4820 is open, not accepted main. There is no
existing feature-tree mutation capability, no structured tree-write grant
on its current input, no dedicated scoped branch/PR adapter for this path and
no proposal-vs-merged canonical distillation receipt. Implementing only a
prompt or adding a generic file write tool would not satisfy the owner's
request. Land the bounded design as a dependent slice after the PM core;
the YAML reorganization is independent and already verified.

## PM lifecycle: distil, retire, retain only necessary evidence

Use the existing feature-tree/Whiteboard guide index and PM after-turn
distillation; load the following only when a decision changes, an outcome
settles, a retention candidate becomes eligible, or a project refactor
reveals obsolete material. No new nightly model, archive folder/database or
mandatory task gate. The PM is accountable for the semantic decision and
canonical record; a scoped worker may execute code/docs retirement and its
tests through the existing issue/PR path, never write product intent for PM.

| Class | Keep while | Retire when |
| --- | --- | --- |
| First-class active sources: Whiteboard goal/assumptions/open decisions, canonical feature tree outcomes, in-force ADRs and actual architecture model | They own current project truth; update using their own writer and authorization | Replace superseded clauses/branches once new truth is verified; capture cancelled intent, actual cause/evidence, historical commit/PR and reconsideration condition. No duplicate durable summary. |
| Operational records: live GitHub tasks/PRs, BBS, mail/ACK, claim, accepted input and effect receipts | Work, dependency, approval, dispute, ownership or reconciliation remains unsettled | Once result and durable evidence are confirmed, retire eligible local copies under existing policy; original GitHub history stays at source. No permanent task archive. |
| Conversation: stable PM main Thread identity, work Thread, raw turns and attachment facts | Keep needed pending input/approval/unknown evidence and current scoped work | Normally rolling 90 days for settled/distilled eligible payload, not Thread/Bot identity or unresolved evidence. Closing UI, process loss or age alone is not settlement. |
| Draft research/PRDs, obsolete dev scratch docs, superseded implementation/tests/eval fixtures and generated outputs | A current decision, active consumer, reproducibility, authorized user artifact or unresolved risk actually needs them | Distil minimal validated decision/acceptance or disproof to the owning source, reference Git/PR history only as needed, then remove obsolete tracked files in a normal scoped PR. Retire generated/local copies only with exact ownership and current-consumer proof. Never keep old code to document an abandoned idea. |

When the user changes the goal, first update the Whiteboard intent and identify
actual affected features, architecture responsibilities, tasks and dependencies.
Compare the approved direction with real code, application/acceptance evidence
and current consumers. If a feature or mechanism no longer serves the goal,
record its original intent, the *actual* contradiction or changed premise,
supporting evidence, exact historical PR/commit and reconsideration condition.
Do not claim evidence disproved a user need merely because its implementation
is obsolete. For Pixel Office, #4815 removed obsolete orchestrator room/SOP
code; the underlying need survives in P49, while the replacement #4824 early
pilot is insufficient (at most 5/19 recorded starts against the 90% coverage
target). The old cancelled leaf is collapsed and excluded from active counts.
Existing schema carries reason/removed_by/look_again, links or detailed
evidence live in the existing Whiteboard/issue/PR; no second structured
archive. Superseded historical subtrees are not an active product direction.

Distil and verify actual canonical writes/PR readback before removing inputs.
The PM may ask a worker to retire scoped obsolete code/docs/tests only after
checking ownership, exact revision and real remaining consumers (including
package/install/CI and reproducible evidence); use normal change review,
affected regression and Git revert reference. Do not delete a still-necessary
test to make a retired implementation appear gone. For local/generated
artifacts, use the actual existing retention/ownership mechanisms with
verified current identities and digest/ownership CAS; never recursively sweep
a guessed directory. Preserve user-authored/edited, uncommitted, unknown,
externally owned or unprocessed material, active tasks, disputes and required
receipts. Unknown deletion or write is a reconciliation item, not success.
Non-revertible deletion and actual user data need their existing separate
authorization; no new bulk deletion power.

The candidate already has a dedicated owner-invoked
`legacy-pm-recovery` guide in `docs/reference-configs/legacy-pm-recovery.md`
and source-bound recovery filtering in `project-pm-executor.ts`. It is a
one-time semantic cleanup of exact legacy RH-owned paths after verified
cutover, not normal retention and never a history migration. Normal PM turns
must not load it automatically, run old orchestration, clear native sessions
or replay an unresolved effect. The PM plan already specifies the 90-day
retention and no-change vs failed distillation; keep that owner decision,
not a second copy of the full policy.

Acceptance: a goal change produces an accurate canonical update, cancellation
evidence and scoped retirement proposal; actual independent removal proof
checks no active consumers and keeps user/unknown files. Clock-controlled
settled 90-day history may expire after confirmed distillation while equally
old pending requests, mail, disputed work and unknown receipts remain. A fresh
PM sees current sources and outstanding risks without scratch docs, obsolete
code or a permanent archive. Failure, stale evidence, CAS mismatch, partial
write or absent owner authority leaves the affected evidence intact and reports
what remains. Reinstall/regenerate does not recreate proven-retired material.
No tool is added by this proposal: canonical tree proposal and scoped
retirement/receipt integration must be real dependent implementation, not
an instruction interpreted as arbitrary file deletion.

## Professional feature authoring — independent review draft

The existing skill is primarily a reader/worker entrypoint, not a complete
PM authoring method. Extend that skill with a PM-only authoring reference
loaded on demand; do not add a second feature authority. The existing
reference-config remains the format reference. The independent review should
test this design before any schema or mutation implementation.

- Start with the owner intent and observable user outcome, not the UI page,
  issue number, code module or list of implementation tasks.
- Distinguish evidence for the need (observed user behavior, experiment,
  validated feedback) from evidence that implementation satisfies the
  accepted contract (real scenario results at a recorded revision), and
  release observation. A hypothesis, passing build and merged PR are not
  interchangeable evidence.
- Describe the actor, circumstances, expected result, important constraints
  and failure/alternative paths. Use concrete examples and the smallest
  set of acceptance scenarios covering distinct behavior; quality targets
  only when meaningful and measurable. Complex contracts can reference a
  canonical scoped spec rather than force large prose into every node.
- Maintain traceability to decision, scenario, engineering evidence,
  affected architecture and ADR where relevant. Do not copy the ADR or
  current implementation into the feature. Review whether a reference
  provides actual evidence, not merely an issue closing event.
- After real feedback, revisit the goal and prune branches that no longer
  serve it. Preserve only the useful negative learning and Git reference.
  Avoid treating old hierarchy, tickets or exact implementation as obligations.

The overview renders plain-language needs, outcomes, journeys, actual
delivery state and unresolved evidence. Expanding a node reveals its
professional contract, quality boundaries, dependencies, acceptance
scenarios and links. These are two projections of one logical feature,
not two independently edited trees. Prefer existing scenario/exclusion
fields and stable references; add fields only where concrete examples show
an information gap. The current five-level/eight-child shape is a display
heuristic to review, not a reason to add another release gate.

Illustrative review examples (not new accepted product features):

1. **Simple outcome:** Owner selects an existing registered project in
   chat. Given multiple projects, choosing one changes the conversation
   target; an invalid or stale choice does not silently switch it. Test
   actual routing; do not assert this behavior is shipped merely because
   an adapter exists.
2. **Complex outcome:** Owner delegates a feature and sees real progress
   across multiple worker machines. Acceptance covers project-scoped
   delivery, evidence-backed start/status, interrupted and failed turns,
   and resource release. Link the actual machine/PM/worker boundaries
   and their decisions; split independently acceptable sub-outcomes rather
   than duplicate resource and process state in the tree.
3. **Pruned outcome:** Former Pixel Office depiction is retired by #4815;
   retain the original intent to understand work, the real implementation
   removal and changed SOP, and the replacement pilot criterion; do not
   say the underlying user need was disproved. The factory pilot remains
   unverified until real observed evidence meets its acceptance.

Ask the independent reviewer to propose a minimal professional contract,
a small-to-complex example, a cancelled-outcome representation, migration
of existing IDs, and a concrete PM authoring skill. Separate presently
supported schema from proposed fields. No new mandatory approval/review
gate, historical mirror, service, or automated deletion follows merely
from these examples.
