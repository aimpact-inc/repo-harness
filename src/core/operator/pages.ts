/**
 * Page store contract: one local folder, a CSP shell, bounded versions and
 * bounded size. Storage effects perform the filesystem and Git work.
 */
import {
  CARD_KINDS,
  CARD_PROTOCOL,
  type ArtifactCardV1,
} from '../board/cards';

export const PAGE_STORE_DIR = '.repo-harness/artifacts' as const;
export const PAGE_PUBLISH_DIR = 'docs/artifacts' as const;
export const PAGE_MAX_BYTES = 512 * 1024;
export const PAGE_MAX_VERSIONS = 50;
export const PAGE_PROTOCOL = 1 as const;
export const PAGE_KIND = 'repo-harness.page-version' as const;
export const PAGE_GENERATOR = 'repo-harness rh page' as const;
export const PAGE_GENERATOR_META = `<meta name="generator" content="${PAGE_GENERATOR}">`;
export const PAGE_CSP = "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'";

export type PageErrorCode =
  | 'page_name_invalid'
  | 'page_version_invalid'
  | 'page_version_limit'
  | 'page_content_too_large'
  | 'page_content_unreadable'
  | 'page_not_found'
  | 'page_store_invalid'
  | 'page_store_unsafe'
  | 'page_store_not_primary'
  | 'page_store_write_denied'
  | 'page_publish_invalid'
  | 'page_publish_foreign'
  | 'page_publish_branch_exists'
  | 'page_publish_owner_missing'
  | 'page_publish_failed'
  | 'page_publish_push_failed'
  | 'page_publish_pr_failed'
  | 'page_publish_base_missing'
  | 'page_repo_missing';

export class PageError extends Error {
  constructor(readonly code: PageErrorCode, message: string) {
    super(message);
    this.name = 'PageError';
  }
}

const PAGE_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/u;

export function parsePageName(value: string): string {
  if (!PAGE_NAME.test(value) || value.includes('..')) {
    throw new PageError('page_name_invalid', 'page name must be one safe lower-case path segment: letters, digits, dot, dash or underscore');
  }
  return value;
}

export function parsePageVersion(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > PAGE_MAX_VERSIONS) {
    throw new PageError('page_version_invalid', `page version must be an integer from 1 to ${PAGE_MAX_VERSIONS}`);
  }
  return value;
}

export function pageVersionFileName(version: number): string {
  return `v${String(parsePageVersion(version)).padStart(4, '0')}.html`;
}

export function pageMetaFileName(version: number): string {
  return `v${String(parsePageVersion(version)).padStart(4, '0')}.json`;
}

export function pageRelativePath(name: string, version: number): string {
  return `${PAGE_STORE_DIR}/${parsePageName(name)}/${pageVersionFileName(version)}`;
}

export function pagePublishedPath(name: string): string {
  return `${PAGE_PUBLISH_DIR}/${parsePageName(name)}.html`;
}

export function escapeHtmlText(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export interface PageVersionV1 {
  readonly protocol: typeof PAGE_PROTOCOL;
  readonly kind: typeof PAGE_KIND;
  readonly name: string;
  readonly version: number;
  readonly title: string;
  readonly size_bytes: number;
  readonly sha256: string;
  readonly path: string;
  readonly created_at: string;
}

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).length;
}

/** Wrap page HTML in the CSP shell. The stored version is always the complete shell. */
export function renderPageShell(input: { readonly title: string; readonly body: string }): string {
  const title = input.title.trim();
  if (title === '') throw new PageError('page_store_invalid', 'page title is required');
  if (utf8Length(input.body) > PAGE_MAX_BYTES) {
    throw new PageError('page_content_too_large', `page content exceeds ${PAGE_MAX_BYTES} bytes`);
  }
  const shell = [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${PAGE_CSP}">`,
    PAGE_GENERATOR_META,
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtmlText(title)}</title>`,
    '</head>',
    '<body>',
    '<main class="rh-page">',
    input.body,
    '</main>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
  if (utf8Length(shell) > PAGE_MAX_BYTES) {
    throw new PageError('page_content_too_large', `page version exceeds ${PAGE_MAX_BYTES} bytes`);
  }
  return shell;
}

export function decodePageVersion(value: unknown): PageVersionV1 {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new PageError('page_store_invalid', 'page metadata must be an object');
  }
  const record = value as Record<string, unknown>;
  const keys = ['protocol', 'kind', 'name', 'version', 'title', 'size_bytes', 'sha256', 'path', 'created_at'].sort();
  const actual = Object.keys(record).sort();
  if (actual.length !== keys.length || actual.some((key, index) => key !== keys[index])) {
    throw new PageError('page_store_invalid', 'page metadata has an unexpected shape');
  }
  if (record.protocol !== PAGE_PROTOCOL || record.kind !== PAGE_KIND) {
    throw new PageError('page_store_invalid', 'page metadata protocol or kind is invalid');
  }
  if (typeof record.name !== 'string') throw new PageError('page_store_invalid', 'page metadata name is invalid');
  const name = parsePageName(record.name);
  if (typeof record.version !== 'number') throw new PageError('page_store_invalid', 'page metadata version is invalid');
  const version = parsePageVersion(record.version);
  if (typeof record.title !== 'string' || record.title.trim() === '') throw new PageError('page_store_invalid', 'page metadata title is invalid');
  if (typeof record.size_bytes !== 'number' || !Number.isSafeInteger(record.size_bytes) || record.size_bytes < 1 || record.size_bytes > PAGE_MAX_BYTES) {
    throw new PageError('page_store_invalid', 'page metadata size is invalid');
  }
  if (typeof record.sha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(record.sha256)) {
    throw new PageError('page_store_invalid', 'page metadata sha256 is invalid');
  }
  if (typeof record.path !== 'string' || record.path !== pageRelativePath(name, version)) {
    throw new PageError('page_store_invalid', 'page metadata path is invalid');
  }
  if (typeof record.created_at !== 'string' || record.created_at.trim() === '') {
    throw new PageError('page_store_invalid', 'page metadata created_at is invalid');
  }
  return Object.freeze({
    protocol: PAGE_PROTOCOL,
    kind: PAGE_KIND,
    name,
    version,
    title: record.title,
    size_bytes: record.size_bytes,
    sha256: record.sha256,
    path: record.path,
    created_at: record.created_at,
  });
}

export function artifactCardForPage(page: PageVersionV1): ArtifactCardV1 {
  return Object.freeze({
    protocol: CARD_PROTOCOL,
    kind: CARD_KINDS.ArtifactCard,
    component: 'ArtifactCard',
    artifact_id: page.name,
    title: page.title,
    version: page.version,
    media_type: 'text/html',
    size_bytes: page.size_bytes,
    sha256: page.sha256,
    path: page.path,
  });
}
