/** Explicit owner-park boundary: strictly I1 credentials, I2 irreversible deletion, and production deployment. */
export const OWNER_PARK_PATHS = Object.freeze({
  high_security_uncertain: Object.freeze([
    'src/effects/evidence/secret-env.ts', 'src/effects/host-config/gate.ts', 'src/effects/host-config/gate/**',
    'src/cli/installer/uninstall.ts',
    'scripts/ship-worktrees.sh', 'src/effects/state/coordination-worktree-topology.ts',
  ]),
  deployment_request: Object.freeze(['scripts/release-owner-steps.sh', 'deploy/sql/**']),
} as const);

const matchesOwnerParkPath = (path: string, pattern: string): boolean => (pattern.endsWith('/**')
  ? path.startsWith(pattern.slice(0, -2)) && path.length > pattern.length - 2 : path === pattern);

/** Deduplicated paths matching any prefix/exact pattern in an owner-park boundary list. */
export function matchedOwnerParkPaths(paths: readonly string[], patterns: readonly string[]): string[] {
  return [...new Set(paths.filter(path => patterns.some(pattern => matchesOwnerParkPath(path, pattern))))];
}

export const OWNER_PARK_CATEGORIES = [
  'high_security_uncertain',
  'deployment_request',
  'owner_question',
] as const;

export type OwnerParkCategory = typeof OWNER_PARK_CATEGORIES[number];

export function isOwnerParkCategory(value: unknown): value is OwnerParkCategory {
  return typeof value === 'string' && (OWNER_PARK_CATEGORIES as readonly string[]).includes(value);
}
