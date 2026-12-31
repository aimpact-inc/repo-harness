import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

import type { JsonValue } from '../../core/evidence/types';
import {
  operatorWriteError,
  parseOperatorRequestId,
  runOperatorWrite,
  type OperatorWriteOperation,
  type OperatorWriteResponse,
} from './write-run';

/**
 * HTTP transport for console writes. The server has already checked Host,
 * Origin and Sec-Fetch-Site and matched a write route; this module checks the
 * media type, the body bound, the write token and the closed envelope, then
 * hands the decoded operation to the run that the CLI shares.
 */

export const OPERATOR_WRITE_BODY_MAX_BYTES = 64 * 1024;
export const OPERATOR_WRITE_BODY_DEADLINE_MS = 5_000;

export interface OperatorWriteRoute {
  readonly id: string;
  /** Matched against the whole pathname; capture groups become `params`. */
  readonly path: RegExp;
  /**
   * The closed decoder for the body without `request_id`. It must reject
   * unknown fields and throw on any invalid value. The channel also passes
   * the already validated request ID to routes that bind an execution to it.
   */
  readonly decode: (fields: Readonly<Record<string, unknown>>, params: readonly string[], requestId?: string) => OperatorWriteOperation;
}

export interface OperatorWriteReply extends OperatorWriteResponse {
  /** True when the channel refused the request before the run started. */
  readonly refused: boolean;
  /** The body was not read to its end, so the connection must not be reused. */
  readonly close: boolean;
}

export const OPERATOR_WRITE_TOKEN_HEADER = 'x-repo-harness-write-token' as const;

/** Fresh for every serve process; a restarted server invalidates prior handles. */
export function createOperatorWriteToken(): string {
  return randomBytes(32).toString('base64url');
}

function refuse(status: number, code: string, message: string, nextAction: string, close = false): OperatorWriteReply {
  return { status, body: operatorWriteError(code, message, nextAction) as unknown as JsonValue, refused: true, close };
}

function isJsonContentType(value: string | undefined): boolean {
  if (value === undefined) return false;
  const [mediaType, ...parameters] = value.split(';').map(part => part.trim().toLowerCase());
  if (mediaType !== 'application/json') return false;
  return parameters.every(parameter => parameter === 'charset=utf-8');
}

/** Exactly one non-empty write-token header; duplicates or comma-joined values are refused. */
function presentedWriteToken(request: IncomingMessage): string | null {
  const value = request.headers[OPERATOR_WRITE_TOKEN_HEADER];
  if (typeof value !== 'string' || value.length === 0 || value.includes(',') || /\s/u.test(value)) return null;
  return value;
}

function tokenMatches(presented: string, expected: string): boolean {
  // Equal-length digests keep the comparison constant-time for any input length.
  const left = createHash('sha256').update(presented).digest();
  const right = createHash('sha256').update(expected).digest();
  return timingSafeEqual(left, right);
}

type BodyRead = { readonly ok: true; readonly bytes: Buffer } | { readonly ok: false; readonly reply: OperatorWriteReply };

function readBody(request: IncomingMessage, deadlineMs: number): Promise<BodyRead> {
  const declared = request.headers['content-length'];
  if (declared !== undefined && (!/^\d+$/u.test(declared) || Number(declared) > OPERATOR_WRITE_BODY_MAX_BYTES)) {
    return Promise.resolve({ ok: false, reply: tooLarge() });
  }
  return new Promise((resolveRead) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const settle = (result: BodyRead) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.off('data', onData);
      request.off('end', onEnd);
      request.off('error', onError);
      if (!result.ok) request.pause();
      resolveRead(result);
    };
    const onData = (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > OPERATOR_WRITE_BODY_MAX_BYTES) settle({ ok: false, reply: tooLarge() });
      else chunks.push(chunk);
    };
    const onEnd = () => settle({ ok: true, bytes: Buffer.concat(chunks) });
    const onError = () => settle({ ok: false, reply: refuse(400, 'invalid_request', 'The request body could not be read.', 'Retry the request.', true) });
    const timer = setTimeout(() => settle({
      ok: false,
      reply: refuse(408, 'body_timeout', 'The request body did not arrive before the deadline.', 'Retry the request with the same request_id.', true),
    }), deadlineMs);
    request.on('data', onData);
    request.once('end', onEnd);
    request.once('error', onError);
  });
}

function tooLarge(): OperatorWriteReply {
  return refuse(413, 'body_too_large', `The request body is larger than ${OPERATOR_WRITE_BODY_MAX_BYTES} bytes.`, 'Send a smaller request.', true);
}

export interface OperatorBodyAdmission {
  readonly request: IncomingMessage;
  readonly token: string;
  readonly body_deadline_ms?: number;
}

export interface OperatorWriteAdmission extends OperatorBodyAdmission {
  readonly route: OperatorWriteRoute;
  readonly params: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
}

export type OperatorBodyResult =
  | { readonly ok: true; readonly fields: Readonly<Record<string, unknown>> }
  | { readonly ok: false; readonly reply: OperatorWriteReply };

/** The one check of the native channel: media type, body bound, write token and JSON object, in this order. */
export async function admitOperatorBody(input: OperatorBodyAdmission): Promise<OperatorBodyResult> {
  const { request } = input;
  const refused = (reply: OperatorWriteReply): OperatorBodyResult => ({ ok: false, reply });
  if (!isJsonContentType(request.headers['content-type'])) {
    return refused(refuse(415, 'unsupported_media_type', 'A write request must use Content-Type application/json.', 'Send the body as application/json.', true));
  }
  const body = await readBody(request, input.body_deadline_ms ?? OPERATOR_WRITE_BODY_DEADLINE_MS);
  if (!body.ok) return body;

  const presented = presentedWriteToken(request);
  if (presented === null || !tokenMatches(presented, input.token)) {
    return refused(refuse(403, 'write_token_invalid', 'The write token is missing or not valid.', 'Restart the operator server or reopen the desktop app, then retry.'));
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(body.bytes.toString('utf-8'));
  } catch {
    return refused(refuse(400, 'invalid_json', 'The request body is not valid JSON.', 'Send a JSON object.'));
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return refused(refuse(400, 'invalid_body', 'The request body must be a JSON object.', 'Send a JSON object.'));
  }
  return { ok: true, fields: parsed as Record<string, unknown> };
}

/** Steps 5 to 8 of the write order; any failure stops the request there. */
export async function handleOperatorWrite(input: OperatorWriteAdmission): Promise<OperatorWriteReply> {
  const admission = await admitOperatorBody(input);
  if (!admission.ok) return admission.reply;
  const { request_id: rawRequestId, ...fields } = admission.fields;
  const requestId = parseOperatorRequestId(rawRequestId);
  if (requestId === null) {
    return refuse(400, 'invalid_request_id', 'request_id must be a lower-case UUID.', 'Send a new lower-case UUID as request_id.');
  }
  let operation: OperatorWriteOperation;
  try {
    operation = input.route.decode(fields, input.params, requestId);
  } catch {
    return refuse(400, 'invalid_body', 'The request body does not match the route schema.', 'Remove unknown fields and correct the values, then retry.');
  }
  const outcome = await runOperatorWrite(requestId, operation, input.env);
  return { ...outcome, refused: false, close: false };
}
