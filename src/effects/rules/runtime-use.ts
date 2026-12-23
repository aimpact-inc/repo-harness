/**
 * Finds the module loads and the process sinks that a source file uses at run time.
 * The analysis is lexical: it follows names through scopes, and it does not model control flow.
 */
import type { ImportReferenceKind } from '../../core/ci/code-boundaries';
import { type AstBindingElement, type AstBindingName, type AstBlock, type AstClassDeclaration, type AstClassExpression, type AstExpression, type AstNode, type AstParameterDeclaration, type AstPropertyName, type AstSourceFile, type AstStatement, type AstVariableDeclarationList, bindingNamesFromAst, forEachChild } from './source-ast';

export interface RuntimeLoad {
  readonly specifier: string;
  readonly kind: Extract<ImportReferenceKind, 'dynamic-import' | 'require-call'>;
  readonly line: number;
  /** The file that a relative specifier starts from. `undefined` is the source file; `null` is a path outside the repository. */
  readonly anchor?: string | null;
}
export interface ProcessSink { readonly sink: string; readonly line: number; }
export interface RuntimeUse { readonly loads: readonly RuntimeLoad[]; readonly processSinks: readonly ProcessSink[]; }

const BARE_PROCESS_EXECUTION_SINKS = new Set(['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork', '$']);
const BUN_SINK_MEMBERS: ReadonlyMap<string, string> = new Map([['spawn', 'Bun.spawn'], ['spawnSync', 'Bun.spawnSync'], ['$', 'Bun.$']]);
const DENO_SINK_MEMBERS: ReadonlyMap<string, string> = new Map([['Command', 'Deno.Command']]);
const PROCESS_SINK_MEMBERS: ReadonlyMap<string, string> = new Map([['abort', 'process.abort'], ['chdir', 'process.chdir'], ['exit', 'process.exit'], ['kill', 'process.kill']]);
const ARRAY_INDEX = /^(?:0|[1-9]\d*)$/u;

type ValueKind = 'local' | 'bun' | 'deno' | 'process' | 'global' | 'promise' | 'promise-all' | 'promise-resolve' | 'url-ctor' | 'url-anchor' | 'import-meta' | 'cjs-module' | 'module' | 'createRequire' | 'require' | 'bare-sink' | 'pending-bun' | 'pending-module' | 'tuple' | 'pending-tuple';
/** What an expression can hold. `line` and `at` name the reference that a finding reports. */
interface Value {
  readonly kind: ValueKind;
  readonly line: number;
  readonly at: number;
  readonly sinkName?: string;
  readonly tuple?: readonly Value[];
  readonly anchor?: string | null;
  /** The value of an assignment expression. A statement can drop it, because the target already holds it. */
  readonly assigned?: boolean;
}
type Binding = Pick<Value, 'kind' | 'tuple' | 'anchor'>;
interface Scope {
  readonly bindings: Map<string, Binding>;
  /** The last tracked value of each name. A closure can run while the name still holds it. */
  readonly everTracked: Map<string, Binding>;
  readonly exportedNames: ReadonlySet<string> | null;
  readonly parent: Scope | null;
  readonly isVarScope: boolean;
}
type BindMode = 'decl' | 'var' | 'assign';
type Pattern =
  | { readonly kind: 'name'; readonly name: string }
  | { readonly kind: 'object'; readonly elements: readonly PatternElement[] }
  | { readonly kind: 'array'; readonly elements: readonly (PatternElement | null)[] }
  | { readonly kind: 'expression'; readonly expression: AstExpression };
interface PatternElement { readonly node: AstNode; readonly rest: boolean; readonly key?: AstPropertyName; readonly target: Pattern; readonly initializer?: AstExpression; }

const NONE: Value = { kind: 'local', line: 0, at: -1 };
const LOCAL: Binding = { kind: 'local' };
const GLOBAL_BINDINGS: ReadonlyMap<string, ValueKind> = new Map<string, ValueKind>([
  ['Bun', 'bun'], ['Deno', 'deno'], ['process', 'process'], ['globalThis', 'global'], ['global', 'global'], ['self', 'global'], ['Promise', 'promise'], ['module', 'cjs-module'], ['require', 'require'],
  ...[...BARE_PROCESS_EXECUTION_SINKS].map((name): [string, ValueKind] => [name, 'bare-sink']),
]);
/** The members of the global object that the analysis follows. */
const GLOBAL_MEMBERS: ReadonlyMap<string, ValueKind> = new Map<string, ValueKind>([...GLOBAL_BINDINGS, ['URL', 'url-ctor'], ['module', 'local']]);
/** Values that stay usable after a branch, and that a name can hold. */
const LOADERS: ReadonlySet<ValueKind> = new Set<ValueKind>(['module', 'cjs-module', 'createRequire', 'require', 'import-meta', 'pending-module', 'url-anchor']);
const isTracked = (kind: ValueKind): boolean => LOADERS.has(kind) || kind === 'pending-bun' || kind === 'pending-tuple' || kind === 'tuple';
const isPending = (kind: ValueKind): boolean => kind === 'pending-bun' || kind === 'pending-module' || kind === 'pending-tuple';
const isNodeModule = (specifier: string): boolean => specifier === 'module' || specifier === 'node:module';

const makeScope = (parent: Scope | null, isVarScope = false, exportedNames: ReadonlySet<string> | null = null): Scope => ({ bindings: new Map(), everTracked: new Map(), exportedNames, parent, isVarScope });
const varScopeOf = (scope: Scope): Scope => { let current = scope; while (!current.isVarScope && current.parent) current = current.parent; return current; };
function ownerOf(scope: Scope, name: string, sameFunction: boolean): Scope | null {
  for (let current: Scope | null = scope; current; current = current.parent) {
    if (current.bindings.has(name)) return current;
    if (sameFunction && current.isVarScope) return null;
  }
  return null;
}
function lookup(scope: Scope, name: string): Binding {
  let crossedFunction = false;
  for (let current: Scope | null = scope; current; current = current.parent) {
    const found = current.bindings.get(name);
    if (found) return crossedFunction ? current.everTracked.get(name) ?? found : found;
    if (current.isVarScope) crossedFunction = true;
  }
  return { kind: GLOBAL_BINDINGS.get(name) ?? 'local' };
}

function memberOf(kind: ValueKind, name: string): { readonly sink: string } | { readonly kind: ValueKind } {
  const sink = kind === 'bun' ? BUN_SINK_MEMBERS.get(name) : kind === 'deno' ? DENO_SINK_MEMBERS.get(name) : kind === 'process' ? PROCESS_SINK_MEMBERS.get(name) : undefined;
  if (sink) return { sink };
  switch (kind) {
    case 'bun': return { kind: name === 'default' ? 'bun' : 'local' };
    case 'global': return { kind: GLOBAL_MEMBERS.get(name) ?? 'local' };
    case 'promise': return { kind: name === 'all' ? 'promise-all' : name === 'resolve' ? 'promise-resolve' : 'local' };
    case 'import-meta': return { kind: name === 'require' ? 'require' : name === 'url' ? 'url-anchor' : 'local' };
    case 'cjs-module': return { kind: name === 'require' ? 'require' : 'local' };
    case 'module': return { kind: name === 'createRequire' ? 'createRequire' : name === 'default' ? 'module' : 'local' };
    default: return { kind: 'local' };
  }
}

/** Resolves `new URL(rawUrl, <fromFile>)` to a repository path. `undefined` means that the URL is no static relative path. */
function resolveUrlAnchor(fromFile: string, rawUrl: string): string | null | undefined {
  const raw = rawUrl.replace(/[?#].*$/su, '');
  if (raw.length === 0) return fromFile;
  if (raw.startsWith('/') || /^[A-Za-z][A-Za-z0-9+.-]*:/u.test(raw) || /[\\\0]/u.test(raw)) return undefined;
  const segments = fromFile.split('/').slice(0, -1);
  let last = '';
  for (const part of raw.split('/')) {
    if (part === '') continue;
    try { last = decodeURIComponent(part); } catch { return undefined; }
    if (/[/\\\0]/u.test(last)) return undefined;
    if (last === '.') continue;
    if (last !== '..') segments.push(last);
    else if (segments.pop() === undefined) return null;
  }
  const isDirectory = raw.endsWith('/') || last === '.' || last === '..';
  return isDirectory && segments.length > 0 ? `${segments.join('/')}/` : segments.join('/');
}

/** The text of an expression that is a constant string. */
function constantString(node: AstExpression | undefined): string | null {
  switch (node?.kind) {
    case 'StringLiteral': return node.text;
    case 'ParenthesizedExpression':
    case 'AsExpression':
    case 'SatisfiesExpression':
    case 'NonNullExpression':
    case 'TypeAssertion': return constantString(node.expression);
    case 'BinaryExpression': {
      if (node.operator !== '+') return null;
      const left = constantString(node.left);
      const right = left === null ? null : constantString(node.right);
      return right === null ? null : left + right;
    }
    case 'TemplateExpression': {
      let text = node.head.text;
      for (const span of node.templateSpans) {
        const part = constantString(span.expression);
        if (part === null) return null;
        text += part + span.literal.text;
      }
      return text;
    }
    default: return null;
  }
}
const propertyKey = (name: AstPropertyName): string | null => name.kind === 'ComputedPropertyName' ? constantString(name.expression) : name.text;

function bindingPattern(node: AstBindingName): Pattern {
  if (node.kind === 'Identifier') return { kind: 'name', name: node.text };
  const element = (item: AstBindingElement): PatternElement => ({
    node: item, rest: item.dotDotDot, key: item.propertyName ?? (item.name.kind === 'Identifier' ? item.name : undefined), target: bindingPattern(item.name), initializer: item.initializer,
  });
  return node.kind === 'ObjectBindingPattern'
    ? { kind: 'object', elements: node.elements.map(element) }
    : { kind: 'array', elements: node.elements.map((item) => item.kind === 'OmittedExpression' ? null : element(item)) };
}
function assignmentPattern(node: AstExpression): Pattern {
  const element = (item: AstNode, value: AstExpression, rest: boolean, key?: AstPropertyName): PatternElement => value.kind === 'BinaryExpression' && value.operator === '='
    ? { node: item, rest, key, target: assignmentPattern(value.left), initializer: value.right }
    : { node: item, rest, key, target: assignmentPattern(value) };
  switch (node.kind) {
    case 'Identifier': return { kind: 'name', name: node.text };
    case 'ParenthesizedExpression':
    case 'NonNullExpression':
    case 'AsExpression':
    case 'SatisfiesExpression':
    case 'TypeAssertion': return assignmentPattern(node.expression);
    case 'ArrayLiteralExpression':
      return { kind: 'array', elements: node.elements.map((item) => item.kind === 'OmittedExpression' ? null : item.kind === 'SpreadElement' ? element(item, item.expression, true) : element(item, item, false)) };
    case 'ObjectLiteralExpression':
      return { kind: 'object', elements: node.properties.flatMap((item): PatternElement[] => {
        if (item.kind === 'SpreadAssignment') return [element(item, item.expression, true)];
        if (item.kind === 'PropertyAssignment') return [element(item, item.initializer, false, item.name)];
        return item.kind === 'ShorthandPropertyAssignment' ? [{ node: item, rest: false, key: item.name, target: { kind: 'name', name: item.name.text }, initializer: item.objectAssignmentInitializer }] : [];
      }) };
    default: return { kind: 'expression', expression: node };
  }
}

const isFunctionNode = (node: AstNode): boolean => node.kind === 'FunctionDeclaration' || node.kind === 'FunctionExpression' || node.kind === 'ArrowFunction' || node.kind === 'MethodDeclaration' || node.kind === 'ConstructorDeclaration'
  || node.kind === 'ClassDeclaration' || node.kind === 'ClassExpression' || node.kind === 'ModuleDeclaration';
/** The names of each `var` that belongs to the function of these statements. */
function hoistedVarNames(statements: readonly AstStatement[]): string[] {
  const names: string[] = [];
  const visit = (node: AstNode): void => {
    if (isFunctionNode(node) || (node.kind === 'VariableStatement' && node.isDeclare)) return;
    if (node.kind === 'VariableDeclarationList' && node.flag === 'var') names.push(...node.declarations.flatMap((item) => bindingNamesFromAst(item.name)));
    forEachChild(node, visit);
  };
  statements.forEach(visit);
  return names;
}
function exportedNamesOf(source: AstSourceFile): ReadonlySet<string> {
  const names = new Set<string>();
  for (const node of source.statements) {
    if (node.kind === 'VariableStatement' && node.isExport) for (const item of node.declarationList.declarations) for (const name of bindingNamesFromAst(item.name)) names.add(name);
    if (node.kind === 'ExportDeclaration' && !node.moduleSpecifier) for (const item of node.exportClause ?? []) names.add((item.propertyName ?? item.name).text);
  }
  return names;
}

export function collectRuntimeUse(source: AstSourceFile): RuntimeUse {
  const loads = new Map<number, RuntimeLoad>();
  const sinks = new Map<string, ProcessSink>();
  const deferred: (() => void)[] = [];
  let conditionalDepth = 0;

  const conditionally = <T>(run: () => T): T => { conditionalDepth += 1; try { return run(); } finally { conditionalDepth -= 1; } };
  const emit = (sink: string, at: number, line: number): void => { const key = `${at}\0${sink}`; if (!sinks.has(key)) sinks.set(key, { sink, line }); };

  // ---------- Values ----------
  /** Reports a runtime object that leaves the analysis. A pending `import('bun')` leaves it too, unless its new holder is tracked. */
  const consume = (value: Value, holdsPending = false): Value => {
    if (value.kind === 'bun' || (value.kind === 'pending-bun' && !holdsPending)) emit('Bun', value.at, value.line);
    else if (value.kind === 'deno') emit('Deno', value.at, value.line);
    else if (value.kind === 'tuple' || (value.kind === 'pending-tuple' && !holdsPending)) for (const item of value.tuple ?? []) consume(item, holdsPending);
    return value;
  };
  const awaited = (value: Value): Value => value.kind === 'pending-bun' ? { ...value, kind: 'bun' } : value.kind === 'pending-module' ? { ...value, kind: 'module' }
    : value.kind === 'pending-tuple' ? { ...value, kind: 'tuple', tuple: value.tuple?.map(awaited) } : value;
  /** What stays in a tuple after `consume` reported its runtime objects; `null` when nothing is left to track. */
  const heldItems = (items: readonly Value[], holdsPending: boolean): readonly Value[] | null => {
    const held = items.map((item): Value => {
      if (item.kind === 'tuple' || (item.kind === 'pending-tuple' && !holdsPending)) { const inner = heldItems(item.tuple ?? [], holdsPending); return inner ? { ...item, tuple: inner } : NONE; }
      return isTracked(item.kind) && !(item.kind === 'pending-bun' && !holdsPending) ? item : NONE;
    });
    return held.some((item) => item.kind !== 'local') ? held : null;
  };
  const bindingOf = (value: Value, holdsPending: boolean): Binding => {
    if (!isTracked(value.kind) || (value.kind === 'pending-bun' && !holdsPending)) return LOCAL;
    if (value.kind === 'tuple' || (value.kind === 'pending-tuple' && !holdsPending)) { const tuple = heldItems(value.tuple ?? [], holdsPending); return tuple ? { kind: value.kind, tuple } : LOCAL; }
    return { kind: value.kind, tuple: value.tuple, anchor: value.anchor };
  };
  const memberValue = (owner: Value, name: string, at: number, line: number): Value => {
    if (owner.kind === 'url-anchor' && name === 'href') return owner;
    if (isPending(owner.kind) || owner.kind === 'tuple') { consume(owner); return NONE; }
    const member = memberOf(owner.kind, name);
    if ('sink' in member) { emit(member.sink, at, line); return NONE; }
    return member.kind === 'local' ? NONE : { kind: member.kind, line, at, ...(member.kind === 'bare-sink' ? { sinkName: name } : {}), ...(member.kind === 'url-anchor' ? { anchor: source.fileName } : {}) };
  };
  /** A computed key, or a rest element, can read each member of the owner. */
  const unknownMember = (owner: Value, isRest: boolean, at: number, line: number): void => {
    const name = owner.kind === 'bun' ? 'Bun' : owner.kind === 'deno' ? 'Deno' : null;
    if (name) emit(isRest ? name : `${name}[...]`, at, line);
    else if (owner.kind === 'process') emit('process[...]', at, line);
    else if (owner.kind === 'tuple') consume(owner);
  };

  // ---------- Bindings ----------
  const setBinding = (scope: Scope, name: string, binding: Binding): void => { scope.bindings.set(name, binding); if (binding.kind !== 'local') scope.everTracked.set(name, binding); };
  const declareLocal = (scope: Scope, name: string): void => { if (!scope.bindings.has(name)) scope.bindings.set(name, LOCAL); };
  const bindName = (scope: Scope, name: string, binding: Binding, mode: BindMode, replaces: boolean): void => {
    if (mode === 'assign') { if (binding.kind !== 'local') { const owner = ownerOf(scope, name, false); if (owner) setBinding(owner, name, binding); } return; }
    const target = mode === 'var' ? varScopeOf(scope) : scope;
    if (binding.kind !== 'local' || replaces || !target.bindings.has(name)) setBinding(target, name, binding);
  };
  /** `isDeclaration` marks `const x = <initializer>`: the initializer always runs. A default value runs only for a missing value. */
  const bind = (scope: Scope, pattern: Pattern, incoming: Value, mode: BindMode, initializer: AstExpression | undefined, isDeclaration = false): void => {
    const initial = <T>(run: () => T): T => isDeclaration ? run() : conditionally(run);
    if (pattern.kind === 'expression') {
      consume(incoming);
      evaluate(pattern.expression, scope);
      if (initializer) conditionally(() => use(initializer, scope));
      return;
    }
    if (pattern.kind === 'name') {
      const holdsPending = (mode === 'var' ? varScopeOf(scope) : scope).exportedNames?.has(pattern.name) !== true;
      let binding = bindingOf(consume(incoming, holdsPending), holdsPending);
      if (initializer) {
        const own = bindingOf(initial(() => use(initializer, scope, holdsPending)), holdsPending);
        if (own.kind !== 'local') binding = own;
      }
      bindName(scope, pattern.name, binding, mode, initializer !== undefined && isDeclaration && conditionalDepth === 0);
      return;
    }
    const sources = [incoming, initializer ? initial(() => evaluate(initializer, scope)) : NONE].filter((item) => item.kind !== 'local');
    if (pattern.kind === 'array') {
      const tuples = sources.filter((item) => item.kind === 'tuple' || (consume(item), false));
      pattern.elements.forEach((element, index) => {
        if (!element) return;
        if (element.rest) {
          const tuple = tuples.flatMap((item) => item.tuple!.slice(index));
          bind(scope, element.target, tuple.length > 0 ? { ...tuples[0]!, tuple } : NONE, mode, undefined);
          return;
        }
        const [first = NONE, ...others] = tuples.map((item) => item.tuple![index] ?? NONE).filter((item) => item.kind !== 'local');
        others.forEach((item) => consume(item));
        bind(scope, element.target, first, mode, element.initializer);
      });
      return;
    }
    for (const element of pattern.elements) {
      const at = element.node.start;
      if (element.rest) { for (const item of sources) unknownMember(item, true, at, item.line); bind(scope, element.target, NONE, mode, undefined); continue; }
      const name = element.key ? propertyKey(element.key) : null;
      if (element.key?.kind === 'ComputedPropertyName') use(element.key.expression, scope);
      let child = NONE;
      for (const item of sources) {
        if (name === null) { unknownMember(item, false, at, item.line); continue; }
        if (item.kind === 'tuple') {
          const value = ARRAY_INDEX.test(name) ? item.tuple![Number(name)] ?? NONE : NONE;
          if (value.kind === 'local') continue;
          if (child.kind === 'local') child = value; else consume(value);
          continue;
        }
        const value = memberValue(item, name, at, item.line);
        if (child.kind === 'local') child = value;
      }
      bind(scope, element.target, child, mode, element.initializer);
    }
  };

  // ---------- Functions and classes ----------
  /** A function body runs after the statements around it, so it is read after them. */
  const deferFunction = (scope: Scope, parameters: readonly AstParameterDeclaration[], body: AstBlock | AstExpression | undefined, name?: string): void => {
    const inner = makeScope(scope, true);
    if (name) inner.bindings.set(name, LOCAL);
    for (const item of parameters) for (const parameter of bindingNamesFromAst(item.name)) declareLocal(inner, parameter);
    for (const item of parameters) { useExtras(item, scope); bind(inner, bindingPattern(item.name), NONE, 'decl', item.initializer); }
    if (body?.kind === 'Block') deferred.push(() => runStatements(inner, body.statements));
    else if (body) conditionally(() => use(body, inner));
  };
  const useExtras = (node: AstNode, scope: Scope): void => { for (const extra of node.extras ?? []) if (isRuntimeExpression(extra)) use(extra, scope); };
  const readClass = (node: AstClassDeclaration | AstClassExpression, scope: Scope): void => {
    useExtras(node, scope);
    for (const member of node.members) {
      if (member.kind === 'Block') { deferred.push(() => runStatements(makeScope(scope, true), member.statements)); continue; }
      useExtras(member, scope);
      if (member.kind === 'ConstructorDeclaration') { deferFunction(scope, member.parameters, member.body); continue; }
      if (member.name.kind === 'ComputedPropertyName') use(member.name.expression, scope);
      if (member.kind === 'MethodDeclaration') deferFunction(scope, member.parameters, member.body);
      else if (member.initializer) { const { initializer } = member; conditionally(() => use(initializer, scope)); }
    }
  };

  // ---------- Expressions ----------
  const use = (node: AstExpression, scope: Scope, holdsPending = false): Value => consume(evaluate(node, scope), holdsPending);
  const evaluateCall = (callee: Value, calleeNode: AstExpression, args: readonly AstExpression[], scope: Scope): Value => {
    const isImport = calleeNode.kind === 'KeywordLiteral' && calleeNode.keyword === 'import';
    const line = isImport ? calleeNode.line : callee.line;
    const at = isImport ? calleeNode.start : callee.at;
    const specifier = isImport || callee.kind === 'require' ? constantString(args[0]) : null;
    if (specifier !== null) loads.set(args[0]!.start, { specifier, kind: isImport ? 'dynamic-import' : 'require-call', line, ...(isImport ? {} : { anchor: callee.anchor }) });
    if (callee.kind === 'bare-sink') emit(callee.sinkName!, at, line);
    consume(callee);
    const [first, ...others] = args;
    const useOthers = (): void => { for (const item of others) use(item, scope); };
    if (callee.kind === 'promise-all' && first?.kind === 'ArrayLiteralExpression') {
      const spread = first.elements.findIndex((item) => item.kind === 'SpreadElement');
      const values = first.elements.map((item, index) => use(item, scope, spread < 0 || index < spread));
      useOthers();
      const tuple = spread < 0 ? values : values.slice(0, spread);
      return tuple.some((item) => isPending(item.kind)) ? { kind: 'pending-tuple', line, at, tuple } : NONE;
    }
    const firstValue = first ? use(first, scope, callee.kind === 'promise-resolve') : NONE;
    useOthers();
    if (callee.kind === 'promise-resolve') return isPending(firstValue.kind) ? firstValue : NONE;
    if (callee.kind === 'createRequire') return { kind: 'require', line, at, anchor: firstValue.kind === 'url-anchor' ? firstValue.anchor : undefined };
    if (specifier === 'bun') return { kind: isImport ? 'pending-bun' : 'bun', line, at };
    return specifier !== null && isNodeModule(specifier) ? { kind: isImport ? 'pending-module' : 'module', line, at } : NONE;
  };
  /** Reads the target of an assignment operator that is not `=`. */
  const assignName = (target: Pattern, right: AstExpression, scope: Scope, isLogical: boolean): Value => {
    if (target.kind !== 'name') return isLogical ? conditionally(() => use(right, scope)) : use(right, scope);
    const { name } = target;
    const owner = isLogical ? null : ownerOf(scope, name, true);
    const holdsPending = owner !== null && owner.exportedNames?.has(name) !== true;
    const value = isLogical ? conditionally(() => use(right, scope)) : use(right, scope, holdsPending);
    const binding = bindingOf(value, holdsPending);
    if (binding.kind !== 'local') bindName(scope, name, binding, 'assign', false);
    else if (owner && conditionalDepth === 0) owner.bindings.set(name, LOCAL);
    return { ...value, assigned: holdsPending && (value.kind === 'pending-bun' || value.kind === 'pending-tuple') };
  };
  const evaluateBinary = (node: Extract<AstExpression, { kind: 'BinaryExpression' }>, scope: Scope): Value => {
    const { operator } = node;
    if (operator === ',') {
      discard(node.left, scope);
      const value = use(node.right, scope);
      return value.kind === 'bare-sink' || LOADERS.has(value.kind) ? { ...value, assigned: false } : NONE;
    }
    if (operator === '=') {
      const target = assignmentPattern(node.left);
      if (target.kind === 'expression') { use(target.expression, scope); return use(node.right, scope); }
      if (target.kind === 'name') return assignName(target, node.right, scope, false);
      const value = evaluate(node.right, scope);
      bind(scope, target, value, 'assign', undefined);
      return { ...value, assigned: true };
    }
    if (operator === '&&=' || operator === '||=' || operator === '??=') {
      use(node.left, scope);
      return assignName(assignmentPattern(node.left), node.right, scope, true);
    }
    const left = use(node.left, scope);
    if (operator !== '&&' && operator !== '||' && operator !== '??') { use(node.right, scope); return NONE; }
    const right = conditionally(() => use(node.right, scope));
    return LOADERS.has(right.kind) ? right : LOADERS.has(left.kind) ? left : NONE;
  };
  const evaluate = (node: AstExpression, scope: Scope): Value => {
    switch (node.kind) {
      case 'Identifier': {
        const binding = lookup(scope, node.text);
        return binding.kind === 'local' ? NONE : { ...binding, line: node.line, at: node.start, ...(binding.kind === 'bare-sink' ? { sinkName: node.text } : {}) };
      }
      case 'ParenthesizedExpression':
      case 'AsExpression':
      case 'SatisfiesExpression':
      case 'TypeAssertion':
      case 'NonNullExpression': return evaluate(node.expression, scope);
      case 'AwaitExpression': return awaited(evaluate(node.expression, scope));
      case 'PrefixUnaryExpression':
        if (node.operator === 'typeof') evaluate(node.operand, scope); else use(node.operand, scope);
        return NONE;
      case 'PostfixUnaryExpression': use(node.operand, scope); return NONE;
      case 'YieldExpression': if (node.expression) use(node.expression, scope); return NONE;
      case 'SpreadElement': use(node.expression, scope); return NONE;
      case 'BinaryExpression': return evaluateBinary(node, scope);
      case 'ConditionalExpression': {
        use(node.condition, scope);
        const [whenTrue, whenFalse] = conditionally(() => [use(node.whenTrue, scope), use(node.whenFalse, scope)] as const);
        return LOADERS.has(whenTrue.kind) ? whenTrue : LOADERS.has(whenFalse.kind) ? whenFalse : NONE;
      }
      case 'PropertyAccessExpression':
        if (node.expression.kind === 'KeywordLiteral' && node.expression.keyword === 'import' && node.name.text === 'meta') return { kind: 'import-meta', line: node.name.line, at: node.name.start };
        return memberValue(evaluate(node.expression, scope), node.name.text, node.name.start, node.name.line);
      case 'ElementAccessExpression': {
        const owner = evaluate(node.expression, scope);
        const key = node.argumentExpression;
        if (node.optional) conditionally(() => use(key, scope)); else use(key, scope);
        const name = key.kind === 'KeywordLiteral' && key.keyword === 'number' ? key.text ?? null : constantString(key);
        if (owner.kind === 'tuple' && name !== null && ARRAY_INDEX.test(name)) return owner.tuple![Number(name)] ?? NONE;
        if (name !== null) return memberValue(owner, name, key.start, key.line);
        if (isPending(owner.kind)) consume(owner); else unknownMember(owner, false, key.start, key.line);
        return NONE;
      }
      case 'CallExpression': {
        const callee = evaluate(node.expression, scope);
        const call = (): Value => evaluateCall(callee, node.expression, node.arguments, scope);
        return node.optional ? conditionally(call) : call();
      }
      case 'TaggedTemplateExpression': {
        const tag = use(node.tag, scope);
        if (tag.kind === 'bare-sink') emit(tag.sinkName!, tag.at, tag.line);
        use(node.template, scope);
        return NONE;
      }
      case 'NewExpression': {
        const constructed = use(node.expression, scope);
        if (constructed.kind === 'bare-sink') emit(constructed.sinkName!, constructed.at, constructed.line);
        const values = node.arguments.map((item) => use(item, scope));
        const isUrl = constructed.kind === 'url-ctor' || (node.expression.kind === 'Identifier' && node.expression.text === 'URL' && !ownerOf(scope, 'URL', false));
        const path = constantString(node.arguments[0]);
        const base = values[1];
        if (!isUrl || path === null || base?.kind !== 'url-anchor' || base.anchor === undefined) return NONE;
        const anchor = base.anchor === null ? null : resolveUrlAnchor(base.anchor, path);
        return anchor === undefined ? NONE : { kind: 'url-anchor', line: node.line, at: node.start, anchor };
      }
      case 'TemplateExpression': for (const span of node.templateSpans) use(span.expression, scope); return NONE;
      case 'ArrayLiteralExpression': for (const item of node.elements) use(item, scope); return NONE;
      case 'JsxElement': for (const child of node.children) use(child, scope); return NONE;
      case 'ObjectLiteralExpression':
        for (const item of node.properties) {
          if (item.kind === 'SpreadAssignment') { use(item.expression, scope); continue; }
          if (item.kind === 'ShorthandPropertyAssignment') { use(item.name, scope); continue; }
          if (item.name.kind === 'ComputedPropertyName') use(item.name.expression, scope);
          if (item.kind === 'MethodDeclaration') deferFunction(scope, item.parameters, item.body);
          else use(item.initializer, scope);
        }
        return NONE;
      case 'FunctionExpression': deferFunction(scope, node.parameters, node.body, node.name?.text); return NONE;
      case 'ArrowFunction': deferFunction(scope, node.parameters, node.body); return NONE;
      case 'ClassExpression': {
        const inner = makeScope(scope);
        if (node.name) inner.bindings.set(node.name.text, LOCAL);
        readClass(node, inner);
        return NONE;
      }
      case 'StringLiteral':
      case 'KeywordLiteral':
      case 'RegularExpressionLiteral':
      case 'OmittedExpression': return NONE;
    }
  };
  /** Reads an expression whose value nothing receives. */
  const discard = (node: AstExpression, scope: Scope): void => {
    if (node.kind === 'BinaryExpression' && node.operator === ',') { discard(node.left, scope); discard(node.right, scope); return; }
    const value = evaluate(node, scope);
    if (!value.assigned) consume(value);
  };

  // ---------- Statements ----------
  const declareVariables = (list: AstVariableDeclarationList, scope: Scope): void => {
    for (const item of list.declarations) bind(scope, bindingPattern(item.name), NONE, list.flag === 'var' ? 'var' : 'decl', item.initializer, true);
  };
  const readImport = (node: Extract<AstStatement, { kind: 'ImportDeclaration' }>, scope: Scope): void => {
    const specifier = node.moduleSpecifier?.text ?? '';
    const namespace: Binding = { kind: specifier === 'bun' ? 'bun' : isNodeModule(specifier) ? 'module' : 'local' };
    if (node.defaultName) setBinding(scope, node.defaultName.text, namespace);
    if (node.namespaceName) setBinding(scope, node.namespaceName.text, namespace);
    for (const item of node.namedImports ?? []) {
      const imported = (item.propertyName ?? item.name).text;
      if (imported === 'default') { setBinding(scope, item.name.text, namespace); continue; }
      const sink = specifier === 'bun' && !node.isTypeOnly && !item.isTypeOnly ? BUN_SINK_MEMBERS.get(imported) : undefined;
      if (sink) emit(sink, item.start, node.line);
      setBinding(scope, item.name.text, { kind: namespace.kind === 'module' && imported === 'createRequire' ? 'createRequire' : 'local' });
    }
  };
  const readExport = (node: Extract<AstStatement, { kind: 'ExportDeclaration' }>, scope: Scope): void => {
    if (node.isTypeOnly) return;
    const isBun = node.moduleSpecifier?.text === 'bun';
    if (!node.exportClause) { if (isBun) emit('Bun', node.start, node.line); return; }
    for (const item of node.exportClause) {
      const local = item.propertyName ?? item.name;
      if (item.isTypeOnly) continue;
      if (!node.moduleSpecifier) { consume(evaluate(local, scope)); continue; }
      const sink = !isBun ? undefined : local.text === 'default' ? 'Bun' : BUN_SINK_MEMBERS.get(local.text);
      if (sink) emit(sink, item.start, node.line);
    }
  };
  const hoist = (scope: Scope, statements: readonly AstStatement[]): void => {
    for (const node of statements) {
      // `declare` states a type for a name that the host supplies, so the global keeps its meaning.
      if ('isDeclare' in node && node.isDeclare) continue;
      if (node.kind === 'ImportDeclaration') readImport(node, scope);
      else if (node.kind === 'VariableStatement' && node.declarationList.flag !== 'var') for (const item of node.declarationList.declarations) for (const name of bindingNamesFromAst(item.name)) declareLocal(scope, name);
      else if ((node.kind === 'FunctionDeclaration' || node.kind === 'ClassDeclaration' || node.kind === 'EnumDeclaration' || node.kind === 'ModuleDeclaration' || node.kind === 'ImportEqualsDeclaration') && node.name) declareLocal(scope, node.name.text);
    }
    if (scope.isVarScope) for (const name of hoistedVarNames(statements)) declareLocal(scope, name);
  };
  const runStatements = (scope: Scope, statements: readonly AstStatement[]): void => { hoist(scope, statements); for (const node of statements) run(node, scope); };
  const run = (node: AstStatement, scope: Scope): void => {
    switch (node.kind) {
      case 'ExpressionStatement': discard(node.expression, scope); return;
      case 'VariableStatement': if (!node.isDeclare) declareVariables(node.declarationList, scope); return;
      case 'FunctionDeclaration': if (node.body) deferFunction(scope, node.parameters, node.body); return;
      case 'ClassDeclaration': if (!node.isDeclare) readClass(node, scope); return;
      case 'EnumDeclaration': if (!node.isDeclare) useExtras(node, scope); return;
      case 'ModuleDeclaration': {
        const { body } = node;
        if (!node.isDeclare && body?.kind === 'Block') deferred.push(() => runStatements(makeScope(scope, true), body.statements));
        return;
      }
      case 'ImportEqualsDeclaration':
        if (node.isTypeOnly) return;
        if (node.moduleSpecifier) {
          const specifier = node.moduleSpecifier.text;
          loads.set(node.moduleSpecifier.start, { specifier, kind: 'require-call', line: node.line });
          setBinding(scope, node.name.text, { kind: isNodeModule(specifier) ? 'module' : 'local' });
          if (specifier === 'bun') emit('Bun', node.start, node.line);
        } else if (node.reference) setBinding(scope, node.name.text, bindingOf(use(node.reference, scope), false));
        return;
      case 'ExportDeclaration': readExport(node, scope); return;
      case 'ExportAssignment': use(node.expression, scope); return;
      case 'ReturnStatement':
      case 'ThrowStatement': if (node.expression) use(node.expression, scope); return;
      case 'Block': runStatements(makeScope(scope), node.statements); return;
      case 'LabeledStatement': run(node.statement, scope); return;
      case 'IfStatement':
        use(node.expression, scope);
        conditionally(() => { run(node.thenStatement, scope); if (node.elseStatement) run(node.elseStatement, scope); });
        return;
      case 'WhileStatement':
      case 'WithStatement':
        use(node.expression, scope);
        conditionally(() => run(node.statement, scope));
        return;
      case 'DoStatement':
        conditionally(() => run(node.statement, scope));
        use(node.expression, scope);
        return;
      case 'SwitchStatement': {
        use(node.expression, scope);
        const inner = makeScope(scope);
        hoist(inner, node.clauses.flatMap((clause) => clause.statements));
        conditionally(() => { for (const clause of node.clauses) { if (clause.kind === 'CaseClause') use(clause.expression, inner); for (const child of clause.statements) run(child, inner); } });
        return;
      }
      case 'ForStatement':
      case 'ForInStatement':
      case 'ForOfStatement': {
        const inner = makeScope(scope);
        const { initializer } = node;
        if (initializer?.kind === 'VariableDeclarationList' && initializer.flag !== 'var') for (const item of initializer.declarations) for (const name of bindingNamesFromAst(item.name)) declareLocal(inner, name);
        conditionally(() => {
          if (initializer?.kind === 'VariableDeclarationList') declareVariables(initializer, inner);
          else if (initializer) { if (node.kind === 'ForStatement') discard(initializer, inner); else bind(inner, assignmentPattern(initializer), NONE, 'assign', undefined); }
          if (node.kind === 'ForStatement') { if (node.condition) use(node.condition, inner); if (node.incrementor) discard(node.incrementor, inner); }
          else use(node.expression, inner);
          run(node.statement, inner);
        });
        return;
      }
      case 'TryStatement': {
        conditionally(() => run(node.tryBlock, scope));
        const { catchClause } = node;
        if (catchClause) {
          const inner = makeScope(scope);
          for (const name of catchClause.variableDeclaration ? bindingNamesFromAst(catchClause.variableDeclaration.name) : []) inner.bindings.set(name, LOCAL);
          conditionally(() => run(catchClause.block, inner));
        }
        if (node.finallyBlock) run(node.finallyBlock, scope);
        return;
      }
      default: return;
    }
  };

  runStatements(makeScope(null, true, exportedNamesOf(source)), source.statements);
  // A deferred body can add more bodies, so the loop reads the length each time.
  for (let index = 0; index < deferred.length; index += 1) deferred[index]!();
  return { loads: [...loads.values()], processSinks: [...sinks.values()] };
}

/** Extras hold expressions and types; only an expression runs. */
const isRuntimeExpression = (node: AstNode): node is AstExpression => !node.kind.endsWith('TypeNode') && node.kind !== 'TypeReferenceNode' && node.kind !== 'TypeQueryNode' && node.kind !== 'TypeLiteralNode';
