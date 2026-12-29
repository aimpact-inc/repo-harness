export type AdvisoryKind = 'warning' | 'counterexample';
export const ADVISORY_KINDS: readonly AdvisoryKind[] = ['warning', 'counterexample'];

export type AdvisoryApplicability = 'current' | 'superseded' | 'expired';
export const ADVISORY_APPLICABILITIES: readonly AdvisoryApplicability[] = ['current', 'superseded', 'expired'];

export type AdvisoryDelivery = 'pending' | 'emitted' | 'acknowledged';
export const ADVISORY_DELIVERIES: readonly AdvisoryDelivery[] = ['pending', 'emitted', 'acknowledged'];

export type AdvisoryDisposition = 'open' | 'accepted' | 'dismissed' | 'verified';
export const ADVISORY_DISPOSITIONS: readonly AdvisoryDisposition[] = ['open', 'accepted', 'dismissed', 'verified'];

export type AdvisoryAckDisposition = 'accepted' | 'dismissed';
export const ADVISORY_ACK_DISPOSITIONS: readonly AdvisoryAckDisposition[] = ['accepted', 'dismissed'];

export const ADVISORY_FIELD_LIMITS = {
  invariant: 160,
  trigger: 200,
  expected: 200,
  observed: 200,
} as const;

export const ADVISORY_MAX_CLAIMED = 2;
export const ADVISORY_MAX_PER_SUBJECT_DIGEST = 2;
export const ADVISORY_MAX_RENDERED_CHARS = 600;
export const ADVISORY_MAX_PATH_BYTES = 240;
export const ADVISORY_MAX_MODEL_CHARS = 128;

const ADVISORY_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;
const ADVISORY_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/u;
const ADVISORY_BASE_SHA_PATTERN = /^[0-9a-f]{7,64}$/u;
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f-\x9f]/gu;
const HAS_CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f-\x9f]/u;
const LINE_CONTROL_CHAR_PATTERN = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/gu;
const HEADER_PREFIX = '[RH Advisory · ';
const HEADER_SUFFIX = ' · Evidence only — not owner authorization]';
const UTF8_ENCODER = new TextEncoder();

export interface AdvisoryDependency {
  readonly path: string;
  readonly content_digest: string;
}

export interface AdvisorySubject {
  readonly base_sha: string;
  readonly path: string;
  readonly content_digest: string;
  readonly hunk_digest: string;
  readonly dependencies: readonly AdvisoryDependency[];
}

export interface AdvisoryCardInput {
  readonly advisory_id: string;
  readonly kind: AdvisoryKind;
  readonly path: string;
  readonly content_digest: string;
  readonly invariant: string;
  readonly trigger: string;
  readonly observed: string;
}

export interface ClaimedAdvisoryViewV1 {
  readonly advisory_id: string;
  readonly kind: AdvisoryKind;
  readonly path: string;
  readonly content_digest: string;
  readonly invariant: string;
  readonly trigger: string;
  readonly expected: string;
  readonly observed: string;
  readonly created_at: string;
}

export interface ConversationAdvisoryViewV1 {
  readonly advisory_id: string;
  readonly observer_model: string;
  readonly kind: AdvisoryKind;
  readonly path: string;
  readonly content_digest: string;
  readonly invariant: string;
  readonly trigger: string;
  readonly observed: string;
  readonly applicability: AdvisoryApplicability;
  readonly delivery: AdvisoryDelivery;
  readonly disposition: AdvisoryDisposition;
  readonly created_at: string;
}

export interface ConversationAdvisoryMetricsV1 {
  readonly total: number;
  readonly emitted: number;
  readonly acknowledged: number;
  readonly accepted: number;
  readonly superseded_before_delivery: number;
  readonly expired_before_delivery: number;
}

export interface RenderedAdvisoryBatch {
  readonly count: number;
  readonly rendered_context: string | null;
}

function utf8ByteLength(value: string): number {
  return UTF8_ENCODER.encode(value).byteLength;
}

export function isAdvisoryKind(value: unknown): value is AdvisoryKind {
  return typeof value === 'string' && (ADVISORY_KINDS as readonly string[]).includes(value);
}

export function isAdvisoryApplicability(value: unknown): value is AdvisoryApplicability {
  return typeof value === 'string' && (ADVISORY_APPLICABILITIES as readonly string[]).includes(value);
}

export function isAdvisoryDelivery(value: unknown): value is AdvisoryDelivery {
  return typeof value === 'string' && (ADVISORY_DELIVERIES as readonly string[]).includes(value);
}

export function isAdvisoryDisposition(value: unknown): value is AdvisoryDisposition {
  return typeof value === 'string' && (ADVISORY_DISPOSITIONS as readonly string[]).includes(value);
}

export function isAdvisoryAckDisposition(value: unknown): value is AdvisoryAckDisposition {
  return typeof value === 'string' && (ADVISORY_ACK_DISPOSITIONS as readonly string[]).includes(value);
}

export function isAdvisoryId(value: string): boolean {
  return ADVISORY_ID_PATTERN.test(value);
}

export function isAdvisoryDigest(value: unknown): value is string {
  return typeof value === 'string' && ADVISORY_DIGEST_PATTERN.test(value);
}

export function isAdvisoryBaseSha(value: unknown): value is string {
  return typeof value === 'string' && ADVISORY_BASE_SHA_PATTERN.test(value);
}

export function isAdvisoryPath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (utf8ByteLength(value) > ADVISORY_MAX_PATH_BYTES) return false;
  if (value.startsWith('/') || value.includes('\\') || HAS_CONTROL_CHAR_PATTERN.test(value)) return false;
  return !value.split('/').some(segment => segment === '' || segment === '.' || segment === '..');
}

export function isAdvisoryObserverModel(value: unknown): value is string {
  if (typeof value !== 'string' || value.trim().length === 0) return false;
  if (Array.from(value).length > ADVISORY_MAX_MODEL_CHARS) return false;
  return !HAS_CONTROL_CHAR_PATTERN.test(value);
}

export function advisoryDigestShort12(digest: string): string {
  if (!isAdvisoryDigest(digest)) throw new Error('advisory_digest_invalid');
  return digest.slice(7, 19);
}

function stripSingleLineControl(value: string): string {
  return value.replace(/[\r\n\t]+/gu, ' ').replace(CONTROL_CHAR_PATTERN, '').replace(/\s+/gu, ' ').trim();
}

export function sanitizeAdvisoryField(value: string, maxChars: number): string {
  const lines = value.replace(/\r\n?/gu, '\n').split('\n').map(rawLine => {
    const line = rawLine.replace(/\t+/gu, ' ').replace(LINE_CONTROL_CHAR_PATTERN, '');
    if (/^\s*`{3,}[A-Za-z0-9_+-]*\s*$/u.test(line)) return '';
    return line.replace(/^\s*#+\s*/u, '').replace(/`{3,}/gu, ' ');
  });
  const collapsed = lines.join(' ').replace(/\s+/gu, ' ').trim();
  if (maxChars <= 0) return '';
  return Array.from(collapsed).slice(0, maxChars).join('').trimEnd();
}

function formatCard(input: AdvisoryCardInput, invariant: string, trigger: string, observed: string): string {
  const advisoryId = stripSingleLineControl(input.advisory_id);
  const path = stripSingleLineControl(input.path);
  const shortDigest = advisoryDigestShort12(input.content_digest);
  return [
    `${HEADER_PREFIX}${advisoryId}${HEADER_SUFFIX}`,
    `Subject: ${path} @ ${shortDigest}`,
    `Kind: ${input.kind}`,
    `Invariant: ${invariant}`,
    `Trigger: ${trigger}`,
    `Observed: ${observed}`,
  ].join('\n');
}

export function renderTrustedAdvisoryCard(input: AdvisoryCardInput): string {
  const fields: [string[], string[], string[]] = [
    Array.from(sanitizeAdvisoryField(input.invariant, ADVISORY_FIELD_LIMITS.invariant)),
    Array.from(sanitizeAdvisoryField(input.trigger, ADVISORY_FIELD_LIMITS.trigger)),
    Array.from(sanitizeAdvisoryField(input.observed, ADVISORY_FIELD_LIMITS.observed)),
  ];
  const full = formatCard(input, fields[0].join(''), fields[1].join(''), fields[2].join(''));
  if (utf8ByteLength(full) <= ADVISORY_MAX_RENDERED_CHARS) return full;

  const fixedBytes = utf8ByteLength(formatCard(input, '', '', ''));
  if (fixedBytes > ADVISORY_MAX_RENDERED_CHARS) throw new Error('advisory_card_overflow');

  // Keep UTF-8 byte length <= limit, which also bounds Unicode character count <= limit.
  const fieldBytes = [
    utf8ByteLength(fields[0].join('')),
    utf8ByteLength(fields[1].join('')),
    utf8ByteLength(fields[2].join('')),
  ];
  const budget = ADVISORY_MAX_RENDERED_CHARS - fixedBytes;
  while (fieldBytes[0]! + fieldBytes[1]! + fieldBytes[2]! > budget) {
    let target = 0;
    if (fieldBytes[1]! > fieldBytes[target]!) target = 1;
    if (fieldBytes[2]! > fieldBytes[target]!) target = 2;
    const removed = fields[target]!.pop();
    if (removed === undefined) break;
    fieldBytes[target]! -= utf8ByteLength(removed);
  }
  return formatCard(
    input,
    fields[0].join('').trimEnd(),
    fields[1].join('').trimEnd(),
    fields[2].join('').trimEnd(),
  );
}

export function renderTrustedAdvisoryBatch(items: readonly AdvisoryCardInput[]): RenderedAdvisoryBatch {
  if (items.length === 0) return { count: 0, rendered_context: null };
  const capped = items.slice(0, ADVISORY_MAX_CLAIMED);
  const first = renderTrustedAdvisoryCard(capped[0]!);
  if (capped.length === 1) return { count: 1, rendered_context: first };
  const second = renderTrustedAdvisoryCard(capped[1]!);
  const combined = `${first}\n\n${second}`;
  if (utf8ByteLength(combined) <= ADVISORY_MAX_RENDERED_CHARS) {
    return { count: 2, rendered_context: combined };
  }
  return { count: 1, rendered_context: first };
}

export function renderTrustedAdvisoryCards(items: readonly AdvisoryCardInput[]): string | null {
  return renderTrustedAdvisoryBatch(items).rendered_context;
}
