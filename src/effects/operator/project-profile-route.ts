import { confirmedProjectProfile, readProjectProfile, requireProjectUsers, type ProjectProfileState } from '../../core/workflow/project-profile';
import { decodeWorkflowPolicy } from '../../core/workflow/policy-schema';
import { readEditablePolicy, updatePolicy } from '../state/policy-update';
import { registeredRepositoryPath, withPolicyRefusals } from './repository-policy';
import type { OperatorWriteRoute } from './write-channel';

export const OPERATOR_PROJECT_PROFILE_ROUTE = /^\/api\/v1\/repositories\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/project-profile$/u;

export function readRepositoryProjectProfile(repositoryId: string, env?: NodeJS.ProcessEnv): ProjectProfileState {
  const repoPath = registeredRepositoryPath(repositoryId, env);
  return withPolicyRefusals(() => readProjectProfile(decodeWorkflowPolicy(readEditablePolicy(repoPath).raw), new Date()));
}

/** The same value again moves `confirmed_on` to today, as `rh project-profile set` does. */
export function projectProfileWriteRoute(env?: NodeJS.ProcessEnv): OperatorWriteRoute {
  return {
    id: 'repository_project_profile_write', path: OPERATOR_PROJECT_PROFILE_ROUTE,
    decode(fields, params) {
      if (Object.keys(fields).length !== 1 || !Object.hasOwn(fields, 'users')) throw new Error('Expected only users.');
      const users = requireProjectUsers(fields.users);
      const repositoryId = params[0]!;
      return {
        operation: 'repository_project_profile', target: `project_profile:${repositoryId}`, input: { users },
        execute: async () => {
          const profile = confirmedProjectProfile(users, new Date());
          const repoPath = registeredRepositoryPath(repositoryId, env);
          withPolicyRefusals(() => updatePolicy(repoPath, (policy) => ({ ...policy, project_profile: profile }), env));
          return { status: 200, body: { status: 'set', profile: { ...profile }, due: false } };
        },
      };
    },
  };
}
