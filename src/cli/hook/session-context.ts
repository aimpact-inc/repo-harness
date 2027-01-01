import type { SessionContextSection } from './session-context-budget';

export const WORKTREE_SECTION: SessionContextSection = Object.freeze({
  id: 'worktree',
  priority: 1,
  content: '[RepoHarness] Create task worktrees at `/tmp/<repo>-wt-<slug>` (Windows: use the temp directory). The host runtime handles file edits and shell commands.',
  mandatory: true,
  source: 'docs/reference-configs/hook-operations.md',
});
