import { OperatorHost } from "repo-harness-native";
import { getJson } from "../../api/client";
import {
  decodeDocsDiagram,
  decodeDocsFile,
  decodeDocsRemoteMismatch,
  decodeDocsTree,
  diagramSourceIssues,
  type DocsDiagramFailure,
  type DocsDiagramV1,
  type DocsFileV1,
  type DocsRemoteMismatchV1,
  type DocsTreeV1,
  type DocsUnavailableReason,
} from "../../contracts/src/core/operator/docs";

export type DocsReason =
  | DocsUnavailableReason
  | "path_invalid"
  | "path_denied"
  | "path_escape"
  | "not_found"
  | "not_a_file"
  | "too_large"
  | "not_text"
  | "docs_busy"
  | "docs_timeout"
  | "invalid_request"
  | "docs_invalid"
  | "unreachable";

const DOCS_REASONS = new Set<string>([
  "docs_pending",
  "registry_unavailable",
  "repository_not_found",
  "default_branch_unknown",
  "github_remote_missing",
  "github_remote_ambiguous",
  "branch_missing",
  "ref_invalid",
  "docs_too_large",
  "docs_reader_unavailable",
  "path_invalid",
  "path_denied",
  "path_escape",
  "not_found",
  "not_a_file",
  "too_large",
  "not_text",
  "docs_busy",
  "docs_timeout",
  "invalid_request",
  "docs_invalid",
]);

export type DocsRead<T> =
  | { readonly state: "ok"; readonly value: T }
  | { readonly state: "unavailable"; readonly reason: Exclude<DocsReason, "github_remote_missing"> }
  | {
      readonly state: "unavailable";
      readonly reason: "github_remote_missing";
      readonly detail?: DocsRemoteMismatchV1;
    };

export interface DocsDirectory {
  readonly path: string;
  readonly name: string;
  readonly directories: ReadonlyMap<string, DocsDirectory>;
  readonly files: readonly string[];
  readonly count: number;
}

interface MutableDocsDirectory {
  readonly path: string;
  readonly name: string;
  readonly directories: Map<string, MutableDocsDirectory>;
  readonly files: string[];
  count: number;
}

export function directoryTree(tree: DocsTreeV1): DocsDirectory {
  const root: MutableDocsDirectory = {
    path: "docs",
    name: "docs",
    directories: new Map(),
    files: [],
    count: 0,
  };
  for (const { path } of tree.files) {
    const parts = path.split("/");
    let dir = root;
    dir.count += 1;
    for (let index = 1; index < parts.length - 1; index += 1) {
      const name = parts[index]!;
      let next = dir.directories.get(name);
      if (next === undefined) {
        next = {
          path: parts.slice(0, index + 1).join("/"),
          name,
          directories: new Map(),
          files: [],
          count: 0,
        };
        dir.directories.set(name, next);
      }
      next.count += 1;
      dir = next;
    }
    dir.files.push(path);
  }
  return root;
}

export type DocsLink =
  | { readonly kind: "external"; readonly href: string }
  | { readonly kind: "doc"; readonly path: string }
  | { readonly kind: "none" };

const SCHEME = /^[a-z][a-z0-9+.-]*:/iu;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/u;

export function docsLink(target: string, from: string): DocsLink {
  if (CONTROL.test(target)) return { kind: "none" };
  if (SCHEME.test(target)) {
    let url: URL;
    try {
      url = new URL(target);
    } catch {
      return { kind: "none" };
    }
    return url.protocol === "http:" || url.protocol === "https:"
      ? { kind: "external", href: url.href }
      : { kind: "none" };
  }
  const relative = target.replace(/[?#].*$/su, "");
  if (relative === "" || relative.startsWith("/") || relative.startsWith("\\")) {
    return { kind: "none" };
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(relative);
  } catch {
    return { kind: "none" };
  }
  if (CONTROL.test(decoded) || decoded.includes("\\")) return { kind: "none" };
  const parts = from.split("/").slice(0, -1);
  for (const part of decoded.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.pop() === undefined) return { kind: "none" };
      continue;
    }
    parts.push(part);
  }
  return parts.length > 1 && parts[0] === "docs"
    ? { kind: "doc", path: parts.join("/") }
    : { kind: "none" };
}

async function readDocs<T>(
  origin: string,
  path: string,
  decode: (raw: unknown) => T,
  signalAbort?: AbortSignal,
): Promise<DocsRead<T>> {
  try {
    const response = await fetch(`${origin}${path}`, {
      signal: signalAbort,
      headers: { Accept: "application/json" },
    });
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const errObj =
        typeof body === "object" && body !== null && !Array.isArray(body)
          ? (body as { readonly error?: { readonly code?: unknown; readonly detail?: unknown } }).error
          : undefined;
      const code = typeof errObj?.code === "string" ? errObj.code : "";
      if (code === "github_remote_missing") {
        if (errObj?.detail === undefined) {
          return { state: "unavailable", reason: "github_remote_missing" };
        }
        try {
          return {
            state: "unavailable",
            reason: "github_remote_missing",
            detail: decodeDocsRemoteMismatch(errObj.detail),
          };
        } catch {
          return { state: "unavailable", reason: "docs_invalid" };
        }
      }
      return {
        state: "unavailable",
        reason: DOCS_REASONS.has(code)
          ? (code as Exclude<DocsReason, "github_remote_missing">)
          : "unreachable",
      };
    }
    try {
      return { state: "ok", value: decode(body) };
    } catch {
      return { state: "unavailable", reason: "docs_invalid" };
    }
  } catch {
    return { state: "unavailable", reason: "unreachable" };
  }
}

export function fetchDocsTree(
  origin: string,
  repositoryId: string,
  signalAbort?: AbortSignal,
): Promise<DocsRead<DocsTreeV1>> {
  return readDocs(
    origin,
    `/api/v1/repositories/${encodeURIComponent(repositoryId)}/docs/tree`,
    decodeDocsTree,
    signalAbort,
  );
}

export function fetchDocsFile(
  origin: string,
  repositoryId: string,
  path: string,
  signalAbort?: AbortSignal,
): Promise<DocsRead<DocsFileV1>> {
  const query = new URLSearchParams({ path }).toString();
  return readDocs(
    origin,
    `/api/v1/repositories/${encodeURIComponent(repositoryId)}/docs/file?${query}`,
    decodeDocsFile,
    signalAbort,
  );
}

export async function fetchDocsDiagram(
  origin: string,
  hash: string,
  signalAbort?: AbortSignal,
): Promise<DocsDiagramV1> {
  const answer = await getJson<DocsDiagramV1>(
    origin,
    `/api/v1/docs/diagrams/${hash}`,
    decodeDocsDiagram,
    signalAbort,
  );
  if (!answer.ok) throw new Error("diagram state unavailable");
  return answer.data;
}

export interface DiagramIssue {
  readonly element: string;
  readonly field: string;
  readonly fix: string;
}

export type DiagramCheck =
  | { readonly state: "valid" }
  | { readonly state: "invalid"; readonly issues: readonly DiagramIssue[] }
  | { readonly state: "capability_missing" }
  | { readonly state: "browser_missing" }
  | { readonly state: "pending" }
  | { readonly state: "failed"; readonly reason: DocsDiagramFailure }
  | { readonly state: "image"; readonly svg: string; readonly stale: boolean };

export type DiagramValidator = (document: unknown) => Promise<DiagramCheck>;

export function svgDataUrl(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

export function createCapabilityDiagramValidator(origin: string | null): DiagramValidator {
  return async (document) => {
    if (!origin) return { state: "capability_missing" };
    const hash = OperatorHost.sha256Hex(JSON.stringify(document));
    const diagram = await fetchDocsDiagram(origin, hash);
    const loadImage = async (stale: boolean): Promise<DiagramCheck> => {
      const response = await fetch(`${origin}/api/v1/docs/diagrams/${hash}/image`);
      return response.ok
        ? { state: "image", svg: await response.text(), stale }
        : { state: "pending" };
    };
    switch (diagram.state) {
      case "rendered":
        return loadImage(false);
      case "stale":
        return loadImage(true);
      case "invalid":
        return { state: "invalid", issues: diagram.issues };
      case "failed":
        return { state: "failed", reason: diagram.reason! };
      default:
        return { state: diagram.state };
    }
  };
}

export { diagramSourceIssues };
