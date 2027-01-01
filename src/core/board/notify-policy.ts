import { pathHighHits } from './acceptance-gate/hazards';
import { holdRecordMatchesIssues, ownerParkRequirements, type BoardMergeHoldV1, type MergeHoldRepositoryContextV1 } from './merge-hold';
import { isOwnerParkCategory, type OwnerParkCategory } from './owner-park';
import { BoardSourceError } from './source';

export const OWNER_DIGEST_EVENT_KIND = 'owner.digest' as const;
export const MERGE_OUTCOME_UNKNOWN_EVENT_KIND = 'merge.outcome_unknown' as const;
export const ATTENTION_FINDING_EVENT_KIND = 'attention.finding' as const;

export const DISCORD_MAX_CONTENT_CHARS = 2000;
export const TELEGRAM_MAX_TEXT_CHARS = 4096;

export type HumanChannelNotifyInputV1 =
  | {
      readonly kind: typeof ATTENTION_FINDING_EVENT_KIND;
      readonly priority: 'P0' | 'P1' | 'P2' | 'P3';
      readonly is_new: boolean;
      readonly touches_i1_or_i2?: boolean;
      readonly owner_notice?: boolean;
    }
  | {
      readonly kind: typeof MERGE_OUTCOME_UNKNOWN_EVENT_KIND;
    }
  | {
      readonly kind: 'agent.blocked';
      readonly blocked_kind: string | null;
      readonly owner_park_category?: OwnerParkCategory | null;
      readonly touches_i1_or_i2?: boolean;
    }
  | {
      readonly kind: typeof OWNER_DIGEST_EVENT_KIND;
      readonly item_count: number;
    };

export interface BlockedBoardContextV1 {
  readonly owner_park_category: OwnerParkCategory | null;
  readonly touches_i1_or_i2: boolean;
}

const OWNER_IMMEDIATE_BLOCKED_KINDS: ReadonlySet<string> = new Set([
  'high_security_uncertain',
  'deployment_request',
  'owner_question',
  'owner_park',
  'security_i1',
  'security_i2',
  'i1',
  'i2',
]);

const I1_I2_HIGH_SIGNALS: ReadonlySet<string> = new Set(['secrets', 'deletion']);
const PARK_CATEGORY_PRECEDENCE: readonly OwnerParkCategory[] = Object.freeze([
  'high_security_uncertain',
  'deployment_request',
  'owner_question',
]);

function splitLongLine(line: string, maxChars: number): string[] {
  const parts: string[] = [];
  let rest = line;
  while (rest.length > maxChars) {
    let splitAt = rest.lastIndexOf(' ', maxChars);
    if (splitAt <= 0 || rest.slice(0, splitAt).trim().length === 0) splitAt = maxChars;
    if (splitAt > 1 && splitAt < rest.length) {
      const prev = rest.charCodeAt(splitAt - 1);
      const next = rest.charCodeAt(splitAt);
      if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
        splitAt -= 1;
      }
    }
    const head = rest.slice(0, splitAt).trimEnd();
    parts.push(head.length > 0 ? head : rest.slice(0, splitAt));
    rest = rest.slice(splitAt).trimStart();
  }
  if (rest.length > 0) parts.push(rest);
  return parts;
}

function splitBlockByLines(block: string, maxChars: number): string[] {
  const chunks: string[] = [];
  let current = '';
  for (const line of block.split('\n')) {
    const pieces = line.length <= maxChars ? [line] : splitLongLine(line, maxChars);
    for (const piece of pieces) {
      if (current.length === 0) {
        current = piece;
      } else if (current.length + 1 + piece.length <= maxChars) {
        current = `${current}\n${piece}`;
      } else {
        chunks.push(current);
        current = piece;
      }
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/** Split human-channel text (Discord <= 2000 chars, Telegram <= 4096 chars) cleanly along logical boundaries. */
export function splitHumanChannelText(text: string, maxChars: number): readonly string[] {
  if (!Number.isSafeInteger(maxChars) || maxChars < 1) {
    throw new RangeError(`maxChars must be a positive integer: ${String(maxChars)}`);
  }
  if (text.length <= maxChars) return Object.freeze([text]);
  const lines = text.split('\n');
  const blocks: string[] = [];
  let blockLines: string[] = [];
  for (const line of lines) {
    const isContinuation = blockLines.length > 0 && /^\s+/u.test(line);
    if (isContinuation) {
      blockLines.push(line);
    } else {
      if (blockLines.length > 0) blocks.push(blockLines.join('\n'));
      blockLines = [line];
    }
  }
  if (blockLines.length > 0) blocks.push(blockLines.join('\n'));

  const chunks: string[] = [];
  let current = '';
  for (const block of blocks) {
    if (block.length > maxChars) {
      if (current.length > 0) {
        chunks.push(current);
        current = '';
      }
      chunks.push(...splitBlockByLines(block, maxChars));
      continue;
    }
    if (current.length === 0) {
      current = block;
    } else if (current.length + 1 + block.length <= maxChars) {
      current = `${current}\n${block}`;
    } else {
      chunks.push(current);
      current = block;
    }
  }
  if (current.length > 0) chunks.push(current);
  return Object.freeze(chunks);
}

/** Human-channel immediate-push gate (`Slack`, `Discord`, `Telegram`). */
export function shouldNotifyHumanChannel(input: HumanChannelNotifyInputV1): boolean {
  switch (input.kind) {
    case MERGE_OUTCOME_UNKNOWN_EVENT_KIND:
      return true;
    case ATTENTION_FINDING_EVENT_KIND:
      if (!input.is_new) return false;
      if (input.priority === 'P0' || input.owner_notice === true) return true;
      return input.priority === 'P1' && input.touches_i1_or_i2 === true;
    case 'agent.blocked': {
      if (input.touches_i1_or_i2 === true) return true;
      if (input.owner_park_category != null && isOwnerParkCategory(input.owner_park_category)) return true;
      if (typeof input.blocked_kind === 'string' && OWNER_IMMEDIATE_BLOCKED_KINDS.has(input.blocked_kind.trim().toLowerCase())) {
        return true;
      }
      return false;
    }
    case OWNER_DIGEST_EVENT_KIND:
      return Number.isSafeInteger(input.item_count) && input.item_count > 0;
  }
}

function hasCredentialLabel(labels: readonly string[] | undefined): boolean {
  return labels?.some(label => label.trim().toLowerCase() === 'touches:credentials') ?? false;
}

function filesTouchI1OrI2(files: readonly string[] | null | undefined): boolean {
  if (files == null) return false;
  return pathHighHits(files).some(hit => I1_I2_HIGH_SIGNALS.has(hit.signal));
}

function prFilesTouchI1OrI2(files: readonly string[] | null | undefined): boolean {
  if (files == null) return false;
  return filesTouchI1OrI2(files)
    || ownerParkRequirements(files, false).some(park => park.category === 'high_security_uncertain');
}

function holdParkCategories(
  hold: BoardMergeHoldV1 | null | undefined,
  issueNumbers?: readonly number[],
  context?: MergeHoldRepositoryContextV1,
): OwnerParkCategory[] {
  if (hold == null || hold.status !== 'held') return [];
  const categories: OwnerParkCategory[] = [];
  for (const record of hold.holds) {
    if (record.park === undefined) continue;
    if (record.issues !== null && issueNumbers !== undefined) {
      if (context === undefined) {
        throw new BoardSourceError('repository is required to match a scoped parent merge hold');
      }
      if (!holdRecordMatchesIssues(record, issueNumbers, context)) continue;
    }
    categories.push(record.park.category);
  }
  return categories;
}

/** Sanitize `owner/name` into a valid `botEvent` repository name (no slashes; null when invalid). */
export function notifyEventRepositoryName(repository: string): string | null {
  const leaf = repository.includes('/') ? repository.slice(repository.lastIndexOf('/') + 1) : repository;
  return /^[\w.-]{1,128}$/u.test(leaf) ? leaf : null;
}

/** Build the dotted `merge.outcome_unknown` notify event payload when publication merge exits 5. */
export function buildMergeOutcomeUnknownNotifyEvent(input: {
  readonly repository: string;
  readonly pr: number;
  readonly parent?: number | null;
  readonly message: string;
}): {
  readonly repository: string | null;
  readonly kind: typeof MERGE_OUTCOME_UNKNOWN_EVENT_KIND;
  readonly data: Record<string, unknown>;
  readonly text: string;
} {
  return {
    repository: notifyEventRepositoryName(input.repository),
    kind: MERGE_OUTCOME_UNKNOWN_EVENT_KIND,
    data: {
      repository: input.repository,
      pr: input.pr,
      ...(input.parent != null ? { parent: input.parent } : {}),
      error: 'merge_outcome_unknown',
      message: input.message,
    },
    text: `P0 merge_outcome_unknown (${input.repository} PR #${input.pr}${input.parent != null ? `, parent #${input.parent}` : ''}): ${input.message}. Stop and inspect on GitHub before any retry.`,
  };
}

/** Pure board-derived classification for an `agent.blocked` turn. */
export function classifyBoardBlockedContext(input: {
  readonly pr_hold?: BoardMergeHoldV1 | null;
  readonly pr_files?: readonly string[] | null;
  readonly pr_labels?: readonly string[];
  readonly issue_holds?: readonly (BoardMergeHoldV1 | null | undefined)[];
  readonly issue_labels?: readonly string[];
  readonly parent_hold?: BoardMergeHoldV1 | null;
  readonly issue_numbers?: readonly number[];
  readonly repository?: string;
  readonly parent_repository?: string;
}): BlockedBoardContextV1 | null {
  const holdContext = input.repository === undefined
    ? undefined
    : { parentRepository: input.parent_repository ?? input.repository, boardRepository: input.repository };
  const categories = new Set<OwnerParkCategory>([
    ...holdParkCategories(input.pr_hold),
    ...(input.issue_holds ?? []).flatMap(hold => holdParkCategories(hold)),
    ...holdParkCategories(input.parent_hold, input.issue_numbers, holdContext),
  ]);
  const touchesCredentials = hasCredentialLabel(input.pr_labels) || hasCredentialLabel(input.issue_labels);
  const touchesI1OrI2 = touchesCredentials
    || categories.has('high_security_uncertain')
    || prFilesTouchI1OrI2(input.pr_files);
  const ownerParkCategory = PARK_CATEGORY_PRECEDENCE.find(category => categories.has(category)) ?? null;
  if (ownerParkCategory === null && !touchesI1OrI2) return null;
  return Object.freeze({
    owner_park_category: ownerParkCategory,
    touches_i1_or_i2: touchesI1OrI2,
  });
}
