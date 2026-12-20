/**
 * Public read projection of the local page store for the Desktop app.
 * Page versions and ArtifactCards keep the single schema from `pages.ts` and
 * `src/core/board/cards.ts`; this module only adds the read envelope and its
 * strict decoder.
 */
import { CARD_KINDS, CARD_PROTOCOL, type ArtifactCardV1 } from '../board/cards';
import {
  PAGE_GENERATOR_META,
  PAGE_MAX_BYTES,
  PAGE_MAX_VERSIONS,
  PageError,
  artifactCardForPage,
  decodePageVersion,
  pageRelativePath,
  parsePageName,
  parsePageVersion,
  type PageVersionV1,
} from './pages';

export const OPERATOR_PAGES_PROTOCOL = 1 as const;
export const OPERATOR_PAGES_KIND = 'operator_pages' as const;
export const OPERATOR_PAGE_VERSION_KIND = 'operator_page_version' as const;

export interface OperatorPageEntryV1 {
  readonly name: string;
  readonly versions: readonly PageVersionV1[];
  /** The ArtifactCard of the latest version. */
  readonly card: ArtifactCardV1;
}

export interface OperatorPagesV1 {
  readonly protocol: typeof OPERATOR_PAGES_PROTOCOL;
  readonly kind: typeof OPERATOR_PAGES_KIND;
  readonly repository_id: string;
  readonly pages: readonly OperatorPageEntryV1[];
}

export interface OperatorPageVersionV1 {
  readonly protocol: typeof OPERATOR_PAGES_PROTOCOL;
  readonly kind: typeof OPERATOR_PAGE_VERSION_KIND;
  readonly repository_id: string;
  readonly page: PageVersionV1;
  readonly card: ArtifactCardV1;
  /** The complete CSP-shell HTML stored for this version. */
  readonly html: string;
}

const REPOSITORY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const SHA256 = /^[0-9a-f]{64}$/u;

function fail(what: string): never {
  throw new Error(`operator pages invalid: ${what}`);
}

function record(value: unknown, keys: readonly string[], what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(what);
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) fail(what);
  return value as Record<string, unknown>;
}

function decodeArtifactCard(value: unknown): ArtifactCardV1 {
  const card = record(value, [
    'protocol', 'kind', 'component', 'artifact_id', 'title', 'version',
    'media_type', 'size_bytes', 'sha256', 'path',
  ], 'card');
  if (card.protocol !== CARD_PROTOCOL || card.kind !== CARD_KINDS.ArtifactCard || card.component !== 'ArtifactCard') fail('card identity');
  if (typeof card.artifact_id !== 'string' || typeof card.title !== 'string' || card.title.trim() === '') fail('card title');
  if (typeof card.version !== 'number' || !Number.isSafeInteger(card.version) || card.version < 1 || card.version > PAGE_MAX_VERSIONS) fail('card version');
  if (card.media_type !== 'text/html') fail('card media type');
  if (typeof card.size_bytes !== 'number' || !Number.isSafeInteger(card.size_bytes) || card.size_bytes < 1 || card.size_bytes > PAGE_MAX_BYTES) fail('card size');
  if (typeof card.sha256 !== 'string' || !SHA256.test(card.sha256)) fail('card sha256');
  if (typeof card.path !== 'string' || card.path !== pageRelativePath(card.artifact_id, card.version)) fail('card path');
  return value as ArtifactCardV1;
}

function sameCard(actual: ArtifactCardV1, expected: ArtifactCardV1): boolean {
  return actual.protocol === expected.protocol
    && actual.kind === expected.kind
    && actual.component === expected.component
    && actual.artifact_id === expected.artifact_id
    && actual.title === expected.title
    && actual.version === expected.version
    && actual.media_type === expected.media_type
    && actual.size_bytes === expected.size_bytes
    && actual.sha256 === expected.sha256
    && actual.path === expected.path;
}

function decodeVersion(value: unknown, expectedName: string, expectedVersion: number): PageVersionV1 {
  let page: PageVersionV1;
  try {
    page = decodePageVersion(value);
  } catch (error) {
    if (error instanceof PageError) fail(error.message);
    throw error;
  }
  if (page.name !== expectedName || page.version !== expectedVersion) fail('page version mismatch');
  return page;
}

export function decodeOperatorPages(value: unknown): OperatorPagesV1 {
  const envelope = record(value, ['protocol', 'kind', 'repository_id', 'pages'], 'pages envelope');
  if (envelope.protocol !== OPERATOR_PAGES_PROTOCOL || envelope.kind !== OPERATOR_PAGES_KIND) fail('pages identity');
  if (typeof envelope.repository_id !== 'string' || !REPOSITORY_ID.test(envelope.repository_id)) fail('repository_id');
  if (!Array.isArray(envelope.pages)) fail('pages');
  const seenNames = new Set<string>();
  for (const rawEntry of envelope.pages as unknown[]) {
    const entry = record(rawEntry, ['name', 'versions', 'card'], 'page entry');
    if (typeof entry.name !== 'string') fail('page name');
    let name: string;
    try { name = parsePageName(entry.name); } catch { fail('page name'); }
    if (seenNames.has(name)) fail('duplicate page name');
    seenNames.add(name);
    if (!Array.isArray(entry.versions) || entry.versions.length === 0 || entry.versions.length > PAGE_MAX_VERSIONS) fail('page versions');
    const versions: PageVersionV1[] = [];
    let previous = 0;
    for (const rawVersion of entry.versions as unknown[]) {
      if (typeof rawVersion !== 'object' || rawVersion === null || Array.isArray(rawVersion)) fail('page version');
      const version = (rawVersion as Record<string, unknown>).version;
      if (typeof version !== 'number') fail('page version number');
      let parsed: number;
      try { parsed = parsePageVersion(version); } catch { fail('page version number'); }
      if (parsed <= previous) fail('page version order');
      previous = parsed;
      versions.push(decodeVersion(rawVersion, name, parsed));
    }
    const latest = versions[versions.length - 1]!;
    const card = decodeArtifactCard(entry.card);
    if (!sameCard(card, artifactCardForPage(latest))) fail('card does not match latest version');
  }
  return value as OperatorPagesV1;
}

export function decodeOperatorPageVersion(value: unknown): OperatorPageVersionV1 {
  const envelope = record(value, ['protocol', 'kind', 'repository_id', 'page', 'card', 'html'], 'page version envelope');
  if (envelope.protocol !== OPERATOR_PAGES_PROTOCOL || envelope.kind !== OPERATOR_PAGE_VERSION_KIND) fail('page version identity');
  if (typeof envelope.repository_id !== 'string' || !REPOSITORY_ID.test(envelope.repository_id)) fail('repository_id');
  if (typeof envelope.page !== 'object' || envelope.page === null || Array.isArray(envelope.page)) fail('page');
  const rawPage = envelope.page as Record<string, unknown>;
  if (typeof rawPage.name !== 'string' || typeof rawPage.version !== 'number') fail('page identity');
  let name: string;
  let version: number;
  try { name = parsePageName(rawPage.name); } catch { fail('page name'); }
  try { version = parsePageVersion(rawPage.version); } catch { fail('page version'); }
  const page = decodeVersion(envelope.page, name, version);
  const card = decodeArtifactCard(envelope.card);
  if (!sameCard(card, artifactCardForPage(page))) fail('card does not match page');
  if (typeof envelope.html !== 'string') fail('html');
  if (new TextEncoder().encode(envelope.html).length !== page.size_bytes) fail('html size');
  if (!envelope.html.includes(PAGE_GENERATOR_META)) fail('html shell');
  return value as OperatorPageVersionV1;
}

/** `GET /api/v1/repositories/<id>/pages/<name>/versions/<n>`. */
export function pageVersionRoutePath(repositoryId: string, name: string, version: number): string {
  return `/api/v1/repositories/${encodeURIComponent(repositoryId)}/pages/${encodeURIComponent(parsePageName(name))}/versions/${parsePageVersion(version)}`;
}

/** `GET /api/v1/repositories/<id>/pages`. */
export function pagesRoutePath(repositoryId: string): string {
  return `/api/v1/repositories/${encodeURIComponent(repositoryId)}/pages`;
}
