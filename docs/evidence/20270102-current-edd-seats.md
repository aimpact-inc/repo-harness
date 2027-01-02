# Current contract and Seats repair — automated evidence

Observed on 2027-01-02, in an isolated Linux fixture environment. Canonical definition and tested local checkout: `ef44572136c1d9bd0c6ebb9be27ca98f0ba7ee0d` (tree `6e09e8a485fbc97c11ac0e5e5f548479ffbb4a0e`). Focused repository runner: 23 passed, 0 failed, 204 assertions. Native/user data on a physical device was not used.

## pm-dispatch / current-shared-brief

Definition revision: `sha256:0963fdfcbca297f93d5b85eca60bbf415df9196843e2a38e94230b4d73f47182`.

Local focused results: 8 passed, 117 assertions across `tests/effects/operator-pm-chat.test.ts` (4), `tests/board-dispatch.test.ts` (1), `tests/board-review.test.ts` (2), `tests/effects/operator-pm-dispatch.test.ts` (1). PM reads a complete scoped issue family and reports missing/foreign sources as partial; Worker packet and Reviewer packet carry the targeted scope changes without overwriting the issue's own instruction; a material change requests exact Worker confirmation.

Hosted [#5038 run 53274345943](https://github.com/aimpact-inc/repo-harness/actions/runs/53274345943) independently returned Required CI green. Its actual selected merge checkout was `105d039d5ddb6f1ad47c0734173942dda08b6ed6`, not the PR head alone. [Shard 0](https://github.com/aimpact-inc/repo-harness/actions/runs/53274345943/job/164982282489) passed Worker parent/sibling contract derivation and material intent change. [Shard 1](https://github.com/aimpact-inc/repo-harness/actions/runs/53274345943/job/164982282517) passed PM family observation and Reviewer child-only/parent/sibling missing-source cases.

**Scope:** automated proof of current contract observation and delivery, not a real autonomous PM/Worker/Reviewer journey. The current PM prompt requires superseded acceptance not be reused. Actual model compliance during a live result/merge turn was not observed; this record does not claim full scenario acceptance.

## cli / retired-seats-repair

Definition revision: `sha256:4ca94510bd84f64e06910da4d6c34db60cb211ca762fce0da7393cc6e0132c51`.

Local `tests/cli/retired-seats.test.ts`: 15 passed, 87 assertions. Actual isolated file writes and Doctor checks verify valid historical control fields require no repair; explicit retirement archives original bytes and removes recognized stale fields/routes; valid native choices remain; subsequent checks pass; invalid current runtime and override paths remain diagnosed without silent deletion.

Hosted [#5041 run 53274503906](https://github.com/aimpact-inc/repo-harness/actions/runs/53274503906), [shard 3](https://github.com/aimpact-inc/repo-harness/actions/runs/53274503906/job/164982812197), passed the retired-Seats cases on actual selected merge checkout `bdb22705a3b232211df91b3387ac9a77dc8966c9`. Required CI green. [PR #5041](https://github.com/aimpact-inc/repo-harness/pull/5041) also reports isolated Doctor/Operator notice sequence 0 → 1 → 0 with archive and valid reviewer preserved; that report is corroborating, not a new physical-device measurement.

**Scope:** automated configuration retirement and recheck, not a click on the installed Desktop package. Physical-device repair acceptance remains unverified.

Main push [run 53276284937](https://github.com/aimpact-inc/repo-harness/actions/runs/53276284937) selected no affected test jobs; it is not counted as test evidence.
