---
name: repo-harness-architecture
description: Inspect or update an assigned canonical architecture model. Exclude unrelated code edits and full harness setup.
when_to_use: "repo-harness-architecture"
disable-model-invocation: true
---

# repo-harness-architecture

Worker entrypoint. Read the existing model and trace source responsibilities.
Package layout and hook observations are inspection leads, not semantic authority.
Keep intentional umbrella boundaries. Change the model only for a real
responsibility change. Use `references/worker.md` for ChangeSet and verification commands.
A task loop runs three steps: `rh arch prepare` before the first edit,
`rh arch checkpoint --changed-path` after a boundary change, and
`rh arch complete --head-sha` before the PR.

The App reads canonical graph data. Do not generate static architecture maps or documents; existing mixed documents must remain intact until verified retirement. Do not install tools, create approval records, or add capability
nodes to satisfy an unrelated edit. Report ambiguous ownership or provider failure.
