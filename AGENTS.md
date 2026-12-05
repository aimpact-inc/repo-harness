# repo-harness

## Workflow
- Multi-agent work follows `repo-harness-issue-flow` (`assets/skills/repo-harness-issue-flow/SKILL.md`): roles, claims, handoff, dispatch, acceptance and merge.
- `docs/architecture/archimap.html` is the single architecture entry. It links each module to its archctx-projected capability doc in `docs/architecture/modules/`. Change boundaries only through `repo-harness-architecture`; do not hand-write generated architecture regions.
- The security bar is two invariants: I1, no user key, token or credential leaks; I2, no deletion or overwrite of a user file without authorization. The owner keeps (owner, 2026-11-09, #2008; list narrowed 2026-11-16): credentials, tokens and secrets, and each change that reads, moves or exposes them (I1); deletion that git cannot restore: unpushed commits, dirty worktrees, and owner files outside a repository without a backup (I2); and production: each npm release and each production deployment. A production deployment needs an explicit owner authorization for that deployment; no standing GO and no joint decision covers it. Use one GitHub Actions run per production deployment, with one target and a fixed artifact; the deploy job declares `environment: production` and waits for the owner's GitHub Mobile approval (no seat or cloud session approves, rejects or changes environment rules). Product code fails closed only on I1/I2 paths.
- Main publication is allowed only when `publication.acceptance_merge` is `on` in the policy on the PR base, and the current task explicitly authorizes main publication, or batch/rolling-projection rules apply. Push needs task authorization; a verified local stop/no-merge instruction always wins. Review depth, rounds, carry and the P0–P3 finding bar live in [acceptor.md §1](assets/skills/repo-harness-issue-flow/references/acceptor.md#1-who-accepts), [§2.2](assets/skills/repo-harness-issue-flow/references/acceptor.md#22-rounds) and [§3](assets/skills/repo-harness-issue-flow/references/acceptor.md#3-findings). Auto-pilot merge bar and parking rules live in [orchestrator.md §9.4](assets/skills/repo-harness-issue-flow/references/orchestrator.md#94-auto-pilot-mode).
- The diff's [Review by risk](docs/reference-configs/agentic-development-flow.md#review-by-risk) tier selects independent review. Changing implementation and test assertions together does not raise the tier.

## Code Optimization Principles
- Keep one source of truth per rule; fail closed on invalid input without steady-state compatibility shims, dual authorities, aliases or shadow parsers.
- Keep `src/core/` pure (no filesystem, child-process, worker, OS or CLI/effects imports; enforced by `bun scripts/check-state-boundaries.ts`).

## Testing
- Verify with `bun run check:type`, `bun scripts/check-state-boundaries.ts`, `bun scripts/check-cli-manifest.ts`, and `bun run test:files <affected tests> --timeout 60000 --max-concurrency 1`.
- Extend existing owner test files rather than adding new test files for unit changes; never weaken assertions just to pass.

## Writing
- Write concise ASD-STE100 prose: active voice, one idea per sentence, evidence and mechanism first.

## UI
- Avoid unnecessary secondary labels and descriptions. Let the layout do the explaining.

## Codex
- User-level `~/.codex/hooks.json` hooks invoke `repo-harness-hook`; operator helpers run via `rh run <helper>`.
- Use `~/.codex/skills` as the runtime skill source; `~/.agents/skills` is staging/cache only.
