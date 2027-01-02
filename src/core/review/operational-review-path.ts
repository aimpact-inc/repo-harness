export function isOperationalReviewPath(path: string): boolean {
  return (
    /^tasks\/(?:contracts|reviews|notes|archive)\//.test(path) ||
    path === '.ai/harness/active-worktree' ||
    path === '.ai/harness/events.jsonl' ||
    path.startsWith('.ai/harness/capability-context/') ||
    path.startsWith('.ai/harness/architecture-projection/') ||
    path.startsWith('.ai/harness/checks/') ||
    path.startsWith('.ai/harness/evidence/') ||
    path.startsWith('.ai/harness/failures/') ||
    path.startsWith('.ai/harness/planning/') ||
    path.startsWith('.ai/harness/runs/') ||
    path.startsWith('.ai/harness/state/') ||
    path === '.claude/.active-plan'
  );
}
