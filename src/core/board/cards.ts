/**
 * One card data format for every host-rendered card. Agents provide data, never
 * markup; hosts map each component to nsh-dev-ui and the CLI renders the same
 * data as text.
 */
import type { QuestionCardV1, QuestionChoiceV1 } from '../board/attention-inbox/ask-question';

export const CARD_PROTOCOL = 1 as const;

export const CARD_COMPONENTS = [
  'DecisionPrompt',
  'PermissionGate',
  'PlanReview',
  'InlineTextDiff',
  'ArtifactCard',
] as const;

export type CardComponentV1 = typeof CARD_COMPONENTS[number];

export const CARD_KINDS = {
  DecisionPrompt: 'repo-harness.question-card',
  PermissionGate: 'repo-harness.permission-gate-card',
  PlanReview: 'repo-harness.plan-review-card',
  InlineTextDiff: 'repo-harness.inline-text-diff-card',
  ArtifactCard: 'repo-harness.artifact-card',
} as const;

export type CardKindV1 = typeof CARD_KINDS[CardComponentV1];

export type CardChoiceV1 = QuestionChoiceV1;

/** The question card of `rh ask` is the DecisionPrompt member of this format. */
export type DecisionPromptCardV1 = QuestionCardV1;

export interface CardDetailV1 {
  readonly label: string;
  readonly value: string;
}

export type PermissionGateStatusV1 = 'pending' | 'approved' | 'denied';

export interface PermissionGateCardV1 {
  readonly protocol: typeof CARD_PROTOCOL;
  readonly kind: typeof CARD_KINDS.PermissionGate;
  readonly component: 'PermissionGate';
  readonly request_id: string;
  readonly action: string;
  readonly resource: string;
  readonly reason: string;
  readonly details: readonly CardDetailV1[];
  readonly status: PermissionGateStatusV1;
}

export interface PlanReviewStepV1 {
  readonly id: string;
  readonly title: string;
  readonly detail: string;
}

export type PlanReviewStatusV1 = 'pending' | 'approved' | 'rejected';

export interface PlanReviewCardV1 {
  readonly protocol: typeof CARD_PROTOCOL;
  readonly kind: typeof CARD_KINDS.PlanReview;
  readonly component: 'PlanReview';
  readonly plan_id: string;
  readonly title: string;
  readonly summary: string;
  readonly steps: readonly PlanReviewStepV1[];
  readonly status: PlanReviewStatusV1;
}

export type InlineTextDiffLineKindV1 = 'context' | 'add' | 'remove';

export interface InlineTextDiffLineV1 {
  readonly kind: InlineTextDiffLineKindV1;
  readonly text: string;
}

export interface InlineTextDiffHunkV1 {
  readonly header: string;
  readonly lines: readonly InlineTextDiffLineV1[];
}

export interface InlineTextDiffCardV1 {
  readonly protocol: typeof CARD_PROTOCOL;
  readonly kind: typeof CARD_KINDS.InlineTextDiff;
  readonly component: 'InlineTextDiff';
  readonly change_id: string;
  readonly path: string;
  readonly hunks: readonly InlineTextDiffHunkV1[];
  readonly additions: number;
  readonly deletions: number;
}

export interface ArtifactCardV1 {
  readonly protocol: typeof CARD_PROTOCOL;
  readonly kind: typeof CARD_KINDS.ArtifactCard;
  readonly component: 'ArtifactCard';
  readonly artifact_id: string;
  readonly title: string;
  readonly version: number;
  readonly media_type: 'text/html';
  readonly size_bytes: number;
  readonly sha256: string;
  readonly path: string;
}

export type CardV1 =
  | DecisionPromptCardV1
  | PermissionGateCardV1
  | PlanReviewCardV1
  | InlineTextDiffCardV1
  | ArtifactCardV1;

export class CardError extends Error {
  readonly code = 'card_invalid' as const;
  constructor(message: string) {
    super(message);
    this.name = 'CardError';
  }
}

type RecordValue = Record<string, unknown>;

function invalid(message: string): never {
  throw new CardError(message);
}

function isRecord(value: unknown): value is RecordValue {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function exactKeys(record: RecordValue, keys: readonly string[], label: string): void {
  const actual = Object.keys(record).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    invalid(`${label} has an unexpected shape`);
  }
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') invalid(`${field} must be a non-empty string`);
  return value;
}

function identifier(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value)) {
    invalid(`${field} must be an identifier`);
  }
  return value;
}

function nonNegativeInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    invalid(`${field} must be a non-negative integer`);
  }
  return value;
}

function positiveInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    invalid(`${field} must be a positive integer`);
  }
  return value;
}

function array(value: unknown, field: string): readonly unknown[] {
  if (!Array.isArray(value)) invalid(`${field} must be an array`);
  return value;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], field: string): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    invalid(`${field} must be one of ${allowed.join(', ')}`);
  }
  return value as T;
}

function decodeChoice(value: unknown, index: number): CardChoiceV1 {
  if (!isRecord(value)) invalid(`choices[${index}] must be an object`);
  exactKeys(value, ['id', 'label'], `choices[${index}]`);
  return Object.freeze({
    id: identifier(value.id, `choices[${index}].id`),
    label: text(value.label, `choices[${index}].label`),
  });
}

function decodeDecisionPrompt(record: RecordValue): DecisionPromptCardV1 {
  exactKeys(record, [
    'protocol', 'kind', 'component', 'question_id', 'repository_id', 'thread_id', 'issue',
    'question', 'boundary', 'choices', 'answerable_by_card', 'status', 'selected_choice_id',
  ], 'DecisionPrompt');
  const choices = array(record.choices, 'choices').map(decodeChoice);
  if (choices.length > 20) invalid('DecisionPrompt has more than 20 choices');
  if (typeof record.answerable_by_card !== 'boolean') invalid('answerable_by_card must be a boolean');
  if (record.issue !== null && (typeof record.issue !== 'number' || !Number.isSafeInteger(record.issue) || record.issue < 1)) {
    invalid('issue must be null or a positive integer');
  }
  const selected = record.selected_choice_id;
  if (selected !== null && (typeof selected !== 'string' || !choices.some(choice => choice.id === selected))) {
    invalid('selected_choice_id must be null or a choice id');
  }
  return Object.freeze({
    protocol: CARD_PROTOCOL,
    kind: CARD_KINDS.DecisionPrompt,
    component: 'DecisionPrompt',
    question_id: identifier(record.question_id, 'question_id'),
    repository_id: text(record.repository_id, 'repository_id'),
    thread_id: text(record.thread_id, 'thread_id'),
    issue: record.issue as number | null,
    question: text(record.question, 'question'),
    boundary: oneOf(record.boundary, ['ordinary', 'i1', 'i2', 'wider_scope', 'release', 'deployment'] as const, 'boundary'),
    choices: Object.freeze(choices),
    answerable_by_card: record.answerable_by_card,
    status: oneOf(record.status, ['open', 'answered'] as const, 'status'),
    selected_choice_id: selected as string | null,
  });
}

function decodePermissionGate(record: RecordValue): PermissionGateCardV1 {
  exactKeys(record, ['protocol', 'kind', 'component', 'request_id', 'action', 'resource', 'reason', 'details', 'status'], 'PermissionGate');
  const details = array(record.details, 'details').map((value, index) => {
    if (!isRecord(value)) invalid(`details[${index}] must be an object`);
    exactKeys(value, ['label', 'value'], `details[${index}]`);
    return Object.freeze({
      label: text(value.label, `details[${index}].label`),
      value: text(value.value, `details[${index}].value`),
    });
  });
  return Object.freeze({
    protocol: CARD_PROTOCOL,
    kind: CARD_KINDS.PermissionGate,
    component: 'PermissionGate',
    request_id: identifier(record.request_id, 'request_id'),
    action: text(record.action, 'action'),
    resource: text(record.resource, 'resource'),
    reason: text(record.reason, 'reason'),
    details: Object.freeze(details),
    status: oneOf(record.status, ['pending', 'approved', 'denied'] as const, 'status'),
  });
}

function decodePlanReview(record: RecordValue): PlanReviewCardV1 {
  exactKeys(record, ['protocol', 'kind', 'component', 'plan_id', 'title', 'summary', 'steps', 'status'], 'PlanReview');
  const steps = array(record.steps, 'steps').map((value, index) => {
    if (!isRecord(value)) invalid(`steps[${index}] must be an object`);
    exactKeys(value, ['id', 'title', 'detail'], `steps[${index}]`);
    return Object.freeze({
      id: identifier(value.id, `steps[${index}].id`),
      title: text(value.title, `steps[${index}].title`),
      detail: text(value.detail, `steps[${index}].detail`),
    });
  });
  return Object.freeze({
    protocol: CARD_PROTOCOL,
    kind: CARD_KINDS.PlanReview,
    component: 'PlanReview',
    plan_id: identifier(record.plan_id, 'plan_id'),
    title: text(record.title, 'title'),
    summary: text(record.summary, 'summary'),
    steps: Object.freeze(steps),
    status: oneOf(record.status, ['pending', 'approved', 'rejected'] as const, 'status'),
  });
}

function decodeInlineTextDiff(record: RecordValue): InlineTextDiffCardV1 {
  exactKeys(record, ['protocol', 'kind', 'component', 'change_id', 'path', 'hunks', 'additions', 'deletions'], 'InlineTextDiff');
  const hunks = array(record.hunks, 'hunks').map((value, index) => {
    if (!isRecord(value)) invalid(`hunks[${index}] must be an object`);
    exactKeys(value, ['header', 'lines'], `hunks[${index}]`);
    const lines = array(value.lines, `hunks[${index}].lines`).map((line, lineIndex) => {
      if (!isRecord(line)) invalid(`hunks[${index}].lines[${lineIndex}] must be an object`);
      exactKeys(line, ['kind', 'text'], `hunks[${index}].lines[${lineIndex}]`);
      if (typeof line.text !== 'string') invalid(`hunks[${index}].lines[${lineIndex}].text must be a string`);
      return Object.freeze({
        kind: oneOf(line.kind, ['context', 'add', 'remove'] as const, `hunks[${index}].lines[${lineIndex}].kind`),
        text: line.text,
      });
    });
    return Object.freeze({
      header: text(value.header, `hunks[${index}].header`),
      lines: Object.freeze(lines),
    });
  });
  return Object.freeze({
    protocol: CARD_PROTOCOL,
    kind: CARD_KINDS.InlineTextDiff,
    component: 'InlineTextDiff',
    change_id: identifier(record.change_id, 'change_id'),
    path: text(record.path, 'path'),
    hunks: Object.freeze(hunks),
    additions: nonNegativeInteger(record.additions, 'additions'),
    deletions: nonNegativeInteger(record.deletions, 'deletions'),
  });
}

function decodeArtifactCard(record: RecordValue): ArtifactCardV1 {
  exactKeys(record, ['protocol', 'kind', 'component', 'artifact_id', 'title', 'version', 'media_type', 'size_bytes', 'sha256', 'path'], 'ArtifactCard');
  if (record.media_type !== 'text/html') invalid('media_type must be text/html');
  if (typeof record.sha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(record.sha256)) invalid('sha256 must be 64 lowercase hex characters');
  const path = text(record.path, 'path');
  if (path.startsWith('/') || path.startsWith('\\') || /^[A-Za-z]:[\\/]/u.test(path) || path.split(/[\\/]/u).includes('..')) {
    invalid('path must stay inside the repository');
  }
  return Object.freeze({
    protocol: CARD_PROTOCOL,
    kind: CARD_KINDS.ArtifactCard,
    component: 'ArtifactCard',
    artifact_id: identifier(record.artifact_id, 'artifact_id'),
    title: text(record.title, 'title'),
    version: positiveInteger(record.version, 'version'),
    media_type: 'text/html',
    size_bytes: positiveInteger(record.size_bytes, 'size_bytes'),
    sha256: record.sha256,
    path,
  });
}

/** Validate and normalize one card from an agent or stored JSON. Refuses unknown fields. */
export function decodeCard(value: unknown): CardV1 {
  if (!isRecord(value)) invalid('card must be an object');
  if (value.protocol !== CARD_PROTOCOL) invalid('protocol must be 1');
  const component = oneOf(value.component, CARD_COMPONENTS, 'component');
  if (value.kind !== CARD_KINDS[component]) invalid(`kind must be ${CARD_KINDS[component]} for ${component}`);
  switch (component) {
    case 'DecisionPrompt': return decodeDecisionPrompt(value);
    case 'PermissionGate': return decodePermissionGate(value);
    case 'PlanReview': return decodePlanReview(value);
    case 'InlineTextDiff': return decodeInlineTextDiff(value);
    case 'ArtifactCard': return decodeArtifactCard(value);
  }
}

/** The CLI text rendering of every card component. Hosts use the same data with nsh-dev-ui components. */
export function renderCardText(card: CardV1): string {
  const decoded = decodeCard(card);
  switch (decoded.component) {
    case 'DecisionPrompt': {
      const choices = decoded.choices.length === 0
        ? '(no card choices)'
        : decoded.choices.map(choice => `${choice.id}=${choice.label}`).join(', ');
      return [
        'DecisionPrompt',
        `Question ID: ${decoded.question_id}`,
        `Question: ${decoded.question}`,
        `Boundary: ${decoded.boundary}`,
        `Choices: ${choices}`,
        `Status: ${decoded.status}`,
        `Answerable by card: ${decoded.answerable_by_card ? 'yes' : 'no'}`,
        `Selected choice: ${decoded.selected_choice_id ?? '(none)'}`,
      ].join('\n');
    }
    case 'PermissionGate': {
      const details = decoded.details.length === 0
        ? ''
        : [`Details:`, ...decoded.details.map(detail => `  ${detail.label}: ${detail.value}`)];
      return [
        'PermissionGate',
        `Request ID: ${decoded.request_id}`,
        `Action: ${decoded.action}`,
        `Resource: ${decoded.resource}`,
        `Reason: ${decoded.reason}`,
        `Status: ${decoded.status}`,
        ...details,
      ].join('\n');
    }
    case 'PlanReview':
      return [
        'PlanReview',
        `Plan ID: ${decoded.plan_id}`,
        `Title: ${decoded.title}`,
        `Summary: ${decoded.summary}`,
        `Status: ${decoded.status}`,
        'Steps:',
        ...decoded.steps.map((step, index) => `  ${index + 1}. [${step.id}] ${step.title}: ${step.detail}`),
      ].join('\n');
    case 'InlineTextDiff': {
      const lines = [`InlineTextDiff`, `Change ID: ${decoded.change_id}`, `Path: ${decoded.path}`, `Changes: +${decoded.additions} -${decoded.deletions}`];
      for (const hunk of decoded.hunks) {
        lines.push(`@@ ${hunk.header}`);
        for (const line of hunk.lines) {
          const prefix = line.kind === 'add' ? '+' : line.kind === 'remove' ? '-' : ' ';
          lines.push(`${prefix}${line.text}`);
        }
      }
      return lines.join('\n');
    }
    case 'ArtifactCard':
      return [
        'ArtifactCard',
        `Artifact ID: ${decoded.artifact_id}`,
        `Title: ${decoded.title}`,
        `Version: ${decoded.version}`,
        `Media Type: ${decoded.media_type}`,
        `Size: ${decoded.size_bytes} bytes`,
        `SHA-256: ${decoded.sha256}`,
        `Path: ${decoded.path}`,
      ].join('\n');
  }
}
