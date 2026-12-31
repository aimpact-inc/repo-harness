import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  OPERATOR_PAGES_KIND,
  OPERATOR_PAGES_PROTOCOL,
  OPERATOR_PAGE_VERSION_KIND,
  decodeOperatorPageVersion,
  decodeOperatorPages,
} from '../../core/operator/pages-read';
import { PageError, artifactCardForPage } from '../../core/operator/pages';
import { errorBody, rejectQuery, sendJson, sendRefusal, type OperatorRead } from './http-helpers';
import { listPages, openPageStoreAsync, readPageVersion } from './pages';

export const OPERATOR_PAGES_ROUTE = /^\/api\/v1\/repositories\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/pages$/u;
export const OPERATOR_PAGE_VERSION_ROUTE = /^\/api\/v1\/repositories\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/pages\/([a-z0-9][a-z0-9._-]{0,63})\/versions\/([1-9][0-9]?)$/u;

function pageRefusal(error: unknown): { readonly status: number; readonly code: string; readonly message: string } {
  if (error instanceof PageError) {
    if (error.code === 'page_not_found') return { status: 404, code: error.code, message: error.message };
    if (error.code === 'page_name_invalid' || error.code === 'page_version_invalid') return { status: 400, code: error.code, message: error.message };
    return { status: 503, code: error.code, message: error.message };
  }
  return { status: 503, code: 'page_store_unavailable', message: 'The page store could not be read.' };
}

export function createPageRead(env: NodeJS.ProcessEnv, resolveRepositoryPath: (repositoryId: string) => string | null) {
  const refuse = (request: IncomingMessage, response: ServerResponse, headOnly: boolean, status: number, code: string, message: string): void => {
    sendRefusal(request, response, status, errorBody(code, message, 'Retry the read.'), headOnly);
  };
  return async (read: OperatorRead): Promise<boolean> => {
    const { request, response, headOnly, url } = read;
    const { pathname } = url;
    const listRoute = OPERATOR_PAGES_ROUTE.exec(pathname);
    const versionRoute = listRoute === null ? OPERATOR_PAGE_VERSION_ROUTE.exec(pathname) : null;
    if (listRoute === null && versionRoute === null) return false;
    if (rejectQuery(read, 'The page read routes accept no query parameters.', 'Remove query parameters.')) return true;
    const repositoryId = (listRoute ?? versionRoute)![1]!;
    const repoPath = resolveRepositoryPath(repositoryId);
    if (repoPath === null) {
      refuse(request, response, headOnly, 404, 'repository_not_found', 'The repository is not registered.');
      return true;
    }
    try {
      const store = await openPageStoreAsync(env, repoPath);
      if (listRoute !== null) {
        const entries = listPages(store).map(page => ({
          name: page.name,
          versions: page.versions,
          card: artifactCardForPage(page.latest),
        }));
        const body = decodeOperatorPages({
          protocol: OPERATOR_PAGES_PROTOCOL,
          kind: OPERATOR_PAGES_KIND,
          repository_id: repositoryId,
          pages: entries,
        });
        sendJson(response, 200, body, headOnly);
        return true;
      }
      const name = versionRoute![2]!;
      const version = Number(versionRoute![3]!);
      const stored = readPageVersion(store, name, version);
      const body = decodeOperatorPageVersion({
        protocol: OPERATOR_PAGES_PROTOCOL,
        kind: OPERATOR_PAGE_VERSION_KIND,
        repository_id: repositoryId,
        page: stored.page,
        card: stored.card,
        html: stored.html,
      });
      sendJson(response, 200, body, headOnly);
      return true;
    } catch (error) {
      const refusal = pageRefusal(error);
      refuse(request, response, headOnly, refusal.status, refusal.code, refusal.message);
      return true;
    }
  };
}
