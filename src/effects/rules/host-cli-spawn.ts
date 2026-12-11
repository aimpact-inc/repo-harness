/**
 * AST dataflow & type-provenance analyzer for `HOST_CLI_DIRECT_SPAWN`,
 * operating on `source-ast` AST nodes with zero `typescript` runtime dependency.
 */
import { dirname, relative, resolve } from 'node:path';
import {
  CHILD_PROCESS_SPAWN_FUNCS,
  CHILD_PROCESS_SPECIFIERS,
  HOST_CLI_LAUNCHER_OWNERS,
  HOST_CLI_OWNERS,
  LAUNCH_TARGET_PROPS,
  hostCliFromExecutableText,
  hostCliFromShellCommand,
  shellDialectFromPath,
  stateBoundaryViolation,
  type HostCliName,
  type ShellDialect,
  type StateBoundaryViolation,
} from '../../core/ci/state-boundaries';
import {
  forEachChild,
  visitAst,
  type AstBindingName,
  type AstCallExpression,
  type AstExpression,
  type AstIdentifier,
  type AstInterfaceDeclaration,
  type AstNode,
  type AstParameterDeclaration,
  type AstPropertyName,
  type AstSourceFile,
  type AstStatement,
  type AstTypeAliasDeclaration,
  type AstTypeNode,
  type AstVariableDeclaration,
  type AstVariableDeclarationList,
} from './source-ast';

const MAX_STRING_COMBINATIONS = 64;
const TYPE_WRAPPERS = new Set(['NonNullable', 'Readonly', 'Required', 'Partial', 'Awaited']);

export interface HostCliCtx {
  readonly repoRoot: string;
  readonly getSource: (relPath: string) => AstSourceFile | undefined;
  readonly source: AstSourceFile;
}

const normalizePosix = (value: string): string => value.replaceAll('\\', '/').replace(/^\.\//, '');
const relPosix = (repoRoot: string, absolutePath: string): string => normalizePosix(relative(repoRoot, absolutePath));

function nodeViolation(
  repoRoot: string,
  source: AstSourceFile,
  node: AstNode,
  code: string,
  message: string,
): StateBoundaryViolation {
  return stateBoundaryViolation(
    code,
    relPosix(repoRoot, resolve(repoRoot, source.fileName)),
    message,
    node.line,
    node.column,
  );
}

function unwrapExpression(node: AstExpression, unwrapAwait = false): AstExpression {
  let c = node;
  while (
    c.kind === 'ParenthesizedExpression'
    || c.kind === 'AsExpression'
    || c.kind === 'NonNullExpression'
    || c.kind === 'SatisfiesExpression'
    || (unwrapAwait && c.kind === 'AwaitExpression')
  ) {
    c = c.expression;
  }
  return c;
}
const unwrapValueExpression = (node: AstExpression): AstExpression => unwrapExpression(node, true);

const isFunctionLikeNode = (n: AstNode): boolean =>
  n.kind === 'FunctionDeclaration'
  || n.kind === 'FunctionExpression'
  || n.kind === 'ArrowFunction'
  || n.kind === 'MethodDeclaration'
  || n.kind === 'ConstructorDeclaration';

type StatementContainerNode = AstNode & { readonly statements: readonly AstStatement[] };
const isStatementContainerNode = (n: AstNode): n is StatementContainerNode =>
  n.kind === 'Block' || n.kind === 'CaseClause' || n.kind === 'DefaultClause' || n.kind === 'SourceFile';

const isLoopStatementNode = (n: AstNode): boolean =>
  n.kind === 'ForStatement'
  || n.kind === 'ForInStatement'
  || n.kind === 'ForOfStatement'
  || n.kind === 'WhileStatement'
  || n.kind === 'DoStatement';

const isVarDeclList = (n: AstNode | undefined): n is AstVariableDeclarationList =>
  n !== undefined && n.kind === 'VariableDeclarationList' && n.flag === 'var';

function withVisited<T>(visited: Set<AstNode>, node: AstNode, fn: () => T): T {
  visited.add(node);
  try { return fn(); } finally { visited.delete(node); }
}

function dedupeBy<T>(items: readonly T[], keyOf: (item: T) => string): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const k = keyOf(item);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function branchSubexpressions(expr: AstExpression): readonly AstExpression[] | null {
  if (expr.kind === 'ConditionalExpression') return [expr.whenTrue, expr.whenFalse];
  if (expr.kind !== 'BinaryExpression') return null;
  return expr.operator === '&&'
    ? [expr.right]
    : (expr.operator === '??' || expr.operator === '||')
      ? [expr.left, expr.right]
      : null;
}

function callName(node: AstExpression): string | null {
  if (node.kind === 'Identifier') return node.text;
  if (node.kind !== 'PropertyAccessExpression') return null;
  const receiver = callName(node.expression);
  return receiver ? `${receiver}.${node.name.text}` : node.name.text;
}

function isAssignedAstIdentifier(identifier: AstIdentifier): boolean {
  let target: AstNode = identifier;
  while (target.parent) {
    const parent: AstNode = target.parent;
    if (parent.kind === 'PropertyAssignment') {
      if (parent.initializer !== target) return false;
      target = parent;
      continue;
    }
    if (parent.kind === 'BinaryExpression') {
      return parent.left === target && (
        parent.operator === '=' || parent.operator === '+=' || parent.operator === '-='
        || parent.operator === '*=' || parent.operator === '/=' || parent.operator === '%='
        || parent.operator === '**=' || parent.operator === '<<=' || parent.operator === '>>='
        || parent.operator === '>>>=' || parent.operator === '&=' || parent.operator === '^='
        || parent.operator === '|=' || parent.operator === '&&=' || parent.operator === '||='
        || parent.operator === '??='
      );
    }
    if (parent.kind === 'PrefixUnaryExpression' || parent.kind === 'PostfixUnaryExpression') {
      return parent.operator === '++' || parent.operator === '--';
    }
    if (parent.kind === 'ForInStatement' || parent.kind === 'ForOfStatement') {
      return parent.initializer === target;
    }
    if (
      parent.kind === 'ParenthesizedExpression'
      || parent.kind === 'ArrayLiteralExpression'
      || parent.kind === 'ObjectLiteralExpression'
      || parent.kind === 'SpreadElement'
      || parent.kind === 'SpreadAssignment'
      || parent.kind === 'ShorthandPropertyAssignment'
      || parent.kind === 'NonNullExpression'
    ) {
      target = parent;
      continue;
    }
    return false;
  }
  return false;
}

type BindingStep =
  | { readonly kind: 'prop'; readonly keys: readonly string[]; readonly defaultInit?: AstExpression }
  | { readonly kind: 'index'; readonly index: number; readonly defaultInit?: AstExpression };

type LexicalBinding =
  | { readonly kind: 'var'; readonly decl: AstVariableDeclaration; readonly steps: readonly BindingStep[]; readonly isAmbient: boolean; readonly forOfExpr?: AstExpression }
  | { readonly kind: 'param'; readonly decl: AstParameterDeclaration; readonly steps: readonly BindingStep[] }
  | { readonly kind: 'func'; readonly decl: AstNode; readonly isAmbient: boolean }
  | { readonly kind: 'import_named'; readonly decl: AstNode; readonly specifier: string; readonly importedName: string }
  | { readonly kind: 'import_default' | 'import_namespace'; readonly decl: AstNode; readonly specifier: string }
  | { readonly kind: 'other'; readonly decl: AstNode };

function matchBindingPattern(
  pattern: AstBindingName,
  name: string,
  scopeNode: AstNode,
  ctx: HostCliCtx,
  visited: Set<AstNode>,
): readonly BindingStep[] | null {
  if (pattern.kind === 'Identifier') return pattern.text === name ? [] : null;
  if (pattern.kind === 'ObjectBindingPattern') {
    for (const el of pattern.elements) {
      if (el.dotDotDot) continue;
      const inner = matchBindingPattern(el.name, name, scopeNode, ctx, visited);
      if (inner !== null) {
        const keys = el.propertyName
          ? propertyKeyNames(el.propertyName, scopeNode, ctx, visited)
          : (el.name.kind === 'Identifier' ? [el.name.text] : []);
        return [{ kind: 'prop', keys, ...(el.initializer ? { defaultInit: el.initializer } : {}) }, ...inner];
      }
    }
  } else if (pattern.kind === 'ArrayBindingPattern') {
    for (let i = 0; i < pattern.elements.length; i += 1) {
      const el = pattern.elements[i]!;
      if (el.kind === 'OmittedExpression' || el.dotDotDot) continue;
      const inner = matchBindingPattern(el.name, name, scopeNode, ctx, visited);
      if (inner !== null) return [{ kind: 'index', index: i, ...(el.initializer ? { defaultInit: el.initializer } : {}) }, ...inner];
    }
  }
  return null;
}

const SPAWN_PROP_NAMES = new Set([
  'bind',
  'spawn',
  'spawnSync',
  ...CHILD_PROCESS_SPAWN_FUNCS,
]);

type HoistedVarRecord = {
  readonly decl: AstVariableDeclaration;
  readonly isAmbient: boolean;
  readonly forOfExpr?: AstExpression;
};

const hoistedVarIndexCache = new WeakMap<AstNode, ReadonlyMap<string, readonly HoistedVarRecord[]>>();

function collectHoistedVars(root: AstNode): ReadonlyMap<string, readonly HoistedVarRecord[]> {
  const cached = hoistedVarIndexCache.get(root);
  if (cached) return cached;
  const map = new Map<string, HoistedVarRecord[]>();
  const walk = (n: AstNode): void => {
    if (n !== root && (isFunctionLikeNode(n) || n.kind === 'ModuleDeclaration')) return;
    if (n.kind === 'VariableDeclaration' && isVarDeclList(n.parent)) {
      const st = n.parent.parent;
      const rec: HoistedVarRecord = {
        decl: n,
        isAmbient: Boolean(st && st.kind === 'VariableStatement' && st.isDeclare),
        ...(st && st.kind === 'ForOfStatement' ? { forOfExpr: st.expression } : {}),
      };
      const names: string[] = [];
      const collectNames = (pat: AstBindingName): void => {
        if (pat.kind === 'Identifier') { if (pat.text) names.push(pat.text); }
        else if (pat.kind === 'ObjectBindingPattern') for (const el of pat.elements) collectNames(el.name);
        else if (pat.kind === 'ArrayBindingPattern') for (const el of pat.elements) if (el.kind !== 'OmittedExpression') collectNames(el.name);
      };
      collectNames(n.name);
      for (const name of names) {
        const list = map.get(name);
        if (list) list.push(rec);
        else map.set(name, [rec]);
      }
      return;
    }
    forEachChild(n, walk);
  };
  walk(root);
  hoistedVarIndexCache.set(root, map);
  return map;
}

function findHoistedVarBinding(
  root: AstNode,
  name: string,
  ctx: HostCliCtx,
  visited: Set<AstNode>,
): Extract<LexicalBinding, { kind: 'var' }> | null {
  const candidates = collectHoistedVars(root).get(name);
  if (!candidates) return null;
  for (const rec of candidates) {
    const steps = matchBindingPattern(rec.decl.name, name, rec.decl, ctx, visited);
    if (steps !== null) {
      return {
        kind: 'var',
        decl: rec.decl,
        steps,
        isAmbient: rec.isAmbient,
        ...(rec.forOfExpr ? { forOfExpr: rec.forOfExpr } : {}),
      };
    }
  }
  return null;
}

const containerBindingsCache = new WeakMap<AstNode, ReadonlyMap<string, LexicalBinding | readonly Extract<LexicalBinding, { kind: 'var' }>[]>>();

function indexContainerBindings(
  container: StatementContainerNode,
): ReadonlyMap<string, LexicalBinding | readonly Extract<LexicalBinding, { kind: 'var' }>[]> {
  const cached = containerBindingsCache.get(container);
  if (cached) return cached;
  const map = new Map<string, LexicalBinding | Extract<LexicalBinding, { kind: 'var' }>[]>();
  for (const s of container.statements) {
    if (s.kind === 'VariableStatement' && s.declarationList.flag !== 'var') {
      const isAmbient = s.isDeclare;
      for (const decl of s.declarationList.declarations) {
        if (decl.name.kind === 'Identifier') {
          if (decl.name.text && !map.has(decl.name.text)) map.set(decl.name.text, { kind: 'var', decl, steps: [], isAmbient });
        } else {
          const recordNames = (pat: AstBindingName): void => {
            if (pat.kind === 'Identifier') {
              if (!pat.text) return;
              const entry = map.get(pat.text);
              const rec: Extract<LexicalBinding, { kind: 'var' }> = { kind: 'var', decl, steps: [], isAmbient };
              if (Array.isArray(entry)) entry.push(rec);
              else if (!entry) map.set(pat.text, [rec]);
            } else if (pat.kind === 'ObjectBindingPattern') {
              for (const el of pat.elements) recordNames(el.name);
            } else if (pat.kind === 'ArrayBindingPattern') {
              for (const el of pat.elements) if (el.kind !== 'OmittedExpression') recordNames(el.name);
            }
          };
          recordNames(decl.name);
        }
      }
    } else if (s.kind === 'FunctionDeclaration' && s.name?.text) {
      if (!map.has(s.name.text)) map.set(s.name.text, { kind: 'func', decl: s, isAmbient: s.body === undefined || s.isDeclare });
    } else if ((s.kind === 'ClassDeclaration' || s.kind === 'EnumDeclaration') && s.name?.text) {
      if (!map.has(s.name.text)) map.set(s.name.text, { kind: 'other', decl: s });
    } else if (s.kind === 'ImportDeclaration' && s.moduleSpecifier) {
      const spec = s.moduleSpecifier.text;
      if (s.defaultName?.text && !map.has(s.defaultName.text)) map.set(s.defaultName.text, { kind: 'import_default', decl: s, specifier: spec });
      if (s.namespaceName?.text && !map.has(s.namespaceName.text)) map.set(s.namespaceName.text, { kind: 'import_namespace', decl: s, specifier: spec });
      if (s.namedImports) {
        for (const el of s.namedImports) {
          if (!map.has(el.name.text)) {
            map.set(el.name.text, { kind: 'import_named', decl: el, specifier: spec, importedName: el.propertyName?.text ?? el.name.text });
          }
        }
      }
    } else if (s.kind === 'ImportEqualsDeclaration' && s.name.text && s.moduleSpecifier) {
      if (!map.has(s.name.text)) map.set(s.name.text, { kind: 'import_namespace', decl: s, specifier: s.moduleSpecifier.text });
    }
  }
  containerBindingsCache.set(container, map);
  return map;
}

function findLexicalBinding(
  scopeNode: AstNode,
  name: string,
  ctx: HostCliCtx,
  visited = new Set<AstNode>(),
): LexicalBinding | null {
  for (let cur: AstNode | undefined = scopeNode; cur; cur = cur.parent) {
    if (isFunctionLikeNode(cur)) {
      const params = (cur as { readonly parameters?: readonly AstParameterDeclaration[] }).parameters ?? [];
      for (const param of params) {
        const steps = matchBindingPattern(param.name, name, param, ctx, visited);
        if (steps !== null) return { kind: 'param', decl: param, steps };
      }
      if (cur.kind === 'FunctionExpression' && cur.name?.text === name) {
        return { kind: 'func', decl: cur, isAmbient: false };
      }
    }
    if (cur.kind === 'CatchClause' && cur.variableDeclaration) {
      const steps = matchBindingPattern(cur.variableDeclaration.name, name, cur.variableDeclaration, ctx, visited);
      if (steps !== null) return { kind: 'var', decl: cur.variableDeclaration, steps, isAmbient: false };
    }
    if (
      (cur.kind === 'ForStatement' || cur.kind === 'ForInStatement' || cur.kind === 'ForOfStatement')
      && cur.initializer
      && cur.initializer.kind === 'VariableDeclarationList'
      && cur.initializer.flag !== 'var'
    ) {
      const forOfExpr = cur.kind === 'ForOfStatement' ? cur.expression : undefined;
      for (const decl of cur.initializer.declarations) {
        const steps = matchBindingPattern(decl.name, name, decl, ctx, visited);
        if (steps !== null) return { kind: 'var', decl, steps, isAmbient: false, ...(forOfExpr ? { forOfExpr } : {}) };
      }
    }
    if (isStatementContainerNode(cur)) {
      const hit = indexContainerBindings(cur).get(name);
      if (hit !== undefined) {
        if (!Array.isArray(hit)) return hit as LexicalBinding;
        for (const rec of hit) {
          const steps = matchBindingPattern(rec.decl.name, name, rec.decl, ctx, visited);
          if (steps !== null) return { kind: 'var', decl: rec.decl, steps, isAmbient: rec.isAmbient };
        }
      }
    }
    if (isFunctionLikeNode(cur) || cur.kind === 'SourceFile' || cur.kind === 'ModuleDeclaration') {
      const h = findHoistedVarBinding(cur, name, ctx, visited);
      if (h) return h;
    }
  }
  return null;
}

function bindingOwnerScope(decl: AstVariableDeclaration | AstParameterDeclaration, source: AstSourceFile): AstNode {
  const blockScoped = decl.kind === 'VariableDeclaration'
    && decl.parent?.kind === 'VariableDeclarationList'
    && (decl.parent.flag === 'const' || decl.parent.flag === 'let');
  for (let cur: AstNode | undefined = decl.parent; cur; cur = cur.parent) {
    if (blockScoped ? isStatementContainerNode(cur) : (isFunctionLikeNode(cur) || cur.kind === 'SourceFile')) return cur;
  }
  return source;
}

type VariableWriteKind = 'assign' | 'plus_assign' | 'logical_assign' | 'for_of' | 'other_compound';
interface VariableWrite {
  readonly pos: number;
  readonly endPos: number;
  readonly statement: AstStatement | null;
  readonly container: StatementContainerNode | null;
  readonly enclosingFunction: AstNode | null;
  readonly rhs: AstExpression | null;
  readonly steps: readonly BindingStep[];
  readonly kind: VariableWriteKind;
  readonly mustExecuteInContainer: boolean;
  readonly loops: ReadonlySet<AstNode>;
}

const writesByDeclCache = new WeakMap<AstNode, Map<string, VariableWrite[]>>();

function collectWritesToDecl(
  decl: AstVariableDeclaration | AstParameterDeclaration,
  targetName: string,
  ownerScope: AstNode,
  ctx: HostCliCtx,
): VariableWrite[] {
  let byName = writesByDeclCache.get(decl);
  const cached = byName?.get(targetName);
  if (cached) return cached;
  const writes: VariableWrite[] = [];
  const isVarOrParam = decl.kind === 'ParameterDeclaration' || (decl.kind === 'VariableDeclaration' && isVarDeclList(decl.parent));
  const addMeta = (
    node: AstNode,
    exprNode: AstNode,
    rhs: AstExpression | null,
    steps: readonly BindingStep[],
    kind: VariableWriteKind,
  ): void => {
    const loops = new Set<AstNode>();
    let enclosingFunction: AstNode | null = null;
    for (let c = node.parent; c && c !== ownerScope; c = c.parent) {
      if (isLoopStatementNode(c)) loops.add(c);
      if (enclosingFunction === null && isFunctionLikeNode(c)) enclosingFunction = c;
    }
    let top = exprNode;
    while (top.parent && top.parent.kind === 'ParenthesizedExpression') top = top.parent;
    const statement = (top.kind === 'ExpressionStatement' || top.kind === 'VariableStatement')
      ? top
      : (top.parent && top.parent.kind === 'ExpressionStatement' ? top.parent : null);
    const container = statement?.parent && isStatementContainerNode(statement.parent) ? statement.parent : null;
    const endPos = (top.kind === 'ForOfStatement' || top.kind === 'ForStatement') && rhs ? rhs.end : (statement ?? top).end;
    writes.push({
      pos: (statement ?? top).start,
      endPos,
      statement,
      container,
      enclosingFunction,
      rhs,
      steps,
      kind,
      mustExecuteInContainer: statement !== null && container !== null,
      loops,
    });
  };
  visitAst(ownerScope, (node) => {
    if (isVarOrParam && node.kind === 'VariableDeclaration' && isVarDeclList(node.parent)) {
      const parentStmt = node.parent.parent;
      const rhs = node.initializer ?? (parentStmt && parentStmt.kind === 'ForOfStatement' ? parentStmt.expression : null);
      if (rhs && parentStmt) {
        const steps = matchBindingPattern(node.name, targetName, node, ctx, new Set());
        if (steps !== null && findLexicalBinding(node, targetName, ctx)?.decl === decl) {
          addMeta(node, parentStmt, rhs, steps, parentStmt.kind === 'ForOfStatement' ? 'for_of' : 'assign');
        }
      }
      return;
    }
    if (node.kind !== 'Identifier' || node.text !== targetName || !isAssignedAstIdentifier(node)) return;
    if (findLexicalBinding(node, targetName, ctx)?.decl !== decl) return;
    const steps: BindingStep[] = [];
    let pendingDefault: AstExpression | undefined;
    let cur: AstNode = node;
    let rhs: AstExpression | null = null;
    let kind: VariableWriteKind = 'other_compound';
    while (cur.parent) {
      const p: AstNode = cur.parent;
      if (p.kind === 'ParenthesizedExpression' || p.kind === 'NonNullExpression') { cur = p; continue; }
      if (p.kind === 'BinaryExpression' && p.left === cur) {
        const op = p.operator;
        const gp = p.parent;
        if (op === '=' && gp && (gp.kind === 'ArrayLiteralExpression' || gp.kind === 'PropertyAssignment')) {
          pendingDefault = p.right;
          cur = p;
          continue;
        }
        cur = p;
        if (op === '=') { rhs = p.right; kind = 'assign'; }
        else if (steps.length === 0 && op === '+=') { rhs = p.right; kind = 'plus_assign'; }
        else if (steps.length === 0 && (op === '??=' || op === '||=' || op === '&&=')) { rhs = p.right; kind = 'logical_assign'; }
        break;
      }
      if (p.kind === 'ShorthandPropertyAssignment') {
        const def = p.objectAssignmentInitializer ?? pendingDefault;
        steps.unshift({ kind: 'prop', keys: [p.name.text], ...(def ? { defaultInit: def } : {}) });
        pendingDefault = undefined;
        cur = p;
        continue;
      }
      if (p.kind === 'PropertyAssignment' && p.initializer === cur) {
        steps.unshift({ kind: 'prop', keys: propertyKeyNames(p.name, p, ctx, new Set()), ...(pendingDefault ? { defaultInit: pendingDefault } : {}) });
        pendingDefault = undefined;
        cur = p;
        continue;
      }
      if (p.kind === 'ObjectLiteralExpression') { cur = p; continue; }
      if (p.kind === 'ArrayLiteralExpression') {
        const idx = p.elements.indexOf(cur as never);
        if (idx < 0) break;
        steps.unshift({ kind: 'index', index: idx, ...(pendingDefault ? { defaultInit: pendingDefault } : {}) });
        pendingDefault = undefined;
        cur = p;
        continue;
      }
      if (p.kind === 'ForOfStatement' && p.initializer === cur) { rhs = p.expression; kind = 'for_of'; cur = p; break; }
      cur = p;
      break;
    }
    addMeta(node, cur, rhs, steps, kind);
  });
  if (!byName) writesByDeclCache.set(decl, byName = new Map());
  byName.set(targetName, writes);
  return writes;
}

type ReachingValue =
  | { readonly kind: 'expr'; readonly node: AstExpression; readonly fromDestructuredProps?: readonly string[] }
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'unknown' };

interface StringResolution { readonly values: readonly string[]; readonly complete: boolean; }
interface ScopedArg { readonly node: AstExpression; readonly scope: AstNode; }
interface ObjectPropLookup {
  readonly values: readonly ScopedArg[];
  readonly resolvedObject: boolean;
  readonly hasUnknownOverride: boolean;
  readonly definitelyPresent: boolean;
}

const dedupeReachingValues = (values: readonly ReachingValue[]) => dedupeBy(values, (v) =>
  v.kind === 'string'
    ? `s:${v.value}`
    : v.kind === 'unknown'
      ? 'u'
      : `${v.fromDestructuredProps ? v.fromDestructuredProps.join(',') : 'e'}:${v.node.start}:${v.node.end}:${v.node.kind}`);

function reachingForIdentifier(
  expr: AstIdentifier,
  scopeNode: AstNode,
  ctx: HostCliCtx,
  visited: Set<AstNode>,
): { readonly binding: Extract<LexicalBinding, { kind: 'var' | 'param' }>; readonly values: ReachingValue[] } | null {
  const b = findLexicalBinding(scopeNode, expr.text, ctx, visited);
  if (!b || (b.kind !== 'var' && b.kind !== 'param')) return null;
  return {
    binding: b,
    values: reachingValues(b.decl, expr.text, scopeNode, ctx, visited, b.steps, b.kind === 'var' ? b.forOfExpr : undefined),
  };
}

function resolveSingleObjectKey(
  objNode: AstExpression,
  key: string,
  scopeNode: AstNode,
  ctx: HostCliCtx,
  visited: Set<AstNode>,
): ObjectPropLookup {
  const expr = unwrapValueExpression(objNode);
  if (expr.kind === 'ObjectLiteralExpression') {
    let current: ScopedArg[] = [];
    let hasUnknownOverride = false;
    let definitelyPresent = false;
    for (const prop of expr.properties) {
      if (prop.kind === 'PropertyAssignment' || prop.kind === 'ShorthandPropertyAssignment') {
        const names = prop.kind === 'PropertyAssignment'
          ? propertyKeyNames(prop.name, scopeNode, ctx, visited)
          : [prop.name.text];
        if (names.includes(key)) {
          const val: ScopedArg = { node: prop.kind === 'PropertyAssignment' ? prop.initializer : prop.name, scope: scopeNode };
          if (names.length === 1) { current = [val]; hasUnknownOverride = false; definitelyPresent = true; }
          else current.push(val);
        }
      } else if (prop.kind === 'SpreadAssignment') {
        const sub = resolveSingleObjectKey(prop.expression, key, scopeNode, ctx, visited);
        if (sub.resolvedObject) {
          if (sub.definitelyPresent) { current = [...sub.values]; hasUnknownOverride = sub.hasUnknownOverride; definitelyPresent = true; }
          else { current.push(...sub.values); if (sub.hasUnknownOverride) hasUnknownOverride = true; }
        } else hasUnknownOverride = true;
      }
    }
    return { values: current, resolvedObject: true, hasUnknownOverride, definitelyPresent };
  }
  const branches = branchSubexpressions(expr);
  if (branches) {
    const subs = branches.map((b) => resolveSingleObjectKey(b, key, scopeNode, ctx, visited));
    const isAnd = expr.kind === 'BinaryExpression' && expr.operator === '&&';
    return {
      values: subs.flatMap((s) => s.values),
      resolvedObject: subs.every((s) => s.resolvedObject),
      hasUnknownOverride: subs.some((s) => s.hasUnknownOverride),
      definitelyPresent: !isAnd && subs.every((s) => s.definitelyPresent),
    };
  }
  if (expr.kind === 'Identifier') {
    const hit = reachingForIdentifier(expr, scopeNode, ctx, visited);
    if (!hit || hit.values.length === 0) return { values: [], resolvedObject: false, hasUnknownOverride: true, definitelyPresent: false };
    const values: ScopedArg[] = [];
    let resolvedObject = true;
    let hasUnknownOverride = false;
    let definitelyPresent = true;
    for (const c of hit.values) {
      if (c.kind !== 'expr' || c.fromDestructuredProps || visited.has(c.node)) {
        resolvedObject = false;
        hasUnknownOverride = true;
        definitelyPresent = false;
        continue;
      }
      const sub = withVisited(visited, c.node, () => resolveSingleObjectKey(c.node, key, c.node, ctx, visited));
      values.push(...sub.values);
      if (!sub.resolvedObject) resolvedObject = false;
      if (sub.hasUnknownOverride) hasUnknownOverride = true;
      if (!sub.definitelyPresent) definitelyPresent = false;
    }
    return { values, resolvedObject, hasUnknownOverride, definitelyPresent };
  }
  return { values: [], resolvedObject: false, hasUnknownOverride: true, definitelyPresent: false };
}

function resolveObjectPropertyValues(
  objNode: AstExpression,
  keys: readonly string[],
  scopeNode: AstNode,
  ctx: HostCliCtx,
  visited: Set<AstNode>,
): ObjectPropLookup {
  const uniqueKeys = [...new Set(keys)];
  if (uniqueKeys.length === 0) return { values: [], resolvedObject: false, hasUnknownOverride: true, definitelyPresent: false };
  if (uniqueKeys.length === 1) return resolveSingleObjectKey(objNode, uniqueKeys[0]!, scopeNode, ctx, visited);
  const subs = uniqueKeys.map((k) => resolveSingleObjectKey(objNode, k, scopeNode, ctx, visited));
  return {
    values: subs.flatMap((s) => s.values),
    resolvedObject: subs.every((s) => s.resolvedObject),
    hasUnknownOverride: subs.some((s) => s.hasUnknownOverride),
    definitelyPresent: subs.every((s) => s.definitelyPresent),
  };
}

function expandElements(
  items: readonly AstExpression[],
  scopeNode: AstNode,
  ctx: HostCliCtx,
  visited: Set<AstNode>,
  allowPartialEmpty: boolean,
): Array<readonly ScopedArg[]> | null {
  let sets: ScopedArg[][] = [[]];
  for (const el of items) {
    if (el.kind === 'SpreadElement') {
      const sub = resolveArrayElementSets(el.expression, scopeNode, ctx, visited);
      if (!sub || sub.length === 0) return allowPartialEmpty || sets.every((s) => s.length > 0) ? sets : null;
      const next: ScopedArg[][] = [];
      for (const base of sets) for (const add of sub) if (next.length < 16) next.push([...base, ...add]);
      sets = next;
    } else {
      for (const base of sets) base.push({ node: el, scope: scopeNode });
    }
  }
  return sets;
}

function resolveArrayElementSets(
  node: AstExpression,
  scopeNode: AstNode,
  ctx: HostCliCtx,
  visited: Set<AstNode>,
): Array<readonly ScopedArg[]> | null {
  const expr = unwrapValueExpression(node);
  if (expr.kind === 'ArrayLiteralExpression') return expandElements(expr.elements, scopeNode, ctx, visited, false);
  const branches = branchSubexpressions(expr);
  if (branches) {
    const all = branches.flatMap((b) => resolveArrayElementSets(b, scopeNode, ctx, visited) ?? []);
    return all.length > 0 ? all.slice(0, 16) : null;
  }
  if (expr.kind === 'Identifier') {
    const hit = reachingForIdentifier(expr, scopeNode, ctx, visited);
    if (!hit) return null;
    const all = hit.values.flatMap((c) =>
      c.kind !== 'expr' || c.fromDestructuredProps || visited.has(c.node)
        ? []
        : (withVisited(visited, c.node, () => resolveArrayElementSets(c.node, c.node, ctx, visited)) ?? []));
    return all.length > 0 ? all.slice(0, 16) : null;
  }
  return null;
}

function projectReachingValue(
  node: AstExpression,
  steps: readonly BindingStep[],
  scopeNode: AstNode,
  ctx: HostCliCtx,
  visited: Set<AstNode>,
): ReachingValue[] {
  if (steps.length === 0) return [{ kind: 'expr', node }];
  const [first, ...rest] = steps;
  const out: ReachingValue[] = [];
  if (first!.kind === 'prop') {
    const lookup = resolveObjectPropertyValues(node, first!.keys, scopeNode, ctx, visited);
    if (lookup.resolvedObject) {
      for (const v of lookup.values) out.push(...projectReachingValue(v.node, rest, v.scope, ctx, visited));
      if ((!lookup.definitelyPresent || lookup.hasUnknownOverride) && first!.defaultInit) {
        out.push(...projectReachingValue(first!.defaultInit, rest, first!.defaultInit, ctx, visited));
      }
      return out;
    }
    if (rest.length === 0) out.push({ kind: 'expr', node, fromDestructuredProps: first!.keys });
    if (first!.defaultInit) out.push(...projectReachingValue(first!.defaultInit, rest, first!.defaultInit, ctx, visited));
    return out;
  }
  const sets = resolveArrayElementSets(node, scopeNode, ctx, visited);
  if (sets) {
    for (const els of sets) {
      const target = els[first!.index];
      const missing = !target || target.node.kind === 'OmittedExpression'
        || (target.node.kind === 'Identifier' && target.node.text === 'undefined' && findLexicalBinding(target.scope, 'undefined', ctx, visited) === null);
      if (!missing) out.push(...projectReachingValue(target.node, rest, target.scope, ctx, visited));
      else if (first!.defaultInit) out.push(...projectReachingValue(first!.defaultInit, rest, first!.defaultInit, ctx, visited));
    }
  } else if (first!.defaultInit) {
    out.push(...projectReachingValue(first!.defaultInit, rest, first!.defaultInit, ctx, visited));
  }
  return out;
}

function projectForOfValues(
  iterable: AstExpression,
  steps: readonly BindingStep[],
  scopeNode: AstNode,
  ctx: HostCliCtx,
  visited: Set<AstNode>,
): ReachingValue[] {
  const sets = resolveArrayElementSets(iterable, scopeNode, ctx, visited);
  return sets ? sets.flatMap((els) => els.flatMap((el) => projectReachingValue(el.node, steps, el.scope, ctx, visited))) : [];
}

function hasUnscopedJump(node: AstNode, includeContinue: boolean): boolean {
  let found = false;
  const walk = (n: AstNode): void => {
    if (found || isFunctionLikeNode(n) || isLoopStatementNode(n)) return;
    if (n.kind === 'BreakStatement' || (includeContinue && n.kind === 'ContinueStatement')) { found = true; return; }
    if (n.kind === 'SwitchStatement' && !includeContinue) return;
    forEachChild(n, walk);
  };
  walk(node);
  return found;
}

function reachingValues(
  decl: AstVariableDeclaration | AstParameterDeclaration,
  targetName: string,
  useNode: AstNode,
  ctx: HostCliCtx,
  visited: Set<AstNode>,
  bindingSteps: readonly BindingStep[] = [],
  forOfExpr?: AstExpression,
): ReachingValue[] {
  const initVals = (): ReachingValue[] => forOfExpr
    ? projectForOfValues(forOfExpr, bindingSteps, forOfExpr, ctx, visited)
    : (decl.initializer ? projectReachingValue(decl.initializer, bindingSteps, decl.initializer, ctx, visited) : []);
  if (decl.kind === 'VariableDeclaration' && decl.parent?.kind === 'VariableDeclarationList' && decl.parent.flag === 'const') {
    return dedupeReachingValues(initVals());
  }
  const ownerScope = bindingOwnerScope(decl, ctx.source);
  const writes = collectWritesToDecl(decl, targetName, ownerScope, ctx);
  const isVar = decl.kind === 'VariableDeclaration' && isVarDeclList(decl.parent);
  if (writes.length === 0) return dedupeReachingValues(initVals());

  const usePos = useNode.start;
  const ancestorContainers: StatementContainerNode[] = [];
  const ancestorContainerSet = new Set<AstNode>();
  const ancestorLoops = new Set<AstNode>();
  const ancestorFunctions = new Set<AstNode>();
  let crossedNestedFunction = false;
  for (let c: AstNode | undefined = useNode; c; c = c.parent) {
    if (!crossedNestedFunction && isStatementContainerNode(c)) {
      ancestorContainers.unshift(c);
      ancestorContainerSet.add(c);
    }
    if (isLoopStatementNode(c)) ancestorLoops.add(c);
    if (c === ownerScope) break;
    if (isFunctionLikeNode(c)) {
      ancestorFunctions.add(c);
      crossedNestedFunction = true;
    }
  }

  const resolveNodeStrings = (n: AstExpression): StringResolution =>
    visited.has(n) ? { values: [], complete: false } : withVisited(visited, n, () => resolvePossibleStrings(n, n, ctx, visited));
  const writeRhsValues = (w: VariableWrite): ReachingValue[] =>
    !w.rhs
      ? [{ kind: 'unknown' }]
      : w.kind === 'for_of'
        ? projectForOfValues(w.rhs, w.steps, w.rhs, ctx, visited)
        : projectReachingValue(w.rhs, w.steps, w.rhs, ctx, visited);
  const applyPlusAssign = (vals: ReachingValue[], w: VariableWrite, isDefinite: boolean): ReachingValue[] => {
    if (!w.rhs) return [...vals, { kind: 'unknown' }];
    const rhsRes = resolveNodeStrings(w.rhs);
    const baseOf = (v: ReachingValue): StringResolution | null =>
      v.kind === 'string'
        ? { values: [v.value], complete: true }
        : v.kind === 'expr' && !v.fromDestructuredProps
          ? resolveNodeStrings(v.node)
          : null;
    if (isDefinite && rhsRes.complete && rhsRes.values.length > 0) {
      const next: ReachingValue[] = [];
      let overflowed = false;
      for (const ex of vals) {
        const base = baseOf(ex);
        const folded = base && base.complete ? combineStringLists(base, rhsRes) : null;
        if (folded && folded.complete && next.length + folded.values.length <= MAX_STRING_COMBINATIONS) {
          for (const value of folded.values) next.push({ kind: 'string', value });
        } else {
          if (folded && !folded.complete) overflowed = true;
          next.push(ex);
        }
      }
      if (overflowed) next.push({ kind: 'unknown' });
      return dedupeReachingValues(next);
    }
    const out = [...vals];
    if (rhsRes.values.length > 0) {
      for (const ex of vals) {
        const base = baseOf(ex);
        if (base) for (const value of combineStringLists(base, rhsRes).values) out.push({ kind: 'string', value });
      }
    }
    if (!rhsRes.complete) out.push({ kind: 'unknown' });
    return dedupeReachingValues(out);
  };

  const writesByStmt = new Map<AstNode, VariableWrite>();
  for (const w of writes) if (w.statement && (w.kind === 'assign' || w.kind === 'plus_assign')) writesByStmt.set(w.statement, w);
  type KillRes = { readonly exits: boolean; readonly kills: boolean; readonly values: ReachingValue[] };
  const NO_KILL: KillRes = { exits: false, kills: false, values: [] };
  const stepInto = (s: AstStatement, state: { kills: boolean; vals: ReachingValue[] }): boolean => {
    const r = analyzeStmt(s);
    if (r.exits) return true;
    if (r.kills) { state.kills = true; state.vals = r.values; }
    else if (state.kills) {
      const pw = writesByStmt.get(s);
      if (pw?.kind === 'plus_assign') state.vals = applyPlusAssign(state.vals, pw, true);
      else {
        const start = s.start;
        const end = s.end;
        for (const w of writes) {
          if (w.pos >= start && w.endPos <= end) {
            state.vals = w.kind === 'plus_assign' ? applyPlusAssign(state.vals, w, false) : [...state.vals, ...writeRhsValues(w)];
          }
        }
        state.vals = dedupeReachingValues(state.vals);
      }
    }
    return false;
  };
  const analyzeStmt = (stmt: AstStatement): KillRes => {
    if (stmt.kind === 'ReturnStatement' || stmt.kind === 'ThrowStatement') return { exits: true, kills: false, values: [] };
    const direct = writesByStmt.get(stmt);
    if (direct) return direct.kind === 'assign' ? { exits: false, kills: true, values: writeRhsValues(direct) } : NO_KILL;
    if (stmt.kind === 'Block') {
      if (stmt.parent && stmt.parent.kind === 'LabeledStatement') return NO_KILL;
      const st = { kills: false, vals: [] as ReachingValue[] };
      for (const s of stmt.statements) {
        if (hasUnscopedJump(s, true)) return NO_KILL;
        if (stepInto(s, st)) return { exits: true, kills: false, values: [] };
      }
      return { exits: false, kills: st.kills, values: st.vals };
    }
    if (stmt.kind === 'IfStatement') {
      if (!stmt.elseStatement) return NO_KILL;
      const t = analyzeStmt(stmt.thenStatement);
      const e = analyzeStmt(stmt.elseStatement);
      if (t.exits && e.exits) return { exits: true, kills: false, values: [] };
      if (t.exits) return e;
      if (e.exits) return t;
      return t.kills && e.kills ? { exits: false, kills: true, values: dedupeReachingValues([...t.values, ...e.values]) } : NO_KILL;
    }
    if (stmt.kind === 'SwitchStatement') {
      const clauses = stmt.clauses;
      if (!clauses.some((c) => c.kind === 'DefaultClause')) return NO_KILL;
      const exitVals: ReachingValue[] = [];
      let anyReachableExit = false;
      for (let i = 0; i < clauses.length; i += 1) {
        const rawStmts = clauses[i]!.statements;
        const stmts = rawStmts.length === 1 && rawStmts[0]!.kind === 'Block' ? rawStmts[0]!.statements : rawStmts;
        const st = { kills: false, vals: [] as ReachingValue[] };
        let ended = false;
        for (const s of stmts) {
          if (s.kind === 'BreakStatement') {
            if (!st.kills) return NO_KILL;
            exitVals.push(...st.vals);
            anyReachableExit = true;
            ended = true;
            break;
          }
          if (s.kind === 'ContinueStatement') { ended = true; break; }
          if (hasUnscopedJump(s, true)) return NO_KILL;
          if (stepInto(s, st)) { ended = true; break; }
        }
        if (!ended && i === clauses.length - 1) {
          if (!st.kills) return NO_KILL;
          exitVals.push(...st.vals);
          anyReachableExit = true;
        }
      }
      return anyReachableExit ? { exits: false, kills: true, values: dedupeReachingValues(exitVals) } : { exits: true, kills: false, values: [] };
    }
    return NO_KILL;
  };

  let latestKillEnd = -1;
  let latestKillVals: ReachingValue[] | null = null;
  for (const container of ancestorContainers) {
    for (const stmt of container.statements) {
      if (stmt.end > usePos) break;
      const r = analyzeStmt(stmt);
      if (r.kills && stmt.end > latestKillEnd) { latestKillEnd = stmt.end; latestKillVals = r.values; }
    }
  }

  let values: ReachingValue[] = latestKillVals !== null ? [...latestKillVals] : (isVar ? [] : initVals());
  const seq: VariableWrite[] = [];
  const unord: VariableWrite[] = [];
  for (const w of writes) {
    const sharesLoop = [...w.loops].some((loop) => ancestorLoops.has(loop));
    const inNestedOther = w.enclosingFunction !== null && !ancestorFunctions.has(w.enclosingFunction);
    if (w.pos >= latestKillEnd && w.endPos <= usePos) (inNestedOther ? unord : seq).push(w);
    else if ((w.endPos > usePos || latestKillVals === null) && (sharesLoop || (crossedNestedFunction && latestKillVals === null))) unord.push(w);
  }
  seq.sort((a, b) => a.pos - b.pos);
  unord.sort((a, b) => a.pos - b.pos);
  const isUncondBlock = (c: AstNode | null): boolean =>
    c !== null && (ancestorContainerSet.has(c) || (c.kind === 'Block' && !(c.parent && c.parent.kind === 'LabeledStatement') && isUncondBlock(c.parent ?? null)));
  for (const w of seq) {
    values = w.kind === 'plus_assign'
      ? applyPlusAssign(values, w, w.mustExecuteInContainer && isUncondBlock(w.container))
      : [...values, ...writeRhsValues(w)];
  }
  for (const w of unord) {
    values = w.kind === 'plus_assign' ? applyPlusAssign(values, w, false) : [...values, ...writeRhsValues(w)];
  }
  return dedupeReachingValues(values);
}

function combineStringLists(left: StringResolution, right: StringResolution): StringResolution {
  if (left.values.length === 0 || right.values.length === 0) return { values: [], complete: false };
  const combined: string[] = [];
  let overflowed = false;
  for (const a of left.values) {
    for (const b of right.values) {
      if (combined.length >= MAX_STRING_COMBINATIONS) { overflowed = true; break; }
      combined.push(a + b);
    }
    if (overflowed) break;
  }
  return { values: [...new Set(combined)], complete: left.complete && right.complete && !overflowed };
}

function resolvePossibleStrings(
  node: AstExpression,
  scopeNode: AstNode,
  ctx: HostCliCtx,
  visited: Set<AstNode>,
): StringResolution {
  const expr = unwrapExpression(node);
  if (expr.kind === 'StringLiteral') return { values: [expr.text], complete: true };
  if (expr.kind === 'BinaryExpression' && expr.operator === '+') {
    return combineStringLists(
      resolvePossibleStrings(expr.left, scopeNode, ctx, visited),
      resolvePossibleStrings(expr.right, scopeNode, ctx, visited),
    );
  }
  const branches = branchSubexpressions(expr);
  if (branches) {
    const subs = branches.map((b) => resolvePossibleStrings(b, scopeNode, ctx, visited));
    const isAnd = expr.kind === 'BinaryExpression' && expr.operator === '&&';
    return { values: [...new Set(subs.flatMap((s) => s.values))], complete: !isAnd && subs.every((s) => s.complete) };
  }
  if (expr.kind === 'TemplateExpression') {
    let acc: StringResolution = { values: [expr.head.text], complete: true };
    for (const span of expr.templateSpans) {
      acc = combineStringLists(acc, resolvePossibleStrings(span.expression, scopeNode, ctx, visited));
      if (acc.values.length === 0) return { values: [], complete: false };
      acc = { values: acc.values.map((v) => v + span.literal.text), complete: acc.complete };
    }
    return { values: [...new Set(acc.values)], complete: acc.complete && acc.values.length > 0 };
  }
  if (expr.kind === 'Identifier') {
    const hit = reachingForIdentifier(expr, scopeNode, ctx, visited);
    if (!hit || hit.values.length === 0) return { values: [], complete: false };
    const collected: string[] = [];
    let complete = true;
    for (const c of hit.values) {
      if (c.kind === 'string') { collected.push(c.value); continue; }
      if (c.kind === 'unknown' || c.fromDestructuredProps || visited.has(c.node)) { complete = false; continue; }
      const res = withVisited(visited, c.node, () => resolvePossibleStrings(c.node, c.node, ctx, visited));
      collected.push(...res.values);
      if (!res.complete) complete = false;
    }
    const unique = [...new Set(collected)];
    return { values: unique, complete: complete && unique.length > 0 };
  }
  return { values: [], complete: false };
}

const propertyKeyNames = (nameNode: AstPropertyName, scopeNode: AstNode, ctx: HostCliCtx, visited: Set<AstNode>): readonly string[] =>
  nameNode.kind === 'Identifier' || nameNode.kind === 'StringLiteral'
    ? [nameNode.text]
    : nameNode.kind === 'ComputedPropertyName'
      ? resolvePossibleStrings(nameNode.expression, scopeNode, ctx, visited).values
      : [];

function staticPropertyNames(
  expr: AstExpression,
  scopeNode: AstNode,
  ctx: HostCliCtx,
  visited: Set<AstNode>,
): { readonly object: AstExpression; readonly names: readonly string[] } | null {
  if (expr.kind === 'PropertyAccessExpression') return { object: expr.expression, names: [expr.name.text] };
  if (expr.kind === 'ElementAccessExpression' && expr.argumentExpression) {
    const names = resolvePossibleStrings(expr.argumentExpression, scopeNode, ctx, visited).values;
    return names.length === 0 ? null : { object: expr.expression, names };
  }
  return null;
}

function unwrapReceiverOnlyBind(expr: AstExpression, scopeNode: AstNode, ctx: HostCliCtx, visited: Set<AstNode>): AstExpression | null {
  if (expr.kind !== 'CallExpression' || expr.arguments.length > 1 || expr.arguments.some((a) => a.kind === 'SpreadElement')) return null;
  const access = staticPropertyNames(unwrapValueExpression(expr.expression), scopeNode, ctx, visited);
  return access && access.names.includes('bind') ? access.object : null;
}

function resolveLocalSourceFile(ctx: HostCliCtx, specifier: string): { readonly rel: string; readonly source?: AstSourceFile } | null {
  if (!specifier.startsWith('.')) return null;
  const normalizedSpec = specifier.replaceAll('\\', '/');
  const baseRel = relPosix(ctx.repoRoot, resolve(ctx.repoRoot, dirname(ctx.source.fileName), normalizedSpec));
  const stem = baseRel.replace(/\.[cm]?[jt]sx?$/, '');
  for (const rel of [
    baseRel, `${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`,
    `${stem}.js`, `${stem}.jsx`, `${stem}.mjs`, `${stem}.cjs`,
    `${baseRel}/index.ts`, `${baseRel}/index.tsx`, `${baseRel}/index.mjs`, `${baseRel}/index.js`,
  ]) {
    const source = ctx.getSource(rel);
    if (source) return { rel, source };
  }
  return { rel: baseRel };
}

function isUnshadowedGlobalBun(node: AstExpression, scopeNode: AstNode, ctx: HostCliCtx, visited: Set<AstNode>): boolean {
  const expr = unwrapExpression(node);
  if (expr.kind === 'Identifier') {
    if (expr.text === 'Bun') {
      const b = findLexicalBinding(scopeNode, 'Bun', ctx, visited);
      return b === null || (b.kind === 'var' && b.isAmbient);
    }
    const hit = reachingForIdentifier(expr, scopeNode, ctx, visited);
    return Boolean(
      hit
      && hit.binding.kind === 'var'
      && hit.values.some((c) => c.kind === 'expr' && !c.fromDestructuredProps && !visited.has(c.node)
        && withVisited(visited, c.node, () => isUnshadowedGlobalBun(c.node, c.node, ctx, visited))),
    );
  }
  const access = staticPropertyNames(expr, scopeNode, ctx, visited);
  if (!access || !access.names.includes('Bun')) return false;
  const obj = unwrapExpression(access.object);
  return obj.kind === 'Identifier' && obj.text === 'globalThis' && findLexicalBinding(scopeNode, 'globalThis', ctx, visited) === null;
}

function resolveThenModuleSpecifiers(param: AstParameterDeclaration, ctx: HostCliCtx, visited: Set<AstNode>): readonly string[] {
  const fn = param.parent;
  if (!fn || (fn.kind !== 'ArrowFunction' && fn.kind !== 'FunctionExpression') || fn.parameters[0] !== param) return [];
  const call = fn.parent;
  if (!call || call.kind !== 'CallExpression' || call.arguments[0] !== fn) return [];
  const access = staticPropertyNames(unwrapExpression(call.expression), call, ctx, visited);
  return access && access.names.includes('then') ? resolveModuleSpecifiers(access.object, call, ctx, visited) : [];
}

interface ExportMatcher {
  readonly names: ReadonlySet<string>;
  readonly matchesModule: (specifier: string) => boolean;
  readonly allowAmbient?: boolean;
  readonly allowUnbound?: boolean;
  readonly allowAnyModuleName?: string;
  readonly allowUnboundObject?: string;
  readonly allowGlobalBun?: boolean;
}
const CREATE_REQUIRE_MATCHER: ExportMatcher = { names: new Set(['createRequire']), matchesModule: (s) => s === 'module' || s === 'node:module' };
const PROMISIFY_MATCHER: ExportMatcher = { names: new Set(['promisify']), matchesModule: (s) => s === 'util' || s === 'node:util', allowAmbient: true, allowUnbound: true, allowUnboundObject: 'util' };
const PI_RESOLVER_MATCHER: ExportMatcher = { names: new Set(['resolvePiPathTarget', 'resolvePiLaunchTarget', 'piExecutable']), matchesModule: (s) => /(?:^|[\\/])pi-executable(?:\.[cm]?[jt]s)?$/.test(s), allowAmbient: true };
const BUN_WHICH_MATCHER: ExportMatcher = { names: new Set(['which']), matchesModule: () => false, allowGlobalBun: true };
const PATH_LOOKUP_MATCHER: ExportMatcher = { names: new Set(['resolveWindowsPathCommand', 'resolveWindowsLaunchTarget']), matchesModule: (s) => /(?:^|[\\/])process-windows-launcher(?:\.[cm]?[jt]s)?$/.test(s), allowAmbient: true, allowAnyModuleName: 'findCommandOnPath' };

function matchesReexportedExport(
  ctx: HostCliCtx,
  specifier: string,
  exportedName: string,
  matcher: ExportMatcher,
  visitedFiles: Set<string>,
): boolean {
  if (matcher.names.has(exportedName) && matcher.matchesModule(specifier)) return true;
  const target = resolveLocalSourceFile(ctx, specifier);
  if (!target) return false;
  if (matcher.names.has(exportedName) && matcher.matchesModule(target.rel)) return true;
  if (!target.source || visitedFiles.has(target.rel)) return false;
  visitedFiles.add(target.rel);
  const tCtx: HostCliCtx = { ...ctx, source: target.source };
  for (const stmt of target.source.statements) {
    if (stmt.kind === 'ExportDeclaration') {
      const modSpec = stmt.moduleSpecifier ? stmt.moduleSpecifier.text : null;
      if (stmt.exportClause) {
        for (const el of stmt.exportClause) {
          if (el.name.text === exportedName) {
            const orig = el.propertyName?.text ?? el.name.text;
            if (modSpec !== null
              ? matchesReexportedExport(tCtx, modSpec, orig, matcher, visitedFiles)
              : matchesModuleExport(el.propertyName ?? el.name, target.source, tCtx, new Set(), matcher)) {
              return true;
            }
          }
        }
      } else if (!stmt.exportClause && modSpec !== null && matchesReexportedExport(tCtx, modSpec, exportedName, matcher, visitedFiles)) {
        return true;
      }
    } else if (stmt.kind === 'VariableStatement' && stmt.isExport) {
      for (const d of stmt.declarationList.declarations) {
        if (d.name.kind === 'Identifier' && d.name.text === exportedName && d.initializer && matchesModuleExport(d.initializer, d.initializer, tCtx, new Set(), matcher)) {
          return true;
        }
      }
    } else if (exportedName === 'default' && stmt.kind === 'ExportAssignment' && matchesModuleExport(stmt.expression, stmt.expression, tCtx, new Set(), matcher)) {
      return true;
    }
  }
  return false;
}

function matchesModuleExport(
  node: AstExpression,
  scopeNode: AstNode,
  ctx: HostCliCtx,
  visited: Set<AstNode>,
  matcher: ExportMatcher,
): boolean {
  const expr = unwrapValueExpression(node);
  const bound = unwrapReceiverOnlyBind(expr, scopeNode, ctx, visited);
  if (bound) return matchesModuleExport(bound, bound, ctx, visited, matcher);
  const access = staticPropertyNames(expr, scopeNode, ctx, visited);
  if (access) {
    if (matcher.allowAnyModuleName && access.names.includes(matcher.allowAnyModuleName)) return true;
    if (matcher.allowGlobalBun && access.names.some((n) => matcher.names.has(n)) && isUnshadowedGlobalBun(access.object, scopeNode, ctx, visited)) return true;
    if (resolveModuleSpecifiers(access.object, scopeNode, ctx, visited).some((s) => access.names.some((n) => matchesReexportedExport(ctx, s, n, matcher, new Set())))) return true;
    if (matcher.allowUnboundObject && access.names.some((n) => matcher.names.has(n))) {
      const obj = unwrapExpression(access.object);
      if (obj.kind === 'Identifier' && obj.text === matcher.allowUnboundObject) {
        const b = findLexicalBinding(scopeNode, matcher.allowUnboundObject, ctx, visited);
        return b === null || (b.kind === 'var' && b.isAmbient);
      }
    }
    return false;
  }
  if (expr.kind !== 'Identifier') return false;
  const b = findLexicalBinding(scopeNode, expr.text, ctx, visited);
  if (!b) return Boolean((matcher.allowUnbound && matcher.names.has(expr.text)) || expr.text === matcher.allowAnyModuleName);
  if (b.kind === 'import_named') return b.importedName === matcher.allowAnyModuleName || matchesReexportedExport(ctx, b.specifier, b.importedName, matcher, new Set());
  if (b.kind === 'import_default') return matchesReexportedExport(ctx, b.specifier, 'default', matcher, new Set());
  if (b.kind === 'func') return expr.text === matcher.allowAnyModuleName || Boolean(matcher.allowAmbient && b.isAmbient && matcher.names.has(expr.text));
  if (b.kind === 'param') {
    const props = b.steps.length === 1 && b.steps[0]!.kind === 'prop' ? b.steps[0]!.keys : [];
    return props.length > 0 && !visited.has(b.decl) && withVisited(visited, b.decl, () =>
      resolveThenModuleSpecifiers(b.decl, ctx, visited).some((s) => props.some((p) => matchesReexportedExport(ctx, s, p, matcher, new Set()))));
  }
  if (b.kind === 'var') {
    if (b.isAmbient && b.steps.length === 0 && matcher.allowAmbient && (matcher.names.has(expr.text) || expr.text === matcher.allowAnyModuleName)) return true;
    return reachingValues(b.decl, expr.text, scopeNode, ctx, visited, b.steps, b.forOfExpr).some((c) =>
      c.kind === 'expr' && !visited.has(c.node) && withVisited(visited, c.node, () =>
        c.fromDestructuredProps
          ? Boolean(
            (matcher.allowAnyModuleName && c.fromDestructuredProps.includes(matcher.allowAnyModuleName))
            || (matcher.allowGlobalBun && c.fromDestructuredProps.some((p) => matcher.names.has(p)) && isUnshadowedGlobalBun(c.node, c.node, ctx, visited))
            || resolveModuleSpecifiers(c.node, c.node, ctx, visited).some((s) => c.fromDestructuredProps!.some((p) => matchesReexportedExport(ctx, s, p, matcher, new Set()))),
          )
          : matchesModuleExport(c.node, c.node, ctx, visited, matcher)));
  }
  return false;
}

function isRequireFunctionExpr(node: AstExpression, scopeNode: AstNode, ctx: HostCliCtx, visited: Set<AstNode>): boolean {
  const expr = unwrapValueExpression(node);
  const bound = unwrapReceiverOnlyBind(expr, scopeNode, ctx, visited);
  if (bound) return isRequireFunctionExpr(bound, bound, ctx, visited);
  if (expr.kind === 'CallExpression') return matchesModuleExport(expr.expression, scopeNode, ctx, visited, CREATE_REQUIRE_MATCHER);
  if (expr.kind !== 'Identifier') return false;
  const b = findLexicalBinding(scopeNode, expr.text, ctx, visited);
  if (b === null || (b.kind === 'func' && b.isAmbient)) return expr.text === 'require';
  return b.kind === 'var' && (
    (b.isAmbient && b.steps.length === 0 && expr.text === 'require')
    || reachingValues(b.decl, expr.text, scopeNode, ctx, visited, b.steps, b.forOfExpr).some((c) =>
      c.kind === 'expr' && !c.fromDestructuredProps && !visited.has(c.node)
      && withVisited(visited, c.node, () => isRequireFunctionExpr(c.node, c.node, ctx, visited)))
  );
}

function resolveModuleSpecifiers(node: AstExpression, scopeNode: AstNode, ctx: HostCliCtx, visited: Set<AstNode>): readonly string[] {
  const expr = unwrapValueExpression(node);
  const access = staticPropertyNames(expr, scopeNode, ctx, visited);
  if (access && access.names.includes('default')) return resolveModuleSpecifiers(access.object, scopeNode, ctx, visited);
  if (expr.kind === 'CallExpression' && expr.arguments[0]) {
    const isDynImport = expr.expression.kind === 'KeywordLiteral' && expr.expression.keyword === 'import';
    return (isDynImport || isRequireFunctionExpr(expr.expression, scopeNode, ctx, visited))
      ? resolvePossibleStrings(expr.arguments[0], scopeNode, ctx, visited).values
      : [];
  }
  if (expr.kind !== 'Identifier') return [];
  const b = findLexicalBinding(scopeNode, expr.text, ctx, visited);
  if (!b) return [];
  if (b.kind === 'import_default' || b.kind === 'import_namespace') return [b.specifier];
  if (b.kind === 'param') {
    const ok = b.steps.length === 0 || (b.steps.length === 1 && b.steps[0]!.kind === 'prop' && b.steps[0]!.keys.includes('default'));
    return ok && !visited.has(b.decl) ? withVisited(visited, b.decl, () => resolveThenModuleSpecifiers(b.decl, ctx, visited)) : [];
  }
  if (b.kind === 'var') {
    return [...new Set(reachingValues(b.decl, expr.text, scopeNode, ctx, visited, b.steps, b.forOfExpr).flatMap((c) =>
      c.kind !== 'expr' || visited.has(c.node) || (c.fromDestructuredProps && !c.fromDestructuredProps.includes('default'))
        ? []
        : withVisited(visited, c.node, () => resolveModuleSpecifiers(c.node, c.node, ctx, visited))))];
  }
  return [];
}

interface ResolvedTypeDecl { readonly decl: AstTypeAliasDeclaration | AstInterfaceDeclaration; readonly ctx: HostCliCtx; }
interface ScopedType { readonly type: AstTypeNode; readonly scope: AstNode; readonly ctx: HostCliCtx; }

function findTypeDecl(
  scopeNode: AstNode,
  typeName: string,
  ctx: HostCliCtx,
  visitedFiles = new Set<string>(),
  exportedOnly = false,
): ResolvedTypeDecl | null {
  for (let cur: AstNode | undefined = scopeNode; cur; cur = cur.parent) {
    if (!isStatementContainerNode(cur)) continue;
    for (const stmt of cur.statements) {
      if ((stmt.kind === 'TypeAliasDeclaration' || stmt.kind === 'InterfaceDeclaration') && stmt.name.text === typeName && (!exportedOnly || stmt.isExport)) {
        return { decl: stmt, ctx };
      }
      if (!exportedOnly && stmt.kind === 'ImportDeclaration' && stmt.moduleSpecifier && stmt.namedImports) {
        for (const el of stmt.namedImports) {
          if (el.name.text === typeName) {
            const target = resolveLocalSourceFile(ctx, stmt.moduleSpecifier.text);
            if (!target?.source || visitedFiles.has(target.rel)) return null;
            visitedFiles.add(target.rel);
            return findTypeDecl(target.source, el.propertyName?.text ?? el.name.text, { ...ctx, source: target.source }, visitedFiles, true);
          }
        }
      }
      if (exportedOnly && stmt.kind === 'ExportDeclaration') {
        const modSpec = stmt.moduleSpecifier ? stmt.moduleSpecifier.text : null;
        if (stmt.exportClause) {
          for (const el of stmt.exportClause) {
            if (el.name.text === typeName) {
              const orig = el.propertyName?.text ?? el.name.text;
              if (modSpec === null) return findTypeDecl(cur, orig, ctx, visitedFiles, false);
              const target = resolveLocalSourceFile(ctx, modSpec);
              if (!target?.source || visitedFiles.has(target.rel)) return null;
              visitedFiles.add(target.rel);
              return findTypeDecl(target.source, orig, { ...ctx, source: target.source }, visitedFiles, true);
            }
          }
        } else if (!stmt.exportClause && modSpec !== null) {
          const target = resolveLocalSourceFile(ctx, modSpec);
          if (target?.source && !visitedFiles.has(target.rel)) {
            visitedFiles.add(target.rel);
            const hit = findTypeDecl(target.source, typeName, { ...ctx, source: target.source }, visitedFiles, true);
            if (hit) return hit;
          }
        }
      }
    }
  }
  return null;
}

function resolveTypeRef(typeName: AstNode, scopeNode: AstNode, ctx: HostCliCtx): ResolvedTypeDecl | null {
  if (typeName.kind === 'Identifier') return findTypeDecl(scopeNode, typeName.text, ctx);
  if (typeName.kind === 'QualifiedName' && typeName.left.kind === 'Identifier') {
    const rightName = typeName.right.text;
    for (const s of resolveModuleSpecifiers(typeName.left, scopeNode, ctx, new Set())) {
      const target = resolveLocalSourceFile(ctx, s);
      if (!target?.source) continue;
      const found = findTypeDecl(target.source, rightName, { ...ctx, source: target.source }, new Set([target.rel]), true);
      if (found) return found;
    }
  }
  return null;
}

function unwrapTypeNodes(typeNode: AstTypeNode, scopeNode: AstNode, ctx: HostCliCtx, visited: Set<AstNode>): ScopedType[] {
  if (visited.has(typeNode)) return [];
  if (typeNode.kind === 'ParenthesizedTypeNode') return unwrapTypeNodes(typeNode.type, scopeNode, ctx, visited);
  if (typeNode.kind === 'UnionOrIntersectionTypeNode') return typeNode.types.flatMap((t) => unwrapTypeNodes(t, scopeNode, ctx, visited));
  if (typeNode.kind === 'TypeReferenceNode') {
    if (typeNode.typeName.kind === 'Identifier' && TYPE_WRAPPERS.has(typeNode.typeName.text) && typeNode.typeArguments?.[0]) {
      const inner = typeNode.typeArguments[0]!;
      return withVisited(visited, typeNode, () => unwrapTypeNodes(inner, scopeNode, ctx, visited));
    }
    const found = resolveTypeRef(typeNode.typeName, scopeNode, ctx);
    if (found && found.decl.kind === 'TypeAliasDeclaration') {
      const alias = found.decl;
      return withVisited(visited, typeNode, () => unwrapTypeNodes(alias.type, alias, found.ctx, visited));
    }
  }
  return [{ type: typeNode, scope: scopeNode, ctx }];
}

function isPiTargetType(typeNode: AstTypeNode, scopeNode: AstNode, ctx: HostCliCtx, visited: Set<AstNode>): boolean {
  return unwrapTypeNodes(typeNode, scopeNode, ctx, visited).some(({ type, scope, ctx: tCtx }) => {
    if (type.kind !== 'TypeReferenceNode' || type.typeName.kind !== 'Identifier' || type.typeName.text !== 'ReturnType') return false;
    const arg0 = type.typeArguments?.[0];
    if (!arg0 || arg0.kind !== 'TypeQueryNode') return false;
    const exprName = arg0.exprName;
    if (exprName.kind === 'Identifier') return matchesModuleExport(exprName, scope, tCtx, new Set(), PI_RESOLVER_MATCHER);
    if (exprName.kind === 'QualifiedName' && exprName.left.kind === 'Identifier') {
      const rightText = exprName.right.text;
      return resolveModuleSpecifiers(exprName.left, scope, tCtx, new Set()).some((s) =>
        matchesReexportedExport(tCtx, s, rightText, PI_RESOLVER_MATCHER, new Set()));
    }
    return false;
  });
}

function isPiCommandType(typeNode: AstTypeNode, scopeNode: AstNode, ctx: HostCliCtx, visited: Set<AstNode>): boolean {
  return unwrapTypeNodes(typeNode, scopeNode, ctx, visited).some(({ type, scope, ctx: tCtx }) =>
    type.kind === 'IndexedAccessTypeNode'
    && type.indexType.kind === 'LiteralTypeNode'
    && type.indexType.literal.kind === 'StringLiteral'
    && LAUNCH_TARGET_PROPS.has(type.indexType.literal.text)
    && isPiTargetType(type.objectType, scope, tCtx, visited));
}

function resolveTypeMemberTypes(
  typeNode: AstTypeNode,
  propNames: readonly string[],
  scopeNode: AstNode,
  ctx: HostCliCtx,
  visited: Set<AstNode>,
): ScopedType[] {
  const wanted = new Set(propNames);
  const fromMembers = (members: readonly AstNode[], mScope: AstNode, mCtx: HostCliCtx): ScopedType[] =>
    members.flatMap((m) =>
      m.kind === 'PropertySignature' && m.type && propertyKeyNames(m.name, mScope, mCtx, new Set()).some((k) => wanted.has(k))
        ? [{ type: m.type, scope: mScope, ctx: mCtx }]
        : []);
  const fromInterface = (iface: AstInterfaceDeclaration, iCtx: HostCliCtx): ScopedType[] => {
    const out = fromMembers(iface.members, iface, iCtx);
    for (const h of iface.heritageTypes) {
      if (h.kind !== 'Identifier' || visited.has(h)) continue;
      const base = findTypeDecl(iface, h.text, iCtx);
      if (base) {
        out.push(...withVisited(visited, h, () => base.decl.kind === 'TypeAliasDeclaration'
          ? resolveTypeMemberTypes(base.decl.type, propNames, base.decl, base.ctx, visited)
          : fromInterface(base.decl, base.ctx)));
      }
    }
    return out;
  };
  return unwrapTypeNodes(typeNode, scopeNode, ctx, visited).flatMap(({ type, scope, ctx: tCtx }) => {
    if (type.kind === 'TypeLiteralNode') return fromMembers(type.members, scope, tCtx);
    if (type.kind === 'TypeReferenceNode') {
      const found = resolveTypeRef(type.typeName, scope, tCtx);
      if (found && found.decl.kind === 'InterfaceDeclaration') {
        const iface = found.decl;
        return withVisited(visited, type, () => fromInterface(iface, found.ctx));
      }
    }
    return [];
  });
}

function resolveTypePropertyHostCli(
  typeNode: AstTypeNode,
  propNames: readonly string[],
  scopeNode: AstNode,
  ctx: HostCliCtx,
  visited: Set<AstNode>,
): HostCliName | null {
  if (propNames.some((p) => LAUNCH_TARGET_PROPS.has(p)) && isPiTargetType(typeNode, scopeNode, ctx, visited)) return 'pi';
  return resolveTypeMemberTypes(typeNode, propNames, scopeNode, ctx, visited).some((m) => isPiCommandType(m.type, m.scope, m.ctx, visited)) ? 'pi' : null;
}

function resolveExprTypeNodes(node: AstExpression, scopeNode: AstNode, ctx: HostCliCtx, visited: Set<AstNode>): ScopedType[] {
  const expr = unwrapValueExpression(node);
  const branches = branchSubexpressions(expr);
  if (branches) return branches.flatMap((b) => resolveExprTypeNodes(b, scopeNode, ctx, visited));
  const access = staticPropertyNames(expr, scopeNode, ctx, visited);
  if (access) {
    return resolveExprTypeNodes(access.object, scopeNode, ctx, visited).flatMap((t) =>
      resolveTypeMemberTypes(t.type, access.names, t.scope, t.ctx, visited));
  }
  if (expr.kind === 'Identifier') {
    const hit = reachingForIdentifier(expr, scopeNode, ctx, visited);
    if (!hit) return [];
    const out: ScopedType[] = [];
    if (hit.binding.decl.type) {
      let types: ScopedType[] = [{ type: hit.binding.decl.type, scope: hit.binding.decl, ctx }];
      for (const step of hit.binding.steps) {
        if (step.kind !== 'prop') { types = []; break; }
        types = types.flatMap((t) => resolveTypeMemberTypes(t.type, step.keys, t.scope, t.ctx, visited));
      }
      out.push(...types);
    }
    for (const c of hit.values) {
      if (c.kind !== 'expr' || visited.has(c.node)) continue;
      const sub = withVisited(visited, c.node, () => resolveExprTypeNodes(c.node, c.node, ctx, visited));
      out.push(...(c.fromDestructuredProps
        ? sub.flatMap((t) => resolveTypeMemberTypes(t.type, c.fromDestructuredProps!, t.scope, t.ctx, visited))
        : sub));
    }
    return out;
  }
  return [];
}

function resolveObjectPropertyHostCli(
  objectNode: AstExpression,
  propNames: readonly string[],
  scopeNode: AstNode,
  ctx: HostCliCtx,
  visited: Set<AstNode>,
): HostCliName | null {
  const lookup = resolveObjectPropertyValues(objectNode, propNames, scopeNode, ctx, visited);
  for (const v of lookup.values) {
    const cli = resolveHostCliExpr(v.node, v.scope, ctx, false, 'both', visited);
    if (cli) return cli;
  }
  if (lookup.resolvedObject && !lookup.hasUnknownOverride) return null;
  const inner = staticPropertyNames(unwrapValueExpression(objectNode), scopeNode, ctx, visited);
  if (inner) {
    const innerLookup = resolveObjectPropertyValues(inner.object, inner.names, scopeNode, ctx, visited);
    for (const v of innerLookup.values) {
      const cli = resolveObjectPropertyHostCli(v.node, propNames, v.scope, ctx, visited);
      if (cli) return cli;
    }
  }
  for (const t of resolveExprTypeNodes(objectNode, scopeNode, ctx, visited)) {
    const cli = resolveTypePropertyHostCli(t.type, propNames, t.scope, t.ctx, visited);
    if (cli) return cli;
  }
  return resolveHostCliExpr(objectNode, scopeNode, ctx, false, 'both', visited);
}

function resolveHostCliExpr(
  node: AstExpression,
  scopeNode: AstNode,
  ctx: HostCliCtx,
  shellMode: boolean,
  shellDialect: ShellDialect,
  visited: Set<AstNode>,
): HostCliName | null {
  const expr = unwrapValueExpression(node);
  const checkText = (text: string) => (shellMode ? hostCliFromShellCommand(text, shellDialect) : hostCliFromExecutableText(text));
  if (expr.kind === 'StringLiteral') return checkText(expr.text);
  if (expr.kind === 'TemplateExpression') {
    const res = resolvePossibleStrings(expr, scopeNode, ctx, visited);
    for (const value of res.values) { const cli = checkText(value); if (cli) return cli; }
    if (res.complete) return null;
    if (shellMode) return hostCliFromShellCommand(expr.head.text, shellDialect);
    const tail = expr.templateSpans.at(-1)?.literal.text ?? '';
    const sep = Math.max(tail.lastIndexOf('/'), tail.lastIndexOf('\\'));
    return sep >= 0 ? hostCliFromExecutableText(tail.slice(sep + 1)) : null;
  }
  if (expr.kind === 'BinaryExpression' && expr.operator === '+') {
    for (const value of resolvePossibleStrings(expr, scopeNode, ctx, visited).values) {
      const cli = checkText(value);
      if (cli) return cli;
    }
    return null;
  }
  const branches = branchSubexpressions(expr);
  if (branches) {
    for (const b of branches) {
      const cli = resolveHostCliExpr(b, scopeNode, ctx, shellMode, shellDialect, visited);
      if (cli) return cli;
    }
    return null;
  }
  if (expr.kind === 'CallExpression') {
    if (matchesModuleExport(expr.expression, scopeNode, ctx, visited, PI_RESOLVER_MATCHER)) return 'pi';
    if (
      (matchesModuleExport(expr.expression, scopeNode, ctx, visited, BUN_WHICH_MATCHER)
        || matchesModuleExport(expr.expression, scopeNode, ctx, visited, PATH_LOOKUP_MATCHER))
      && expr.arguments[0]
    ) {
      return resolveHostCliExpr(expr.arguments[0], scopeNode, ctx, false, 'both', visited);
    }
    const callee = callName(unwrapExpression(expr.expression));
    if ((callee === 'join' || callee === 'path.join' || callee === 'resolve' || callee === 'path.resolve') && expr.arguments.length > 0) {
      return resolveHostCliExpr(expr.arguments[expr.arguments.length - 1]!, scopeNode, ctx, false, 'both', visited);
    }
    return null;
  }
  const access = staticPropertyNames(expr, scopeNode, ctx, visited);
  if (access) {
    const lp = access.names.filter((n) => LAUNCH_TARGET_PROPS.has(n));
    return lp.length > 0 ? resolveObjectPropertyHostCli(access.object, lp, scopeNode, ctx, visited) : null;
  }
  if (expr.kind === 'Identifier') {
    const hit = reachingForIdentifier(expr, scopeNode, ctx, visited);
    if (!hit) return null;
    if (hit.values.length > 0) {
      for (const c of hit.values) {
        if (c.kind === 'string') { const cli = checkText(c.value); if (cli) return cli; continue; }
        if (c.kind !== 'expr' || visited.has(c.node)) continue;
        const cli = withVisited(visited, c.node, () => c.fromDestructuredProps
          ? (c.fromDestructuredProps.some((p) => LAUNCH_TARGET_PROPS.has(p))
            ? resolveObjectPropertyHostCli(c.node, c.fromDestructuredProps.filter((p) => LAUNCH_TARGET_PROPS.has(p)), c.node, ctx, visited)
            : null)
          : resolveHostCliExpr(c.node, c.node, ctx, shellMode, shellDialect, visited));
        if (cli) return cli;
      }
      return null;
    }
    const { binding } = hit;
    if (binding.decl.type) {
      if (binding.steps.length === 0) return isPiCommandType(binding.decl.type, binding.decl, ctx, visited) ? 'pi' : null;
      if (binding.steps.length === 1 && binding.steps[0]!.kind === 'prop') {
        return resolveTypePropertyHostCli(binding.decl.type, binding.steps[0]!.keys, binding.decl, ctx, visited);
      }
    }
  }
  return null;
}

function resolveBunSpawnTarget(node: AstExpression, scopeNode: AstNode, ctx: HostCliCtx, visited: Set<AstNode>): HostCliName | null {
  const expr = unwrapValueExpression(node);
  const branches = branchSubexpressions(expr);
  if (branches) {
    for (const b of branches) {
      const cli = resolveBunSpawnTarget(b, scopeNode, ctx, visited);
      if (cli) return cli;
    }
    return null;
  }
  if (expr.kind === 'ObjectLiteralExpression') {
    for (const v of resolveObjectPropertyValues(expr, ['cmd'], scopeNode, ctx, visited).values) {
      const cli = resolveBunSpawnTarget(v.node, v.scope, ctx, visited);
      if (cli) return cli;
    }
    return null;
  }
  const sets = resolveArrayElementSets(expr, scopeNode, ctx, visited);
  if (sets) {
    for (const els of sets) if (els[0]) {
      const cli = resolveHostCliExpr(els[0].node, els[0].scope, ctx, false, 'both', visited);
      if (cli) return cli;
    }
    return null;
  }
  if (expr.kind === 'Identifier') {
    const hit = reachingForIdentifier(expr, scopeNode, ctx, visited);
    if (hit) {
      for (const c of hit.values) {
        if (c.kind === 'expr' && !c.fromDestructuredProps && !visited.has(c.node)) {
          const cli = withVisited(visited, c.node, () => resolveBunSpawnTarget(c.node, c.node, ctx, visited));
          if (cli) return cli;
        }
      }
    }
  }
  return null;
}

interface ResolvedSpawnTarget { readonly kind: string; readonly boundArgs: readonly ScopedArg[]; }
const dedupeSpawnTargets = (targets: readonly ResolvedSpawnTarget[]) =>
  dedupeBy(targets, (t) => `${t.kind}:${t.boundArgs.map((a) => `${a.node.start}:${a.node.end}`).join(',')}`);

function spawnTargetsForProps(
  obj: AstExpression,
  props: readonly string[],
  scopeNode: AstNode,
  ctx: HostCliCtx,
  visited: Set<AstNode>,
): ResolvedSpawnTarget[] {
  const found: ResolvedSpawnTarget[] = [];
  const bunProps = props.filter((p) => p === 'spawn' || p === 'spawnSync');
  if (bunProps.length > 0 && isUnshadowedGlobalBun(obj, scopeNode, ctx, visited)) {
    for (const p of bunProps) found.push({ kind: `Bun.${p}`, boundArgs: [] });
  }
  const cpProps = props.filter((p) => CHILD_PROCESS_SPAWN_FUNCS.has(p));
  if (cpProps.length > 0 && resolveModuleSpecifiers(obj, scopeNode, ctx, visited).some((s) => CHILD_PROCESS_SPECIFIERS.has(s))) {
    for (const p of cpProps) found.push({ kind: p, boundArgs: [] });
  }
  return found;
}

function resolveSpawnTargets(
  exprNode: AstExpression,
  scopeNode: AstNode,
  ctx: HostCliCtx,
  visited: Set<AstNode>,
): ResolvedSpawnTarget[] {
  const expr = unwrapValueExpression(exprNode);
  if (expr.kind === 'CallExpression') {
    if (expr.arguments[0] && matchesModuleExport(expr.expression, scopeNode, ctx, visited, PROMISIFY_MATCHER)) {
      return resolveSpawnTargets(expr.arguments[0], expr.arguments[0], ctx, visited);
    }
    const bindAccess = staticPropertyNames(unwrapValueExpression(expr.expression), scopeNode, ctx, visited);
    if (bindAccess && bindAccess.names.includes('bind') && !expr.arguments.some((a) => a.kind === 'SpreadElement')) {
      const inner = resolveSpawnTargets(bindAccess.object, bindAccess.object, ctx, visited);
      if (expr.arguments.length <= 1) return inner;
      const appended = expr.arguments.slice(1).map((arg): ScopedArg => ({ node: arg, scope: arg }));
      return dedupeSpawnTargets(inner.map((t) => ({ kind: t.kind, boundArgs: [...t.boundArgs, ...appended] })));
    }
    return [];
  }
  const branches = branchSubexpressions(expr);
  if (branches) return dedupeSpawnTargets(branches.flatMap((b) => resolveSpawnTargets(b, scopeNode, ctx, visited)));
  if (expr.kind === 'PropertyAccessExpression' && !SPAWN_PROP_NAMES.has(expr.name.text)) return [];
  const access = staticPropertyNames(expr, scopeNode, ctx, visited);
  if (access) return dedupeSpawnTargets(spawnTargetsForProps(access.object, access.names, scopeNode, ctx, visited));
  if (expr.kind !== 'Identifier') return [];
  const b = findLexicalBinding(scopeNode, expr.text, ctx, visited);
  if (b === null || (b.kind === 'func' && b.isAmbient) || (b.kind === 'var' && b.isAmbient && b.steps.length === 0)) {
    return CHILD_PROCESS_SPAWN_FUNCS.has(expr.text) ? [{ kind: expr.text, boundArgs: [] }] : [];
  }
  if (b.kind === 'func' || b.kind === 'other' || b.kind === 'import_default' || b.kind === 'import_namespace') return [];
  if (b.kind === 'import_named') {
    return CHILD_PROCESS_SPECIFIERS.has(b.specifier) && CHILD_PROCESS_SPAWN_FUNCS.has(b.importedName)
      ? [{ kind: b.importedName, boundArgs: [] }]
      : [];
  }
  if (b.kind === 'param') {
    const props = b.steps.length === 1 && b.steps[0]!.kind === 'prop'
      ? b.steps[0]!.keys.filter((p) => CHILD_PROCESS_SPAWN_FUNCS.has(p))
      : [];
    return props.length > 0 && !visited.has(b.decl)
      ? withVisited(visited, b.decl, () =>
        resolveThenModuleSpecifiers(b.decl, ctx, visited).some((s) => CHILD_PROCESS_SPECIFIERS.has(s))
          ? props.map((kind) => ({ kind, boundArgs: [] }))
          : [])
      : [];
  }
  if (b.kind === 'var') {
    return dedupeSpawnTargets(reachingValues(b.decl, expr.text, scopeNode, ctx, visited, b.steps, b.forOfExpr).flatMap((c) =>
      c.kind !== 'expr' || visited.has(c.node)
        ? []
        : withVisited(visited, c.node, () => c.fromDestructuredProps
          ? spawnTargetsForProps(c.node, c.fromDestructuredProps, c.node, ctx, visited)
          : resolveSpawnTargets(c.node, c.node, ctx, visited))));
  }
  return [];
}

function resolveShellOption(
  optionsArg: ScopedArg | undefined,
  ctx: HostCliCtx,
  visited: Set<AstNode>,
  defaultShellEnabled = false,
): { readonly enabled: boolean; readonly dialect: ShellDialect } | null {
  if (!optionsArg) return null;
  const expr = unwrapValueExpression(optionsArg.node);
  if (isFunctionLikeNode(expr) || expr.kind === 'ArrayLiteralExpression') return null;
  const lookup = resolveObjectPropertyValues(expr, ['shell'], optionsArg.scope, ctx, visited);
  if (lookup.values.length === 0) return null;
  const infos = lookup.values.map((v) => {
    const val = unwrapValueExpression(v.node);
    if (
      (val.kind === 'KeywordLiteral' && (val.keyword === 'false' || val.keyword === 'null'))
      || (val.kind === 'Identifier' && val.text === 'undefined' && findLexicalBinding(v.scope, 'undefined', ctx, visited) === null)
    ) {
      return { enabled: false, dialect: 'both' as ShellDialect };
    }
    if (val.kind === 'KeywordLiteral' && val.keyword === 'true') return { enabled: true, dialect: 'both' as ShellDialect };
    const res = resolvePossibleStrings(val, v.scope, ctx, visited);
    if (!res.complete || res.values.length === 0) return { enabled: true, dialect: 'both' as ShellDialect };
    const dialects = new Set(res.values.map(shellDialectFromPath));
    return { enabled: true, dialect: dialects.size === 1 ? [...dialects][0]! : 'both' as ShellDialect };
  });
  if (!lookup.hasUnknownOverride) {
    if (!defaultShellEnabled && infos.every((i) => !i.enabled)) return { enabled: false, dialect: 'both' };
    if (defaultShellEnabled && (!lookup.definitelyPresent || infos.some((i) => !i.enabled))) return { enabled: true, dialect: 'both' };
    const dialects = new Set(infos.filter((i) => i.enabled).map((i) => i.dialect));
    if (dialects.size === 1) return { enabled: true, dialect: [...dialects][0]! };
  }
  return { enabled: true, dialect: 'both' };
}

export function checkHostCliDirectSpawns(
  repoRoot: string,
  files: Iterable<string>,
  getSource: (relPath: string) => AstSourceFile | undefined,
  violations: StateBoundaryViolation[],
): void {
  for (const file of files) {
    if (HOST_CLI_LAUNCHER_OWNERS.has(file)) continue;
    const source = getSource(file);
    if (!source) continue;
    const ctx: HostCliCtx = { repoRoot, getSource, source };
    const visitCalls = (node: AstNode): void => {
      const k = node.kind;
      if (
        k === 'InterfaceDeclaration' || k === 'TypeAliasDeclaration' || k === 'ImportDeclaration'
        || k === 'ImportEqualsDeclaration' || k === 'ExportDeclaration' || k.endsWith('TypeNode')
      ) return;
      if (k === 'CallExpression') {
        const callNode = node as AstCallExpression;
        const targets = resolveSpawnTargets(callNode.expression, callNode, ctx, new Set<AstNode>());
        if (targets.length > 0) {
          const callArgSets = expandElements(callNode.arguments, callNode, ctx, new Set<AstNode>(), true) ?? [[]];
          for (const target of targets) {
            for (const callArgs of callArgSets) {
              const effectiveArgs = [...target.boundArgs, ...callArgs];
              const firstArg = effectiveArgs[0];
              if (!firstArg) continue;
              let cli: HostCliName | null = null;
              if (target.kind === 'Bun.spawn' || target.kind === 'Bun.spawnSync') {
                cli = resolveBunSpawnTarget(firstArg.node, firstArg.scope, ctx, new Set<AstNode>());
              } else if (target.kind === 'exec' || target.kind === 'execSync') {
                cli = resolveHostCliExpr(
                  firstArg.node,
                  firstArg.scope,
                  ctx,
                  true,
                  resolveShellOption(effectiveArgs[1], ctx, new Set<AstNode>(), true)?.dialect ?? 'both',
                  new Set<AstNode>(),
                );
              } else {
                const shellOpt = resolveShellOption(effectiveArgs[2], ctx, new Set<AstNode>())
                  ?? resolveShellOption(effectiveArgs[1], ctx, new Set<AstNode>());
                if (shellOpt?.enabled) {
                  cli = resolveHostCliExpr(firstArg.node, firstArg.scope, ctx, true, shellOpt.dialect, new Set<AstNode>());
                  if (cli === null && effectiveArgs[1]) {
                    const argSets = resolveArrayElementSets(effectiveArgs[1].node, effectiveArgs[1].scope, ctx, new Set<AstNode>());
                    const headRes = resolvePossibleStrings(firstArg.node, firstArg.scope, ctx, new Set<AstNode>());
                    if (argSets && headRes.values.length > 0) outer: for (const els of argSets) {
                      let acc = headRes;
                      for (const e of els) {
                        const part = resolvePossibleStrings(e.node, e.scope, ctx, new Set<AstNode>());
                        acc = combineStringLists(
                          combineStringLists(acc, { values: [' '], complete: true }),
                          part.values.length > 0 ? part : { values: ['_'], complete: false },
                        );
                      }
                      for (const cmd of acc.values) {
                        cli = hostCliFromShellCommand(cmd, shellOpt.dialect);
                        if (cli) break outer;
                      }
                    }
                  }
                } else {
                  cli = resolveHostCliExpr(firstArg.node, firstArg.scope, ctx, false, 'both', new Set<AstNode>());
                }
              }
              if (!cli) continue;
              violations.push(nodeViolation(
                repoRoot,
                source,
                callNode,
                'HOST_CLI_DIRECT_SPAWN',
                `direct spawn of host CLI "${cli}" via ${target.kind} is forbidden outside owning launcher modules; use ${HOST_CLI_OWNERS[cli]} for ${cli}`,
              ));
              return;
            }
          }
        }
      }
      forEachChild(node, visitCalls);
    };
    visitCalls(source);
  }
}
