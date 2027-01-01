import type { createBoardDayCache } from './board-day-cache';
import type { BoardFactsCache, BoardObserverReads } from './board-observer';
import { sha256Hex } from '../../core/evidence/sha256';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { type OperatorRead, rejectQuery, errorBody, jsonHeaders, sendJson, sendRefusal } from './http-helpers';
import { BOARD_DAY_UNAVAILABLE, BOARD_PARENTS_UNAVAILABLE, BOARD_UNAVAILABLE } from './unavailable-responses';

/** The board of one parent issue in one registered repository; `?parent=<issue number>` is required. */
export const OPERATOR_BOARD_ROUTE = /^\/api\/v1\/repositories\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/board$/u;
/** The open parent issues of one registered repository: the entry of the Board page. */
export const OPERATOR_BOARD_PARENTS_ROUTE = /^\/api\/v1\/repositories\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/board\/parents$/u;
export const OPERATOR_BOARD_SEATS_ROUTE = /^\/api\/v1\/repositories\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/board\/seats$/u;
/** The pull request work of one local day in one registered repository; `?date=<YYYY-MM-DD>` is required. */
export const OPERATOR_BOARD_DAY_ROUTE = /^\/api\/v1\/repositories\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/board\/day$/u;

/** A facts document from memory with the ETag of its version; a missing document answers its pending code. */
const sendFactsCache = <F extends string, P extends string>(
  request: IncomingMessage, response: ServerResponse, headOnly: boolean, cache: BoardFactsCache<unknown, F>,
  refusals: Readonly<Record<F | P, { readonly status: number; readonly message: string; readonly next_action: string }>>, pending: P,
): void => {
  if (cache.state !== 'ready') {
    const code: F | P = cache.state === 'pending' ? pending : cache.reason;
    const refusal = refusals[code];
    sendRefusal(request, response, refusal.status, errorBody(code, refusal.message, refusal.next_action), headOnly);
  } else if (request.headers['if-none-match'] === cache.etag) {
    response.writeHead(304, { ...jsonHeaders(), ETag: cache.etag }); response.end();
  } else sendJson(response, 200, cache.value, headOnly, { ETag: cache.etag });
};

export function createProgressRead(boardReads: BoardObserverReads, readDay: ReturnType<typeof createBoardDayCache>) {
  return async (read: OperatorRead): Promise<boolean> => {
    const { request, response, headOnly, url } = read;
    const { pathname } = url;
    const boardRoute = OPERATOR_BOARD_ROUTE.exec(pathname);
    if (boardRoute !== null) {
      // The board answers from the observer's memory. HEAD would renew the lease, so only GET is served.
      if (headOnly) {
        sendRefusal(request, response, 405, errorBody('method_not_allowed', 'The board route supports only GET.'), true, { Allow: 'GET' });
        return true;
      }
      const keys = [...url.searchParams.keys()];
      const parent = url.searchParams.get('parent');
      if (keys.length !== 1 || parent === null || !/^[1-9][0-9]{0,9}$/u.test(parent)) {
        const refusal = BOARD_UNAVAILABLE.board_parent_invalid;
        sendRefusal(request, response, refusal.status, errorBody('board_parent_invalid', refusal.message, refusal.next_action), headOnly);
        return true;
      }
      sendFactsCache(request, response, headOnly, boardReads.board(boardRoute[1]!, Number(parent)), BOARD_UNAVAILABLE, 'board_pending');
      return true;
    }

    const dayRoute = OPERATOR_BOARD_DAY_ROUTE.exec(pathname);
    if (dayRoute !== null) {
      // A GET can start one read of GitHub, so HEAD is not served.
      if (headOnly) {
        sendRefusal(request, response, 405, errorBody('method_not_allowed', 'The board day route supports only GET.'), true, { Allow: 'GET' });
        return true;
      }
      const date = url.searchParams.get('date');
      if ([...url.searchParams.keys()].length !== 1 || date === null) {
        const refusal = BOARD_DAY_UNAVAILABLE.day_date_invalid;
        sendRefusal(request, response, refusal.status, errorBody('day_date_invalid', refusal.message, refusal.next_action), headOnly);
        return true;
      }
      const cached = await readDay(dayRoute[1]!, date);
      if (cached.state === 'ready' || cached.state === 'stale') {
        if (request.headers['if-none-match'] === cached.etag) {
          response.writeHead(304, { ...jsonHeaders(), ETag: cached.etag }); response.end();
        } else sendJson(response, 200, cached.value, headOnly, { ETag: cached.etag });
      } else if (cached.state === 'pending' || cached.state === 'unavailable') {
        sendFactsCache(request, response, headOnly, cached, BOARD_DAY_UNAVAILABLE, 'day_pending');
      }
      return true;
    }

    const seatsRoute = OPERATOR_BOARD_SEATS_ROUTE.exec(pathname);
    if (seatsRoute !== null) {
      if (rejectQuery(read, 'The board seats route accepts no query parameters.')) return true;
      const cache = boardReads.seats(seatsRoute[1]!);
      if (cache.state === 'pending') { sendJson(response, 202, { state: 'pending' }, headOnly); return true; }
      if (cache.state === 'unavailable') {
        const code = cache.reason;
        const refusal = BOARD_PARENTS_UNAVAILABLE[code];
        sendRefusal(request, response, refusal.status, errorBody(code, cache.cause === 'github_remote_missing' ? 'The repository has no GitHub remote.' : refusal.message, refusal.next_action), headOnly);
        return true;
      }
      const seats = cache.value;
      const etag = `"${sha256Hex(JSON.stringify(seats))}"`;
      if (request.headers['if-none-match'] === etag) { response.writeHead(304, { ...jsonHeaders(), ETag: etag }); response.end(); }
      else sendJson(response, 200, seats, headOnly, { ETag: etag });
      return true;
    }

    const parentsRoute = OPERATOR_BOARD_PARENTS_ROUTE.exec(pathname);
    if (parentsRoute !== null) {
      if (headOnly) {
        sendRefusal(request, response, 405, errorBody('method_not_allowed', 'The board parents route supports only GET.'), true, { Allow: 'GET' });
        return true;
      }
      if (rejectQuery(read, 'The board parents route accepts no query parameters.')) return true;
      sendFactsCache(request, response, headOnly, boardReads.parents(parentsRoute[1]!), BOARD_PARENTS_UNAVAILABLE, 'parents_pending');
      return true;
    }

    return false;
  };
}
