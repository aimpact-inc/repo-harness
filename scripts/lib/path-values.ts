import { dirname, isAbsolute, resolve, join } from 'node:path';
import { isBinaryExpression, isConditionalExpression, isArrowFunction, isFunctionExpression, isTemplateExpression, isArrayLiteralExpression, isCallExpression, isForOfStatement, isFunctionDeclaration, isIdentifier, isImportDeclaration, isNewExpression, isPropertyAccessExpression, isStringLiteralLikeNode, isVariableDeclaration, NodeFlags, SyntaxKind, type Node, type SourceFile } from 'typescript/unstable/ast';

const nameOf = (node: Node): string => isIdentifier(node) ? node.text : isPropertyAccessExpression(node) ? node.name.text : '';
export function walk(node: Node, visit: (node: Node) => void) { visit(node); node.forEachChild(child => { walk(child, visit); }); }

type Recur<T> = (node: Node | undefined) => T;
type Evaluation<T> = { value: T; height: number; hitDepth: boolean; hitCycle: boolean };
const maxDepth = 18;

function memoizeEvaluation<T>(fallback: () => T, compute: (node: Node, recur: Recur<T>) => T, normalize?: (node: Node) => Node): Recur<T> {
  const exactMemo = new Map<Node, Evaluation<T>>();
  const depthMemo = new Map<Node, Map<number, Evaluation<T>>>();
  return root => {
    const active = new Set<Node>();
    const visit = (input: Node, depth: number): Evaluation<T> => {
      if (depth > maxDepth) return { value: fallback(), height: 0, hitDepth: true, hitCycle: false };
      const node = normalize?.(input) ?? input;
      if (active.has(node)) return { value: fallback(), height: 0, hitDepth: false, hitCycle: true };
      const exact = exactMemo.get(node);
      if (exact && depth + exact.height <= maxDepth) return exact;
      const capped = depthMemo.get(node)?.get(depth);
      if (capped) return capped;

      active.add(node);
      let height = 0;
      let hitDepth = false;
      let hitCycle = false;
      const value = compute(node, child => {
        if (!child) return fallback();
        const result = visit(child, depth + 1);
        height = Math.max(height, result.height + 1);
        hitDepth ||= result.hitDepth;
        hitCycle ||= result.hitCycle;
        return result.value;
      });
      active.delete(node);
      const result = { value, height, hitDepth, hitCycle };
      if (!hitCycle) {
        if (hitDepth) {
          if (!depthMemo.has(node)) depthMemo.set(node, new Map());
          depthMemo.get(node)!.set(depth, result);
        } else {
          exactMemo.set(node, result);
        }
      }
      return result;
    };
    return root ? visit(root, 0).value : fallback();
  };
}

type Inputs = readonly (Node | undefined)[];
type ValuePlan = string[] | { inputs: Inputs; compute: (recur: Recur<string[]>) => string[] };
type Component = { root: Node; external: Node[] };
type Frame = { node: Node; inputs: Inputs; index: number; low: number; next: number };

function indexValueComponents(inputsFor: (node: Node) => Inputs, order: ReadonlyMap<Node, number>) {
  const components = new Map<Node, Component>();
  const visited = new Set<Node>();
  return (root: Node): Component | undefined => {
    if (visited.has(root)) return components.get(root);

    // Iterative Tarjan traversal. Graph discovery must reach beyond the evaluation depth limit.
    const active = new Map<Node, Frame>();
    const pending: Node[] = [];
    const frames: Frame[] = [];
    let index = 0;
    const enter = (node: Node) => {
      const frame = { node, inputs: inputsFor(node), index, low: index, next: 0 };
      index++;
      visited.add(node);
      active.set(node, frame);
      pending.push(node);
      frames.push(frame);
    };
    enter(root);
    while (frames.length) {
      const frame = frames.at(-1)!;
      if (frame.next < frame.inputs.length) {
        const input = frame.inputs[frame.next++];
        if (input) {
          if (!visited.has(input)) enter(input);
          else {
            const target = active.get(input);
            if (target) frame.low = Math.min(frame.low, target.index);
          }
        }
        continue;
      }
      frames.pop();
      const parent = frames.at(-1);
      if (parent) parent.low = Math.min(parent.low, frame.low);
      if (frame.low !== frame.index) continue;

      const members = new Set<Node>();
      let member: Node;
      do {
        member = pending.pop()!;
        active.delete(member);
        members.add(member);
      } while (member !== frame.node);
      if (members.size === 1 && !frame.inputs.includes(frame.node)) continue;

      // Source order makes the shared wildcard and external candidates independent of query order.
      const ordered = [...members].sort((a, b) => (order.get(a) ?? a.pos) - (order.get(b) ?? b.pos));
      const external = new Set<Node>();
      for (const node of ordered) {
        for (const input of inputsFor(node)) if (input && !members.has(input)) external.add(input);
      }
      const component = { root: ordered[0]!, external: [...external] };
      for (const node of ordered) components.set(node, component);
    }
    return components.get(root);
  };
}

/** Bounded lexical evaluation. The caller supplies the meaning of process.cwd(). */
export function createPathEvaluator(source: SourceFile, repoRoot: string, file: string, cwdRoot = repoRoot) {
  const nodes: Node[] = [];
  walk(source, node => nodes.push(node));
  const declarations = nodes.filter(isVariableDeclaration);
  const calls = nodes.filter(isCallExpression);
  const functions = nodes.filter(node => isFunctionDeclaration(node) || isArrowFunction(node) || isFunctionExpression(node));
  const functionScopes = new Set<Node>(functions);
  const callsByName = new Map<string, typeof calls>();
  for (const call of calls) {
    const name = nameOf(call.expression);
    if (!callsByName.has(name)) callsByName.set(name, []);
    callsByName.get(name)!.push(call);
  }
  type Parameter = { index: number; initializer: Node | undefined; callSites: typeof calls };
  const parametersByFunction = new Map<Node, Map<string, Parameter>>();
  for (const fn of functions) {
    const name = isFunctionDeclaration(fn) ? fn.name?.text : isVariableDeclaration(fn.parent) && isIdentifier(fn.parent.name) ? fn.parent.name.text : undefined;
    const callSites = name ? callsByName.get(name) ?? [] : [];
    const parameters = new Map<string, Parameter>();
    for (const [index, param] of fn.parameters.entries()) {
      if (isIdentifier(param.name) && !parameters.has(param.name.text)) {
        parameters.set(param.name.text, { index, initializer: param.initializer, callSites });
      }
    }
    parametersByFunction.set(fn, parameters);
  }
  const aliases = new Map<string, string>();
  for (const node of nodes) {
    if (isImportDeclaration(node)) {
      // Imported read/path aliases retain their operation name; namespace calls already use the property name.
      for (const match of node.getText().matchAll(/\b(readFileSync|readFile|writeFileSync|writeFile|readdirSync|readdir|existsSync|copyFileSync|cpSync|spawn|spawnSync|execFile|execFileSync|execSync|exec|join|resolve|dirname|fileURLToPath)\s+as\s+(\w+)/g)) aliases.set(match[2]!, match[1]!);
    }
  }
  const op = (node: Node) => aliases.get(nameOf(node)) ?? nameOf(node);
  const scope = (node: Node): Node => {
    let current = node.parent;
    while (current && current.kind !== SyntaxKind.Block && current.kind !== SyntaxKind.SourceFile && !functionScopes.has(current)) current = current.parent;
    return current ?? source;
  };
  const declarationsByName = new Map<string, Map<Node, typeof declarations[number]>>();
  for (const declaration of declarations) {
    if (!isIdentifier(declaration.name)) continue;
    const name = declaration.name.text;
    if (!declarationsByName.has(name)) declarationsByName.set(name, new Map());
    const scopes = declarationsByName.get(name)!;
    const owner = scope(declaration);
    if (!scopes.has(owner)) scopes.set(owner, declaration);
  }
  const bindings = new Map<Node, typeof declarations[number] | undefined>();
  const bindingFor = (node: Node) => {
    if (!isIdentifier(node)) return undefined;
    if (bindings.has(node)) return bindings.get(node);
    const scopes = declarationsByName.get(node.text);
    let declaration: typeof declarations[number] | undefined;
    for (let parent: Node | undefined = node; scopes && parent && !declaration; parent = parent.parent) {
      declaration = scopes.get(parent);
    }
    bindings.set(node, declaration);
    return declaration;
  };
  const cwdCertain = file.startsWith('tests/') && !calls.some(call => call.expression.getText() === 'process.chdir');
  // An unknown working directory can have any parent. Keep the known suffix
  // without manufacturing an absolute path in the analyzer's own process.
  const unresolvedPath = (parts: string[]): string => {
    const suffix = join(...parts).replace(/^(?:\.\.\/|\.\/|\*\/)+/, '');
    return ['.', '..', '*'].includes(suffix) ? '*' : suffix;
  };
  const planValues = (node: Node): ValuePlan => {
    if (isStringLiteralLikeNode(node)) return [node.text];
    const text = node.getText();
    if (text === 'import.meta.dir' || text === '__dirname') return [dirname(resolve(repoRoot, file))];
    if (text === 'import.meta.url') return [resolve(repoRoot, file)];
    if (isArrayLiteralExpression(node)) return { inputs: node.elements, compute: recur => node.elements.flatMap(recur) };
    if (isIdentifier(node)) {
      const binding = bindingFor(node);
      if (binding?.initializer) return { inputs: [binding.initializer], compute: recur => recur(binding.initializer) };
      if (binding) {
        let parent: Node | undefined = binding.parent;
        while (parent && !isForOfStatement(parent) && parent !== source) parent = parent.parent;
        if (parent && isForOfStatement(parent)) {
          const input = parent.expression;
          return { inputs: [input], compute: recur => recur(input) };
        }
      }
      // The lexical scan historically selects the outermost enclosing function with this parameter name.
      let parameter: Parameter | undefined;
      for (let parent: Node | undefined = node.parent; parent; parent = parent.parent) {
        parameter = parametersByFunction.get(parent)?.get(node.text) ?? parameter;
      }
      if (!parameter) return ['*'];
      const { callSites, index, initializer } = parameter;
      // A function without a call site in this file gets its arguments from callers outside it.
      const inputs: (Node | undefined)[] = callSites.length ? callSites.map(call => call.arguments[index]) : [undefined];
      if (initializer) inputs.push(initializer);
      return { inputs, compute: recur => [...new Set(inputs.flatMap(recur))] };
    }
    if (isCallExpression(node) || isNewExpression(node)) {
      const args = node.arguments ?? [];
      const operation = op(node.expression);
      if (operation === 'cwd' && node.expression.getText() === 'process.cwd') {
        if (!file.startsWith('tests/')) return ['*'];
        return cwdCertain ? [cwdRoot] : [cwdRoot, '*'];
      }
      if (operation === 'dirname') return {
        inputs: [args[0]], compute: recur => recur(args[0]).map(value => value === '*' ? '*' : dirname(value)),
      };
      if (operation === 'fileURLToPath') return { inputs: [args[0]], compute: recur => recur(args[0]) };
      if (operation === 'URL') return {
        inputs: [args[0], args[1]],
        compute: recur => recur(args[0]).flatMap(value => recur(args[1]).map(base =>
          isAbsolute(base) ? resolve(dirname(base), value) : unresolvedPath([value]))),
      };
      if (operation === 'join' || operation === 'resolve') return {
        inputs: args,
        compute: recur => {
          let combinations: string[][] = [[]];
          for (const arg of args) {
            combinations = combinations.flatMap(parts => [...new Set(recur(arg))].map(value => [...parts, value]));
            if (combinations.length > 4096) throw new Error(`Path expansion exceeds bounded analysis in ${file}: ${text.slice(0, 160)}`);
          }
          return combinations.flatMap(parts => {
            if (operation === 'join') return [join(...parts)];
            if (cwdCertain || parts.some(isAbsolute)) return [resolve(cwdRoot, ...parts)];
            // The checkout is one possible CWD. Keep its existing consumer edges,
            // plus an unresolved suffix, without claiming either root is certain.
            return [...new Set([resolve(repoRoot, ...parts), unresolvedPath(parts)])];
          });
        },
      };
      // Unknown wrappers can forward an argument or return a different path.
      // Filesystem temporaries do not inherit a caller's path argument.
      if (/^(?:mkdtemp|tmpdir|createTemp|withTemp)/i.test(operation)) return ['*'];
      return { inputs: args, compute: recur => [...new Set(['*', ...args.flatMap(recur)])] };
    }
    if (isConditionalExpression(node)) return {
      inputs: [node.whenTrue, node.whenFalse],
      compute: recur => [...new Set([...recur(node.whenTrue), ...recur(node.whenFalse)])],
    };
    if (isBinaryExpression(node) && node.operatorToken.kind === SyntaxKind.PlusToken) return {
      inputs: [node.left, node.right],
      compute: recur => {
        const left = recur(node.left), right = recur(node.right);
        if (left.length * right.length > 4096) throw new Error(`Path expansion exceeds bounded analysis in ${file}: ${text.slice(0, 160)}`);
        return left.flatMap(prefix => right.map(suffix => prefix + suffix));
      },
    };
    if (isTemplateExpression(node)) return {
      inputs: node.templateSpans.map(span => span.expression),
      compute: recur => {
        let paths = [node.head.text];
        for (const span of node.templateSpans) {
          paths = paths.flatMap(prefix => recur(span.expression).map(value => prefix + value + span.literal.text));
          if (paths.length > 4096) throw new Error(`Path expansion exceeds bounded analysis in ${file}: ${text.slice(0, 160)}`);
        }
        return paths;
      },
    };
    // Unwrap assertions and parentheses.
    const children: Node[] = [];
    node.forEachChild(child => { children.push(child); });
    return children.length === 1 ? { inputs: children, compute: recur => recur(children[0]) } : ['*'];
  };
  // A plan fixes the dependency edges and memoizes the lexical lookups for this node.
  const plans = new Map<Node, ValuePlan>();
  const planFor = (node: Node): ValuePlan => {
    if (!plans.has(node)) plans.set(node, planValues(node));
    return plans.get(node)!;
  };
  const componentFor = indexValueComponents(node => {
    const plan = planFor(node);
    return Array.isArray(plan) ? [] : plan.inputs;
  }, new Map(nodes.map((node, index) => [node, index])));
  const values = memoizeEvaluation<string[]>(() => ['*'], (node, recur) => {
    const component = componentFor(node);
    if (component) return [...new Set(['*', ...component.external.flatMap(recur)])];
    const plan = planFor(node);
    return Array.isArray(plan) ? plan : plan.compute(recur);
  }, node => componentFor(node)?.root ?? node);
  /** Unknown wrappers can forward candidates, but cannot prove a path root. */
  const certain = memoizeEvaluation(() => false, (node, recur) => {
    if (componentFor(node)) return false;
    if (isStringLiteralLikeNode(node) || ['import.meta.dir', 'import.meta.url', '__dirname'].includes(node.getText())) return true;
    if (isIdentifier(node)) {
      const declaration = bindingFor(node);
      return !!declaration && !!(declaration.parent.flags & NodeFlags.Const) && recur(declaration.initializer);
    }
    if (isArrayLiteralExpression(node)) return node.elements.every(recur);
    if (isConditionalExpression(node)) return recur(node.whenTrue) && recur(node.whenFalse);
    if (isTemplateExpression(node)) return node.templateSpans.every(span => recur(span.expression));
    if (isBinaryExpression(node) && node.operatorToken.kind === SyntaxKind.PlusToken) return recur(node.left) && recur(node.right);
    if (isCallExpression(node) || isNewExpression(node)) {
      if (node.expression.getText() === 'process.cwd') return cwdCertain;
      const operation = op(node.expression), args = node.arguments ?? [];
      if (!args.every(recur)) return false;
      if (operation === 'resolve') return cwdCertain || args.some(arg => values(arg).length > 0 && values(arg).every(isAbsolute));
      if (operation === 'URL') return !!args[1] && values(args[1]).every(isAbsolute);
      return ['join', 'dirname', 'fileURLToPath'].includes(operation);
    }
    const children: Node[] = [];
    node.forEachChild(child => { children.push(child); });
    return children.length === 1 && recur(children[0]);
  });
  return { nodes, calls, declarations, bindingFor, op, values, certain };
}
