/**
 * A full Git object id: 40 hex characters in a SHA-1 repository, 64 in a SHA-256 one.
 * Callers accept both lengths and do not bind the length to the repository's object format.
 * No `g` or `y` flag: `.test` keeps no state.
 */
export const GIT_OID_SOURCE = '(?:[0-9a-f]{40}|[0-9a-f]{64})';
export const GIT_OID_PATTERN = new RegExp(`^${GIT_OID_SOURCE}$`, 'u');
/** An abbreviated or full object id, as `git rev-parse --short` and `<branch>@<sha>` baselines write it. */
export const GIT_OID_PREFIX_SOURCE = '[0-9a-f]{7,64}';

export function isGitOid(value: unknown): value is string {
  return typeof value === 'string' && GIT_OID_PATTERN.test(value);
}

/** A full object id that is not the all-zero id Git uses for "no object". */
export function isNonNullGitOid(value: unknown): value is string {
  return isGitOid(value) && !/^0+$/u.test(value);
}
