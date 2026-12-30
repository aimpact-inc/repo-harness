/**
 * SessionStart context. Owns the edit guard scope and the orchestrator card
 * section. It names no local handoff or resume file.
 */

import type { SessionContextSection } from './session-context-budget';
import { ORCHESTRATOR_CARD } from '../../core/board/orchestrator-card';
import type { RouteHost } from './route-registry';

/**
 * The safety hook runs on PreToolUse.edit (Edit|Write and Codex apply_patch)
 * and on the Claude and Pi Bash route; Codex has no Bash route. Every host
 * gets this line because the limit is static.
 */
export const EDIT_GUARD_SCOPE_SECTION: SessionContextSection = Object.freeze({
  id: 'edit-guard-scope',
  priority: 1,
  content: '[EditGuardScope] The safety hook checks Edit, Write and apply_patch, and Claude and Pi Bash commands. It refuses a credential read and a removal or overwrite of an existing file outside the worktree, the temp directories and the agent\'s own memory and plans. Create task worktrees at `/tmp/<repo>-wt-<slug>` (Windows: the temp directory), so that their files stay editable. Codex Bash and files written by scripts skip it. Use the edit tools to change repository files. Use Bash to run commands.',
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
