/** Local-only project creation; no remote or scaffold operation is implied. */
export const OPERATOR_PROJECT_CREATE_PATH = '/api/v1/repositories/create';

/** A portable, single path component. Windows device names are reserved even with extensions. */
export function validLocalProjectName(name: string): boolean {
  return /^[a-z0-9][a-z0-9._-]{0,79}$/u.test(name) && !name.endsWith('.')
    && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/u.test(name);
}

export interface LocalProjectCreated {
  readonly repository_id: string;
  readonly path: string;
}
