import { decodeDirectionSnapshot, OPERATOR_DIRECTION_ROUTE } from '../../core/operator/direction';
import { decodeFeatureTree, OPERATOR_FEATURE_TREE_ROUTE } from '../../core/operator/feature-tree-view';
import type { DirectionRepositoryCache, RepositoryCache } from './direction-collector';
import type { FeatureTreeCache } from './feature-tree-collector';
import { errorBody, rejectQuery, sendJson, sendRefusal, type OperatorRead } from './http-helpers';
import { DIRECTION_UNAVAILABLE, FEATURE_TREE_UNAVAILABLE, type Unavailable } from './unavailable-responses';

/** Serves the cache of one collector. An answer that its own decoder refuses becomes `invalid`. */
function createRead<S, R extends string>(own: {
  readonly route: RegExp;
  readonly name: string;
  readonly read: (repositoryId: string) => RepositoryCache<S, R>;
  readonly decode: (value: unknown) => S;
  readonly invalid: R;
  readonly refusals: Readonly<Record<R, Unavailable>>;
}) {
  return (read: OperatorRead): boolean => {
    const { request, response, headOnly, url } = read;
    const route = own.route.exec(url.pathname);
    if (route === null) return false;
    if (rejectQuery(read, `${own.name} accepts no query parameters.`, 'Remove query parameters.')) return true;
    let cache = own.read(route[1]!);
    if (cache.state === 'ready') {
      try {
        sendJson(response, 200, own.decode(cache.snapshot), headOnly);
        return true;
      } catch {
        cache = { state: 'unavailable', reason: own.invalid };
      }
    }
    const refusal = own.refusals[cache.reason];
    sendRefusal(request, response, refusal.status, errorBody(cache.reason, refusal.message, refusal.next_action), headOnly);
    return true;
  };
}

export const createDirectionRead = (read: (repositoryId: string) => DirectionRepositoryCache) => createRead({
  route: OPERATOR_DIRECTION_ROUTE, name: 'The direction board', read, decode: decodeDirectionSnapshot, invalid: 'direction_invalid', refusals: DIRECTION_UNAVAILABLE,
});

export const createFeatureTreeRead = (read: (repositoryId: string) => FeatureTreeCache) => createRead({
  route: OPERATOR_FEATURE_TREE_ROUTE, name: 'The feature tree', read, decode: decodeFeatureTree, invalid: 'tree_invalid', refusals: FEATURE_TREE_UNAVAILABLE,
});
