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

An issue names its feature with the label `feature:<id>`. One issue has one feature. A pull request without such an issue carries the label itself, and it can carry several. If work has no feature, ask the PM before you start: the tree or the work is wrong. Repairs and internal work that change nothing for the user need no feature.

## Format

```yaml
schema: repo-harness.feature-tree/v1
needs:
  - id: project-direction
    name: See where the project goes
    journey:
      - step: Tell the PM what is wrong
        features: [pm-chat]
      - step: The people at work follow the new text
        features: [pm-chat, progress]
    features:
      - id: pm-chat
        name: Talk with the PM on the page
        story: The owner sees a mistake on the whiteboard, says it, and the PM corrects it.
        scenarios:
          - name: A press quotes the box
            given: the whiteboard is open beside the chat
            when: the user presses a box
            then: its title appears above the input, and no message is sent
        excludes:
          - editing the graph by dragging
```

- **Level 1 is a user need:** what a person wants to do, in the words of that person. It is never a module, a page or a team.
- **The levels below are features.** The tree has at most five levels. Split a feature only when each part can be accepted alone. Give a box at most eight open features; with more, group them first.
- **An id never changes,** also when the feature gets a new name or another parent. Issues, tests and journeys point at it.
- **Only a feature in work needs `story`, `scenarios` and `excludes`.** For a later feature the name is enough.
- **Cancel, do not delete.** Write `cancelled` with a `reason`, the pull request that removed the code (`removed_by`) and, if there is one, the condition to `look_again`.
- **`package` is the start of the name of the release file** that brings the feature to users, for example `my-app`. Write it on a need or a feature that has its own package. It counts for everything below. Use a distinguishing prefix followed by a filename separator (dash, underscore or dot); a checksum or signature alone is not a package. Without it, every release counts.
- Write in the language of the owner, in plain words. The field names stay as shown.

The parts come from known methods: the levels from the feature tree of requirements work, the first level and the journey from user story mapping, the sentence from the user story, and `given`, `when`, `then` from Gherkin.

### Scenarios

Three to five scenarios say when the feature is done. Each one has one action and a result that a person can see. Include the case in which something fails. A scenario says nothing about code. If a feature needs many more, it is probably two features.

### User journey

A scenario checks one feature. A journey checks that several features work together for one need. Its last step is the result that the user wants, not an action on a page.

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

## When a decision is settled

1. A settled entry stays on the whiteboard until its new place exists.
2. What the product does for a user goes to the tree. Why a lasting choice was made goes to an ADR. How the product is built goes to the architecture model.
3. When the new place is merged, the PM removes the entry from the whiteboard and reports it with the link.

A PM session that cannot change the repository keeps the entry and says so in its report. The next PM session with the repository moves it.
