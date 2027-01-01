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
4. A feature without scenarios is not ready. Propose scenarios to the PM and
   wait for the decision. Work that does not depend on them can continue.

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

1. Write one test for each scenario. Name the feature id and the scenario in
   the test or in the pull request.
2. Check each scenario in the real application and record the evidence. For
   a configured logical PM, the PM decides from evidence and risk whether a
   separate agent is needed to verify a scenario or review the change. Follow
   `rh docs show agentic-development-flow`, Bot and worker. Do not claim
   independent verification when none ran. The remaining legacy seat workflow
   still requires a different agent to check each scenario; the writer does
   not accept its own work.
3. When a module boundary changed, update the architecture model.
4. Do not write a state. It follows from the merge and the release.

## When code and tree disagree

Look at the evidence first. If the code is wrong, open an issue with the
feature label. If the tree is wrong, propose the correction to the PM. Never
change a scenario to make work pass.

## Run a user journey

Read `references/journey.md` before a run on paper or in the application.
