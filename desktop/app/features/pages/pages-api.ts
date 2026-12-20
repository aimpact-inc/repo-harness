import { getJson } from "../../api/client";
import {
  decodeOperatorPageVersion,
  decodeOperatorPages,
  pageVersionRoutePath,
  pagesRoutePath,
  type OperatorPagesV1,
  type OperatorPageVersionV1,
} from "@rh/core/operator/pages-read";

export type PagesRead<T> =
  | { readonly state: "ok"; readonly value: T }
  | { readonly state: "unavailable"; readonly reason: string };

export type PagesListReader = (
  origin: string,
  repositoryId: string,
  signalAbort?: AbortSignal,
) => Promise<PagesRead<OperatorPagesV1>>;

export type PageVersionReader = (
  origin: string,
  repositoryId: string,
  name: string,
  version: number,
  signalAbort?: AbortSignal,
) => Promise<PagesRead<OperatorPageVersionV1>>;

function reasonOf(code: string): string {
  return code === "network_error" ? "unreachable" : code;
}

export async function fetchPages(
  origin: string,
  repositoryId: string,
  signalAbort?: AbortSignal,
): Promise<PagesRead<OperatorPagesV1>> {
  const answer = await getJson(origin, pagesRoutePath(repositoryId), decodeOperatorPages, signalAbort);
  return answer.ok
    ? { state: "ok", value: answer.data }
    : { state: "unavailable", reason: reasonOf(answer.code) };
}

export async function fetchPageVersion(
  origin: string,
  repositoryId: string,
  name: string,
  version: number,
  signalAbort?: AbortSignal,
): Promise<PagesRead<OperatorPageVersionV1>> {
  const answer = await getJson(
    origin,
    pageVersionRoutePath(repositoryId, name, version),
    decodeOperatorPageVersion,
    signalAbort,
  );
  return answer.ok
    ? { state: "ok", value: answer.data }
    : { state: "unavailable", reason: reasonOf(answer.code) };
}
