// Public contract of the direction board route. The board is the body of the one
// open issue with the label below. The route serves that text unchanged: the text
// is the authority, and the view derives its drawing from it.

import { decodeReaders } from '../evidence/decode-readers';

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

export interface DirectionSnapshotV1 {
  readonly protocol: 1;
  readonly kind: typeof OPERATOR_DIRECTION_KIND;
  readonly repository_id: string;
  /** When the collector read the issue. */
  readonly collected_at: string;
  readonly issue: {
    readonly number: number;
    readonly title: string;
    readonly url: string;
    readonly updated_at: string;
    /** The board text, as GitHub returned it. */
    readonly body: string;
  };
}

const REPOSITORY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const ISO_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/u;
const ISSUE_URL = /^https:\/\/github\.com\/[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}\/issues\/([1-9][0-9]{0,9})$/u;
/** GitHub's own limit of an issue body, in characters. */
const BODY_LIMIT = 65_536;
const TITLE = /^[^\x00-\x1f\x7f]{1,1024}$/u;

export function directionRoutePath(repositoryId: string): string {
  return `/api/v1/repositories/${encodeURIComponent(repositoryId)}/direction`;
}

export function decodeDirectionSnapshot(value: unknown): DirectionSnapshotV1 {
  const fail = (what: string): never => { throw new Error(`direction snapshot invalid: ${what}`); };
  const { obj, count, match } = decodeReaders(fail);
  const v = obj(value, ['protocol', 'kind', 'repository_id', 'collected_at', 'issue'], 'snapshot');
  if (v.protocol !== 1 || v.kind !== OPERATOR_DIRECTION_KIND) fail('protocol');
  match(v.repository_id, REPOSITORY_ID, 'repository_id');
  match(v.collected_at, ISO_TIME, 'collected_at');
  const issue = obj(v.issue, ['number', 'title', 'url', 'updated_at', 'body'], 'issue');
  const number = count(issue.number, 'number');
  match(issue.title, TITLE, 'title');
  if (ISSUE_URL.exec(match(issue.url, ISSUE_URL, 'url'))![1] !== String(number)) fail('url');
  match(issue.updated_at, ISO_TIME, 'updated_at');
  if (typeof issue.body !== 'string' || [...issue.body].length > BODY_LIMIT) fail('body');
  return value as DirectionSnapshotV1;
}
