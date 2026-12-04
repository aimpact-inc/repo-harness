import { OperatorHost } from "repo-harness-native";
import { postWrite, type ApiWriteResult } from "./client";

export interface OperatorApiErrorV1 {
  readonly code: string;
  readonly message: string;
  readonly next_action: string;
}

export type OperatorWriteFailure =
  | {
      readonly state: "refused";
      readonly status: number;
      readonly error: OperatorApiErrorV1;
      readonly retry_after_seconds?: number;
    }
  | { readonly state: "reload_required" }
  | { readonly state: "unreachable" }
  | { readonly state: "unreadable" };

export type OperatorWriteAnswer<T> =
  | { readonly state: "ok"; readonly value: T }
  | OperatorWriteFailure;

export function writeFailureFromResult<T>(res: ApiWriteResult<T>): OperatorWriteFailure {
  if (res.ok) return { state: "unreadable" };
  if (
    res.status === 0 ||
    res.code === "network_error" ||
    res.code === "native_write_failed" ||
    res.code === "write_request_failed"
  ) {
    return { state: "unreachable" };
  }
  if (res.code === "reload_required") {
    return { state: "reload_required" };
  }
  return {
    state: "refused",
    status: res.status,
    error: {
      code: res.code,
      message: res.message,
      next_action: res.nextAction ?? "",
    },
    ...(res.retryAfterSeconds !== undefined
      ? { retry_after_seconds: res.retryAfterSeconds }
      : {}),
  };
}

export async function postDecodedWrite<T>(
  path: string,
  body: Record<string, unknown>,
  decode: (raw: unknown) => T,
  requestId?: string,
): Promise<OperatorWriteAnswer<T>> {
  const rid =
    requestId ??
    (typeof body.request_id === "string" && body.request_id.length > 0
      ? body.request_id
      : OperatorHost.randomUuid());
  try {
    const res = await postWrite<unknown>(path, body, rid);
    if (!res.ok) return writeFailureFromResult(res);
    try {
      return { state: "ok", value: decode(res.data) };
    } catch {
      return { state: "unreadable" };
    }
  } catch {
    return { state: "unreachable" };
  }
}
