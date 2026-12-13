import type { DocsRepositoryCache } from './docs-collector';
import { DocsReadError } from './docs-reader';
import { isSingleLineNonEmptyString, readAdrFrontmatter } from '../../core/evidence/adr-frontmatter';
import { decodeDocsFile, decodeDocsTree, OPERATOR_DOCS_FILE_KIND } from '../../core/operator/docs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { type OperatorRead, errorBody, sendJson, sendRefusal } from './http-helpers';
import { DOCS_READ_REFUSALS, DOCS_UNAVAILABLE } from './unavailable-responses';

export const OPERATOR_DOCS_TREE_ROUTE = /^\/api\/v1\/repositories\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/docs\/tree$/u;
export const OPERATOR_DOCS_FILE_ROUTE = /^\/api\/v1\/repositories\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/docs\/file$/u;

export function createDocsRead(
  readDocs: (repositoryId: string) => DocsRepositoryCache,
  maxConcurrency: number,
  timeoutMs: number,
  isClosed: () => boolean,
) {
  /**
   * One object request to the collector's resident process, under its own
   * concurrency cap and deadline. A client that leaves gets no late reply.
   */
  let activeDocsReads = 0;
  const handleDocsFile = (request: IncomingMessage, response: ServerResponse, headOnly: boolean,
    cache: DocsRepositoryCache & { readonly state: 'ready' }, path: string): void => {
    if (isClosed()) { sendRefusal(request, response, 503, errorBody('docs_reader_unavailable', DOCS_UNAVAILABLE.docs_reader_unavailable.message), headOnly); return; }
    if (activeDocsReads >= maxConcurrency) { sendRefusal(request, response, 503, errorBody('docs_busy', 'Too many docs reads are in progress.', 'Retry in a few seconds.'), headOnly); return; }
    activeDocsReads += 1;
    let settled = false;
    const finish = (send: () => void) => {
      if (settled) return;
      settled = true;
      activeDocsReads -= 1;
      clearTimeout(timer);
      response.removeListener('close', abandon);
      if (!response.destroyed && !response.writableEnded) send();
    };
    const abandon = () => finish(() => {});
    const timer = setTimeout(() => finish(() => sendRefusal(request, response, 504, errorBody('docs_timeout', 'The docs read did not finish in time.', 'Retry the read.'), headOnly)), timeoutMs);
    response.once('close', abandon);
    cache.reader.file(path).then(file => {
      let body;
      try {
        const meta = file.path.startsWith('docs/adr/') && file.path.endsWith('.md') ? readAdrFrontmatter(file.text) : null;
        const adr = meta && isSingleLineNonEmptyString(meta.title) && isSingleLineNonEmptyString(meta.decidedAt)
          && Array.isArray(meta.appliesTo) && meta.appliesTo.every(isSingleLineNonEmptyString)
          ? { title: meta.title, decidedAt: meta.decidedAt, appliesTo: meta.appliesTo } : null;
        body = decodeDocsFile({ protocol: 2, kind: OPERATOR_DOCS_FILE_KIND, repository_id: cache.tree.repository_id, ref: cache.tree.ref, ...file, adr });
      } catch {
        finish(() => sendRefusal(request, response, 503, errorBody('docs_reader_unavailable', DOCS_UNAVAILABLE.docs_reader_unavailable.message), headOnly));
        return;
      }
      finish(() => sendJson(response, 200, body, headOnly));
    }, (error: unknown) => {
      const code = error instanceof DocsReadError ? error.code : 'git_read_failed';
      const refusal = DOCS_READ_REFUSALS[code];
      finish(() => sendRefusal(request, response, refusal?.status ?? 503, refusal
        ? errorBody(code, refusal.message, 'Choose a file from the docs tree.')
        : code === 'pending' ? errorBody('docs_pending', DOCS_UNAVAILABLE.docs_pending.message, DOCS_UNAVAILABLE.docs_pending.next_action)
          : errorBody('docs_reader_unavailable', DOCS_UNAVAILABLE.docs_reader_unavailable.message, DOCS_UNAVAILABLE.docs_reader_unavailable.next_action), headOnly));
    });
  };

  return (read: OperatorRead): boolean => {
    const { request, response, headOnly, url } = read;
    const { pathname } = url;
    const docsTreeRoute = OPERATOR_DOCS_TREE_ROUTE.exec(pathname);
    const docsFileRoute = docsTreeRoute === null ? OPERATOR_DOCS_FILE_ROUTE.exec(pathname) : null;
    if (docsTreeRoute !== null || docsFileRoute !== null) {
      const repositoryId = (docsTreeRoute ?? docsFileRoute)![1]!;
      const filePath = docsFileRoute === null ? null : url.searchParams.getAll('path');
      if (docsTreeRoute !== null ? url.search !== '' : filePath!.length !== 1 || [...url.searchParams.keys()].length !== 1) {
        sendRefusal(request, response, 400, errorBody('invalid_request', docsTreeRoute !== null ? 'The docs tree accepts no query parameters.' : 'A docs file read takes exactly one path parameter.'), headOnly);
        return true;
      }
      const cache = readDocs(repositoryId);
      if (cache.state !== 'ready') {
        const refusal = DOCS_UNAVAILABLE[cache.reason];
        if (cache.reason === 'github_remote_missing' && cache.detail) {
          // The message names what the collector compared; `detail` carries the same data for the console.
          const { github, remote_repositories: found } = cache.detail;
          const body = errorBody(cache.reason, `No git remote points to the GitHub repository ${github}. GitHub repositories of the remotes: ${found.length === 0 ? 'none' : found.join(', ')}.`, refusal.next_action);
          sendRefusal(request, response, refusal.status, { error: { ...body.error, detail: cache.detail } }, headOnly);
          return true;
        }
        sendRefusal(request, response, refusal.status, errorBody(cache.reason, refusal.message, refusal.next_action), headOnly);
        return true;
      }
      if (docsFileRoute === null) {
        let tree;
        try { tree = decodeDocsTree(cache.tree); }
        catch { sendRefusal(request, response, 503, errorBody('docs_reader_unavailable', DOCS_UNAVAILABLE.docs_reader_unavailable.message), headOnly); return true; }
        sendJson(response, 200, tree, headOnly);
        return true;
      }
      handleDocsFile(request, response, headOnly, cache, filePath![0]!);
      return true;
    }
    return false;
  };
}
