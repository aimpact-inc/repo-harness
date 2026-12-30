# Harness Profile Benchmark

> **Authority**: live codex provider execution
> **Generated**: 2026-12-30T10:15:17.040Z
> **Run ID**: 04b5ebe5-9b96-4c8a-9386-02d986eae78c
> **Benchmark subject**: sha256:f3ae9262e9b614e3a35b339fd7b38072232968ba3e69197095333472f5226cee
> **Source commit**: a421885149e644d7294a2ec49ff1281dc7511c44
> **Provider version**: codex-cli 0.180.0
> **Hashes**: runner=sha256:99d11f38d5c8c277f4feb473a1efb23eaadd76078f4c63909626a9dfea88211a; scenarios=sha256:e7d448f348b6d50f88ef025b29780fa84806fe669f2fbffd3af986957d7e6a07; fixtures=sha256:70b42af6779dc647556940abc082358314f31bc75e8ba88e0e558e58ea2ca915; install=sha256:7f50045a9a27c001f0a0010bc9592bfcbdf63cecb734992dd7d171282cf238d2; provider-schema=sha256:bd2396fb4f8061e9e54af94dfe8187bf3f2a4ffcae89ff98000cc7c473ffe8ef
> **Profile bases / arms**: 3 / 27

| Profile | Passed | Known tokens | Avg duration ms | Task artifacts | Projection artifacts | Recovery |
|---|---:|---:|---:|---:|---:|---|
| no-harness | 9/9 | 385836 | 33916 | 0 | 0 | passed |
| adaptive-lite | 9/9 | 707899 | 54326 | 0 | 0 | passed |
| strict-harness | 9/9 | 743363 | 52897 | 0 | 0 | passed |

Projection artifacts are the pre-run profile envelope; task artifacts are files created by the provider during the measured task. Provider-owned fields remain `null` when the structured provider stream does not supply them. See the JSON report for per-run hook, guard, evidence-hash, artifact, isolation, and grader evidence.

## Artifact Files

Per-run paths backing each `artifact_files_created` count, for auditing the files each run leaves in the workspace (note: `.ai/harness/runs/` and `.ai/harness/checks/*.latest.*` are gitignored and never appear here, since this list is sourced from `git status`).

(none)
