# Product Spec

> **Owner**: repo-harness maintainers

## Product Outcome

`repo-harness` lets a developer direct multiple AI agents across sessions, hosts, and repositories with minimal human interruption while preserving hard safety boundaries and verifiable evidence.

Humans define product goals and authorize actions reserved for the owner. Agents inspect the repository, plan work in GitHub, and deliver changes in isolated worktrees. Reviewers check the result when the risk tier requires independent review.

Code enforces isolation, authorization and provenance. Agents compare the observed outcome with the intended behavior and challenge assumptions when evidence changes.

## Core User Journeys and Human Gates

```mermaid
flowchart LR
    A["Human expresses intent"] --> B["Agent clarifies scope & Spec/ADR"]
    B --> C["Isolated worktree execution & PR"]
    C --> D["Required CI and review by risk"]
    D --> E["Observe results at closeout"]
    E --> F{"Where did drift originate?"}
    F -->|"Code defect"| C
    F -->|"Instruction gap"| B
    F -->|"Stale ADR assumption"| G["Propose a revised decision"]
    F -->|"Product goal changed"| A
    G --> B
```

| Journey | What happens automatically | When the human is interrupted | Refusal or rollback |
|---|---|---|---|
| **1. Intent to backlog** | Agents inspect live code, `docs/spec.md`, and `docs/adr/`, challenge ambiguous scope, and split module-bounded GitHub issues with dependencies. | Only when net-new product goals or scope trade-offs lack owner intent. | Ambiguous I1/I2 scope fails closed before dispatch. |
| **2. Autonomous delivery** | The coordinator claims the writer role. Workers verify their assignment, implement it in isolated worktrees, and open PRs. Each PR needs green `Required / CI` and the reviews required by its risk tier before merge. | Strictly on **Owner-held items (`#2008`)**: `I1` credentials/secrets, `I2` irreversible deletion, `npm` releases, and `production` deployments. | Red `Required / CI`, unresolved blocking findings, or unreleased Auto-pilot parks block merge; merged PRs roll back via `git revert`. |
| **3. Upward error correction** | When active, `advisor` uses the batch or release retro to compare delivered outcomes, reverts, and rework against `docs/spec.md` and `docs/adr/` to challenge outdated rules. | When the evidence calls the product goal into question. | Record why a decision changed under `Retired Options`. At the next retro, check whether the change helped. |
| **4. Visual oversight (`RH.app`)** | Native desktop views project live progress (`#board`), architecture (`#architecture`), intent & decision history (`#docs`), and host health (`#environment`) with commit provenance. | People inspect on demand and can compare the source revision with the displayed branch. | Unverified or mismatched protocol projections render as unavailable rather than synthesizing fallback state. |

## Non-Goals

- **Not a hosted agent gateway or external state store.** `repo-harness` keeps no hosted database; the optional local MCP sidecar runs over loopback stdio behind operator-controlled access.
- **No second editable task tracker outside GitHub.** No repo-local plan, sprint, todo, or shadow reconciliation file carries collaboration state (`ADR-0007`).
- **No deterministic regex/path gates for semantic judgment.** Path rules own deterministic risk floors and module lookup; deciding whether a change overturns an architectural principle belongs to cross-family model review and retro reflection.
- **No separate `DocsSession` write host (`#1149`).** Intent and ADR edits flow through standard worktree PRs and `Medium` cross-family review rather than an embedded console document-writer daemon.
- **No steady-state compatibility shims.** Replaced authorities and retired workflow artifacts are deleted cleanly rather than bridged indefinitely.

## Authority and Safety Boundaries

1. **Three-class state ownership (`ADR-0007`).**
   - **Cloud Collaboration Authority (GitHub):** issues, sub-issues, `blockedBy` links, `repo-harness plan`, claims, boundary questions, PR head SHAs, CI checks, review records, holds, and squash merges.
   - **Local Persistent Non-Collaboration Authorities (Host):** `~/.repo-harness/config.json` (`#architecture`, `#seats`), immutable `AcceptanceReceipt` and review admission stores under `~/.repo-harness/gates/`, and I2-protected worktrees holding dirty or unpushed work.
   - **Disposable Local Scratch:** `/tmp/rh-council/`, `/tmp/rh-triage/`, `/tmp/repo-harness-seats/`, and rebuildable local telemetry logs.
2. **Irreversible owner boundaries (`I1` / `I2` / Production).** Product code fails closed on `I1` (credential, token, or secret exposure) and `I2` (unauthorized file overwrite or unrecoverable deletion). Production deployments require per-run owner approval on a pinned artifact (`environment: production`) with administrator bypass disabled.
3. **Worktree and writer isolation.** Task worktrees live at `/tmp/<repo>-wt-<slug>` with one active writer per claimed branch/worktree. Hooks act as fail-open context accelerators and observers; hooks never silently merge work, publish releases, or synthesize product authority.
4. **Risk-tiered independent review.** Ready PRs merge on green `Required / CI` according to effective risk tier: `Low` skips review seats; `Medium` (including `docs/spec.md` and `docs/adr/**`) and `High` off `I1/I2/I3` require one cross-family independent review; `Dual High` on `I1/I2/I3` requires two parallel reviews (`gatekeeper` + `reviewer`).
5. **Typed read-only surfaces (`ADR-0002`, `ADR-0003`).** `RH.app` (protocol 4), CLI JSON projections, and MCP tools decode versioned core snapshots without re-deriving business verdicts. Visual artifacts (`docs/architecture/archimap.html`, `RH.app` views) expose the commit SHA they were read from so stale projections remain immediately visible.
6. **Global architecture projection.** `~/.repo-harness/config.json#architecture` is the sole user-level authority for `archctx` automatic projection preferences, while `.archcontext/model/` owns repository module boundaries and `docs/architecture/archimap.html` serves as the single human-facing architecture map.
7. **Bounded generic acceptance review (`rh review`).** When domain workflows invoke persistent generic review (`rh review round/status/close/cancel`), an OS-sandboxed reviewer runs in a dedicated linked checkout under an OAR-hosted journal, validating policy-base-bound `Change Assessment` selection packets before minting an immutable `AcceptanceReceipt`.

## Canonical Terms

- **Issue flow (IPDD)**: GitHub issues and PRs hold task identity, claims, dependencies, review records and merge proof. See [`assets/skills/repo-harness-issue-flow/SKILL.md`](../assets/skills/repo-harness-issue-flow/SKILL.md).
- **Product Spec (`docs/spec.md`)**: The repository's concise product outcome, human interruption gates, and non-goals. Holds a `Medium` cross-family review floor.
- **ADR (`docs/adr/ADR-*.md`)**: In-force cross-module architectural contracts (`archcontext.adr/v1`) recording durable invariants and dated `## Retired Options` rather than duplicating mutable code config tables.
- **Fact home**: The single authoritative location for each class of durable fact (`SKILL.md` § Where each fact lives).
- **Capability**: A functional module owned by `.archcontext/model/nodes/` and resolved via `archctx resolve`.
- **Change Assessment & AcceptanceReceipt**: The policy-base-bound risk/oracle selection packet and immutable cryptographic receipt consumed by bounded generic acceptance review (`src/effects/review/acceptance-receipt.ts`).
- **Refactor recommendations**: On-demand structural coupling evidence from `rh arch refactor recommendations --json`, recorded via `rh arch refactor decide` and executed through normal PRs.
- **Cutover Closure**: The requirement that replacing an authority deletes or migrates old implementations, callers, retired behavior tests, and stale docs in the same approved slice.
