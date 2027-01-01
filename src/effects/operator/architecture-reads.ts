import type { ArchitectureMapRepositoryCache } from './architecture-map-collector';
import { decodeArchitectureMap, OPERATOR_ARCHITECTURE_MAP_ROUTE, type ArchitectureMapRefusalV1 } from '../../core/operator/architecture-map';
import { ARCHITECTURE_FAILURES, type ArchitectureRequest, parseArchitectureRequest, decodeArchitectureModuleIndex, decodeArchitectureModuleDetail, decodeArchitectureRefactorDecisions } from '../../core/operator/architecture';
import type { ArchitectureStewardHost } from './architecture-steward-host';
import { ARCHITECTURE_STEWARD_REFUSALS, OPERATOR_ARCHITECTURE_DRIFT_ROUTE, OPERATOR_ARCHITECTURE_REPAIR_VIEW_ROUTE } from './architecture-steward-route';
import type { ArchitectureDocsHost, ArchitectureDocsHostOptions } from './architecture-docs-host';
import type { ArchitectureDocsStatusV1 } from '../../core/operator/architecture-docs-action';
import { ARCHITECTURE_DOCS_REFUSALS, OPERATOR_ARCHITECTURE_DOCS_RUN_VIEW_ROUTE, OPERATOR_ARCHITECTURE_DOCS_STATUS_ROUTE } from './architecture-docs-route';
import type { createBoundedTaskReadHandler } from './supervised-read-process';
import { type OperatorRead, rejectQuery, architectureStatus, errorBody, sendJson, sendRefusal } from './http-helpers';
import { ARCHITECTURE_MAP_UNAVAILABLE } from './unavailable-responses';
import type { OperatorServerOptions } from './server';

export function handleArchitectureRead(read: OperatorRead, sources: {
  readonly handleBoundedTaskRead: ReturnType<typeof createBoundedTaskReadHandler>;
  readonly activeTaskReadCancellers: Set<() => void>;
  readonly activeTaskReadCompletions: Set<Promise<void>>;
  readonly injectedDriftRead?: NonNullable<OperatorServerOptions['architecture_steward']>['read_drift'];
  readonly resolveRegisteredRepoPath: (repositoryId: string) => string | null;
  readonly architectureStewardHost: () => ArchitectureStewardHost;
  readonly architectureDocsHost: () => ArchitectureDocsHost;
  readonly docsEnv?: NodeJS.ProcessEnv;
  readonly readDocsStatus?: ArchitectureDocsHostOptions['read_status'];
  readonly runDocsCli?: ArchitectureDocsHostOptions['run_cli'];
  readonly isClosed: () => boolean;
  readonly readMap: (repositoryId: string) => ArchitectureMapRepositoryCache;
}): boolean {
  const { request, response, headOnly, url } = read;
  const { pathname } = url;
  const { handleBoundedTaskRead, injectedDriftRead, resolveRegisteredRepoPath, architectureStewardHost } = sources;
  let input;
  try { input = parseArchitectureRequest(url); }
  catch { sendJson(response, 400, { code: 'invalid_request' }, headOnly); return true; }
  if (input) {
    const timeout = input.kind === 'architecture_history'
      ? (require('../architecture/architecture-read') as typeof import('../architecture/architecture-read')).ARCHITECTURE_HISTORY_TIMEOUT_MS
      : undefined;
    handleBoundedTaskRead(response, headOnly, input, (value, req) => {
      if (req.kind === 'architecture_refactor') return decodeArchitectureRefactorDecisions(value);
      if (req.kind === 'architecture_history') {
        const { decodeArchitectureHistoryPage } = require('../architecture/architecture-read') as typeof import('../architecture/architecture-read');
        return decodeArchitectureHistoryPage(value, req);
      }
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
    const { ARCHITECTURE_VIEW_TIMEOUT_MS } = require('../architecture/architecture-read') as typeof import('../architecture/architecture-read');
    const { decodeContractDriftPacket } = require('archctx-contracts') as typeof import('archctx-contracts');
    const { projectPublicContractDrift } = require('../../core/operator/architecture-steward') as typeof import('../../core/operator/architecture-steward');
    const input: Extract<ArchitectureRequest, { kind: 'architecture_drift' }> = { kind: 'architecture_drift', repository_id: architectureDriftMatch[1]!, verify_green: false, expected_snapshot: null };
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

  const architectureDocsStatusMatch = OPERATOR_ARCHITECTURE_DOCS_STATUS_ROUTE.exec(pathname);
  if (architectureDocsStatusMatch !== null) {
    if (rejectQuery(read, 'Architecture docs status accepts no query selectors.', 'Remove query parameters.')) return true;
    if (sources.isClosed()) {
      const refusal = ARCHITECTURE_DOCS_REFUSALS.runtime_unavailable;
      sendRefusal(request, response, refusal.status, errorBody('runtime_unavailable', refusal.message, refusal.next_action), headOnly);
      return true;
    }
    const repositoryId = architectureDocsStatusMatch[1]!;
    let repoPath: string | null;
    try { repoPath = resolveRegisteredRepoPath(repositoryId); }
    catch {
      const refusal = ARCHITECTURE_DOCS_REFUSALS.registry_unavailable;
      sendRefusal(request, response, refusal.status, errorBody('registry_unavailable', refusal.message, refusal.next_action), headOnly);
      return true;
    }
    if (repoPath === null) {
      const refusal = ARCHITECTURE_DOCS_REFUSALS.repository_not_found;
      sendRefusal(request, response, refusal.status, errorBody('repository_not_found', refusal.message, refusal.next_action), headOnly);
      return true;
    }
    const activeRunId = sources.architectureDocsHost().activeRunId(repositoryId);
    const controller = new AbortController();
    let settled = false;
    const finishOk = (status: ArchitectureDocsStatusV1) => {
      if (settled) return;
      settled = true;
      response.removeListener('close', onResponseClose);
      if (response.writableEnded || response.destroyed) return;
      sendJson(response, 200, status, headOnly);
    };
    const finishRefusal = (code: 'runtime_unavailable' | 'status_unavailable') => {
      if (settled) return;
      settled = true;
      controller.abort();
      response.removeListener('close', onResponseClose);
      if (response.writableEnded || response.destroyed) return;
      const refusal = ARCHITECTURE_DOCS_REFUSALS[code];
      sendRefusal(request, response, refusal.status, errorBody(code, refusal.message, refusal.next_action), headOnly);
    };
    const cancel = () => finishRefusal('runtime_unavailable');
    const onResponseClose = () => {
      settled = true;
      controller.abort();
    };
    sources.activeTaskReadCancellers.add(cancel);
    response.once('close', onResponseClose);
    const completion = Promise.resolve()
      .then(() => {
        if (sources.readDocsStatus) return sources.readDocsStatus({ repository_id: repositoryId, repository_path: repoPath });
        const { readArchitectureDocsStatus } = require('./architecture-docs-host') as typeof import('./architecture-docs-host');
        return readArchitectureDocsStatus(
          { repository_id: repositoryId, repository_path: repoPath },
          { env: sources.docsEnv, activeRunId, run_cli: sources.runDocsCli, signal: controller.signal },
        );
      })
      .then(
        status => {
          if (sources.isClosed() || controller.signal.aborted) {
            finishRefusal('runtime_unavailable');
            return;
          }
          finishOk(status.active_run_id === activeRunId ? status : { ...status, active_run_id: activeRunId });
        },
        () => finishRefusal(sources.isClosed() ? 'runtime_unavailable' : 'status_unavailable'),
      )
      .finally(() => {
        sources.activeTaskReadCancellers.delete(cancel);
        sources.activeTaskReadCompletions.delete(completion);
      });
    sources.activeTaskReadCompletions.add(completion);
    return true;
  }

  const architectureDocsRunMatch = OPERATOR_ARCHITECTURE_DOCS_RUN_VIEW_ROUTE.exec(pathname);
  if (architectureDocsRunMatch !== null) {
    if (rejectQuery(read, 'Architecture docs run view accepts no query selectors.', 'Remove query parameters.')) return true;
    if (sources.isClosed()) {
      const refusal = ARCHITECTURE_DOCS_REFUSALS.runtime_unavailable;
      sendRefusal(request, response, refusal.status, errorBody('runtime_unavailable', refusal.message, refusal.next_action), headOnly);
      return true;
    }
    const view = sources.architectureDocsHost().view(architectureDocsRunMatch[1]!);
    if (view === null) {
      const refusal = ARCHITECTURE_DOCS_REFUSALS.run_not_found;
      sendRefusal(request, response, refusal.status, errorBody('run_not_found', refusal.message, refusal.next_action), headOnly);
      return true;
    }
    sendJson(response, 200, view, headOnly);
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
