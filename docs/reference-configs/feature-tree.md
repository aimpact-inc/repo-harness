# Feature tree

The feature tree shows what a product does for its users and how far each feature is. Its readers are the owner and the PM. The architecture map shows how the product is built. Its readers are the architect and the agents. Together they describe the product as it is. An ADR says why a lasting decision was made. The [whiteboard](whiteboard.md) holds what nobody has settled yet.

A project can work without a feature tree. Then this document does not apply.

## Place and writer

The tree is one file, `docs/feature-tree.yaml`. Git records the changes to product decisions with the implementation.

- Only the PM of the project writes it. The owner corrects it in a conversation, and the PM makes the change. Everybody else proposes a change to the PM.
- A pull request can change the tree and the implementation together. Name the changed decision and its source in the description. `scripts/check-feature-tree.ts` checks the format and reports deletion of the file.
- The goal of the product stays on the whiteboard. The tree does not repeat it.

## Three kinds of information

| Kind | Example | Place |
| --- | --- | --- |
| Fact: what the PM decided | name, scenarios, limits, cancellation and its reason | The tree file |
| State: how far it is | shipped, waits for a release, in work | Computed. Nobody writes it. |
| Action: the work | issues, pull requests, order, assignee | GitHub. The issue names its feature. |

Link work on an existing feature with its stable `feature:<id>` label. One issue has one feature; a pull request without such an issue may link several. For Greenfield or a newly authorized outcome without an ID, proceed from the current Issue Brief and Work Intent. The PM creates or updates the canonical feature when the outcome is settled; missing linkage is not a start condition. Repairs and internal work that change nothing for the user need no feature.

## Format

```yaml
schema: repo-harness.feature-tree/v2
needs:
  - id: project-direction
    name: See where the project goes
    journey:
      - id: tell
        step: Tell the PM what is wrong
        features: [pm-chat]
      - id: follow
        step: The people at work follow the new text
        features: [pm-chat, progress]
    features:
      - id: pm-chat
        name: Talk with the PM on the page
        story: The owner sees a mistake on the whiteboard, says it, and the PM corrects it.
        scenarios:
          - id: quote
            name: A press quotes the box
            given: the whiteboard is open beside the chat
            when: the user presses a box
            then: its title appears above the input, and no message is sent
        excludes:
          - editing the graph by dragging
      - id: progress
        name: See progress
```

- **Level 1 is a user need:** what a person wants to do, in the words of that person. It is never a module, a page or a team.
- **The levels below are features.** Split when the parts have independent meaning. Use depth and grouping to keep the map understandable, not as numeric acceptance gates.
- **An id never changes,** also when the feature gets a new name or another parent. Issues, tests and journeys point at it.
- **A name is enough for an outcome that needs no more detail yet.** Optional story describes the behavior or context, not a duplicate title or summary. Optional scenarios and exclusions state the acceptance boundary. Scenario IDs and journey step IDs are stable within their feature or need.
- **Cancel deliberately, including an entire need or branch.** Give a reason, optional verified source and disposition (disproved, superseded or out_of_scope), actual removal PR only when code was removed, and optional reconsideration condition. Descendants become inactive and are not shown as shipped. Prune obsolete subtrees after explicit decision and evidence; Git keeps the history. A distinct replacement may carry `replaces: [{id: old-id, at: full-commit-id}]`, resolved in the same repository at the exact historical feature-tree source. Never reuse IDs or transfer acceptance.
- **`package` is the start of the name of the release file** that brings the feature to users, for example `my-app`. Write it on a need or a feature that has its own package. It counts for everything below. Use a distinguishing prefix followed by a filename separator (dash, underscore or dot); a checksum or signature alone is not a package. Without it, every release counts.
- Write in the language of the owner, in plain words. The field names stay as shown.

The parts come from known methods: the levels from the feature tree of requirements work, the first level and the journey from user story mapping, the sentence from the user story, and `given`, `when`, `then` from Gherkin.

### Scenarios

Use as many scenarios as the behavior actually needs. Each has an action and an observable result. Include failure and edge behavior when relevant; avoid mandatory counts. A scenario says nothing about implementation. A feature does not need a story solely because it has a scenario.

### User journey

A scenario checks one feature. A journey checks that several features work together for one need. Its last step is the result that the user wants, not an action on a page.

### Evidence references

An optional `evidence` list contains references, not written PASS states. Each entry names a scenario ID, its derived feature behavior `revision` (sha256), exact `tree_commit`, `tested_commit`, and immutable `record_commit` plus repo-relative `record_path`. `kind` is real-app, automated-test or paper. The behavior revision is computed from intent, scenario IDs and G/W/T, exclusions and inherited package; cosmetic feature and scenario labels and reordering do not change it when the behavior is defined by a story or scenarios. A name-only outcome has no other statement of intent; renaming it requires checking the owner's intended meaning. A changed story, G/W/T, exclusions or effective package changes the revision. Structural proposals retain existing evidence references; verified additions are allowed. An observation of the earlier definition remains historical. Matching a revision is not proof that the record exists, that the implementation is unchanged or that the scenario passed. Paper evidence cannot establish real-app acceptance. PM verifies the original source before accepting a claim.

For an existing v2 tree proposal, optionally run `bun scripts/check-feature-tree.ts --base <exact-base-commit> --transition structural` (or `owner_direction` for an actual owner decision). Explicitly pruned subtree roots use repeated `--prune "<id>:<reason>"` with owner direction. The check resolves cited tree commits in the exact local base history; unavailable history must be resolved, not guessed. It checks the working proposal against that base, not ownership, actual evidence receipts or every uncited historical ID. It is not a new CI gate or an authorization.

Evidence attachment follows the immutable definition, not the other way around. For an existing unchanged behavior revision, cite the actual committed tree that contains that definition. For a new or revised behavior, the PM first lands the settled contract in the tree (it can land with the implementation) without claiming acceptance. After real verification, link its exact committed definition and the tested and record commits; a proposal cannot invent its own future commit ID. Give the user the actual result and remaining limitations in the issue/PR; the PM completes the evidence attachment when the definition is reachable. Publish no invented PASS, and do not block implementation or user-visible delivery merely because the evidence reference will follow.

There is no automatic v1 rewrite: v2 replaces its contract. An older project tree needs an explicit reviewed edit; no compatibility store or history file.

## State

| State | Condition |
| --- | --- |
| Shipped | Named merged work is proven in the newest observed release and its declared package is present; no newer observed work waits |
| In work | An issue or a pull request is open. An issue with the label `status:deferred` does not count |
| Waits for a release | Merged work waits for the declared package or for commits to enter the newest observed release; no work is open |
| Cancelled | The PM cancelled it |
| Not started | No observed open or merged work |
| Unknown | Delivery evidence is incomplete |

The Desktop computes the current delivery state from the labels. A previous
merge proven in the latest observed release with its declared package
present is a separate observation: a feature can be released and have
new work in progress. This does not search every old release. Neither a merge nor a
release proves that the current feature scenarios have passed. Only the
lowest features have a state of their own. A box above them shows the sums.
If a source cannot be read, its evidence is unknown, never zero.

## PM authoring: maintain the live product

Start with the owner goal, observed customer evidence and the outcome a
person needs. Keep unsettled hypotheses on the Whiteboard. Group the tree
by independently useful user results, not UI pages, implementation layers or
teams. Early settled outcomes can remain name-only; expand the story,
observable scenarios and exclusions when they clarify the behavior. The same
tree feeds the plain overview and professional specification. Put technical
design and long-lived architectural reasons in the model and ADR, not extra
tree fields.

Reorganize, split, merge, move, cancel or prune to serve the current goal.
Preserve stable IDs, effective package, journey links and real obligations
when moving existing outcomes. New or changed direction needs the owner's
decision. On cancellation, distinguish evidence that disproved the intent
from a superseded implementation or a change of scope, and retain the reason
and actual source rather than old code or documents. A new behavior revision
needs its own evidence; no acceptance transfers. Revisit the goal when user
feedback challenges it. Retire superseded drafts/code/tests once their durable
conclusions and live consumers have been checked.

The installed `repo-harness-feature-tree` skill has a PM authoring reference
with an example and maintenance operations. On an explicit current owner turn,
the native PM can use `read_feature_tree` and `propose_feature_tree` to read exact
source and open a draft PR changing only the canonical YAML. A proposal is not a
merge, accepted feature or canonical write. Keep the settled Whiteboard entry
until its new home is confirmed; reconcile an unknown proposal instead of
replaying it. This is not automatic merge authority.

## When a decision is settled

1. A settled entry stays on the whiteboard until its new place exists.
2. What the product does for a user goes to the tree. Why a lasting choice was made goes to an ADR. How the product is built goes to the architecture model.
3. When the new place is merged, the PM removes the entry from the whiteboard and reports it with the link.

A PM session that cannot change the repository keeps the entry and says so in its report. The next PM session with the repository moves it.
