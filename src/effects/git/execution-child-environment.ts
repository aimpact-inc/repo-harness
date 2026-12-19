import { withoutRepositorySelectingGitEnv } from './runner';

// Observation children are read-only. Git must not fetch promised objects,
// take optional locks or prompt. Apply these last so caller values cannot reopen them.
export const OPERATOR_READ_ONLY_GIT_ENVIRONMENT = { GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' } as const;

/** Each registered repository must resolve from its own path, whatever git variables the server has. */
export function executionChildEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return withoutRepositorySelectingGitEnv({ ...env, ...OPERATOR_READ_ONLY_GIT_ENVIRONMENT });
}
