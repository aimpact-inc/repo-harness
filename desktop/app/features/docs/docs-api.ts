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
} from "@rh/core/operator/docs";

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

export const SPEC_DOC_PATH = "docs/spec.md";
export const ARCHIMAP_DOC_PATH = "docs/architecture/archimap.html";

const ADR_FILE_PATTERN = /^docs\/adr\/(ADR-[0-9]{4,})(?:-(.+))?\.md$/u;
const CAPABILITY_TOKEN = /^capability\.[a-z0-9-]+(?:\.[a-z0-9-]+)+$/u;

export function isAdrDocPath(path: string): boolean {
  return ADR_FILE_PATTERN.test(path);
}

export function adrDisplayParts(path: string): { readonly code: string; readonly slug: string } {
  const match = ADR_FILE_PATTERN.exec(path);
  if (!match) return { code: path, slug: "" };
  return {
    code: match[1]!,
    slug: (match[2] ?? "").replace(/-/gu, " "),
  };
}

export interface IntentDocsPartition {
  readonly specPath: string | null;
  readonly adrPaths: readonly string[];
  readonly archimapPath: string | null;
  readonly otherCount: number;
  readonly hasIntentCore: boolean;
}

export function partitionIntentDocs(tree: DocsTreeV1): IntentDocsPartition {
  let specPath: string | null = null;
  let archimapPath: string | null = null;
  const adrPaths: string[] = [];
  for (const { path } of tree.files) {
    if (path === SPEC_DOC_PATH) specPath = path;
    else if (path === ARCHIMAP_DOC_PATH) archimapPath = path;
    else if (isAdrDocPath(path)) adrPaths.push(path);
  }
  adrPaths.sort((left, right) => left.localeCompare(right));
  const pinnedCount =
    (specPath === null ? 0 : 1) + adrPaths.length + (archimapPath === null ? 0 : 1);
  return {
    specPath,
    adrPaths,
    archimapPath,
    otherCount: Math.max(0, tree.files.length - pinnedCount),
    hasIntentCore: specPath !== null || adrPaths.length > 0,
  };
}

export function isPinnedIntentDocPath(path: string): boolean {
  return path === SPEC_DOC_PATH || path === ARCHIMAP_DOC_PATH || isAdrDocPath(path);
}

export function resolveActiveDocsPath(
  tree: DocsTreeV1 | null,
  requestedPath: string | null,
): string | null {
  if (requestedPath !== null) return requestedPath;
  if (tree === null) return null;
  const part = partitionIntentDocs(tree);
  return part.specPath ?? part.adrPaths[0] ?? null;
}

export interface RetiredOptionItem {
  readonly label: string;
  readonly reason: string;
}

export interface IntentDocOverview {
  readonly isSpec: boolean;
  readonly isAdr: boolean;
  readonly title: string | null;
  readonly decidedAt: string | null;
  readonly appliesTo: readonly string[];
  readonly retiredOptions: readonly RetiredOptionItem[];
  readonly baselineCommit: string | null;
  readonly baselineDate: string | null;
}

const STALE_ARTIFACT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export function detectArtifactBaseline(
  path: string,
  text: string,
): { readonly commit: string | null; readonly generatedAt: string | null } {
  if (/\.html?$/iu.test(path)) {
    const metaMatch =
      /<script[^>]*id=["']archimap-meta["'][^>]*>([\s\S]*?)<\/script>/iu.exec(text);
    const body = metaMatch ? metaMatch[1]! : text;
    const baseMatch = /"base"\s*:\s*"([0-9a-f]{7,64})"/iu.exec(body);
    const genMatch = /"generated"\s*:\s*"(\d{4}-\d{2}-\d{2})"/iu.exec(body);
    return {
      commit: baseMatch ? baseMatch[1]!.toLowerCase() : null,
      generatedAt: genMatch ? genMatch[1]! : null,
    };
  }
  const mdBase =
    /(?:^|\n)\s*(?:[-*]\s*)?(?:\*\*Baseline\*\*|Baseline|base_commit)\s*:\s*`?(?:[A-Za-z0-9._/-]+@)?([0-9a-f]{7,64})`?/iu.exec(
      text.slice(0, 2000),
    );
  return { commit: mdBase ? mdBase[1]!.toLowerCase() : null, generatedAt: null };
}

export function detectArtifactBaselineCommit(path: string, text: string): string | null {
  return detectArtifactBaseline(path, text).commit;
}

/**
 * Flags a projected artifact as stale when its embedded baseline commit differs from the served
 * branch tip AND either no generation date is recorded or its generation date trails the branch
 * commit date by more than 7 days (avoiding false positives on the commit that writes the map).
 */
export function isBaselineStale(
  baselineCommit: string | null,
  servedCommit: string,
  baselineDate: string | null = null,
  servedCommittedAt: string | null = null,
): boolean {
  if (baselineCommit === null || servedCommit === "") return false;
  const base = baselineCommit.toLowerCase();
  const head = servedCommit.toLowerCase();
  if (head.startsWith(base) || base.startsWith(head)) return false;
  if (baselineDate !== null && servedCommittedAt !== null) {
    const baseMs = Date.parse(baselineDate);
    const headMs = Date.parse(servedCommittedAt);
    if (!Number.isNaN(baseMs) && !Number.isNaN(headMs)) {
      return headMs - baseMs > STALE_ARTIFACT_WINDOW_MS;
    }
  }
  return true;
}

function parseRetiredOptions(text: string): readonly RetiredOptionItem[] {
  const lines = text.replace(/\r\n/gu, "\n").split("\n");
  let inSection = false;
  const rawBullets: string[] = [];
  for (const line of lines) {
    if (/^##\s+Retired Options\s*$/iu.test(line)) {
      inSection = true;
      continue;
    }
    if (inSection && /^##\s+/u.test(line)) break;
    if (!inSection) continue;
    const bullet = /^[-*]\s+(.+)$/u.exec(line.trim());
    if (bullet) {
      rawBullets.push(bullet[1]!.trim());
    } else if (rawBullets.length > 0 && line.trim() !== "") {
      rawBullets[rawBullets.length - 1] = `${rawBullets[rawBullets.length - 1]!} ${line.trim()}`;
    }
  }
  return rawBullets.map((item) => {
    const boldColon = /^\*\*(.+?)\*\*\s*:?\s*(.*)$/u.exec(item);
    if (boldColon) {
      const label = boldColon[1]!.replace(/:$/u, "").trim();
      const reason = boldColon[2]!.replace(/^:\s*/u, "").trim();
      return { label, reason };
    }
    const split = item.indexOf(":");
    return split > 0
      ? { label: item.slice(0, split).trim(), reason: item.slice(split + 1).trim() }
      : { label: item, reason: "" };
  });
}

export function parseIntentOverview(path: string, text: string): IntentDocOverview {
  const isSpec = path === SPEC_DOC_PATH;
  const isAdr = isAdrDocPath(path);
  let title: string | null = null;
  let decidedAt: string | null = null;
  const appliesTo: string[] = [];

  const fm = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(text);
  if (fm) {
    let readingApplies = false;
    for (const rawLine of fm[1]!.split(/\r?\n/u)) {
      const line = rawLine.trim();
      const titleMatch = /^title\s*:\s*(.+)$/u.exec(line);
      if (titleMatch) {
        title = titleMatch[1]!.replace(/^["']|["']$/gu, "").trim();
        readingApplies = false;
        continue;
      }
      const decidedMatch = /^decidedAt\s*:\s*(.+)$/u.exec(line);
      if (decidedMatch) {
        decidedAt = decidedMatch[1]!.replace(/^["']|["']$/gu, "").trim();
        readingApplies = false;
        continue;
      }
      const appliesMatch = /^appliesTo\s*:\s*(.*)$/u.exec(line);
      if (appliesMatch) {
        const inline = appliesMatch[1]!.trim();
        if (inline.startsWith("[") && inline.endsWith("]")) {
          for (const entry of inline.slice(1, -1).split(",")) {
            const clean = entry.replace(/^["'\s]+|["'\s]+$/gu, "");
            if (CAPABILITY_TOKEN.test(clean)) appliesTo.push(clean);
          }
          readingApplies = false;
        } else {
          readingApplies = true;
        }
        continue;
      }
      if (readingApplies) {
        const item = /^-\s*(.+)$/u.exec(line);
        if (item) {
          const clean = item[1]!.replace(/^["'\s]+|["'\s]+$/gu, "");
          if (CAPABILITY_TOKEN.test(clean)) appliesTo.push(clean);
        } else if (line !== "" && !line.startsWith("#")) {
          readingApplies = false;
        }
      }
    }
  }

  const baseline = detectArtifactBaseline(path, text);
  return {
    isSpec,
    isAdr,
    title,
    decidedAt,
    appliesTo,
    retiredOptions: parseRetiredOptions(text),
    baselineCommit: baseline.commit,
    baselineDate: baseline.generatedAt,
  };
}

export { diagramSourceIssues };
