/**
 * The plan block: one fenced JSON block in the newest `repo-harness plan`
 * comment on a parent issue. The coordinator is its only writer. GitHub owns
 * membership (sub-issues), dependencies (blocked-by) and tier (labels); the
 * block holds only what GitHub has no field for.
 */
import { GITHUB_REPOSITORY } from './github-repository';

export const PLAN_BLOCK_PROTOCOL = 3 as const;
export const PLAN_BLOCK_KIND = 'repo-harness.plan' as const;
/** The first line of a plan comment; `board.ts` and `board dispatch` read the newest one (`templates.md`, plan). */
export const PLAN_COMMENT_HEADER = 'repo-harness plan' as const;

/** The fields of one `plan` comment, as `templates.md` names them. `rh board post plan` renders them. */
export interface PlanCommentFieldsV1 {
  /** The comment URL of the coordinator claim. */
  readonly coordinator: string;
  /** `<branch>@<sha>`, the base that the plan was written against. */
  readonly baseline: string;
  /** The plan comment URL that this plan replaces; null on the first plan of a thread. */
  readonly supersedes: string | null;
  /** Optional `advisor-plan` comment URL on this parent thread whose dispatch order this plan adopts. */
  readonly adopts?: string | null;
  readonly block: PlanBlockV3;
}

export interface PlanHoldV1 {
  readonly issue: number;
  /** The repository of `issue`; omitted for an issue of the parent repository, where the plan comment is. */
  readonly repository?: string;
  readonly reason: string;
}

/** One merge_order entry: one issue, or a bundle unit of two or more issues that one seat, one worktree and one pull request take. */
export type PlanOrderEntryV3 = number | readonly number[];

export interface PlanBlockV3 {
  readonly protocol: typeof PLAN_BLOCK_PROTOCOL;
  readonly kind: typeof PLAN_BLOCK_KIND;
  /** The units in merge order. It is the only authority for bundle membership; an issue appears once. */
  readonly merge_order: readonly PlanOrderEntryV3[];
  readonly holds: readonly PlanHoldV1[];
  /** The most worker seats that run at the same time. */
  readonly seat_limits: { readonly worker: number };
}

export class PlanBlockError extends Error {
  constructor(message: string) {
    super(`plan block invalid: ${message}`);
    this.name = 'PlanBlockError';
  }
}

const FENCE = /^```json[ \t]*\n([\s\S]*?)\n```[ \t]*$/gmu;

function fail(message: string): never {
  throw new PlanBlockError(message);
}

function record(value: unknown, keys: readonly string[], label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(`${label} is not an object`);
  const actual = Object.keys(value).sort().join(',');
  if (actual !== [...keys].sort().join(',')) fail(`${label} fields are ${actual}, expected ${[...keys].sort().join(',')}`);
  return value as Record<string, unknown>;
}

function issueNumber(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) fail(`${label} is not an issue number`);
  return value as number;
}

function mergeOrder(value: unknown): PlanOrderEntryV3[] {
  if (!Array.isArray(value)) fail('merge_order is not an array');
  const entries = value.map((entry, index): PlanOrderEntryV3 => {
    if (!Array.isArray(entry)) return issueNumber(entry, `merge_order[${index}]`);
    if (entry.length < 2) fail(`merge_order[${index}] is a unit of ${entry.length} issues; a unit has two or more`);
    return Object.freeze(entry.map((member, position) => issueNumber(member, `merge_order[${index}][${position}]`)));
  });
  const issues = entries.flat();
  if (new Set(issues).size !== issues.length) fail('merge_order repeats an issue');
  return entries;
}

/** Protocol and kind are checked first, so an unknown block is refused before any field is read. */
export function decodePlanBlockValue(value: unknown): PlanBlockV3 {
  const head = typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
  if (head.protocol !== PLAN_BLOCK_PROTOCOL) fail(`unsupported protocol ${JSON.stringify(head.protocol)}; repost plan with rh board post plan`);
  if (head.kind !== PLAN_BLOCK_KIND) fail(`unsupported kind ${JSON.stringify(head.kind)}`);
  const block = record(value, ['protocol', 'kind', 'merge_order', 'holds', 'seat_limits'], 'plan block');
  const order = mergeOrder(block.merge_order);
  if (!Array.isArray(block.holds)) fail('holds is not an array');
  const holds = block.holds.map((entry, index): PlanHoldV1 => {
    const qualified = typeof entry === 'object' && entry !== null && 'repository' in entry;
    const hold = record(entry, qualified ? ['issue', 'repository', 'reason'] : ['issue', 'reason'], `holds[${index}]`);
    if (typeof hold.reason !== 'string' || hold.reason.trim() === '') fail(`holds[${index}].reason is empty`);
    const issue = issueNumber(hold.issue, `holds[${index}].issue`);
    if (!qualified) return Object.freeze({ issue, reason: hold.reason });
    if (typeof hold.repository !== 'string' || !GITHUB_REPOSITORY.test(hold.repository)) fail(`holds[${index}].repository is not <owner>/<repo>`);
    return Object.freeze({ issue, repository: hold.repository, reason: hold.reason });
  });
  if (new Set(holds.map(hold => `${hold.repository?.toLowerCase() ?? ''}#${hold.issue}`)).size !== holds.length) fail('holds repeats an issue');
  const limits = record(block.seat_limits, ['worker'], 'seat_limits');
  return Object.freeze({
    protocol: PLAN_BLOCK_PROTOCOL,
    kind: PLAN_BLOCK_KIND,
    merge_order: Object.freeze(order),
    holds: Object.freeze(holds),
    seat_limits: Object.freeze({ worker: issueNumber(limits.worker, 'seat_limits.worker') }),
  });
}

/** The comment must hold exactly one fenced `json` block. */
export function decodePlanBlock(commentBody: string): PlanBlockV3 {
  const blocks = [...commentBody.replace(/\r\n/gu, '\n').matchAll(FENCE)];
  if (blocks.length !== 1) fail(`the plan comment has ${blocks.length} fenced json blocks, expected 1`);
  let value: unknown;
  try {
    value = JSON.parse(blocks[0]![1]!);
  } catch {
    fail('the fenced block is not JSON');
  }
  return decodePlanBlockValue(value);
}

/**
 * The block as the board of `boardRepository` reads it. A hold without `repository` names an issue of the parent repository.
 * Only holds of `boardRepository` stay, as bare issue numbers, so every board reader keys holds by board issue number.
 */
export function boardPlanBlock(block: PlanBlockV3, parentRepository: string, boardRepository: string): PlanBlockV3 {
  const holds = block.holds
    .filter(hold => (hold.repository ?? parentRepository).toLowerCase() === boardRepository.toLowerCase())
    .map(({ issue, reason }) => Object.freeze({ issue, reason }));
  return Object.freeze({ ...block, holds: Object.freeze(holds) });
}

/** The units of the merge order: a single issue is a unit of one. */
export function planOrderUnits(block: PlanBlockV3): readonly (readonly number[])[] {
  return block.merge_order.map(entry => (typeof entry === 'number' ? [entry] : entry));
}

/** The issues of the merge order, in order. */
export function planOrderIssues(block: PlanBlockV3): readonly number[] {
  return block.merge_order.flat();
}

/** Every issue that the block names. */
export function planIssues(block: PlanBlockV3): ReadonlySet<number> {
  return new Set([...planOrderIssues(block), ...block.holds.map(hold => hold.issue)]);
}

/** The plan comment of these fields: the header, the field lines, then exactly one fenced block. */
export function renderPlanComment(fields: PlanCommentFieldsV1): string {
  return [
    PLAN_COMMENT_HEADER,
    `Coordinator: ${fields.coordinator}`,
    `Baseline: ${fields.baseline}`,
    ...(fields.supersedes === null ? [] : [`Supersedes: ${fields.supersedes}`]),
    ...(fields.adopts == null ? [] : [`Adopts: ${fields.adopts}`]),
    '', '```json', JSON.stringify(fields.block), '```',
  ].join('\n');
}

/** Canonical sorted deduplicated member-set key (`a,b`) for comparing plan units and advisor-plan subject lists. */
export function canonicalSubjectKey(numbers: readonly number[]): string {
  return [...new Set(numbers)].sort((left, right) => left - right).join(',');
}

/** Parse leading subject issue reference(s) (`#N` or `[#a, #b]` / `[[#a, #b]]`) and whether explanatory reason text follows. */
export function parsePlanEntrySubject(line: string): { readonly subjects: readonly number[]; readonly has_reason: boolean } {
  const trimmed = line.trim().replace(/^(?:[-*]|\d+\.)\s+/u, '');
  const bundleMatch = /^\[+\s*(#[1-9][0-9]*(?:\s*(?:,|\+|&)\s*#[1-9][0-9]*)*)\s*\]+/u.exec(trimmed);
  let subjectSlice = '';
  let rest = '';
  if (bundleMatch !== null) {
    subjectSlice = bundleMatch[1]!;
    rest = trimmed.slice(bundleMatch[0].length);
  } else {
    const leadMatch = /^(#[1-9][0-9]*(?:\s*(?:,|\+|&)\s*#[1-9][0-9]*)*)(?=$|[\s:;—–\-()[\]])/u.exec(trimmed);
    if (leadMatch === null) return { subjects: [], has_reason: false };
    subjectSlice = leadMatch[1]!;
    rest = trimmed.slice(leadMatch[0].length);
  }
  const subjects = [...subjectSlice.matchAll(/#([1-9][0-9]*)/gu)].map(match => Number(match[1]));
  const cleanedReason = rest.replace(/[\s:;\-—–()[\]]+/gu, '');
  return { subjects, has_reason: cleanedReason.length > 0 };
}
