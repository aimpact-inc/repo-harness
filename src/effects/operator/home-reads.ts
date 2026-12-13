import { decodeDevActivitySnapshot, unavailableDevActivitySnapshot } from '../../core/dev-activity/decode';
import type { DevActivitySnapshotV2 } from '../../core/dev-activity/types';
import { decodeRuntimeOverlay, unavailableRuntimeOverlay, type RuntimeOverlay } from '../../core/operator/runtime-status';
import { readOperatorRepositories } from './repositories';
import type { OperatorRepositoriesV1 } from '../../core/operator/repositories';
import { type OperatorRead, rejectQuery, errorBody, sendJson, sendRefusal } from './http-helpers';
import { OPERATOR_REGISTRY_ACTION } from './unavailable-responses';

export const OPERATOR_RUNTIME_STATUS_PATH = '/api/v1/runtime/status' as const;
export const OPERATOR_DEV_ACTIVITY_PATH = '/api/v1/dev-activity' as const;
/** The registered repositories: the one repository list of the console. */
export const OPERATOR_REPOSITORIES_PATH = '/api/v1/repositories' as const;

export function handleHomeRead(read: OperatorRead, sources: {
  readonly runtime: () => RuntimeOverlay;
  readonly activity: () => DevActivitySnapshotV2;
  readonly env?: NodeJS.ProcessEnv;
}): boolean {
  const { request, response, headOnly, url } = read;
  const { pathname } = url;
  if (pathname === OPERATOR_RUNTIME_STATUS_PATH) {
    if (rejectQuery(read, 'Runtime status takes no query parameters.', 'Remove query parameters.')) return true;
    try {
      sendJson(response, 200, decodeRuntimeOverlay(sources.runtime()), headOnly);
    } catch {
      sendJson(response, 200, unavailableRuntimeOverlay(), headOnly);
    }
    return true;
  }

  if (pathname === OPERATOR_DEV_ACTIVITY_PATH) {
    if (rejectQuery(read, 'Dev activity accepts no query selectors.')) return true;
    let snapshot: DevActivitySnapshotV2;
    try {
      snapshot = decodeDevActivitySnapshot(sources.activity());
    } catch {
      snapshot = unavailableDevActivitySnapshot();
    }
    sendJson(response, 200, snapshot, headOnly);
    return true;
  }

  if (pathname === OPERATOR_REPOSITORIES_PATH) {
    if (rejectQuery(read, 'The repository list accepts no query selectors.')) return true;
    let repositories: OperatorRepositoriesV1;
    try { repositories = readOperatorRepositories(sources.env ?? process.env); }
    catch {
      sendRefusal(request, response, 503, errorBody('registry_unavailable', 'The repository registry is unreadable.',
        OPERATOR_REGISTRY_ACTION), headOnly);
      return true;
    }
    sendJson(response, 200, repositories, headOnly);
    return true;
  }

  return false;
}
