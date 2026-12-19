import { join } from 'node:path';
import { repoHarnessHome } from '../repo-harness-home';

export interface MailboxServicePaths {
  readonly directory: string;
  readonly socketPath: string;
  readonly databasePath: string;
  readonly supervisorKeyPath: string;
}

/** One resolver shared by the Supervisor daemon and every mailbox client. */
export function mailboxServicePaths(env: NodeJS.ProcessEnv = process.env): MailboxServicePaths {
  const directory = join(repoHarnessHome(env), 'mailbox');
  return {
    directory,
    socketPath: join(directory, 'm.sock'),
    databasePath: join(directory, 'mailbox.sqlite'),
    supervisorKeyPath: join(directory, 'supervisor.key'),
  };
}
