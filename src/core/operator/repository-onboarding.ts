import { isRecord } from '../evidence/is-record';
import { containsSecret } from '../security/secret-patterns';

export const REPOSITORY_ONBOARDING_FACTS_ROUTE=/^\/api\/v1\/repositories\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/onboarding-facts$/u;
export const repositoryOnboardingFactsPath=(id:string)=>`/api/v1/repositories/${encodeURIComponent(id)}/onboarding-facts`;
export const REPOSITORY_ONBOARDING_TOOL_ACTIONS=['install_gh','login_gh','install_cf','login_cf'] as const;
export type RepositoryOnboardingToolAction=typeof REPOSITORY_ONBOARDING_TOOL_ACTIONS[number];
export const isRepositoryOnboardingToolAction=(v:unknown):v is RepositoryOnboardingToolAction=>REPOSITORY_ONBOARDING_TOOL_ACTIONS.some(action=>action===v);
type ToolStatus='present'|'missing'|'unknown';
type AuthStatus='authenticated'|'unauthenticated'|'unknown';
export interface RepositoryOnboardingFactsV1 {
  readonly protocol:1;
  readonly kind:'repository_onboarding_facts';
  readonly repository_id:string;
  readonly github:'configured'|'local_only'|'unknown';
  readonly tools:{readonly gh:ToolStatus;readonly cf:ToolStatus};
  readonly github_auth:AuthStatus;
  readonly cf_auth:AuthStatus;
  readonly actions:readonly RepositoryOnboardingToolAction[];
}
const tool=(v:unknown):v is ToolStatus=>v==='present'||v==='missing'||v==='unknown';
const auth=(v:unknown):v is AuthStatus=>v==='authenticated'||v==='unauthenticated'||v==='unknown';
export function decodeRepositoryOnboardingFacts(v:unknown):RepositoryOnboardingFactsV1 {
  if(!isRecord(v)||Object.keys(v).sort().join()!=='actions,cf_auth,github,github_auth,kind,protocol,repository_id,tools'
    ||v.protocol!==1||v.kind!=='repository_onboarding_facts'||typeof v.repository_id!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(v.repository_id)||containsSecret(v.repository_id)
    ||(v.github!=='configured'&&v.github!=='local_only'&&v.github!=='unknown')
    ||!isRecord(v.tools)||Object.keys(v.tools).sort().join()!=='cf,gh'||!tool(v.tools.gh)||!tool(v.tools.cf)||!auth(v.github_auth)||!auth(v.cf_auth)
    ||!Array.isArray(v.actions)||v.actions.length>4||!v.actions.every(isRepositoryOnboardingToolAction)||new Set(v.actions).size!==v.actions.length)throw new Error('repository_onboarding_facts_invalid');
  return {protocol:1,kind:'repository_onboarding_facts',repository_id:v.repository_id,github:v.github,tools:{gh:v.tools.gh,cf:v.tools.cf},github_auth:v.github_auth,cf_auth:v.cf_auth,actions:v.actions};
}
