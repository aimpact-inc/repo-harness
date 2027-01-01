---
name: repo-harness-feature-tree
description: Use, read and change the two maps of a product, the feature tree (docs/feature-tree.yaml) and the architecture map. Use before work on a user-visible feature, when a feature is added, changed, finished or cancelled, when code and the tree disagree, or when a user journey is run. Exclude architecture model edits and drawing the architecture map.
when_to_use: "repo-harness-feature-tree"
---

# repo-harness-feature-tree

Worker entrypoint. The feature tree says what to build and where a feature
ends. The architecture map says where the code goes. `rh docs show feature-tree`
owns the format, the states and the writer. This skill gives only the steps.

If `docs/feature-tree.yaml` does not exist, the project has no feature tree.
Continue with the issue. Do not create the file unless the owner or the PM asks.

## Read before you start

1. Read the goal on the whiteboard and the user needs of the tree. Then open
   only the branch of your feature. Do not load the other branches.
2. Find your feature by the label `feature:<id>` of your issue. No label on
   work that a user can see: ask the PM, and do not guess.
3. Read four things: the scenarios and `excludes` of the feature; the modules
   that the issue names, in `docs/architecture/archimap.html` and their
   capability documents; the ADRs of these modules; the open entries of the
   whiteboard that touch the feature.
4. When the feature needs an acceptance scenario or a clarification, propose it to the PM. Do not invent missing intent or introduce a checklist for work that already has sufficient evidence.

## Who writes what

| Map | Writer | Path |
|---|---|---|
| Feature tree | The PM only | `docs/feature-tree.yaml`, alone or with the implementation |
| State of a feature | Nobody | Computed from issues, pull requests and releases |
| Architecture model | The agent that changes a boundary | `repo-harness-architecture` |
| Architecture map | The agent that changes the model | `repo-harness-archimap` |

You are not the PM: propose the change and send the PM the link, as
`rh docs show whiteboard` says under Propose. You are the PM: change the file,
run `bun scripts/check-feature-tree.ts --base origin/main` if the repository
has it, and cite the decision in the pull request.

## Finish

1. Verify the affected behavior with evidence appropriate to its risk. Cite stable feature/scenario IDs and exact tested source; a paper journey is not real-app acceptance.
2. Use independent real-app checks when they add actual evidence. Do not impose a fixed number of reviewers or tests.
3. When a module boundary changed, update the architecture model.
4. Do not write a state. It follows from the merge and the release.

## When code and tree disagree

Look at the evidence first. If the code is wrong, open an issue with the
feature label. If the tree is wrong, propose the correction to the PM. Never
change a scenario to make work pass.

## Run a user journey

Read `references/journey.md` before a run on paper or in the application.


## PM authoring

Load only the relevant branch and its owner-approved goal. Use the existing
reference for the one canonical v2 tree. Rename or rearrange without changing
IDs, effective release package, active journeys or acceptance semantics.
Material behavior changes need the owner's decision, and a new distinct outcome
gets a new ID. Retire an entire branch when direction changes, preserving the
actual reason and source; only record removal after it happened. Explicit prune
and historical replacement references point to the exact old tree commit.
Do not keep a compatibility alias or repeat Git history in another file.

Delivery state is not acceptance. Verify the actual recorded run against the
scenario and behavior revision and tested implementation before claiming
acceptance. An unresolved reference remains unverified; paper evidence can
inform a proposal but cannot establish real application success.

Author a proposal on the observed exact tree source using existing scoped Git
change and owner acceptance, not a new automatic merge mechanism. Use the optional
transition check in the existing reference to validate the proposal against its
exact local base without granting authority. The future
logical PM writer must use its exact project authority and proposal transition
validator; this skill itself grants neither write access nor publication.
