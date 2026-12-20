import type { BoardFactsCache, BoardObserverReads } from './board-observer';
import { BoardReadError } from './board-read';
import { ADVISOR_SEAT_REFUSALS, OPERATOR_ADVISOR_TRANSCRIPT_PATH } from './advisor-seat-route';
import { decodeAdvisorSeatRequest, decodeAdvisorSeatTranscript } from '../../core/board/seats-dispatch/advisor-seat';
import { sha256Hex } from '../../core/evidence/sha256';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { type OperatorRead, rejectQuery, errorBody, jsonHeaders, sendJson, sendRefusal } from './http-helpers';
import { BOARD_PARENTS_UNAVAILABLE, BOARD_UNAVAILABLE } from './unavailable-responses';
import type { OperatorServerOptions } from './server';

/** The board of one parent issue in one registered repository; `?parent=<issue number>` is required. */
export const OPERATOR_BOARD_ROUTE = /^\/api\/v1\/repositories\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/board$/u;
/** The open parent issues of one registered repository: the entry of the Board page. */
export const OPERATOR_BOARD_PARENTS_ROUTE = /^\/api\/v1\/repositories\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/board\/parents$/u;
export const OPERATOR_BOARD_SEATS_ROUTE = /^\/api\/v1\/repositories\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/board\/seats$/u;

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

export function createProgressRead(
  boardReads: BoardObserverReads,
  boardEnvironment: NodeJS.ProcessEnv,
  readTranscript: NonNullable<OperatorServerOptions['read_advisor_transcript']>,
  admitBoardCli: <T>(run: (signal: AbortSignal) => Promise<T>) => { readonly result: Promise<T>; readonly abort: () => void } | null,
) {
  /**
   * One board CLI read per request. The CLI's JSON is decoded once here; a
   * client that leaves aborts the run.
   */
  const handleBoardCliRead = <F extends string, T>(
    request: IncomingMessage, response: ServerResponse, headOnly: boolean,
    refusals: Readonly<Record<F, { readonly status: number; readonly message: string; readonly next_action: string }>>,
    codes: { readonly busy: F; readonly invalid: F; readonly unavailable: F },
    read: (signal: AbortSignal) => Promise<unknown>, decode: (value: unknown) => T,
  ): void => {
    const refuse = (code: F) => {
      const refusal = refusals[code];
      sendRefusal(request, response, refusal.status, errorBody(code, refusal.message, refusal.next_action), headOnly);
    };
    const run = admitBoardCli(read);
    if (run === null) { refuse(codes.busy); return; }
    const onClose = () => run.abort();
    response.once('close', onClose);
    void run.result
      .then((value) => {
        let decoded;
        try { decoded = decode(value); } catch { if (!response.destroyed) refuse(codes.invalid); return; }
        if (response.destroyed) return;
        sendJson(response, 200, decoded, headOnly);
      }, (error: unknown) => {
        if (response.destroyed) return;
        refuse(error instanceof BoardReadError && Object.hasOwn(refusals, error.code) ? error.code as F : codes.unavailable);
      })
      .finally(() => response.removeListener('close', onClose));
  };

  return (read: OperatorRead): boolean => {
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

    if (pathname === OPERATOR_ADVISOR_TRANSCRIPT_PATH) {
      // A read-back runs the board CLI, one GitHub read and the hc reads; HEAD gets no read.
      if (headOnly) {
        sendRefusal(request, response, 405, errorBody('method_not_allowed', 'The advisor transcript route supports only GET.'), true, { Allow: 'GET' });
        return true;
      }
      let subject;
      try {
        // A repeated key would leave its first value unread, so it is refused.
        if (new Set(url.searchParams.keys()).size !== [...url.searchParams.keys()].length) throw new TypeError('repeated query key');
        subject = decodeAdvisorSeatRequest(Object.fromEntries(url.searchParams));
      } catch {
        const refusal = ADVISOR_SEAT_REFUSALS.invalid_request;
        sendRefusal(request, response, refusal.status, errorBody('invalid_request', refusal.message, refusal.next_action), headOnly);
        return true;
      }
      handleBoardCliRead(request, response, headOnly, ADVISOR_SEAT_REFUSALS, { busy: 'advisor_busy', invalid: 'advisor_invalid', unavailable: 'advisor_unavailable' },
        signal => readTranscript({ ...subject, env: boardEnvironment, signal }), decodeAdvisorSeatTranscript);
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
