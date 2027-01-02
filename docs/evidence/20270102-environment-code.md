# Environment repair and Code return — automated evidence

Canonical user behavior definition from #5048 at `3c0cd7288d15bbc685fcde3f033c132814ba609e`. Observed 2027-01-02. This record cites actual hosted Linux test job output, not a physical device session or live model run.

## environment-repair

Behavior revision `sha256:3053f2c7656930d6e06a53763086bde15653b7b83533acfaf64e3563e4fde6e4`.
Tested checkout `8317248df18ac4d8225f7119fb4d10190c405268` is the actual selected merge of #5043 head `d24a8e82e12e6983c0758468e377851aedaf3742` into `ef44572136c1d9bd0c6ebb9be27ca98f0ba7ee0d`, as shown in job checkout logs.

[Full CI 53278202401](https://github.com/aimpact-inc/repo-harness/actions/runs/53278202401) and [Desktop Linux 53278202211](https://github.com/aimpact-inc/repo-harness/actions/runs/53278202211) passed.

- **deterministic-repair:** [shard 0, job 164994726691](https://github.com/aimpact-inc/repo-harness/actions/runs/53278202401/job/164994726691) passed `tests/effects/operator-environment-chat.test.ts` direct setup repair: exact observed fixed command runs once through the injected CLI port, no model opens; fresh verification and audit replay prove completion; failure does not masquerade as passed recheck. The test exercises the actual HTTP and audit path with synthetic check/command ports, not a physical machine install.
- **complex-pm-repair:** [shard 0](https://github.com/aimpact-inc/repo-harness/actions/runs/53278202401/job/164994726691) passed fresh evidence handoff and the current Owner local repair in `tests/effects/project-pm-executor.test.ts`; [shard 2, job 164994726676](https://github.com/aimpact-inc/repo-harness/actions/runs/53278202401/job/164994726676) passed `tests/effects/operator-pi-pm-brain.test.ts` scripted native Pi subprocess reading/writing/rechecking temporary configuration under native permissions. [Desktop job 164994569403](https://github.com/aimpact-inc/repo-harness/actions/runs/53278202211/job/164994569403) passed `desktop/app/shell/NavRail.test.tsx`: same-project PM handoff preserves unrelated draft, pre-admission refusal/retry retains content, stale project A result never sends to B. Scripted worker/native provider boundary and headless UI, not live model repair.
- **bootstrap-or-unknown:** [shard 0](https://github.com/aimpact-inc/repo-harness/actions/runs/53278202401/job/164994726691) passed lost receipt across native server restart and same unresolved UUID read-only reconciliation: no second CLI action until fresh clear/new drift; old unknown audit receipt remains immutable. [Desktop job 164994569403](https://github.com/aimpact-inc/repo-harness/actions/runs/53278202211/job/164994569403) passed the registered-but-unconfigured project retaining original Environment bootstrap input and same-project repair refusal/retry.

## code-mode

Behavior revision `sha256:72b5973b8d0f454b7ed7d335e5a9913984acc8cc903885f5a56d9dd8cd59c434`.
Tested checkout `53b2301ef917411fbbc2d787fde36d168c96b0b5` is the actual selected merge of #5046 head `5362a63053985a81b5b539fccf8b9ded168a021c` into `ef44572136c1d9bd0c6ebb9be27ca98f0ba7ee0d`.

[Full CI 53278516452](https://github.com/aimpact-inc/repo-harness/actions/runs/53278516452) and [Desktop Linux 53278516433](https://github.com/aimpact-inc/repo-harness/actions/runs/53278516433) passed.

- **scenario-1:** [Desktop job 164995600243](https://github.com/aimpact-inc/repo-harness/actions/runs/53278516433/job/164995600243) passed `desktop/app/features/conversation/Conversation.test.tsx`: Code opens selected repository and returns to Bot without navigation; a worker jump preserves selected conversation and unsent message (no close or feedback request). This proves view/command behavior over synthetic transport; continued execution of a real Herdr process while switching was not observed.
- **scenario-5:** [shard 1, job 164995713256](https://github.com/aimpact-inc/repo-harness/actions/runs/53278516452/job/164995713256) passed `tests/effects/operator-conversation.test.ts`: offline Supervisor at grant, roster and reports returns service failure, not revoked grant. [Desktop job 164995600243](https://github.com/aimpact-inc/repo-harness/actions/runs/53278516433/job/164995600243) passed Code showing actual service failure rather than expired access and returning to Bot. This is headless UI/API evidence, not a stopped physical Herdr instance.

No acceptance claims are made for unrelated Code scenarios or actual installed Desktop/real terminal operation. The references only preserve scoped automated observations for the current definition.
