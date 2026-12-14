import { isPolicyObject, policyValue, POLICY_ABSENT, type DecodedWorkflowPolicy } from './policy-schema';

/**
 * Who uses the product of this repository. Only the user knows the value, so
 * no reader infers it. It sets how a change treats existing users and data.
 */
export const PROJECT_USERS = ['none', 'seed', 'production'] as const;
export type ProjectUsers = typeof PROJECT_USERS[number];

export interface ProjectProfile {
  readonly users: ProjectUsers;
  /** The UTC day (`YYYY-MM-DD`) on which the user last gave the value. */
  readonly confirmed_on: string;
}

export type ProjectProfileState =
  | { readonly status: 'unset' }
  | { readonly status: 'invalid'; readonly reason: string }
  | { readonly status: 'set'; readonly profile: ProjectProfile; readonly due: boolean };

/** `none` and `seed` stop being true when the product grows; `production` is the strictest value and does not expire. */
export const PROJECT_PROFILE_CONFIRM_DAYS = 90;
const DAY_MS = 86_400_000;

export const PROJECT_PROFILE_SET_COMMAND = `rh project-profile set --users <${PROJECT_USERS.join('|')}>`;

const PROTECTED = 'Always protect credentials, data that cannot be recovered and the update path.';
const RULES: Readonly<Record<ProjectUsers, string>> = {
  none: 'Nobody uses this product yet. Replace old behavior directly. Add no compatibility or migration code. Discard only development and test data.',
  seed: 'A few early users accept breakage and can be contacted one by one. Replace old behavior directly. Add no compatibility or migration code. Give the manual recovery step in the PR.',
  production: 'Paying users, more users than the team can contact, or other systems depend on this product. Replace old behavior directly and keep no second path. Add a one-time migration for stored data. Name each breaking change in the release notes.',
};

export const projectUsersRule = (users: ProjectUsers): string => `${RULES[users]} ${PROTECTED}`;

export function requireProjectUsers(value: unknown): ProjectUsers {
  if (!(PROJECT_USERS as readonly unknown[]).includes(value)) throw new Error(`users must be one of: ${PROJECT_USERS.join(', ')}`);
  return value as ProjectUsers;
}

export const confirmedProjectProfile = (users: ProjectUsers, now: Date): ProjectProfile =>
  ({ users, confirmed_on: now.toISOString().slice(0, 10) });

/** The epoch of a real UTC calendar day, or null: `Date` moves `2026-02-30` to March. */
function calendarDay(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return null;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== value ? null : time;
}

export function readProjectProfile(policy: DecodedWorkflowPolicy, now: Date): ProjectProfileState {
  if (policy.present && !policy.rootIsObject) return { status: 'invalid', reason: 'the policy is not a JSON object' };
  const value = policyValue(policy, 'project_profile');
  if (value === POLICY_ABSENT) return { status: 'unset' };
  if (!isPolicyObject(value)) return { status: 'invalid', reason: 'project_profile must be an object' };
  let users: ProjectUsers;
  try { users = requireProjectUsers(value.users); }
  catch (error) { return { status: 'invalid', reason: (error as Error).message }; }
  const confirmed = calendarDay(value.confirmed_on);
  if (confirmed === null) return { status: 'invalid', reason: 'confirmed_on must be a calendar date (YYYY-MM-DD)' };
  return {
    status: 'set',
    profile: { users, confirmed_on: value.confirmed_on as string },
    due: users !== 'production' && now.getTime() - confirmed > PROJECT_PROFILE_CONFIRM_DAYS * DAY_MS,
  };
}

/** What `rh project-profile show` tells the agent when there is no answer, or an old one. */
export const PROJECT_PROFILE_QUESTION = `Only the user knows the answer, so do not infer it. Stop and ask the user: who uses this product? none = nobody yet; seed = a few early users you can contact one by one; production = paying users, more users than you can contact, or other systems depend on it. Do not make the edit before the answer. Then run: ${PROJECT_PROFILE_SET_COMMAND}. Commit the policy file with the change. If another agent gave you this task, send the question to that agent.`;
