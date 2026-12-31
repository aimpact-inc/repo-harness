import type { SessionContextSection } from './session-context-budget';
import { ORCHESTRATOR_CARD } from '../../core/board/orchestrator-card';
import type { RouteHost } from './route-registry';

export const WORKTREE_SECTION: SessionContextSection = Object.freeze({
  id: 'worktree',
  priority: 1,
  content: '[RepoHarness] Create task worktrees at `/tmp/<repo>-wt-<slug>` (Windows: use the temp directory). The host runtime handles file edits and shell commands.',
  mandatory: true,
  source: 'docs/reference-configs/hook-operations.md',
});

/**
 * The launch argv of the other hosts holds the full seat brief, so an oversized payload can reduce the card to
 * its pointer. Antigravity has no brief in its argv, and its SessionStart brief omits what the card states.
 */
export function orchestratorCardSection(host: RouteHost): SessionContextSection {
  return {
    id: 'orchestrator-card',
    priority: 1,
    content: ORCHESTRATOR_CARD,
    mandatory: host === 'antigravity',
    source: 'repo-harness-issue-flow references/orchestrator.md',
  };
}
