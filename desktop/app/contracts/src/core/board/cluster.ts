import { fromMarkdown } from 'mdast-util-from-markdown';
import type { Nodes } from 'mdast';
import { capabilityIdentityFromNodeId } from '../capabilities/registry';
import { bundleRouteClass, CREDENTIALS_LABEL, ROUTE_LABEL_PREFIX } from './dispatch';
import { decodePlanBlockValue, PLAN_BLOCK_KIND, PLAN_BLOCK_PROTOCOL, type PlanOrderEntryV3 } from './plan-block';
import { tierOf } from './review-rules';
import { ROUTING_CLASSES, type RoutingClass } from './seats-settings';
import { BoardSourceError } from './source';

export const BOARD_CLUSTER_PROTOCOL = 1;
export const BOARD_CLUSTER_KIND = 'repo-harness.board-cluster';
export const DEFAULT_CLUSTER_MAX_SIZE = 5;
export const MODULE_LABEL_PREFIX = 'module:';
export const PATTERN_LABEL_PREFIX = 'pattern:';

export type OwnershipStatus = 'observed' | 'unavailable';
type TierBucket = 'standard' | 'high';
type Scope =
  | { readonly mode: 'open'; readonly parent: null }
  | { readonly mode: 'parent'; readonly parent: number; readonly include_loose?: boolean };

export interface ClusterPathOwner {
  readonly path: string;
  readonly status: 'owned' | 'unowned' | 'ambiguous';
  readonly capability?: string;
}

export interface ClusterIssue {
  readonly number: number;
  readonly title: string;
  readonly labels: readonly string[];
  /** Open blocked-by edges. Closed blockers have already cleared. */
  readonly blocked_by: readonly number[];
  readonly in_flight: boolean;
  readonly body?: string;
  readonly target_files?: readonly string[];
}

export interface ClusterIssueMetadata {
  readonly issue: number;
  readonly target_files: readonly string[];
  readonly inferred_module: string | null;
  readonly cross_capability: readonly string[] | null;
}

interface ClassifiedIssue extends ClusterIssue {
  readonly module: string;
  readonly inferred_module: string | null;
  readonly cross_capability: readonly string[] | null;
  readonly resolved_target_files: readonly string[];
  readonly tier_bucket: TierBucket;
  readonly route: RoutingClass;
  readonly pattern: string | null;
}

interface UnclassifiedIssue {
  readonly issue: number;
  readonly title: string;
  readonly missing: readonly string[];
  readonly errors: readonly string[];
  readonly cross_capability?: readonly string[];
}

interface ModuleBundle {
  readonly module: string;
  readonly tier_bucket: TierBucket;
  readonly route_class: RoutingClass;
  readonly credentials: boolean;
  readonly issues: readonly number[];
  readonly external_blockers: readonly number[];
  readonly shared_files?: readonly string[];
}

interface Orphan {
  readonly issue: number;
  readonly external_blockers: readonly number[];
  readonly cross_capability?: readonly string[];
}

interface PatternGroup {
  readonly pattern: string;
  readonly issues: readonly number[];
  readonly modules: readonly string[];
  readonly tier_buckets: readonly TierBucket[];
}

export interface UnbundledCandidate {
  readonly module: string;
  readonly tier_bucket: TierBucket;
  readonly issues: readonly number[];
  readonly shared_files: readonly string[];
  readonly shared_patterns: readonly string[];
}

export interface BoardClusterV1 {
  readonly protocol: typeof BOARD_CLUSTER_PROTOCOL;
  readonly kind: typeof BOARD_CLUSTER_KIND;
  readonly scope: Scope & { readonly max_size: number; readonly truncated: boolean };
  readonly ownership_status: OwnershipStatus;
  readonly in_flight: readonly number[];
  readonly unclassified: readonly UnclassifiedIssue[];
  readonly issue_metadata: readonly ClusterIssueMetadata[];
  readonly module_bundles: readonly ModuleBundle[];
  readonly orphans: readonly Orphan[];
  readonly cycles: readonly number[];
  readonly pattern_groups: readonly PatternGroup[];
  /** Ready same-module compatible issues sharing `target_files` or `pattern:` that landed in distinct plan units (#3823). */
  readonly unbundled_candidates: readonly UnbundledCandidate[];
  readonly suggested_merge_order: readonly PlanOrderEntryV3[];
}

const byNumber = (left: number, right: number): number => left - right;
const distinctNumbers = (values: readonly number[]): number[] => [...new Set(values)].sort(byNumber);

const REPO_PATH_PREFIXES = ['src/', 'scripts/', 'assets/', 'agents/'] as const;
const INLINE_PATH = /(?:^|[\s([{"'`])((?:\.\/)?(?:src|scripts|assets|agents)\/[A-Za-z0-9._/-]+(?:(?::\d+(?:(?:-\d+)|(?:,\d+))?)|(?:#L\d+(?:-L?\d+)?))?)/gu;
const SCOPE_PATH_TOKEN = /[A-Za-z0-9._*/-]+(?:(?::\d+(?:(?:-\d+)|(?:,\d+))?)|(?:#L\d+(?:-L?\d+)?))?/gu;

function stripCitedSuffix(raw: string): string {
  return raw.trim()
    .replace(/^\.\//u, '')
    .replace(/(?::\d+(?:-\d+|,\d+)*|#L\d+(?:-L?\d+)?)$/u, '')
    .replace(/[.,;:!?)'"`]+$/u, '')
    .replace(/\/+$/u, '');
}

function normalizeCitedPath(raw: string): string | null {
  const stripped = stripCitedSuffix(raw);
  if (!REPO_PATH_PREFIXES.some(prefix => stripped.startsWith(prefix))) return null;
  if (stripped.includes('*') || stripped.includes('..') || stripped.includes('{') || stripped.includes('}') || stripped.includes('://')) return null;
  const parts = stripped.split('/').filter(Boolean);
  if (parts.length < 2 || parts.some(part => part === '.' || part === '..')) return null;
  return parts.join('/');
}

function normalizeDeclaredScopePath(raw: string): string | null {
  const stripped = stripCitedSuffix(raw);
  if (stripped === '' || stripped.includes('..') || stripped.includes('{') || stripped.includes('}') || stripped.includes('://')) return null;
  const parts = stripped.split('/').filter(Boolean);
  if (parts.length === 0 || parts.some(part => part === '.' || part === '..')) return null;
  return parts.join('/');
}

const SCOPE_EXCLUSION_SEGMENTS = new Set([
  'out of scope',
  'out-of-scope',
  'non-goals',
  'non goals',
  'exclusions',
  'excluded',
  'not in scope',
  'off-limits',
  'off limits',
  '不做',
  '范围之外',
  '范围外',
  '不在范围内',
  '排除',
  '禁止修改',
]);

const NEGATIVE_SCOPE_CLAUSE_PREFIX = /^(?:(?:do\s+not|don't|does\s+not|doesn't|must\s+not|mustn't|cannot|can't|never|should\s+not|shouldn't|may\s+not|will\s+not|won't|need\s+not)\s+(?:change|touch|modify|edit|alter|update|add|delete|remove|include|expand|grow|access|write)\b|(?:not\s+(?:in\s+scope|permitted|allowed|authorized|included|to\s+(?:change|touch|modify)))\b|(?:exclude|excluded|excluding|forbid|forbidden|prohibit|prohibited|disallowed|out[- ]of[- ]scope|non[- ]goals?|off[- ]limits|not\s+in\s+scope)\b|(?:keep|leave)\b.*\b(?:unchanged|untouched)\b|(?:unchanged|untouched)\s*[:：]|(?:不要|不得|禁止|严禁|切勿|不可|不能|勿)\s*(?:修改|改|改动|编辑|新增|删除|移除|触碰|动|包含|涉及|扩展)|(?:不修改|范围之外|不在范围内|不涉及|保持不变|无需修改)\s*[:：]?)/iu;
const NEGATIVE_SCOPE_INLINE = /(?:(?:do\s+not|don't|must\s+not|mustn't|never|should\s+not)\s+(?:change|touch|modify|edit|alter|update|delete|remove)\b|(?:不要|不得|禁止|严禁|切勿|不可|勿)\s*(?:修改|改|改动|编辑|触碰|删除|移除))/iu;

function isScopeExclusionHeading(heading: string): boolean {
  const segments = heading
    .split('/')
    .map(part => part.replace(/\s+/gu, ' ').trim().toLowerCase())
    .filter(Boolean);
  return segments.some(segment => (
    SCOPE_EXCLUSION_SEGMENTS.has(segment)
    || /^(?:out[- ]of[- ]scope|non[- ]?goals?|exclusions?|excluded|not\s+in\s+scope|do\s+not\s+(?:change|touch|modify)|never\s+touch|must\s+not\s+(?:change|touch|modify)|off[- ]limits|不做|不在范围内|范围(?:之)?外|排除(?:范围)?|禁止修改|不要改)(?:\s*[:：(（].*)?$/iu.test(segment)
  ));
}

function isNegativeScopeClause(clause: string): boolean {
  const cleaned = clause.replace(/^[\s>*\-•+:*_`'"“”‘’\[\]()（）]+/gu, '').trim();
  return cleaned !== '' && (NEGATIVE_SCOPE_CLAUSE_PREFIX.test(cleaned) || NEGATIVE_SCOPE_INLINE.test(cleaned));
}

interface MarkdownInlineSpan {
  readonly start: number;
  readonly end: number;
  readonly value: string;
}

function collectPlainAndInlines(node: Nodes): { readonly text: string; readonly inlines: readonly MarkdownInlineSpan[] } {
  let text = '';
  const inlines: MarkdownInlineSpan[] = [];
  const visit = (cur: Nodes): void => {
    if (cur.type === 'code' || cur.type === 'blockquote' || cur.type === 'html') return;
    if (cur.type === 'inlineCode') {
      const start = text.length;
      text += cur.value;
      inlines.push({ start, end: text.length, value: cur.value });
      return;
    }
    if (cur.type === 'link') {
      const start = text.length;
      if ('children' in cur) for (const child of cur.children) visit(child);
      inlines.push({ start, end: text.length, value: cur.url });
      return;
    }
    if (cur.type === 'text') {
      text += cur.value;
      return;
    }
    if (cur.type === 'break') {
      text += '\n';
      return;
    }
    if ('children' in cur) {
      for (const child of cur.children) visit(child);
    }
  };
  visit(node);
  return { text, inlines };
}

function splitSegmentBoundaries(text: string): readonly { readonly start: number; readonly end: number }[] {
  const ranges: { readonly start: number; readonly end: number }[] = [];
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index]!;
    const isLineOrSemi = ch === '\n' || ch === ';' || ch === '；';
    const isSentenceDot = (ch === '.' || ch === '。') && (index + 1 === text.length || /\s|[);；]/u.test(text[index + 1]!));
    if (!isLineOrSemi && !isSentenceDot) continue;
    if (index > start) ranges.push({ start, end: index });
    start = index + 1;
  }
  if (start < text.length) ranges.push({ start, end: text.length });
  return ranges;
}

function subtractNegativeParentheticals(text: string, start: number, end: number): readonly { readonly start: number; readonly end: number }[] {
  const segment = text.slice(start, end);
  const kept: { readonly start: number; readonly end: number }[] = [];
  let cursor = 0;
  for (const match of segment.matchAll(/\(([^()\n]+)\)|（([^（）\n]+)）/gu)) {
    const inner = (match[1] ?? match[2] ?? '').trim();
    if (!isNegativeScopeClause(inner)) continue;
    const matchStart = match.index!;
    const matchEnd = matchStart + match[0].length;
    if (matchStart > cursor) kept.push({ start: start + cursor, end: start + matchStart });
    cursor = matchEnd;
  }
  if (cursor < segment.length) kept.push({ start: start + cursor, end });
  return kept;
}

export interface PositiveIssueMarkdownSpan {
  readonly text: string;
  readonly inlines: readonly string[];
  readonly headings: readonly string[];
}

/**
 * Walks non-code, non-blockquote, non-HTML-comment issue markdown while pruning exclusion headings
 * (`Out of scope`, `Non-goals`, `不做`, etc.) and negative/prohibition clauses (`Do not change:`, etc.).
 */
export function walkPositiveIssueMarkdown(
  body: string,
  onPositiveSpan: (span: PositiveIssueMarkdownSpan) => void,
): void {
  if (body.trim() === '') return;
  const headingStack: { readonly depth: number; readonly title: string }[] = [];

  const emitBlock = (node: Nodes): { readonly hasPositive: boolean; readonly lastWasNegative: boolean } => {
    const { text, inlines } = collectPlainAndInlines(node);
    const headings = headingStack.map(entry => entry.title);
    let hasPositive = false;
    let lastWasNegative = false;
    for (const seg of splitSegmentBoundaries(text)) {
      const segText = text.slice(seg.start, seg.end);
      const segInlines = inlines.filter(inl => inl.start >= seg.start && inl.end <= seg.end && (inl.start < seg.end || inl.value !== ''));
      if (segText.trim() === '' && segInlines.length === 0) continue;
      if (isNegativeScopeClause(segText)) {
        lastWasNegative = true;
        continue;
      }
      lastWasNegative = false;
      for (const piece of subtractNegativeParentheticals(text, seg.start, seg.end)) {
        const pieceText = text.slice(piece.start, piece.end);
        const pieceInlines = inlines
          .filter(inl => inl.start >= piece.start && inl.end <= piece.end && (inl.start < piece.end || inl.value !== ''))
          .map(inl => inl.value);
        if (pieceText.trim() === '' && pieceInlines.length === 0) continue;
        hasPositive = true;
        onPositiveSpan({ text: pieceText, inlines: pieceInlines, headings });
      }
    }
    return { hasPositive, lastWasNegative };
  };

  const visit = (node: Nodes): void => {
    if (node.type === 'code' || node.type === 'blockquote' || node.type === 'html') return;
    if (node.type === 'paragraph' || node.type === 'heading' || node.type === 'tableCell') {
      emitBlock(node);
      return;
    }
    if (node.type === 'listItem') {
      let itemPositive = false;
      let skipNestedLists = false;
      for (const child of node.children) {
        if (child.type === 'list') {
          if (itemPositive && !skipNestedLists) visit(child);
          continue;
        }
        if (child.type === 'paragraph') {
          const outcome = emitBlock(child);
          if (outcome.hasPositive) itemPositive = true;
          if (outcome.lastWasNegative) skipNestedLists = true;
          continue;
        }
        const beforeText = collectPlainAndInlines(child).text;
        if (isNegativeScopeClause(beforeText)) {
          skipNestedLists = true;
          continue;
        }
        itemPositive = true;
        visit(child);
      }
      return;
    }
    if ('children' in node) {
      for (const child of node.children) visit(child);
    }
  };

  const tree = fromMarkdown(body);
  for (const top of tree.children) {
    if (top.type === 'heading') {
      const title = collectPlainAndInlines(top).text.replace(/\s+/gu, ' ').trim();
      while (headingStack.length > 0 && headingStack.at(-1)!.depth >= top.depth) headingStack.pop();
      headingStack.push({ depth: top.depth, title });
      if (headingStack.some(entry => isScopeExclusionHeading(entry.title))) continue;
      visit(top);
      continue;
    }
    if (headingStack.some(entry => isScopeExclusionHeading(entry.title))) continue;
    visit(top);
  }
}

/** Extracts normalized repo-relative paths (`src/`, `scripts/`, `assets/`, `agents/`) cited in an issue body. */
export function extractIssueTargetPaths(body: string): string[] {
  const found = new Set<string>();
  const add = (value: string): void => {
    const normalized = normalizeCitedPath(value);
    if (normalized !== null) found.add(normalized);
  };
  walkPositiveIssueMarkdown(body, ({ text, inlines }) => {
    for (const inline of inlines) add(inline);
    for (const match of text.matchAll(INLINE_PATH)) add(match[1]!);
  });
  return [...found].sort();
}

/** Extracts all repo-relative path or root-filename citations (outside exclusions, negative clauses, code blocks, and quotes) for scope admission checks. */
export function extractIssueScopePaths(body: string): string[] {
  const found = new Set<string>();
  const addTokens = (text: string): void => {
    for (const match of text.matchAll(SCOPE_PATH_TOKEN)) {
      const normalized = normalizeDeclaredScopePath(match[0]);
      if (normalized !== null) found.add(normalized);
    }
  };
  walkPositiveIssueMarkdown(body, ({ text, inlines }) => {
    for (const value of inlines) {
      const whole = normalizeDeclaredScopePath(value);
      if (whole !== null) found.add(whole);
      else addTokens(value);
    }
    addTokens(text);
  });
  return [...found].sort();
}

export function capabilityModuleId(capabilityId: string): string | null {
  const identity = capabilityIdentityFromNodeId(capabilityId);
  if (identity !== null) return `${identity.domain}/${identity.name}`;
  return /^[a-z0-9][a-z0-9._/-]{0,63}$/u.test(capabilityId) && capabilityId.includes('/') ? capabilityId : null;
}

function labelValue<T>(labels: readonly string[], prefix: string, parse: (label: string) => T | null): T | null {
  const matches = labels.filter(label => label.startsWith(prefix));
  if (matches.length > 1) throw new BoardSourceError(`an issue carries more than one ${prefix} label`);
  const [label] = matches;
  if (label === undefined) return null;
  const value = parse(label);
  if (value === null) throw new BoardSourceError(`invalid ${prefix} label ${JSON.stringify(label)}`);
  return value;
}

export function moduleOf(labels: readonly string[]): string | null {
  return labelValue(labels, MODULE_LABEL_PREFIX, label => {
    const value = label.slice(MODULE_LABEL_PREFIX.length);
    return /^[a-z0-9][a-z0-9._/-]{0,63}$/u.test(value) ? value : null;
  });
}

export function patternOf(labels: readonly string[]): string | null {
  return labelValue(labels, PATTERN_LABEL_PREFIX, label => {
    const value = label.slice(PATTERN_LABEL_PREFIX.length);
    return /^[a-z0-9]+(-[a-z0-9]+)*$/u.test(value) ? value : null;
  });
}

function issueTargetPaths(issue: ClusterIssue): string[] {
  const explicit = issue.target_files ?? [];
  const extracted = issue.body === undefined ? [] : extractIssueTargetPaths(issue.body);
  return [...new Set([...explicit, ...extracted].map(normalizeCitedPath).filter((path): path is string => path !== null))].sort();
}

function resolveIssueOwnership(
  paths: readonly string[],
  ownersByPath: ReadonlyMap<string, ClusterPathOwner> | null,
): { readonly capabilities: readonly string[] } {
  if (ownersByPath === null) return { capabilities: [] };
  const modules = new Set<string>();
  for (const path of paths) {
    const owner = ownersByPath.get(path);
    if (owner?.status !== 'owned' || owner.capability === undefined) continue;
    const moduleId = capabilityModuleId(owner.capability);
    if (moduleId !== null) modules.add(moduleId);
  }
  return { capabilities: [...modules].sort() };
}

function classify(
  issue: ClusterIssue,
  ownersByPath: ReadonlyMap<string, ClusterPathOwner> | null,
): { readonly result: ClassifiedIssue | UnclassifiedIssue; readonly metadata: ClusterIssueMetadata } {
  const { labels } = issue;
  const errors: string[] = [];
  const missing: string[] = [];
  function read<T>(name: string, parse: () => T | null, required = true): T | null {
    try {
      const value = parse();
      if (value === null && required) missing.push(name);
      return value;
    } catch (error) {
      if (!(error instanceof BoardSourceError)) throw error;
      errors.push(error.message);
      return null;
    }
  }
  const targetFiles = issueTargetPaths(issue);
  const ownership = resolveIssueOwnership(targetFiles, ownersByPath);
  const crossCapability = ownership.capabilities.length >= 2 ? ownership.capabilities : null;
  const declaredModule = read('module', () => moduleOf(labels), false);
  const inferredModule = declaredModule === null && ownership.capabilities.length === 1 ? ownership.capabilities[0]! : null;
  const module = declaredModule ?? inferredModule;
  if (module === null && !errors.some(message => message.includes(MODULE_LABEL_PREFIX))) {
    missing.push('module');
  }
  const tier = read('tier', () => labelValue(labels, 'tier:', label => tierOf([label])));
  const route = read('route', () => labelValue(labels, ROUTE_LABEL_PREFIX,
    label => ROUTING_CLASSES.find(kind => label === ROUTE_LABEL_PREFIX + kind) ?? null));
  const pattern = read('pattern', () => patternOf(labels), false);
  const metadata: ClusterIssueMetadata = {
    issue: issue.number,
    target_files: targetFiles,
    inferred_module: inferredModule,
    cross_capability: crossCapability,
  };
  if (module === null || tier === null || route === null || errors.length > 0) {
    return {
      result: {
        issue: issue.number,
        title: issue.title,
        missing,
        errors,
        ...(crossCapability === null ? {} : { cross_capability: crossCapability }),
      },
      metadata,
    };
  }
  return {
    result: {
      ...issue,
      module,
      inferred_module: inferredModule,
      cross_capability: crossCapability,
      resolved_target_files: targetFiles,
      tier_bucket: tier === 'high' ? 'high' : 'standard',
      route,
      pattern,
    },
    metadata,
  };
}

function groupBy<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [item]);
    else group.push(item);
  }
  return groups;
}

/** Kahn order over the edges inside this graph. The smallest available key goes first. */
function dependencyOrder(graph: ReadonlyMap<number, readonly number[]>): { ordered: number[]; stalled: number[] } {
  const pending = new Map<number, number>();
  const dependents = new Map<number, number[]>();
  const ready: number[] = [];
  for (const [item, blockers] of graph) {
    const local = new Set(blockers.filter(blocker => graph.has(blocker)));
    if (local.size === 0) ready.push(item);
    pending.set(item, local.size);
    for (const blocker of local) {
      const list = dependents.get(blocker);
      if (list === undefined) dependents.set(blocker, [item]);
      else list.push(item);
    }
  }
  const ordered: number[] = [];
  ready.sort(byNumber);
  while (ready.length > 0) {
    const item = ready.shift()!;
    ordered.push(item);
    for (const dependent of dependents.get(item) ?? []) {
      const count = pending.get(dependent)! - 1;
      pending.set(dependent, count);
      if (count === 0) {
        ready.push(dependent);
        ready.sort(byNumber);
      }
    }
  }
  return { ordered, stalled: [...pending.keys()].filter(item => pending.get(item)! > 0) };
}

function patternGroups(issues: readonly ClassifiedIssue[]): PatternGroup[] {
  const patterns = groupBy(issues.filter(issue => issue.pattern !== null), issue => issue.pattern!);
  return [...patterns.keys()].sort().flatMap(pattern => {
    const group = patterns.get(pattern)!;
    return group.length < 2 ? [] : [{
      pattern, issues: group.map(issue => issue.number),
      modules: [...new Set(group.map(issue => issue.module))].sort(),
      tier_buckets: [...new Set(group.map(issue => issue.tier_bucket))].sort(),
    }];
  });
}

function planUnitOrders(units: ReadonlyMap<number, readonly ClassifiedIssue[]>): { order: PlanOrderEntryV3[]; stalled: number[] } {
  const unitByIssue = new Map([...units].flatMap(([key, members]) => members.map(issue => [issue.number, key] as const)));
  const graph = new Map([...units].map(([key, members]) => [key, members.flatMap(issue => issue.blocked_by.flatMap(blocker => {
    const unit = unitByIssue.get(blocker);
    return unit === undefined || unit === key ? [] : [unit];
  }))]));
  const { ordered, stalled } = dependencyOrder(graph);
  const numbersOf = (key: number): number[] => units.get(key)!.map(issue => issue.number);
  return {
    order: ordered.map(key => {
      const numbers = numbersOf(key);
      return numbers.length === 1 ? numbers[0]! : numbers;
    }),
    stalled: stalled.flatMap(numbersOf),
  };
}

function sharedTargetFiles(members: readonly ClassifiedIssue[]): string[] {
  const counts = new Map<string, number>();
  for (const member of members) {
    for (const file of new Set(member.resolved_target_files)) {
      counts.set(file, (counts.get(file) ?? 0) + 1);
    }
  }
  return [...counts.entries()].filter(([, count]) => count >= 2).map(([file]) => file).sort();
}

function transitiveAncestors(
  ordered: readonly number[],
  byIssue: ReadonlyMap<number, ClassifiedIssue>,
): ReadonlyMap<number, ReadonlySet<number>> {
  const inBucket = new Set(ordered);
  const direct = new Map<number, number[]>(ordered.map(num => [
    num,
    byIssue.get(num)!.blocked_by.filter(blocker => inBucket.has(blocker)),
  ]));
  const ancestors = new Map<number, ReadonlySet<number>>();
  // `ordered` is already in topological order (blockers before dependents).
  for (const num of ordered) {
    const reach = new Set<number>();
    for (const blocker of direct.get(num)!) {
      reach.add(blocker);
      const upper = ancestors.get(blocker);
      if (upper !== undefined) {
        for (const ancestor of upper) reach.add(ancestor);
      }
    }
    ancestors.set(num, reach);
  }
  return ancestors;
}

function isOrderConvex(
  component: readonly number[],
  ancestors: ReadonlyMap<number, ReadonlySet<number>>,
  ordered: readonly number[],
): boolean {
  const memberSet = new Set(component);
  for (const mid of ordered) {
    if (memberSet.has(mid)) continue;
    const reachesMember = component.some(u => ancestors.get(mid)!.has(u));
    if (!reachesMember) continue;
    const memberReachesFromMid = component.some(w => ancestors.get(w)!.has(mid));
    if (memberReachesFromMid) return false;
  }
  return true;
}

function sliceOrderConvex(
  nodes: readonly number[],
  size: number,
  ancestors: ReadonlyMap<number, ReadonlySet<number>>,
  allOrdered: readonly number[],
): number[][] {
  const chunks: number[][] = [];
  let current: number[] = [];
  for (const node of nodes) {
    const candidate = [...current, node];
    if (candidate.length <= size && isOrderConvex(candidate, ancestors, allOrdered)) {
      current = candidate;
    } else {
      if (current.length > 0) chunks.push(current);
      current = [node];
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function overlapComponents(
  ordered: readonly number[],
  byIssue: ReadonlyMap<number, ClassifiedIssue>,
): { readonly components: number[][]; readonly nonOverlapping: number[]; readonly ancestors: ReadonlyMap<number, ReadonlySet<number>> } {
  const orderIndex = new Map(ordered.map((num, idx) => [num, idx]));
  const byFile = new Map<string, number[]>();
  for (const num of ordered) {
    for (const file of byIssue.get(num)!.resolved_target_files) {
      const list = byFile.get(file);
      if (list === undefined) byFile.set(file, [num]);
      else list.push(num);
    }
  }
  const adj = new Map<number, Set<number>>(ordered.map(num => [num, new Set<number>()]));
  for (const group of byFile.values()) {
    if (group.length < 2) continue;
    for (const a of group) {
      for (const b of group) {
        if (a !== b) adj.get(a)!.add(b);
      }
    }
  }
  // Remove overlap edges between u and w if ANY intermediate v along a directed path u -> ... -> w
  // does not share a file with both (otherwise contracting {u, w} without {v} creates a unit cycle).
  const ancestors = transitiveAncestors(ordered, byIssue);
  const filesOf = (num: number): ReadonlySet<string> => new Set(byIssue.get(num)!.resolved_target_files);
  const sharesFile = (a: number, b: number): boolean => {
    const bFiles = filesOf(b);
    for (const file of filesOf(a)) {
      if (bFiles.has(file)) return true;
    }
    return false;
  };
  for (const a of ordered) {
    for (const b of [...adj.get(a)!]) {
      const first = ancestors.get(b)!.has(a) ? a : ancestors.get(a)!.has(b) ? b : null;
      if (first === null) continue;
      const later = first === a ? b : a;
      const blocked = ordered.some(mid =>
        mid !== first
        && mid !== later
        && ancestors.get(later)!.has(mid)
        && ancestors.get(mid)!.has(first)
        && (!sharesFile(first, mid) || !sharesFile(later, mid)));
      if (blocked) {
        adj.get(a)!.delete(b);
        adj.get(b)!.delete(a);
      }
    }
  }
  const visited = new Set<number>();
  const rawComponents: number[][] = [];
  const nonOverlapping: number[] = [];
  for (const start of ordered) {
    if (visited.has(start)) continue;
    const neighbors = adj.get(start)!;
    if (neighbors.size === 0) {
      visited.add(start);
      nonOverlapping.push(start);
      continue;
    }
    const comp: number[] = [];
    const queue = [start];
    visited.add(start);
    while (queue.length > 0) {
      const current = queue.shift()!;
      comp.push(current);
      for (const next of adj.get(current)!) {
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    comp.sort((a, b) => orderIndex.get(a)! - orderIndex.get(b)!);
    rawComponents.push(comp);
  }
  // Ensure every emitted component is order-convex over bucket dependencies.
  const components: number[][] = [];
  const splitNonConvex = (comp: number[]): void => {
    if (comp.length < 2 || isOrderConvex(comp, ancestors, ordered)) {
      if (comp.length === 1) nonOverlapping.push(comp[0]!);
      else if (comp.length >= 2) components.push(comp);
      return;
    }
    const memberSet = new Set(comp);
    let splitAt = comp.length - 1;
    for (let i = 1; i < comp.length; i += 1) {
      const later = comp[i]!;
      const bridged = ordered.some(mid =>
        !memberSet.has(mid)
        && ancestors.get(later)!.has(mid)
        && comp.slice(0, i).some(earlier => ancestors.get(mid)!.has(earlier)));
      if (bridged) {
        splitAt = i;
        break;
      }
    }
    splitNonConvex(comp.slice(0, splitAt));
    splitNonConvex(comp.slice(splitAt));
  };
  for (const comp of rawComponents) splitNonConvex(comp);
  nonOverlapping.sort((a, b) => orderIndex.get(a)! - orderIndex.get(b)!);
  return { components, nonOverlapping, ancestors };
}

function packPatternUnits(
  group: readonly ClassifiedIssue[],
  maxSize: number,
): { readonly chunks: ClassifiedIssue[][]; readonly stalled: number[] } | null {
  const eligible = group.filter(issue => issue.cross_capability === null);
  if (eligible.length < 2) return null;
  const tierSet = new Set(eligible.map(issue => issue.tier_bucket));
  if (tierSet.size > 1) return null;
  const tierBucket = eligible[0]!.tier_bucket;
  const hasFrontend = eligible.some(issue => issue.route === 'frontend');
  const hasBackend = eligible.some(issue => issue.route !== 'frontend');
  if (hasFrontend && hasBackend) return null;
  const size = tierBucket === 'high' ? Math.min(2, maxSize) : maxSize;
  const { ordered, stalled } = dependencyOrder(new Map(eligible.map(issue => [issue.number, issue.blocked_by])));
  const byNumberMap = new Map(eligible.map(issue => [issue.number, issue]));
  const chunks: ClassifiedIssue[][] = [];
  for (let at = 0; at < ordered.length; at += size) {
    const slice = ordered.slice(at, at + size).map(num => byNumberMap.get(num)!);
    if (slice.length >= 2) chunks.push(slice);
  }
  return chunks.length === 0 && stalled.length === 0 ? null : { chunks, stalled };
}

export function clusterIssues(input: {
  readonly issues: readonly ClusterIssue[];
  readonly max_size?: number;
  readonly scope: Scope & { readonly truncated: boolean };
  readonly ownership_status?: OwnershipStatus;
  readonly path_owners?: readonly ClusterPathOwner[];
}): BoardClusterV1 {
  const maxSize = input.max_size ?? DEFAULT_CLUSTER_MAX_SIZE;
  if (!Number.isSafeInteger(maxSize) || maxSize <= 0) throw new BoardSourceError('max_size must be a positive integer');
  const issues = [...input.issues].sort((left, right) => byNumber(left.number, right.number));
  if (new Set(issues.map(issue => issue.number)).size !== issues.length) throw new BoardSourceError('the cluster read repeats an issue');

  const ownershipStatus: OwnershipStatus = input.ownership_status ?? (input.path_owners === undefined ? 'unavailable' : 'observed');
  const ownersByPath = ownershipStatus === 'observed'
    ? new Map((input.path_owners ?? []).map(owner => [owner.path, owner] as const))
    : null;

  const inFlight: number[] = [];
  const classified: ClassifiedIssue[] = [];
  const unclassified: UnclassifiedIssue[] = [];
  const issueMetadata: ClusterIssueMetadata[] = [];
  for (const issue of issues) {
    if (issue.in_flight) {
      inFlight.push(issue.number);
      continue;
    }
    const { result, metadata } = classify(issue, ownersByPath);
    issueMetadata.push(metadata);
    if ('missing' in result) unclassified.push(result);
    else classified.push(result);
  }

  const byIssue = new Map(classified.map(issue => [issue.number, issue]));
  const patterns = patternGroups(classified);
  const cycles: number[] = [];
  const units = new Map<number, readonly ClassifiedIssue[]>();
  const reservedPatternIssues = new Set<number>();

  // Reserve eligible cross-module pattern groups first so issues are not duplicated across two bundles.
  for (const group of patterns) {
    if (group.modules.length < 2) continue;
    const members = group.issues.map(number => byIssue.get(number)!);
    const packed = packPatternUnits(members, maxSize);
    if (packed === null) continue;
    cycles.push(...packed.stalled);
    for (const chunk of packed.chunks) {
      if (chunk.some(issue => reservedPatternIssues.has(issue.number))) continue;
      if (new Set(chunk.map(issue => issue.module)).size < 2) continue;
      for (const issue of chunk) reservedPatternIssues.add(issue.number);
      units.set(Math.min(...chunk.map(issue => issue.number)), chunk);
    }
  }

  const remainingClassified = classified.filter(issue => !reservedPatternIssues.has(issue.number));
  const crossCapabilityIssues = remainingClassified.filter(issue => issue.cross_capability !== null);
  const singleCapabilityIssues = remainingClassified.filter(issue => issue.cross_capability === null);

  const buckets = groupBy(singleCapabilityIssues, issue => `${issue.module}:${issue.tier_bucket}:${issue.route === 'frontend' ? 'frontend' : 'backend'}`);
  const bundles: ModuleBundle[] = [];
  const orphans: Orphan[] = [];

  for (const issue of crossCapabilityIssues) {
    const external_blockers = distinctNumbers(issue.blocked_by);
    units.set(issue.number, [issue]);
    orphans.push({
      issue: issue.number,
      external_blockers,
      cross_capability: issue.cross_capability!,
    });
  }

  const emitChunk = (module: string, tier_bucket: TierBucket, numbers: readonly number[], shared: readonly string[]): void => {
    const members = numbers.map(number => byIssue.get(number)!);
    units.set(Math.min(...numbers), members);
    const memberNumbers = new Set(numbers);
    const external_blockers = distinctNumbers(members.flatMap(issue => issue.blocked_by.filter(blocker => !memberNumbers.has(blocker))));
    if (numbers.length === 1) {
      orphans.push({ issue: numbers[0]!, external_blockers });
      return;
    }
    const route = bundleRouteClass(members.map(issue => issue.route));
    if ('error' in route) throw new BoardSourceError(route.error);
    bundles.push({
      module, tier_bucket, route_class: route.kind, issues: numbers,
      credentials: members.some(issue => issue.labels.includes(CREDENTIALS_LABEL)),
      external_blockers,
      ...(shared.length > 0 ? { shared_files: shared } : {}),
    });
  };

  for (const bucket of buckets.values()) {
    const { module, tier_bucket } = bucket[0]!;
    const size = tier_bucket === 'high' ? Math.min(2, maxSize) : maxSize;
    const { ordered, stalled } = dependencyOrder(new Map(bucket.map(issue => [issue.number, issue.blocked_by])));
    cycles.push(...stalled);
    const { components, nonOverlapping, ancestors } = overlapComponents(ordered, byIssue);
    for (const component of components) {
      for (const chunk of sliceOrderConvex(component, size, ancestors, ordered)) {
        const members = chunk.map(number => byIssue.get(number)!);
        emitChunk(module, tier_bucket, chunk, sharedTargetFiles(members));
      }
    }
    for (const chunk of sliceOrderConvex(nonOverlapping, size, ancestors, ordered)) {
      emitChunk(module, tier_bucket, chunk, []);
    }
  }

  const { order, stalled } = planUnitOrders(units);
  const plan = decodePlanBlockValue({ protocol: PLAN_BLOCK_PROTOCOL, kind: PLAN_BLOCK_KIND, merge_order: order, holds: [], seat_limits: { worker: 1 } });
  return {
    protocol: BOARD_CLUSTER_PROTOCOL, kind: BOARD_CLUSTER_KIND,
    scope: { ...input.scope, max_size: maxSize },
    ownership_status: ownershipStatus,
    in_flight: inFlight,
    unclassified,
    issue_metadata: issueMetadata,
    module_bundles: bundles,
    orphans: orphans.sort((left, right) => byNumber(left.issue, right.issue)),
    cycles: distinctNumbers([...cycles, ...stalled]),
    pattern_groups: patterns,
    unbundled_candidates: unbundledCandidates(classified, units),
    suggested_merge_order: plan.merge_order,
  };
}

function unbundledCandidates(
  classified: readonly ClassifiedIssue[],
  units: ReadonlyMap<number, readonly ClassifiedIssue[]>,
): UnbundledCandidate[] {
  const unitByIssue = new Map<number, number>();
  for (const [unitKey, members] of units) {
    for (const member of members) unitByIssue.set(member.number, unitKey);
  }
  const ready = classified.filter(
    issue => issue.blocked_by.length === 0 && issue.cross_capability === null && unitByIssue.has(issue.number),
  );
  const groups = groupBy(ready, issue => `${issue.module}:${issue.tier_bucket}:${issue.route === 'frontend' ? 'frontend' : 'backend'}`);
  const candidates: UnbundledCandidate[] = [];
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    const filesByIssue = new Map(members.map(issue => [issue.number, new Set(issue.resolved_target_files)] as const));
    const adj = new Map<number, Set<number>>(members.map(issue => [issue.number, new Set<number>()]));
    const edgeFiles = new Map<string, string[]>();
    const edgePatterns = new Map<string, string>();
    const edgeKey = (a: number, b: number): string => (a < b ? `${a}:${b}` : `${b}:${a}`);
    for (let i = 0; i < members.length; i += 1) {
      const a = members[i]!;
      const aUnit = unitByIssue.get(a.number)!;
      const aFiles = filesByIssue.get(a.number)!;
      for (let j = i + 1; j < members.length; j += 1) {
        const b = members[j]!;
        if (aUnit === unitByIssue.get(b.number)!) continue;
        const shared: string[] = [];
        const bFiles = filesByIssue.get(b.number)!;
        for (const file of aFiles) {
          if (bFiles.has(file)) shared.push(file);
        }
        const sharedPattern = a.pattern !== null && a.pattern === b.pattern ? a.pattern : null;
        if (shared.length === 0 && sharedPattern === null) continue;
        adj.get(a.number)!.add(b.number);
        adj.get(b.number)!.add(a.number);
        const key = edgeKey(a.number, b.number);
        if (shared.length > 0) edgeFiles.set(key, shared);
        if (sharedPattern !== null) edgePatterns.set(key, sharedPattern);
      }
    }
    const visited = new Set<number>();
    for (const start of members) {
      if (visited.has(start.number) || adj.get(start.number)!.size === 0) continue;
      const comp: number[] = [];
      const queue = [start.number];
      visited.add(start.number);
      const compFiles = new Set<string>();
      const compPatterns = new Set<string>();
      while (queue.length > 0) {
        const current = queue.shift()!;
        comp.push(current);
        for (const next of adj.get(current)!) {
          const key = edgeKey(current, next);
          for (const file of edgeFiles.get(key) ?? []) compFiles.add(file);
          const pattern = edgePatterns.get(key);
          if (pattern !== undefined) compPatterns.add(pattern);
          if (!visited.has(next)) {
            visited.add(next);
            queue.push(next);
          }
        }
      }
      candidates.push({
        module: start.module,
        tier_bucket: start.tier_bucket,
        issues: comp.sort(byNumber),
        shared_files: [...compFiles].sort(),
        shared_patterns: [...compPatterns].sort(),
      });
    }
  }
  return candidates.sort((left, right) => left.module.localeCompare(right.module)
    || left.tier_bucket.localeCompare(right.tier_bucket)
    || left.issues[0]! - right.issues[0]!);
}

export const MAX_ABSORB_POST_PR_PRODUCT_LINES = 500;

export interface SingleIssueHoldInputV1 {
  readonly issue: {
    readonly number: number;
    readonly module: string;
    readonly priority?: 'P0' | 'P1' | 'P2' | 'P3' | null;
    readonly release_set_blocker?: boolean;
    readonly owner_named?: boolean;
    readonly created_at: string;
    readonly target_files?: readonly string[];
  };
  readonly same_module_siblings: readonly {
    readonly number: number;
    readonly created_at: string;
    readonly target_files?: readonly string[];
  }[];
  readonly advisor_cadence_minutes: number;
  readonly now: string;
  readonly free_writer_seats: number;
  readonly other_ready_units: number;
}

export type SingleIssueHoldDecisionV1 =
  | { readonly hold: false; readonly reason: 'urgent_or_pinned' | 'free_seat_no_other_unit' | 'cadence_elapsed' | 'no_sibling_signal' }
  | { readonly hold: true; readonly reason: 'recent_same_module_sibling' | 'sibling_missing_target_files'; readonly hold_until: string; readonly sibling_issues: readonly number[] };

/**
 * Pure single-issue dispatch hold rule (#3823): holds at most one advisor cadence when another same-module
 * issue entered within the last cadence or lacks `target_files`. Never holds P0/P1, release-set blockers,
 * owner-named items, or when a writer seat is free with no other ready unit.
 */
export function shouldHoldSingleIssueUnit(input: SingleIssueHoldInputV1): SingleIssueHoldDecisionV1 {
  const nowMs = Date.parse(input.now);
  const issueCreatedMs = Date.parse(input.issue.created_at);
  if (Number.isNaN(nowMs)) throw new BoardSourceError(`invalid now timestamp: ${String(input.now)}`);
  if (Number.isNaN(issueCreatedMs)) throw new BoardSourceError(`invalid issue created_at timestamp: ${String(input.issue.created_at)}`);
  if (!Number.isFinite(input.advisor_cadence_minutes) || input.advisor_cadence_minutes <= 0) {
    throw new BoardSourceError('advisor_cadence_minutes must be a positive number');
  }
  if (input.issue.priority === 'P0' || input.issue.priority === 'P1'
    || input.issue.release_set_blocker === true || input.issue.owner_named === true) {
    return Object.freeze({ hold: false, reason: 'urgent_or_pinned' });
  }
  if (input.free_writer_seats > 0 && input.other_ready_units === 0) {
    return Object.freeze({ hold: false, reason: 'free_seat_no_other_unit' });
  }
  const cadenceMs = input.advisor_cadence_minutes * 60_000;
  const holdUntilMs = issueCreatedMs + cadenceMs;
  if (nowMs >= holdUntilMs) {
    return Object.freeze({ hold: false, reason: 'cadence_elapsed' });
  }
  const siblings = input.same_module_siblings.filter(sibling => sibling.number !== input.issue.number);
  const recentSiblings = siblings.filter((sibling) => {
    const enteredMs = Date.parse(sibling.created_at);
    return !Number.isNaN(enteredMs) && enteredMs <= nowMs && nowMs - enteredMs <= cadenceMs;
  });
  if (recentSiblings.length > 0) {
    return Object.freeze({
      hold: true,
      reason: 'recent_same_module_sibling',
      hold_until: new Date(holdUntilMs).toISOString(),
      sibling_issues: Object.freeze(distinctNumbers(recentSiblings.map(sibling => sibling.number))),
    });
  }
  const missingTargetSiblings = siblings.filter(sibling => (sibling.target_files ?? []).length === 0);
  if (missingTargetSiblings.length > 0) {
    return Object.freeze({
      hold: true,
      reason: 'sibling_missing_target_files',
      hold_until: new Date(holdUntilMs).toISOString(),
      sibling_issues: Object.freeze(distinctNumbers(missingTargetSiblings.map(sibling => sibling.number))),
    });
  }
  return Object.freeze({ hold: false, reason: 'no_sibling_signal' });
}

export interface AbsorbIntoRunningUnitInputV1 {
  readonly stage: 'pre_pr' | 'post_pr_before_round_1' | 'in_or_after_round_1';
  readonly unit_tier: 'low' | 'medium' | 'high';
  readonly candidate_tier: 'low' | 'medium' | 'high';
  readonly unit_route?: RoutingClass;
  readonly candidate_route?: RoutingClass;
  readonly claimed_write_scope: readonly string[];
  readonly candidate_target_files: readonly string[];
  readonly combined_product_lines?: number | null;
  readonly dual_signoff?: boolean;
}

export type AbsorbIntoRunningUnitDecisionV1 =
  | { readonly absorb: true; readonly mode: 'pre_pr_in_scope' | 'post_pr_dual_signoff' }
  | {
    readonly absorb: false;
    readonly reason:
      | 'after_review_round_1'
      | 'tier_high_mix_forbidden'
      | 'tier_high_post_pr_forbidden'
      | 'route_frontend_mix_forbidden'
      | 'outside_claimed_write_scope'
      | 'missing_target_files'
      | 'exceeds_product_line_cap'
      | 'dual_signoff_required';
  };

function normalizeScopePath(raw: string): string | null {
  const normalized = raw.trim().replaceAll('\\', '/').replace(/^\.\//u, '').replace(/\/+$/u, '');
  if (normalized === '' || normalized.includes('..') || normalized.includes('://')) return null;
  return normalized;
}

function isPathWithinScope(target: string, scope: readonly string[]): boolean {
  return scope.some(entry => target === entry || target.startsWith(`${entry}/`));
}

/**
 * Pure running-unit absorption gate (#3823):
 * - Pre-PR: absorbs when candidate targets lie within the unit's claimed write scope.
 * - Post-PR before review round 1: absorbs Low/Medium work up to 500 combined product lines with dual sign-off.
 * - Never absorbs during or after review round 1, never mixes `tier:high` with Low/Medium, and never mixes `route:frontend` with backend.
 */
export function canAbsorbIntoRunningUnit(input: AbsorbIntoRunningUnitInputV1): AbsorbIntoRunningUnitDecisionV1 {
  if (input.stage === 'in_or_after_round_1') {
    return Object.freeze({ absorb: false, reason: 'after_review_round_1' });
  }
  if ((input.unit_tier === 'high') !== (input.candidate_tier === 'high')) {
    return Object.freeze({ absorb: false, reason: 'tier_high_mix_forbidden' });
  }
  if (input.unit_route !== undefined && input.candidate_route !== undefined
    && (input.unit_route === 'frontend') !== (input.candidate_route === 'frontend')) {
    return Object.freeze({ absorb: false, reason: 'route_frontend_mix_forbidden' });
  }
  if (input.stage === 'pre_pr') {
    const scope = input.claimed_write_scope.map(normalizeScopePath).filter((path): path is string => path !== null);
    const targets = input.candidate_target_files.map(normalizeScopePath).filter((path): path is string => path !== null);
    if (scope.length === 0 || targets.length === 0 || targets.length !== input.candidate_target_files.length) {
      return Object.freeze({ absorb: false, reason: 'missing_target_files' });
    }
    return targets.every(target => isPathWithinScope(target, scope))
      ? Object.freeze({ absorb: true, mode: 'pre_pr_in_scope' })
      : Object.freeze({ absorb: false, reason: 'outside_claimed_write_scope' });
  }
  if (input.unit_tier === 'high' || input.candidate_tier === 'high') {
    return Object.freeze({ absorb: false, reason: 'tier_high_post_pr_forbidden' });
  }
  if (typeof input.combined_product_lines !== 'number'
    || !Number.isFinite(input.combined_product_lines)
    || input.combined_product_lines < 0
    || input.combined_product_lines > MAX_ABSORB_POST_PR_PRODUCT_LINES) {
    return Object.freeze({ absorb: false, reason: 'exceeds_product_line_cap' });
  }
  if (input.dual_signoff !== true) {
    return Object.freeze({ absorb: false, reason: 'dual_signoff_required' });
  }
  return Object.freeze({ absorb: true, mode: 'post_pr_dual_signoff' });
}
