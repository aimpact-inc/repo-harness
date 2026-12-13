import type { TestsRepositoryCache } from './tests-collector';
import type { ArchitectureMapRepositoryCache } from './architecture-map-collector';
import { decodeArchitectureMap, OPERATOR_ARCHITECTURE_MAP_ROUTE, type ArchitectureMapRefusalV1 } from '../../core/operator/architecture-map';
import { decodeTestsSnapshot } from '../../core/operator/tests';
import { ARCHITECTURE_FAILURES, type ArchitectureRequest, parseArchitectureRequest, decodeArchitectureModuleIndex, decodeArchitectureModuleDetail, decodeArchitectureRefactorDecisions } from '../../core/operator/architecture';
import { ARCHITECTURE_HISTORY_TIMEOUT_MS, ARCHITECTURE_VIEW_TIMEOUT_MS, decodeArchitectureHistoryPage } from '../architecture/architecture-read';
import { decodeContractDriftPacket } from 'archctx-contracts';
import { projectPublicContractDrift } from '../../core/operator/architecture-steward';
import type { ArchitectureStewardHost } from './architecture-steward-host';
import { ARCHITECTURE_STEWARD_REFUSALS, OPERATOR_ARCHITECTURE_DRIFT_ROUTE, OPERATOR_ARCHITECTURE_REPAIR_VIEW_ROUTE } from './architecture-steward-route';
import type { createBoundedTaskReadHandler } from './supervised-read-process';
import { type OperatorRead, rejectQuery, architectureStatus, errorBody, sendJson, sendRefusal } from './http-helpers';
import { ARCHITECTURE_MAP_UNAVAILABLE, TESTS_UNAVAILABLE } from './unavailable-responses';
import type { OperatorServerOptions } from './server';

/**
 * The repository id is matched loosely and resolved strictly: the registry is
 * the authority on which ids exist, and duplicating its shape here would be a
 * second opinion about it.
 */
export const OPERATOR_TESTS_ROUTE = /^\/api\/v1\/repositories\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/tests$/u;

export function handleArchitectureRead(read: OperatorRead, sources: {
  readonly handleBoundedTaskRead: ReturnType<typeof createBoundedTaskReadHandler>;
  readonly injectedDriftRead?: NonNullable<OperatorServerOptions['architecture_steward']>['read_drift'];
  readonly resolveRegisteredRepoPath: (repositoryId: string) => string | null;
  readonly architectureStewardHost: () => ArchitectureStewardHost;
  readonly isClosed: () => boolean;
  readonly readTests: (repositoryId: string) => TestsRepositoryCache;
  readonly readMap: (repositoryId: string) => ArchitectureMapRepositoryCache;
}): boolean {
  const { request, response, headOnly, url } = read;
  const { pathname } = url;
  const { handleBoundedTaskRead, injectedDriftRead, resolveRegisteredRepoPath, architectureStewardHost } = sources;
  let input;
  try { input = parseArchitectureRequest(url); }
  catch { sendJson(response, 400, { code: 'invalid_request' }, headOnly); return true; }
  if (input) {
    const timeout = input.kind === 'architecture_history' ? ARCHITECTURE_HISTORY_TIMEOUT_MS : undefined;
    handleBoundedTaskRead(response, headOnly, input, (value, req) => {
      if (req.kind === 'architecture_refactor') return decodeArchitectureRefactorDecisions(value);
      if (req.kind === 'architecture_history') return decodeArchitectureHistoryPage(value, req);
      if (req.kind === 'architecture_modules') return decodeArchitectureModuleIndex(value);
      if (req.kind !== 'architecture_module') throw new Error('identity');
      const result = decodeArchitectureModuleDetail(value);
      if (result.module.id !== req.capability_id) throw new Error('identity');
      return result;
    }, ARCHITECTURE_FAILURES, 'architecture', undefined, architectureStatus, request, timeout);
    return true;
  }

  const architectureDriftMatch = OPERATOR_ARCHITECTURE_DRIFT_ROUTE.exec(pathname);
  if (architectureDriftMatch !== null) {
    if (rejectQuery(read, 'Architecture drift accepts no query selectors.', 'Remove query parameters.')) return true;
    const input: Extract<ArchitectureRequest, { kind: 'architecture_drift' }> = { kind: 'architecture_drift', repository_id: architectureDriftMatch[1]!, verify_green: false };
    handleBoundedTaskRead(response, headOnly, input,
      (value, read) => projectPublicContractDrift(read.repository_id, decodeContractDriftPacket(value)),
      ARCHITECTURE_FAILURES, 'architecture',
      injectedDriftRead === undefined ? undefined : async read => {
        const repoPath = resolveRegisteredRepoPath(read.repository_id);
        if (repoPath === null) throw new Error('repository_not_found');
        return injectedDriftRead(repoPath, read.verify_green);
      },
      architectureStatus, request, ARCHITECTURE_VIEW_TIMEOUT_MS);
    return true;
  }

  const architectureRepairMatch = OPERATOR_ARCHITECTURE_REPAIR_VIEW_ROUTE.exec(pathname);
  if (architectureRepairMatch !== null) {
    if (rejectQuery(read, 'Architecture repair view accepts no query selectors.', 'Remove query parameters.')) return true;
    if (sources.isClosed()) {
      const refusal = ARCHITECTURE_STEWARD_REFUSALS.runtime_unavailable;
      sendRefusal(request, response, refusal.status, errorBody('runtime_unavailable', refusal.message, refusal.next_action), headOnly);
      return true;
    }
    const view = architectureStewardHost().view(architectureRepairMatch[1]!);
    if (view === null) {
      const refusal = ARCHITECTURE_STEWARD_REFUSALS.repair_not_found;
      sendRefusal(request, response, refusal.status, errorBody('repair_not_found', refusal.message, refusal.next_action), headOnly);
      return true;
    }
    sendJson(response, 200, view, headOnly);
    return true;
  }

  const testsRoute = OPERATOR_TESTS_ROUTE.exec(pathname);
  if (testsRoute !== null) {
    if (rejectQuery(read, 'Tests accept no query parameters.')) return true;
    const cache = sources.readTests(testsRoute[1]!);
    if (cache.state !== 'ready') {
      const refusal = TESTS_UNAVAILABLE[cache.reason];
      sendRefusal(request, response, refusal.status, errorBody(cache.reason, refusal.message, refusal.next_action), headOnly);
      return true;
    }
    let snapshot;
    try { snapshot = decodeTestsSnapshot(cache.snapshot); }
    catch {
      sendRefusal(request, response, 503, errorBody('tests_invalid', 'The test results failed validation.'), headOnly);
      return true;
    }
    sendJson(response, 200, snapshot, headOnly);
    return true;
  }

  const architectureMapRoute = OPERATOR_ARCHITECTURE_MAP_ROUTE.exec(pathname);
  if (architectureMapRoute !== null) {
    if (rejectQuery(read, 'The architecture map accepts no query parameters.')) return true;
    const cache = sources.readMap(architectureMapRoute[1]!);
    if (cache.state !== 'ready') {
      const refusal = ARCHITECTURE_MAP_UNAVAILABLE[cache.reason];
      const body: ArchitectureMapRefusalV1 = cache.reason === 'archctx_error'
        ? { ...errorBody(cache.reason, refusal.message, refusal.next_action), archctx: { code: cache.code, reason_code: cache.reason_code } }
        : errorBody(cache.reason, refusal.message, refusal.next_action);
      sendRefusal(request, response, refusal.status, body, headOnly);
      return true;
    }
    let map;
    try { map = decodeArchitectureMap(cache.map); }
    catch {
      sendRefusal(request, response, 503, errorBody('architecture_map_invalid', ARCHITECTURE_MAP_UNAVAILABLE.architecture_map_invalid.message), headOnly);
      return true;
    }
    sendJson(response, 200, map, headOnly);
    return true;
  }
  return false;
}
