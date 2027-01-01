---
schemaVersion: archcontext.adr/v1
title: Behavior evidence, not test size telemetry
decidedAt: 2027-01-01
appliesTo:
  - capability.organization.publication
  - capability.runtime-harness.evidence-ledger
---

# ADR-0004: Behavior evidence, not test size telemetry

## Context

Test-line ratios and added test-file counts cannot demonstrate that changed
behavior works. The former TestBudget rule was advisory after #3181 and its
results were no longer consumed by merge readiness.

## Decision

- Retire the TestBudget diff measurement, command, policy parameters and CI
  annotation. Do not replace them with another test-size check.
- Keep actual behavior verification and required CI results. Choose tests for
  changed or reproduced behavior according to the boundary guidance in
  [Global Working Rules](../reference-configs/global-working-rules.md#test-budget).
- Worktree-local evidence and the established CI result sources retain their
  own authorities. Do not add an evidence event or a SubjectIdentity field for
  removed telemetry.

## Consequences

Existing TestBudget policy entries have no effect and may be removed from
adopted repository policies. Historical GitHub run accounting still distinguishes
the retired workflow; it does not make those observations active checks.
