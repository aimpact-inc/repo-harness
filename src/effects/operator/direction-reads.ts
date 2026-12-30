import { decodeDirectionSnapshot, OPERATOR_DIRECTION_ROUTE } from '../../core/operator/direction';
import type { DirectionRepositoryCache } from './direction-collector';
import { errorBody, rejectQuery, sendJson, sendRefusal, type OperatorRead } from './http-helpers';
import { DIRECTION_UNAVAILABLE } from './unavailable-responses';

export function createDirectionRead(readDirection: (repositoryId: string) => DirectionRepositoryCache) {
  return (read: OperatorRead): boolean => {
    const { request, response, headOnly, url } = read;
    const route = OPERATOR_DIRECTION_ROUTE.exec(url.pathname);
    if (route === null) return false;
    if (rejectQuery(read, 'The direction board accepts no query parameters.', 'Remove query parameters.')) return true;
    let cache = readDirection(route[1]!);
    if (cache.state === 'ready') {
      try {
        sendJson(response, 200, decodeDirectionSnapshot(cache.snapshot), headOnly);
        return true;
      } catch {
        cache = { state: 'unavailable', reason: 'direction_invalid' };
      }
    }
    const refusal = DIRECTION_UNAVAILABLE[cache.reason];
    sendRefusal(request, response, refusal.status, errorBody(cache.reason, refusal.message, refusal.next_action), headOnly);
    return true;
  };
}
