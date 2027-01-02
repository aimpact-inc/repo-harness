// The last answer of GitHub for each repository, kept on this machine, so that a start and a lost network show it in place of
// an empty page. It is a copy and no authority: a file that cannot be read or written is the same as none.

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { publishFileByRename } from '../atomic-append';
import { operatorStateDir } from './write-audit';

export interface SavedSnapshots<S> {
  readonly read: (github: string) => S | null;
  readonly write: (github: string, snapshot: S) => void;
}

export function createSavedSnapshots<S>(env: NodeJS.ProcessEnv, name: string, decode: (value: unknown) => S): SavedSnapshots<S> {
  const directory = join(operatorStateDir(env), 'saved', name);
  const pathOf = (github: string) => join(directory, `${github.toLowerCase().replace('/', '__')}.json`);
  return Object.freeze({
    read: (github: string) => {
      try { return decode(JSON.parse(readFileSync(pathOf(github), 'utf8'))); } catch { return null; }
    },
    write: (github: string, snapshot: S) => {
      try {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        publishFileByRename(pathOf(github), Buffer.from(JSON.stringify(snapshot)), `${pathOf(github)}.${process.pid}.${randomUUID()}.tmp`);
      } catch { /* the next answer tries again */ }
    },
  });
}
