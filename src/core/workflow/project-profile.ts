import { isPolicyObject, policyValue, POLICY_ABSENT, type DecodedWorkflowPolicy } from './policy-schema';

/**
 * Who uses the product of this repository. Only the user knows the value, so
 * no reader infers it. It describes potentially affected consumers; it does not authorize or mandate a compatibility path.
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

/** `none` and `seed` stop being true when the product grows; `production` is a recorded consumer population and does not expire. */
export const PROJECT_PROFILE_CONFIRM_DAYS = 90;
const DAY_MS = 86_400_000;

export const PROJECT_PROFILE_SET_COMMAND = `rh project-profile set --users <${PROJECT_USERS.join('|')}>`;

const PROTECTED = 'Use the current Work Intent and owner decision for active contracts and supported update, reset or migration paths. Protect credentials and data that cannot be recovered.';
const RULES: Readonly<Record<ProjectUsers, string>> = {
  none: 'Nobody uses this product yet. No existing external consumer contract is implied.',
  seed: 'A few early users accept breakage and can be contacted one by one. Consider how an authorized change affects them.',
  production: 'Paying users, more users than the team can contact, or other systems depend on this product. Identify actual affected consumer contracts and document authorized breaking changes.',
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
export const PROJECT_PROFILE_QUESTION = `Only the user knows the answer; do not infer it. If consumer impact is relevant and unknown, ask the user who uses this product. none = nobody yet; seed = a few early users you can contact one by one; production = paying users, more users than you can contact, or other systems depend on it. Continue independent work. When the user gives or confirms the answer, run: ${PROJECT_PROFILE_SET_COMMAND}. Commit the policy file with the confirmed answer. The profile is a consumer fact, not a work authorization.`;
