import { Command } from 'commander';
import type { CommandOutcome } from '../../core/state/command-outcome';
import { confirmedProjectProfile, PROJECT_PROFILE_CONFIRM_DAYS, PROJECT_PROFILE_QUESTION, PROJECT_PROFILE_SET_COMMAND, PROJECT_USERS, projectUsersRule, readProjectProfile, requireProjectUsers } from '../../core/workflow/project-profile';
import { gitToplevel } from '../../effects/git/runner';
import { readWorkflowPolicyFile } from '../../effects/state/policy-file';
import { PolicyFileError, updatePolicy } from '../../effects/state/policy-update';
import { declareCommandEnvironment } from '../installer/command-environment';

const failure = (error: unknown): CommandOutcome => ({
  exitCode: 1, stdout: '',
  stderr: `[project-profile] ${(error as Error).message}${error instanceof PolicyFileError ? ` Next: ${error.nextAction}` : ''}\n`,
});

export function showProjectProfile(repoRoot: string, now: Date, json = false): CommandOutcome {
  try {
    const state = readProjectProfile(readWorkflowPolicyFile(repoRoot), now);
    if (json) return { exitCode: state.status === 'invalid' ? 1 : 0, stdout: `${JSON.stringify(state, null, 2)}\n`, stderr: '' };
    if (state.status === 'invalid') throw new Error(`${state.reason}. Next: ${PROJECT_PROFILE_SET_COMMAND}`);
    if (state.status === 'unset') return { exitCode: 0, stdout: `users: not set\n${PROJECT_PROFILE_QUESTION}\n`, stderr: '' };
    const { users, confirmed_on } = state.profile;
    const again = state.due ? `The user gave this value more than ${PROJECT_PROFILE_CONFIRM_DAYS} days ago. ${PROJECT_PROFILE_QUESTION}\n` : '';
    return { exitCode: 0, stdout: `users: ${users} (confirmed ${confirmed_on})\n${projectUsersRule(users)}\n${again}`, stderr: '' };
  } catch (error) { return failure(error); }
}

/** The same value again also moves `confirmed_on` to today: that is how the user confirms it. */
export function setProjectProfile(repoRoot: string, value: string, now: Date, env: NodeJS.ProcessEnv = process.env): CommandOutcome {
  try {
    const profile = confirmedProjectProfile(requireProjectUsers(value), now);
    updatePolicy(repoRoot, (policy) => ({ ...policy, project_profile: profile }), env);
    return { exitCode: 0, stdout: `users: ${profile.users} (confirmed ${profile.confirmed_on})\n${projectUsersRule(profile.users)}\n`, stderr: '' };
  } catch (error) { return failure(error); }
}

function run(command: (repoRoot: string) => CommandOutcome): void {
  const repoRoot = gitToplevel(process.cwd());
  const outcome = repoRoot === null ? failure(new Error('run this command in a Git repository')) : command(repoRoot);
  if (outcome.stdout) process.stdout.write(outcome.stdout);
  if (outcome.stderr) process.stderr.write(outcome.stderr);
  process.exitCode = outcome.exitCode;
}

export function buildProjectProfileCommand(): Command {
  const profile = declareCommandEnvironment(new Command('project-profile'), 'both')
    .description('Who uses the product of this repository, and how a change treats them');
  profile.command('show').description('The saved value and its rule')
    .option('--json', 'Output the state as JSON')
    .action((opts: { json?: boolean }) => run((root) => showProjectProfile(root, new Date(), opts.json)));
  profile.command('set').description("Save the user's answer, or confirm the same value again")
    .requiredOption('--users <value>', PROJECT_USERS.join(', '))
    .action((opts: { users: string }) => run((root) => setProjectProfile(root, opts.users, new Date())));
  return profile;
}
