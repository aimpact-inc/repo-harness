import type { Nodes, PhrasingContent, RootContent } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { isParentLink, type BoardPathOwnerV1, type BoardPullRequestV1, type BoardV1 } from '../board-contract';
import { capabilityModuleId, extractIssueScopePaths, MODULE_LABEL_PREFIX, walkPositiveIssueMarkdown } from '../seats-dispatch/cluster';
import { DEFAULT_REVIEW_SCOPE_LINE_LIMIT, pathHighHits, pathHighTierHits } from './hazards';
import { planRefusal, prHasCommentHold, requiredCheckDetail } from './merge';
import { matchIssueReviewSection } from './review-input';
import { isDocumentationPath } from '../../ci/documentation-path';
import { sumScopeProductAdditions } from '../../ci/test-budget';
import { protectedPathMatches } from '../../publication/required-check-coverage';
import {
  isCloudOrigin,
  JOINT_DECISION_MARKER,
  WRITE_ACCESS,
  type BoardCommentPageV1,
} from '../source';

export type ReviewSkipReason = 'not_open' | 'draft' | 'ci_not_green' | 'accepted' | 'acceptance_unknown' | 'acceptance_check_missing' | 'scope_growth' | 'started' | 'launch_circuit_broken' | 'writer_family_unknown' | 'review_family_unavailable' | 'plan_hold' | 'plan_unavailable' | 'merge_hold' | 'review_round_cap';

const ACCEPTANCE_CHECK_HEADING = 'acceptance check';
const MODULE_SECTION_SEGMENT = /^(?:modules?(?:\s+and\s+files)?|architecture\s+slices?|模块(?:[与和]文件)?|架构切片)$/iu;
const MODULE_DECL_LINE_PREFIX = /^\s*(?:[-*•]\s*)?(?:module|architecture\s+slice|模块|架构切片)\s*[:：]/iu;
const DECLARED_MODULE_ID = /^[a-z0-9][a-z0-9-]{0,63}(?:\/[a-z0-9][a-z0-9-]{0,63})?$/u;
const CAPABILITY_ID_IN_TEXT = /\bcapability\.[a-z0-9-]+\.[a-z0-9-]+\b/gu;
const MODULE_DOC_IN_TEXT = /\bdocs\/architecture\/modules\/([a-z0-9-]+)\/([a-z0-9-]+)\.md\b/gu;
const MODULE_LINE_IN_TEXT = /^\s*(?:[-*•]\s*)?(?:module|模块)\s*[:：]\s*`?([^\s`,;]+)`?/gimu;
const CHECKLIST_ITEM_PREFIX = /^\[\s*([xX ])\s*\]\s+(.+)$/su;
const CHECKLIST_SEPARATOR = /\s+(?:—|–|--|-)\s+|\s+(?:—|–|--|-)\s*$/gu;
const QUALIFIED_BULLET_PREFIX = /^#([1-9][0-9]*)\s*(?:[:—–-]\s*|\s+)(.+)$/u;
const VISIBLE_EVIDENCE = /[\p{L}\p{N}]/u;
const DEFERRED_PREFIX = /\bdeferred\s*:/iu;
const OWNING_ISSUE_REF = /#[1-9][0-9]*/u;
const VERIFY_BULLET_PREFIX = /^(?:verify|验证)\s*:/iu;
const JOINT_DECISION_LINES = /\b(?:lines?|scope_line_limit|line[_ -]?limit|additions?)\b|\+\s*\d+|\bcap\b\s*[:=]?\s*\d+/iu;
const JOINT_DECISION_DENIAL = /\b(?:do\s+not|don't|does\s+not|doesn't|did\s+not|didn't|cannot|can't|can\s+not|must\s+not|mustn't|should\s+not|shouldn't|will\s+not|won't|would\s+not|wouldn't|may\s+not|shall\s+not|never|not\s+(?:approve|approved|approving|allow|allowed|allowing|authorize|authorized|authorizing|permit|permitted|permitting|accept|accepted|accepting|clear|cleared|clearing|waive|waived|waiving|expand|expanded|expanding|grow|grew|growing|add|added|adding|include|included|including|exceed|exceeded|exceeding)|reject(?:ed|s|ing)?|den(?:y|ied|ies|ying)|refuse(?:d|s|ing)?|forbid(?:s|den)?|forbade|disallow(?:ed|s|ing)?|withhold(?:s|ing)?|withheld|prohibit(?:ed|s|ing)?|exclud(?:e|ed|es|ing)|except(?:ed|ing)?)\b|(?:不批准|拒绝|不要|禁止|不得|不允许|不同意|排除)/iu;
const EXPLICIT_LINE_CAP = /(?:up\s+to|cap(?:\s+of|\s+to)?|max(?:imum)?(?:\s+of)?|at\s+most|<=|≤|(?:scope_line_limit|line[_ -]?limit)\s*(?:to|of|:|=))\s*[:=]?\s*\+?\s*(\d{1,3}(?:,\d{3})+|\d+)(?!(?:[A-Za-z0-9_/-]|\.(?=[A-Za-z0-9_/-])|:\d))/giu;
const GENERAL_LINE_COUNT = /(?<![#A-Za-z0-9_./-])(?:\+\s*)?(\d{1,3}(?:,\d{3})+|\d+)(?!(?:[A-Za-z0-9_/-]|\.(?=[A-Za-z0-9_/-])|:\d))/gu;
const MODULE_EXEMPT_ROOTS = ['tests/', 'docs/', '.archcontext/', 'dist/'] as const;
const GENERATED_FILE_SUFFIX = /\.generated\.[^/]+$/u;

const stripHtmlComments = (text: string): string => text.replace(/<!--[\s\S]*?(?:-->|$)/gu, '');

function inlineMarkdownText(nodes: readonly (PhrasingContent | Nodes)[]): string {
  const parts: string[] = [];
  const visit = (node: Nodes): void => {
    if (node.type === 'html') {
      const visible = stripHtmlComments(node.value);
      if (visible !== '') parts.push(visible);
      return;
    }
    if ('value' in node && typeof node.value === 'string') {
      parts.push(node.value);
      return;
    }
    if ('children' in node) {
      for (const child of node.children) visit(child);
    }
  };
  for (const node of nodes) visit(node);
  return stripHtmlComments(parts.join('')).replace(/\s+/gu, ' ').trim();
}

function allSectionContentNodes(
  markdown: string,
  matchesHeading: (heading: string) => boolean,
): { readonly found: boolean; readonly nodes: readonly RootContent[] } {
  const tree = fromMarkdown(markdown);
  let collectingDepth: number | null = null;
  let found = false;
  const collected: RootContent[] = [];
  for (const node of tree.children) {
    if (node.type === 'heading') {
      const text = inlineMarkdownText(node.children).toLowerCase();
      if (collectingDepth !== null && node.depth <= collectingDepth) {
        collectingDepth = null;
      }
      if (collectingDepth === null) {
        if (matchesHeading(text)) {
          collectingDepth = node.depth;
          found = true;
        }
        continue;
      }
      collected.push(node);
      continue;
    }
    if (collectingDepth !== null) collected.push(node);
  }
  return { found, nodes: collected };
}

function listItemPrimaryText(item: RootContent): string {
  if (item.type !== 'listItem') return '';
  return item.children
    .filter(child => child.type !== 'list')
    .map(child => inlineMarkdownText([child]))
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function topLevelUnorderedListItems(nodes: readonly RootContent[]): string[] {
  const items: string[] = [];
  for (const node of nodes) {
    if (node.type !== 'list' || node.ordered) continue;
    for (const item of node.children) {
      const text = listItemPrimaryText(item);
      if (text !== '') items.push(text);
    }
  }
  return items;
}

const normalizeAcceptanceBullet = (text: string): string => text.replace(/\s+/gu, ' ').trim().toLowerCase();

/** Extract top-level acceptance bullets across all matching `## Acceptance` / `## 验收` / `## Acceptance / 验收` sections. */
function extractIssueAcceptanceBullets(body: string): {
  readonly hasSection: boolean;
  readonly bullets: readonly { readonly raw: string; readonly normalized: string }[];
} {
  const { found, nodes } = allSectionContentNodes(body, heading => matchIssueReviewSection(heading) === 'Acceptance');
  if (!found) return { hasSection: false, bullets: [] };
  return {
    hasSection: true,
    bullets: topLevelUnorderedListItems(nodes)
      .filter(text => !VERIFY_BULLET_PREFIX.test(text))
      .map(raw => ({ raw, normalized: normalizeAcceptanceBullet(raw) })),
  };
}

interface ParsedChecklistItem {
  readonly checked: boolean;
  readonly bulletText: string;
  readonly normalizedBullet: string;
  readonly suffix: string;
  readonly qualifiedIssue: number | null;
  readonly unqualifiedNormalized: string;
}

function parsePrChecklistItems(
  prBody: string,
  knownBullets: ReadonlySet<string>,
): readonly ParsedChecklistItem[] | null {
  const { found, nodes } = allSectionContentNodes(prBody, heading => heading === ACCEPTANCE_CHECK_HEADING);
  if (!found) return null;
  const parsed: ParsedChecklistItem[] = [];
  for (const rawItem of topLevelUnorderedListItems(nodes)) {
    const match = CHECKLIST_ITEM_PREFIX.exec(rawItem);
    if (match === null) continue;
    const checked = match[1]!.toLowerCase() === 'x';
    const rest = match[2]!.trim();
    const separators = [...rest.matchAll(CHECKLIST_SEPARATOR)];
    let splitIndex: number | null = null;
    let splitLength = 0;
    for (let idx = separators.length - 1; idx >= 0; idx -= 1) {
      const sep = separators[idx]!;
      const left = rest.slice(0, sep.index!).trim();
      const normLeft = normalizeAcceptanceBullet(left).replace(/^#\d+\s*(?:[:—–-]\s*|\s+)/u, '');
      if (knownBullets.has(normalizeAcceptanceBullet(left)) || knownBullets.has(normLeft)) {
        splitIndex = sep.index!;
        splitLength = sep[0].length;
        break;
      }
    }
    if (splitIndex === null && separators.length > 0 && !knownBullets.has(normalizeAcceptanceBullet(rest))) {
      const last = separators.at(-1)!;
      splitIndex = last.index!;
      splitLength = last[0].length;
    }
    const bulletText = (splitIndex === null ? rest : rest.slice(0, splitIndex)).trim();
    const suffix = stripHtmlComments(splitIndex === null ? '' : rest.slice(splitIndex + splitLength)).trim();
    const normalizedBullet = normalizeAcceptanceBullet(bulletText);
    const qualMatch = QUALIFIED_BULLET_PREFIX.exec(normalizedBullet);
    parsed.push({
      checked,
      bulletText,
      normalizedBullet,
      suffix,
      qualifiedIssue: qualMatch === null ? null : Number(qualMatch[1]),
      unqualifiedNormalized: qualMatch === null ? normalizedBullet : qualMatch[2]!.trim(),
    });
  }
  return parsed;
}

function isValidDeferralSuffix(rawSuffix: string): boolean {
  const visible = stripHtmlComments(rawSuffix).trim();
  if (!DEFERRED_PREFIX.test(visible) || !OWNING_ISSUE_REF.test(visible)) return false;
  const reason = visible
    .replace(/\bdeferred\s*:/giu, '')
    .replace(/#[0-9]+/gu, '')
    .replace(/[\s\p{P}\p{S}]+/gu, '');
  return reason.length > 0;
}

/**
 * Part A (#3863): enforce `## Acceptance check` coverage before review starts.
 * Fails closed if any closed issue body is `unavailable`. Issues without `## Acceptance` are exempt.
 */
export function checkAcceptanceChecklist(board: BoardV1, pr: BoardPullRequestV1): { readonly reason: ReviewSkipReason; readonly detail: string } | null {
  if (board.issue_bodies === undefined || pr.closes.length === 0) return null;
  let hasAcceptanceSection = false;
  const requiredBullets: { readonly issueNumber: number; readonly raw: string; readonly normalized: string }[] = [];
  for (const issueNumber of pr.closes) {
    const state = board.issue_bodies[String(issueNumber)];
    if (state === undefined || state.status !== 'observed') {
      return {
        reason: 'acceptance_check_missing',
        detail: `closed issue #${issueNumber} body is unavailable (${state?.reason ?? 'missing'})`,
      };
    }
    const extracted = extractIssueAcceptanceBullets(state.body);
    if (!extracted.hasSection) continue;
    hasAcceptanceSection = true;
    for (const bullet of extracted.bullets) requiredBullets.push({ issueNumber, ...bullet });
  }
  const knownNormalized = new Set(requiredBullets.map(entry => entry.normalized));
  const checklist = parsePrChecklistItems(pr.body ?? '', knownNormalized);
  if (checklist !== null) {
    const invalidItem = checklist.find(item => (
      item.checked
        ? !VISIBLE_EVIDENCE.test(item.suffix)
        : !isValidDeferralSuffix(item.suffix)
    ));
    if (invalidItem !== undefined) {
      return {
        reason: 'acceptance_check_missing',
        detail: invalidItem.checked
          ? `PR ## Acceptance check has a checked bullet without supporting evidence (${invalidItem.bulletText})`
          : `PR ## Acceptance check has an unchecked bullet without "deferred: <reason> #<n>" (${invalidItem.bulletText})`,
      };
    }
  }
  if (!hasAcceptanceSection) return null;
  if (checklist === null) {
    return {
      reason: 'acceptance_check_missing',
      detail: 'PR body omits ## Acceptance check required by closed issue acceptance criteria',
    };
  }
  const matchedRequired = new Set<number>();
  const consumedChecklist = new Set<number>();
  for (let reqIndex = 0; reqIndex < requiredBullets.length; reqIndex += 1) {
    const req = requiredBullets[reqIndex]!;
    const itemIndex = checklist.findIndex((item, index) => (
      !consumedChecklist.has(index)
      && item.qualifiedIssue === req.issueNumber
      && item.unqualifiedNormalized === req.normalized
    ));
    if (itemIndex !== -1) {
      matchedRequired.add(reqIndex);
      consumedChecklist.add(itemIndex);
    }
  }
  for (let reqIndex = 0; reqIndex < requiredBullets.length; reqIndex += 1) {
    if (matchedRequired.has(reqIndex)) continue;
    const req = requiredBullets[reqIndex]!;
    const itemIndex = checklist.findIndex((item, index) => (
      !consumedChecklist.has(index)
      && item.qualifiedIssue === null
      && item.normalizedBullet === req.normalized
    ));
    if (itemIndex === -1) {
      return {
        reason: 'acceptance_check_missing',
        detail: `PR ## Acceptance check does not cover #${req.issueNumber} acceptance bullet: ${req.raw}`,
      };
    }
    consumedChecklist.add(itemIndex);
  }
  return null;
}

function normalizeDeclaredModule(raw: string): string | null {
  const trimmed = raw.trim().replace(/^docs\/architecture\/modules\//u, '').replace(/\.md$/u, '');
  if (trimmed === '') return null;
  const fromCap = capabilityModuleId(trimmed);
  if (fromCap !== null) return fromCap;
  return DECLARED_MODULE_ID.test(trimmed) ? trimmed : null;
}

function isModuleDeclarationHeading(heading: string): boolean {
  return heading
    .split('/')
    .map(part => part.replace(/\s+/gu, ' ').trim())
    .filter(Boolean)
    .some(segment => MODULE_SECTION_SEGMENT.test(segment));
}

function extractIssueDeclaredModules(body: string): readonly string[] {
  const modules = new Set<string>();
  const addRefTargets = (text: string): boolean => {
    let foundExplicit = false;
    for (const match of text.matchAll(CAPABILITY_ID_IN_TEXT)) {
      const mod = normalizeDeclaredModule(match[0]);
      if (mod !== null) {
        modules.add(mod);
        foundExplicit = true;
      }
    }
    for (const match of text.matchAll(MODULE_DOC_IN_TEXT)) {
      modules.add(`${match[1]}/${match[2]}`);
      foundExplicit = true;
    }
    return foundExplicit;
  };
  walkPositiveIssueMarkdown(body, ({ text, inlines, headings }) => {
    const inModuleSection = headings.some(isModuleDeclarationHeading);
    const hasModulePrefix = MODULE_DECL_LINE_PREFIX.test(text);
    let explicitInlineFound = false;
    if (inModuleSection || hasModulePrefix) {
      explicitInlineFound = addRefTargets(text);
      for (const value of inlines) {
        if (addRefTargets(value)) explicitInlineFound = true;
      }
    }
    for (const match of text.matchAll(MODULE_LINE_IN_TEXT)) {
      const rawValue = match[1]!;
      const mod = normalizeDeclaredModule(rawValue);
      if (mod !== null && (!explicitInlineFound || capabilityModuleId(rawValue) !== null || MODULE_DOC_IN_TEXT.test(rawValue) || rawValue.includes('/'))) {
        modules.add(mod);
      }
      MODULE_DOC_IN_TEXT.lastIndex = 0;
    }
  });
  return [...modules];
}

function isExemptFromModuleCheck(path: string, generatedPaths: readonly string[]): boolean {
  if (path === 'tests' || path === 'docs' || MODULE_EXEMPT_ROOTS.some(prefix => path.startsWith(prefix))) return true;
  if (isDocumentationPath(path) || GENERATED_FILE_SUFFIX.test(path)) return true;
  return generatedPaths.some(pattern => protectedPathMatches(pattern, path));
}

function matchesDeclaredModule(resolvedModule: string, declaredModules: ReadonlySet<string>): boolean {
  if (declaredModules.has(resolvedModule)) return true;
  const short = resolvedModule.split('/').at(-1);
  return short !== undefined && [...declaredModules].some(mod => !mod.includes('/') && mod === short);
}

type ScopeViolation =
  | { readonly kind: 'module'; readonly path: string; readonly module: string }
  | { readonly kind: 'high_risk'; readonly path: string; readonly signals: readonly string[] }
  | { readonly kind: 'line_limit'; readonly additions: number; readonly limit: number };

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

function mentionsToken(text: string, token: string): boolean {
  return new RegExp(`(?<![A-Za-z0-9_./-])${escapeRegex(token)}(?!(?:[A-Za-z0-9_/-]|\\.(?=[A-Za-z0-9_/-])))`, 'iu').test(text);
}

function splitDecisionClauses(body: string): readonly string[] {
  const chunks: string[] = [];
  const pushOuterChunks = (text: string): void => {
    for (const part of text.split(/\r?\n|[;；]+|(?:\.(?=\s|$)|。(?=\s|$))/gu)) {
      const subParts = part
        .split(/,\s+(?=(?:(?:do\s+not|don't|does\s+not|cannot|can't|must\s+not|reject|deny|refuse|forbid|disallow|withhold|prohibit|exclud(?:e|ed|es|ing)|not\s+|approve|allow|authorize|permit|accept|clear|waive)\b|不批准|拒绝|不要|禁止))|\s+(?=(?:exclud(?:e|ed|es|ing)|except)\b)/giu)
        .map(entry => entry.trim())
        .filter(Boolean);
      chunks.push(...subParts);
    }
  };
  // Peel parenthetical clauses without splitting e.g. `do not add (tmp) deploy/sql/.gitkeep` away from its negation.
  const withoutParens = body.replace(/\(([^()\n]+)\)|（([^（）\n]+)）/gu, (_, innerAscii: string | undefined, innerZh: string | undefined) => {
    pushOuterChunks(innerAscii ?? innerZh ?? '');
    return ' ';
  });
  pushOuterChunks(withoutParens);
  return chunks;
}

function parseLineCountToken(raw: string): number | null {
  const parsed = Number(raw.replace(/,/gu, ''));
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function extractApprovedLineCap(clause: string): number | null {
  const explicitCaps = [...clause.matchAll(EXPLICIT_LINE_CAP)]
    .map(match => parseLineCountToken(match[1]!))
    .filter((value): value is number => value !== null);
  if (explicitCaps.length > 0) return Math.max(...explicitCaps);
  const generalCounts = [...clause.matchAll(GENERAL_LINE_COUNT)]
    .map(match => parseLineCountToken(match[1]!))
    .filter((value): value is number => value !== null);
  return generalCounts.length > 0 ? Math.max(...generalCounts) : null;
}

function jointDecisionClears(page: BoardCommentPageV1, violations: readonly ScopeViolation[]): boolean {
  const comments = page.comments.filter(comment => !isCloudOrigin(comment)
    && WRITE_ACCESS.has(comment.author_association) && JOINT_DECISION_MARKER.test(comment.body));
  if (comments.length === 0) return false;
  const parsed = comments.map((comment) => {
    const affirmative: string[] = [];
    const negative: string[] = [];
    for (const clause of splitDecisionClauses(comment.body)) {
      if (JOINT_DECISION_DENIAL.test(clause)) negative.push(clause);
      else affirmative.push(clause);
    }
    return { affirmative, negative };
  });
  return violations.every((violation) => parsed.some(({ affirmative, negative }) => {
    if (violation.kind === 'module') {
      if (negative.some(clause => mentionsToken(clause, violation.path) || mentionsToken(clause, violation.module))) {
        return false;
      }
      const capability = violation.module.includes('/') ? `capability.${violation.module.replace('/', '.')}` : violation.module;
      return affirmative.some(clause => (
        mentionsToken(clause, violation.path) || mentionsToken(clause, violation.module) || mentionsToken(clause, capability)
      ));
    }
    if (violation.kind === 'high_risk') {
      if (negative.some(clause => mentionsToken(clause, violation.path))) return false;
      return affirmative.some(clause => mentionsToken(clause, violation.path));
    }
    return affirmative.some((clause) => {
      if (!JOINT_DECISION_LINES.test(clause)) return false;
      const cap = extractApprovedLineCap(clause);
      return cap === null || cap >= violation.additions;
    });
  }));
}

/**
 * Part B (#3864): enforce module boundaries, unlisted high-risk paths, and product-line additions limit
 * before review starts unless cleared by a write-access `Joint decision (orchestrator + advisor)` comment.
 */
export function checkScopeGrowth(
  board: BoardV1,
  pr: BoardPullRequestV1,
  page: BoardCommentPageV1,
): { readonly reason: ReviewSkipReason; readonly detail: string } | null {
  if (pr.files === null) {
    return { reason: 'scope_growth', detail: 'PR file list is incomplete, so scope boundaries cannot be verified' };
  }
  if (pr.rename_sources === null) {
    return { reason: 'scope_growth', detail: 'PR rename sources could not be observed, so scope boundaries cannot be verified' };
  }
  if (pr.file_additions === null || (pr.files.length > 0 && pr.file_additions === undefined)) {
    return { reason: 'scope_growth', detail: 'PR per-file additions could not be observed, so review.scope_line_limit cannot be verified' };
  }
  if (board.review_scope_line_limit === null) {
    return { reason: 'scope_growth', detail: 'review.scope_line_limit policy is unreadable or invalid' };
  }
  if (board.review_i3_paths === null) {
    return { reason: 'scope_growth', detail: 'review.i3_paths policy is unreadable or invalid' };
  }

  const generatedPaths = board.generated_artifact_paths ?? [];
  const declaredModules = new Set<string>();
  const namedPaths = new Set<string>();
  let unavailableBody = false;
  const scopeIssueNumbers = pr.closes.length > 0
    ? [...new Set(pr.closes)]
    : [...new Set(pr.refs.filter(number => board.parent === undefined || !isParentLink(board.parent, number)))];

  for (const issueNumber of scopeIssueNumbers) {
    const item = board.items.find(entry => entry.number === issueNumber);
    const bodyState = board.issue_bodies?.[String(issueNumber)];
    if (board.issue_bodies !== undefined && (bodyState === undefined || bodyState.status !== 'observed')) {
      unavailableBody = true;
    }
    const labels = [...(item?.labels ?? []), ...(bodyState?.status === 'observed' ? bodyState.labels ?? [] : [])];
    for (const label of labels) {
      if (!label.startsWith(MODULE_LABEL_PREFIX)) continue;
      const mod = normalizeDeclaredModule(label.slice(MODULE_LABEL_PREFIX.length));
      if (mod !== null) declaredModules.add(mod);
    }
    if (bodyState?.status === 'observed') {
      for (const mod of extractIssueDeclaredModules(bodyState.body)) declaredModules.add(mod);
      for (const cited of extractIssueScopePaths(bodyState.body)) namedPaths.add(cited);
    }
  }

  const allPaths = [...new Set([...pr.files, ...(pr.rename_sources ?? [])])];
  const nonExemptFiles = allPaths.filter(path => !isExemptFromModuleCheck(path, generatedPaths));
  const i3 = board.review_i3_paths ?? [];
  const highHits = [...pathHighHits(allPaths), ...pathHighTierHits(allPaths, i3, pr.cleared_hazard_paths)];
  if (unavailableBody && (highHits.length > 0 || (declaredModules.size === 0 && nonExemptFiles.length > 0))) {
    return {
      reason: 'scope_growth',
      detail: highHits.length > 0
        ? `cannot verify high-risk path ${highHits[0]!.path} against unavailable linked issue body`
        : 'cannot verify module boundaries against unavailable linked issue body',
    };
  }

  const violations: ScopeViolation[] = [];
  if (declaredModules.size > 0 && nonExemptFiles.length > 0) {
    if (board.path_owners === undefined || board.path_owners.status !== 'observed') {
      return { reason: 'scope_growth', detail: 'archctx path ownership is unavailable to verify PR module boundaries' };
    }
    const ownerByPath = new Map<string, BoardPathOwnerV1>(board.path_owners.owners.map(owner => [owner.path, owner]));
    for (const path of nonExemptFiles) {
      const owner = ownerByPath.get(path);
      if (owner === undefined) {
        return { reason: 'scope_growth', detail: `archctx path ownership is missing for ${path}` };
      }
      if (owner.status === 'ambiguous') {
        return { reason: 'scope_growth', detail: `archctx path ownership is ambiguous for ${path}` };
      }
      if (owner.status !== 'owned') continue;
      const moduleId = normalizeDeclaredModule(owner.capability) ?? owner.capability;
      if (!matchesDeclaredModule(moduleId, declaredModules)) {
        violations.push({ kind: 'module', path, module: moduleId });
      }
    }
  }

  const hitSignalsByPath = new Map<string, Set<string>>();
  for (const hit of highHits) {
    const set = hitSignalsByPath.get(hit.path) ?? new Set<string>();
    set.add(hit.signal);
    hitSignalsByPath.set(hit.path, set);
  }
  const namedGlobs = [...namedPaths].filter(entry => entry.includes('*') && entry.includes('/'));
  for (const [hitPath, signals] of hitSignalsByPath) {
    if (!namedPaths.has(hitPath) && !namedGlobs.some(glob => protectedPathMatches(glob, hitPath))) {
      violations.push({ kind: 'high_risk', path: hitPath, signals: [...signals] });
    }
  }

  const additions = pr.files.length === 0 ? 0 : sumScopeProductAdditions(pr.files, pr.file_additions ?? {}, generatedPaths);
  if (additions === null) {
    return { reason: 'scope_growth', detail: 'PR per-file additions are incomplete, so review.scope_line_limit cannot be verified' };
  }
  const baseLimit = board.review_scope_line_limit ?? DEFAULT_REVIEW_SCOPE_LINE_LIMIT;
  const limit = baseLimit * Math.max(1, scopeIssueNumbers.length);
  if (additions > limit) {
    violations.push({ kind: 'line_limit', additions, limit });
  }

  if (violations.length === 0 || jointDecisionClears(page, violations)) return null;

  const summary = violations.map((v) => {
    if (v.kind === 'module') return `${v.path} belongs to unlisted module ${v.module}`;
    if (v.kind === 'high_risk') return `unlisted high-risk path ${v.path} (${v.signals.join(', ')})`;
    return `product additions ${v.additions} exceed scope_line_limit ${v.limit}`;
  }).join('; ');
  return {
    reason: 'scope_growth',
    detail: `PR scope exceeds linked issue boundaries without Joint decision (orchestrator + advisor): ${summary}`,
  };
}

/** Pre-comment gate for review eligibility: shared by `runReview` (to avoid wasted comment reads) and `planReview`. */
export function reviewGateSkip(board: BoardV1, pr: BoardPullRequestV1): { readonly reason: ReviewSkipReason; readonly detail: string } | null {
  if (pr.state !== 'open') return { reason: 'not_open', detail: `the pull request is ${pr.state}` };
  const refused = planRefusal(board, pr);
  if (refused !== null) return refused;
  if (prHasCommentHold(board, pr)) return { reason: 'merge_hold', detail: 'the pull request or a linked issue has a merge hold' };
  if (pr.acceptance.status === 'accepted') return { reason: 'accepted', detail: `an acceptance covers ${pr.head_sha}` };
  if (pr.acceptance.status === 'unknown') return { reason: 'acceptance_unknown', detail: pr.acceptance.reason };
  if (pr.is_draft) {
    if (pr.base_ref !== board.default_branch) {
      return { reason: 'draft', detail: `the pull request is a stacked draft on ${pr.base_ref}` };
    }
    const fastCheck = pr.draft_fast_check;
    if (fastCheck === undefined || fastCheck.status === 'missing') {
      return { reason: 'draft', detail: 'the pull request is a draft without passing fast checks' };
    }
    if (fastCheck.status !== 'success') {
      return { reason: 'ci_not_green', detail: requiredCheckDetail(fastCheck) };
    }
  } else if (pr.required_check.status !== 'success') {
    return { reason: 'ci_not_green', detail: requiredCheckDetail(pr.required_check) };
  }
  return null;
}
