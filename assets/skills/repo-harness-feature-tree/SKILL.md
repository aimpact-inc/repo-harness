---
name: repo-harness-feature-tree
description: Use, read and change the two maps of a product, the feature tree (docs/feature-tree.yaml) and the architecture map. Use before work on a user-visible feature, when a feature is added, changed, finished or cancelled, when code and the tree disagree, or when a user journey is run. Exclude architecture model edits and drawing the architecture map.
when_to_use: "repo-harness-feature-tree"
---

# repo-harness-feature-tree

One shared feature tree, two ways to use it. The feature tree describes user
outcomes and their acceptance boundaries; the architecture model describes
implementation. `rh docs show feature-tree` owns the format, states and writer.

- **PM:** read `references/pm-authoring.md` when creating, reorganizing, revising
  or retiring the tree. Read only the relevant branch, evidence and journeys.
- **Worker:** follow the read and verification steps below. Propose changes
  to the PM; do not edit the tree independently.

If `docs/feature-tree.yaml` does not exist, the project has no feature tree.
Continue with the issue. Do not create the file unless the owner or the PM asks.

## Worker: read before you start

1. Read the goal on the whiteboard and the user needs of the tree. Then open
   only the branch of your feature. Do not load the other branches.
2. Use the existing `feature:<id>` when the issue names one. For Greenfield or
   a new authorized outcome without an ID, use the current Issue Brief and Work Intent;
   notify the PM to link the settled feature. Do not invent IDs or stop for missing linkage.
3. Read four things: the scenarios and `excludes` of the feature; the modules
   that the issue names, in the architecture model and declared contracts; the ADRs of these modules; the open entries of the
   whiteboard that touch the feature.
4. When the feature needs an acceptance scenario or a clarification, propose it to the PM. Do not invent missing intent or introduce a checklist for work that already has sufficient evidence.

## Who writes what

| Map | Writer | Path |
|---|---|---|
| Feature tree | The PM only | `docs/feature-tree.yaml`, alone or with the implementation |
| State of a feature | Nobody | Computed from issues, pull requests and releases |
| Architecture model | The agent that changes a boundary | `repo-harness-architecture` |

You are not the PM: propose the change and send the PM the link, as
`rh docs show whiteboard` says under Propose. You are the PM: use the authoring reference and the
project's actual authorized Git proposal path. Cite the decision and source in
the pull request; a PM session without repository write access proposes rather
than reporting a write that did not happen.

## Finish

1. Verify the affected behavior with evidence appropriate to its risk. Cite existing feature/scenario IDs when available and exact tested source; a paper journey is not real-app acceptance. Report the real result before the PM links later evidence to the committed definition.
2. Use independent real-app checks when they add actual evidence. Do not impose a fixed number of reviewers or tests.
3. When a module boundary changed, update the architecture model.
4. Do not write a state. It follows from the merge and the release.

## When code and tree disagree

Look at the evidence first. If the code is wrong, open an issue with the
feature label. If the tree is wrong, propose the correction to the PM. Never
change a scenario to make work pass.

## Run a user journey

Read `references/journey.md` before a run on paper or in the application.
