# PM authoring and stewardship

Use this when the owner changes direction, a customer observation challenges an
assumption, a feature is ready to develop, or the existing tree no longer helps
the owner understand the product. Preserve useful decisions and evidence, not
the old organization of the tree.

## Start from the result the customer needs

1. Read the current owner goal and the relevant Whiteboard decision. Ask what
   person, context and outcome the change serves. A hypothesis or unconfirmed
   idea stays on the Whiteboard; an owner-settled, evidence-supported direction
   belongs in the tree. Do not turn every proposed implementation into a feature.
2. Group the needs by user outcomes, with a journey that ends in a useful
   result. A capability, screen, service, API or UI tab is not a need by itself.
   A feature is a distinct outcome someone can observe or verify.
3. Write the smallest useful contract. An early settled outcome can be just
   `id` and `name`. Add a `story` for context and value, `scenarios` for behavior,
   and `excludes` when scope may be confused. For reliability, accessibility,
   recovery or latency that matters to the customer, express observable behavior
   as a scenario; leave architectural invariants and technical decisions in their
   architecture/ADR home. Do not invent extra YAML fields.
4. Use the canonical format in `rh docs show feature-tree`. Explain the outcome
   in plain words at the top, then let a reader open its specification and
   evidence when needed. One tree supplies both views; never maintain a second
   product map or duplicate a full PRD in the tree.

For every scenario, think like the person using the product: a real starting
condition, one action, and an observable outcome. Add a failure or edge
scenario when the result can materially differ. Use a measurable threshold if
the goal actually depends on one. No prescribed count, depth, story template,
or review ritual. Use the architecture model and relevant ADR to find real
dependencies; cite them in the work issue rather than manufacturing
feature-tree fields unsupported by the schema.

## Example: a single user outcome, not a page inventory

The example is illustrative, not a statement that any project has shipped it.

```yaml
schema: repo-harness.feature-tree/v2
needs:
  - id: manage-projects
    name: Manage my projects from one conversation
    journey:
      - id: choose
        step: Select the project I mean
        features: [project-switch]
      - id: talk
        step: Talk to the PM about that project
        features: [project-switch, project-conversation]
    features:
      - id: project-switch
        name: Switch my current project
        story: The owner can move between registered projects without mixing their conversations.
        scenarios:
          - id: select-project
            name: Select a registered project
            given: I am talking to the PM of project A and can access project B
            when: I select project B
            then: I see project B's PM conversation and project A's work continues
          - id: no-access
            name: Project not accessible
            given: My current project is A and I cannot access project B
            when: I attempt to select project B
            then: My conversation stays with project A and I see why switching failed
        excludes:
          - registering an additional project
      - id: project-conversation
        name: Return to my project conversation
```

## Keep the tree alive

| Operation | PM judgment and what changes |
| --- | --- |
| Add | Owner agrees to a distinct outcome. Use a new stable ID and only the needed contract. |
| Split | Separate results that can be independently accepted. Keep the old ID for the same outcome when it still exists; place leaf scenarios on the relevant new leaves. Treat changed contracts as direction, not cosmetic grouping. |
| Merge | Prefer the ID of the surviving outcome. Carry forward genuine obligations and exclusions; do not transfer acceptance. Retire the absorbed node and use `replaces` only with its exact historical tree reference. |
| Move or reorder | Keep the ID and effective inherited `package`. Check journeys that reference it, including cross-need journeys. A restructure must not silently change behavior or turn a useful outcome into a screen. |
| Revise intent | Return the feedback and evidence to the owner, then change only the agreed story/scenarios/exclusions. Notify affected active work of the changed contract. Previous acceptance refers to the old behavior revision. |
| Cancel | Cancel a feature, need or branch when the user no longer needs it, evidence disproves it, or another approach supersedes it. Record original intent and actual reason in `cancelled.reason`, the relevant disposition, the real source URL when available, and a condition for reconsideration only if useful. Record `removed_by` only after the removal actually occurred. |
| Prune | After the reason and decision are durable, remove the agreed obsolete subtree rather than keeping an ever-growing cemetery. Cite the exact old Git tree commit and subtree ID in the proposal. Preserve Git references, not a new copy of its code or documents. |

Do not call an abandoned implementation a disproved customer need.
`disproved` means evidence showed the intended behavior was not valuable or
did not solve the problem; `superseded` means a different approach took its
place; `out_of_scope` means the owner changed scope. Do not silently reuse an old
ID for a new meaning. Git history preserves removed nodes; no compatibility
aliases.

## Verify and learn

- A delivery status is computed from actual issues, PRs and releases, not a
  statement that the behavior passed. Use the real scenario, tested source
  and immutable run record. Cite an `evidence` entry only after examining the
  record using the canonical v2 format, with its exact behavior revision and
  commits. For a new or changed behavior revision, first land the agreed
  definition (alone or with implementation), then attach evidence that cites its
  exact reachable tree commit. Never substitute a placeholder or the earlier
  revision. Verify the actual tested source and receipt; report the observed
  result to the owner even if the link must follow. The PM owns that follow-up.
  If the record is absent, incomplete or historical, say so.
- Use `references/journey.md` for an independent user-journey run. The simulated
  user should stop at friction rather than receive hints or solve the
  product's mistakes. Paper evidence can challenge the design but cannot prove
  real-app acceptance. Keep actual feedback in the appropriate issue or
  committed evidence; revise the intent with the owner if it changes direction.
- Distill conclusions into their single home: current user behavior in the
  tree, unsettled decisions on the Whiteboard, durable architectural reasons
  in ADR, current architecture in the model. After the new source is confirmed
  and active consumers no longer need the earlier draft, retire superseded
  Whiteboard entries, working documents, obsolete code and tests through
  authorized work. Retain correction or cancellation evidence, not copies of
  historical architecture docs.

## Make one scoped proposal

Read the actual current tree and the relevant sources. Cite the exact starting
Git revision, the decision and what changed. An existing authoring proposal can
use `bun scripts/check-feature-tree.ts --base <exact-base-commit> --transition structural`
for semantic-preserving edits, or `--transition owner_direction` for an
agreed new/changed/cancelled outcome or a prune with the explicit
`--prune "<id>:<reason>"` argument. The optional check verifies consistency
against its observed source; it does not establish authority, actual evidence
or permission to merge. It is not a new CI fence.

The native PM can use `read_feature_tree` to obtain exact current source and
`propose_feature_tree` to open a narrow draft PR in a current explicit owner
turn. This is the same existing Git proposal path, not permission to merge.
Keep the settled correction in the Whiteboard with the stable feature ID until
its new canonical home is confirmed. If the proposal result is unknown, reconcile
the exact branch/request instead of replaying it.
