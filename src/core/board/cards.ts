/**
 * One card data format for every host-rendered card. Agents provide data, never
 * markup; hosts map each component to nsh-dev-ui and the CLI renders the same
 * data as text.
 */
import {
  QUESTION_CARD_KIND,
  QUESTION_CARD_PROTOCOL,
  type QuestionCardV1,
  type QuestionChoiceV1,
} from './attention-inbox/ask-question';

export const CARD_PROTOCOL = QUESTION_CARD_PROTOCOL;

export const CARD_COMPONENTS = [
  'DecisionPrompt',
  'PermissionGate',
  'PlanReview',
  'InlineTextDiff',
  'ArtifactCard',
] as const;

export type CardComponentV1 = typeof CARD_COMPONENTS[number];

export const CARD_KINDS = {
  DecisionPrompt: QUESTION_CARD_KIND,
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

/** Native result fields with no conversion to local page versions or permissions. */
type ArtifactValue = string | number | boolean | null;

export interface ClaudeArtifactSourceV1 {
  readonly url: string;
  readonly title?: string;
  readonly version?: ArtifactValue;
  readonly seq?: ArtifactValue;
  readonly updated?: ArtifactValue;
  readonly audience?: ArtifactValue;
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
  readonly claude_artifact?: ClaudeArtifactSourceV1;
}

export type CardV1 =
  | DecisionPromptCardV1
  | PermissionGateCardV1
  | PlanReviewCardV1
  | InlineTextDiffCardV1
  | ArtifactCardV1;

/** The CLI text rendering of every card component. Hosts use the same data with nsh-dev-ui components. */
export function renderCardText(card: CardV1): string {
  switch (card.component) {
    case 'DecisionPrompt': {
      const choices = card.choices.length === 0
        ? '(no card choices)'
        : card.choices.map(choice => `${choice.id}=${choice.label}`).join(', ');
      return [
        'DecisionPrompt',
        `Question ID: ${card.question_id}`,
        `Question: ${card.question}`,
        `Boundary: ${card.boundary}`,
        `Choices: ${choices}`,
        ...(card.status === 'open' ? [`Answer line: ${card.question_id} <answer>`] : []),
        `Status: ${card.status}`,
        `Answerable by card: ${card.answerable_by_card ? 'yes' : 'no'}`,
        `Selected choice: ${card.selected_choice_id ?? '(none)'}`,
      ].join('\n');
    }
    case 'PermissionGate': {
      const details = card.details.length === 0
        ? []
        : ['Details:', ...card.details.map(detail => `  ${detail.label}: ${detail.value}`)];
      return [
        'PermissionGate',
        `Request ID: ${card.request_id}`,
        `Action: ${card.action}`,
        `Resource: ${card.resource}`,
        `Reason: ${card.reason}`,
        `Status: ${card.status}`,
        ...details,
      ].join('\n');
    }
    case 'PlanReview':
      return [
        'PlanReview',
        `Plan ID: ${card.plan_id}`,
        `Title: ${card.title}`,
        `Summary: ${card.summary}`,
        `Status: ${card.status}`,
        'Steps:',
        ...card.steps.map((step, index) => `  ${index + 1}. [${step.id}] ${step.title}: ${step.detail}`),
      ].join('\n');
    case 'InlineTextDiff': {
      const lines = [`InlineTextDiff`, `Change ID: ${card.change_id}`, `Path: ${card.path}`, `Changes: +${card.additions} -${card.deletions}`];
      for (const hunk of card.hunks) {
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
        `Artifact ID: ${card.artifact_id}`,
        `Title: ${card.title}`,
        `Version: ${card.version}`,
        `Media Type: ${card.media_type}`,
        `Size: ${card.size_bytes} bytes`,
        `SHA-256: ${card.sha256}`,
        `Path: ${card.path}`,
      ].join('\n');
  }
}
