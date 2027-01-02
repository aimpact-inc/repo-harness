// Public contract of the direction board route. The board is the body of the one
// open issue with the label below. The route serves that text unchanged: the text
// is the authority, and the view derives its drawing from it.

import { decodeReaders } from '../evidence/decode-readers';
import type { BoardUnitWords } from './whiteboard-merge';

export const OPERATOR_DIRECTION_KIND = 'operator_direction' as const;
export const OPERATOR_DIRECTION_ROUTE = /^\/api\/v1\/repositories\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/direction$/u;
/** Only a person with triage rights can set a label, so the label names the board and an outsider's issue cannot. */
export const DIRECTION_BOARD_LABEL = 'whiteboard' as const;

/** Why a repository's board cannot be served. Each maps to one HTTP status in the route. */
export const DIRECTION_UNAVAILABLE_REASONS = [
  'direction_pending',
  'registry_unavailable',
  'repository_not_found',
  'github_unknown',
  'github_unavailable',
  'board_missing',
  'board_ambiguous',
  'direction_invalid',
] as const;
export type DirectionUnavailableReason = typeof DIRECTION_UNAVAILABLE_REASONS[number];

export interface DirectionIssue {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly updated_at: string;
  /** The board text: as GitHub returned it, or with the changes of this machine that GitHub does not have yet. */
  readonly body: string;
}

/**
 * `both_changed`: GitHub and this machine changed the same thing. `not_public`: the words hold something that must not be
 * public. `not_fit`: the board on GitHub has no place for them any more. `not_answered`: they are on the board here, and
 * GitHub did not say whether it has their report; the owner can explicitly send it again. `body_not_answered`: an unanswered body write is held until its exact submitted change is observed; never replayed.
 */
export const DIRECTION_LOCAL_CHOICE_KINDS = ['both_changed', 'not_public', 'not_fit', 'not_answered', 'body_not_answered'] as const;

/** Words of this machine that are not on the board. The owner keeps them or lets them go. */
export interface DirectionChoiceV1 {
  readonly id: string;
  readonly kind: typeof DIRECTION_LOCAL_CHOICE_KINDS[number];
  /** `goal`, `order`, `now`, `item` or `words`. */
  readonly unit: string;
  /** Null: that side took it off the board. */
  readonly mine: BoardUnitWords | null;
  readonly theirs: BoardUnitWords | null;
}

export interface DirectionSnapshotV1 {
  readonly protocol: 1;
  readonly kind: typeof OPERATOR_DIRECTION_KIND;
  readonly repository_id: string;
  /** When GitHub answered last. */
  readonly collected_at: string;
  readonly issue: DirectionIssue;
  /** What GitHub and this machine do not share yet; absent when they say the same. */
  readonly local?: { readonly waiting: number; readonly choices: readonly DirectionChoiceV1[] };
}

/** The owner takes one side of a choice. */
export const OPERATOR_DIRECTION_CHOICE_ROUTE = /^\/api\/v1\/repositories\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/direction\/choice$/u;

const REPOSITORY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const ISO_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/u;
const ISSUE_URL = /^https:\/\/github\.com\/[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}\/issues\/([1-9][0-9]{0,9})$/u;
/** GitHub's own limit of an issue body, in characters. */
const BODY_LIMIT = 65_536;
const TITLE = /^[^\x00-\x1f\x7f]{1,1024}$/u;

export function directionRoutePath(repositoryId: string): string {
  return `/api/v1/repositories/${encodeURIComponent(repositoryId)}/direction`;
}

export const directionChoiceRoutePath = (repositoryId: string) => `${directionRoutePath(repositoryId)}/choice`;

const fail = (what: string): never => { throw new Error(`direction snapshot invalid: ${what}`); };
const { obj, array, count, match, nullable, oneOf } = decodeReaders(fail);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export function decodeDirectionIssue(value: unknown): DirectionIssue {
  const issue = obj(value, ['number', 'title', 'url', 'updated_at', 'body'], 'issue');
  const number = count(issue.number, 'number');
  match(issue.title, TITLE, 'title');
  if (ISSUE_URL.exec(match(issue.url, ISSUE_URL, 'url'))![1] !== String(number)) fail('url');
  match(issue.updated_at, ISO_TIME, 'updated_at');
  if (typeof issue.body !== 'string' || [...issue.body].length > BODY_LIMIT) fail('body');
  return value as DirectionIssue;
}

function decodeWords(value: unknown): void {
  const words = obj(value, ['id', 'title', 'text', 'standing', 'parent'], 'words');
  for (const each of [words.id, words.title, words.parent]) if (each !== null && typeof each !== 'string') fail('words');
  if (typeof words.text !== 'string') fail('words text');
  nullable(words.standing, (standing) => oneOf(standing, ['owner', 'pm', 'assumed', 'open'], 'standing'));
}

export function decodeDirectionSnapshot(value: unknown): DirectionSnapshotV1 {
  const own = typeof value === 'object' && value !== null && 'local' in value;
  const v = obj(value, ['protocol', 'kind', 'repository_id', 'collected_at', 'issue', ...(own ? ['local'] : [])], 'snapshot');
  if (v.protocol !== 1 || v.kind !== OPERATOR_DIRECTION_KIND) fail('protocol');
  match(v.repository_id, REPOSITORY_ID, 'repository_id');
  match(v.collected_at, ISO_TIME, 'collected_at');
  decodeDirectionIssue(v.issue);
  if (own) {
    const local = obj(v.local, ['waiting', 'choices'], 'local');
    count(local.waiting, 'waiting');
    for (const each of array(local.choices, 'choices')) {
      const choice = obj(each, ['id', 'kind', 'unit', 'mine', 'theirs'], 'choice');
      match(choice.id, UUID, 'choice id');
      oneOf(choice.kind, DIRECTION_LOCAL_CHOICE_KINDS, 'choice kind');
      match(choice.unit, /^[a-z]{1,16}$/u, 'unit');
      nullable(choice.mine, decodeWords);
      nullable(choice.theirs, decodeWords);
    }
  }
  return value as DirectionSnapshotV1;
}

export interface DirectionChoiceInput {
  readonly choice: string;
  readonly keep: 'mine' | 'theirs';
}

export function decodeDirectionChoice(fields: Readonly<Record<string, unknown>>): DirectionChoiceInput {
  const { choice, keep } = obj(fields, ['choice', 'keep'], 'choice input');
  return { choice: match(choice, UUID, 'choice'), keep: oneOf(keep, ['mine', 'theirs'] as const, 'keep') };
}
