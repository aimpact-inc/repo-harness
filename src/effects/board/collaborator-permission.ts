import { GITHUB_OWNER_PATTERN, GITHUB_REPOSITORY } from '../../core/board/github-repository';
import { BoardSourceError } from '../../core/board/protocol-comments';
import { isRecord } from '../../core/evidence/is-record';
import { readGhJson, type GhInput } from './collect-gh';

const GITHUB_LOGIN = new RegExp(`^${GITHUB_OWNER_PATTERN}(?:\\[bot\\])?$`, 'u');

/** Read effective write access from GitHub. An unavailable or invalid answer leaves access unknown. */
export function readCollaboratorWritePermission(input: GhInput, repository: string, login: string): boolean {
  if (!GITHUB_REPOSITORY.test(repository) || !GITHUB_LOGIN.test(login)) {
    throw new BoardSourceError('invalid repository or login for collaborator permission');
  }
  const endpoint = `repos/${repository}/collaborators/${encodeURIComponent(login)}/permission`;
  const response = readGhJson(input, ['api', '--hostname', 'github.com', endpoint]);
  if (isRecord(response)) {
    if (response.permission === 'read' || response.permission === 'none') return false;
    if ((response.permission === 'write' || response.permission === 'admin') && isRecord(response.user)
      && typeof response.user.login === 'string' && response.user.login.toLowerCase() === login.toLowerCase()) return true;
  }
  throw new BoardSourceError(`${endpoint} returned invalid collaborator permission`);
}
