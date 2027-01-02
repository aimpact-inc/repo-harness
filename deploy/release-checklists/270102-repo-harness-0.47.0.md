# repo-harness 0.47.0 release preparation

## Scope

Previous release: v0.46.0. Preparation base: merged main 2be283ff361f21bb06fefa53c3427f0577cc223e (tree 8fd4ef2cd67e2fc45b8040df62b0de0f78631d96). The prerequisite ArchContext 0.25 integration has merged. Release acceptance and publication approval must bind the resultant immutable release commit, not this source parent. Do not carry unverified work into the release as a claimed implementation.

- Existing merged scope includes the project-scoped PM Bot and Main Thread, native Brain execution, durable request and cleanup evidence, audit cutover, current Worker/BBS collaboration, and project-scoped source observations.
- Desktop has repository open/setup, machine and quota observations, environment controls, current Code conversation/terminal access and font controls. Missing sources remain unknown; machine observations are not permission to dispatch.
- This candidate removes obsolete active Orchestrator/Council configuration, historical profile benchmark paths and superseded operator guidance. Keep current EDD, exact protected authorization and acceptance, actual worker-session readback, CI, and necessary migration/rollback evidence.
- This candidate pins ArchContext and archctx-contracts 0.25.0 together in the root and archctx-contracts 0.25.0 in Desktop, including the model-only native context and human-projection retirement. Both lockfiles record 0.25.0. Final merged CI and real package/upgrade validation remain required.
- NSH Setup Windows installer remains a preview until actual Windows install, upgrade and removal are accepted. Do not label it the default release artifact or claim real Windows acceptance.

See [changelog](../../docs/CHANGELOG.md). Reassemble the 0.47.0 section from all still-unreleased fragments on final main, with the actual release-preparation date; do not edit earlier released sections.

## Candidate amendment

Include the tarball contract fixes and deterministic acceptance fixtures through `6e3e379ef334c6e9f427c1f06eccbfb32522d61d`. The [CI](https://github.com/aimpact-inc/repo-harness/actions/runs/53233295233) and [Desktop](https://github.com/aimpact-inc/repo-harness/actions/runs/53233295132) runs verified that parent. After merge, verify that `bash scripts/release-owner-steps.sh plan 0.47.0` selects the amendment commit. Repeat full CI, Desktop and both upgrade rehearsals on that commit. Keep the results in the release record so that recording them does not move the candidate.

## Upgrade and recovery

Upgrade the published 0.46.0 parent through the maintained terminal install/update path. Verify package and archive checksums, old owned surface retirement, exact inherited user files, backups and rollback. Rehearse both Ubuntu and Intel macOS on the same candidate; verify all packaged desktop platforms independently.

Before switching the audit authority, the Owner verifies every old RH CLI, Desktop and Supervisor writer has stopped, then uses the new installed CLI's explicit audit activation:

    rh operator audit-activate --attest-all-old-writers-stopped

Only for a truly new account with no prior audit effects, add the documented new-account attestation. Do not use it to discard history or resolve uncertain effects. If activation is incomplete or unknown, reconcile the existing marker, archive and staged records; do not delete them. Follow [install profiles](../../docs/reference-configs/install-profiles.md) for the exact cutover.

Verify installed PM identity, existing unresolved input and mail reconciliation, native approval handling, exact project binding and reclaim readback. Closing a pane, merging a PR or storing a message does not prove completion of its worker or action. Old protected benchmark admission/receipt bytes must remain unchanged as historical evidence and must not authorize acceptance; obtain explicit fresh authorization as applicable after retirement.

## Evidence required on the final immutable release commit

- [ ] All agreed prerequisite PRs merged; 0.25.0 dependencies and package-lock authorities synchronized; old model/projection and retired role cleanup verified.
- [ ] Version consistency, unchanged released changelog sections, all current fragments assembled, version confirmed unpublished.
- [ ] Exact-head Required CI, full main release validation, same-tree Desktop package workflow; exact official archive and checksum readback on Linux, macOS arm64/x86_64 and Windows.
- [ ] Actual packaged Desktop icon evidence, CLI and app version, normal launch/readback, architecture view and PM/Worker/BBS acceptance.
- [ ] Actual upgrade rehearsal from published 0.46.0 on Ubuntu and Intel macOS for this final candidate; no stale prior candidate receipt.
- [ ] Package tarball install smoke, rollback/ownership preservation, native runtime and architecture dependency preflight. Preview Windows compiler evidence is separate from official ZIP acceptance.
- [ ] Owner explicitly approves publication of the exact release tree; follows [release-deploy](../../docs/reference-configs/release-deploy.md) with local npm web authentication, readback, immutable tag and GitHub Release artifacts.

## Rollback

Before publication, revert the preparation PR. After publication keep immutable released artifacts and issue a corrective release. Do not automatically restore legacy writers or infer that reverting Git undoes remote, audit or installation effects. No publication, release workflow, tag or GitHub Release is authorized by this preparation.
