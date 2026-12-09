import { expect, test } from 'bun:test';
import { API } from 'typescript/unstable/async';
import type { Node } from 'typescript/unstable/ast';
import { createVirtualFileSystem } from 'typescript/unstable/fs';
import { createPathEvaluator } from '../scripts/lib/path-values';

const root = '/path-values-fixture';
const file = 'tests/fixture.ts';
const expectedPath = '/fixture/data.json';
type Evaluator = ReturnType<typeof createPathEvaluator>;

async function withEvaluator(text: string, check: (evaluator: Evaluator) => void) {
  const path = `${root}/${file}`;
  const config = `${root}/tsconfig.json`;
  const api = new API({ fs: createVirtualFileSystem({
    [path]: text,
    [config]: JSON.stringify({ compilerOptions: { noLib: true, noResolve: true }, files: [path] }),
  }) });
  try {
    const snapshot = await api.updateSnapshot({ openProjects: [config] });
    try {
      const source = await snapshot.getProjects()[0]!.program.getSourceFile(path);
      check(createPathEvaluator(source!, root, file));
    } finally {
      await snapshot.dispose();
    }
  } finally {
    await api.close();
  }
}

function sharedBindings(levels: number): string {
  const bindings = Array.from({ length: levels }, (_, index) =>
    `const p${index + 1} = flag ? p${index} : p${index};`);
  return [`const p0 = '${expectedPath}';`, ...bindings].join('\n');
}

for (const evaluate of ['values', 'certain'] as const) {
  test(`${evaluate} visits shared bindings linearly at AST depths 12 and 16`, async () => {
    for (const levels of [6, 8]) {
      await withEvaluator(sharedBindings(levels), evaluator => {
        const hits = new Map<Node, number>();
        const initializers = evaluator.declarations.slice(1).map(decl => decl.initializer!);
        for (const node of initializers) {
          const getText = node.getText.bind(node);
          node.getText = (...args) => {
            hits.set(node, (hits.get(node) ?? 0) + 1);
            return getText(...args);
          };
        }

        expect(evaluator[evaluate](initializers.at(-1))).toEqual(evaluate === 'values' ? [expectedPath] : true);
        for (const node of initializers) {
          expect(hits.get(node)).toBeGreaterThanOrEqual(1);
          expect(hits.get(node)).toBeLessThanOrEqual(3);
        }
      });
    }
  });
}

test('cycles fall back without changing an acyclic sibling', async () => {
  await withEvaluator(`const a = b; const b = a; const path = '${expectedPath}'; const combined = flag ? a : path;`, evaluator => {
    const [a, b, path, combined] = evaluator.declarations.map(decl => decl.initializer!);
    expect(evaluator.values(a)).toEqual(['*']);
    expect(evaluator.certain(a)).toBe(false);
    expect(evaluator.values(combined)).toEqual(['*', expectedPath]);
    expect(evaluator.certain(combined)).toBe(false);
    expect(evaluator.values(b)).toEqual(['*']);
    expect(evaluator.certain(b)).toBe(false);
    expect(evaluator.values(path)).toEqual([expectedPath]);
    expect(evaluator.certain(path)).toBe(true);
  });
});

test('values and certain finish a ten-function parameter cycle with external inputs and an acyclic sibling', async () => {
  const helpers = Array.from({ length: 10 }, (_, index) => {
    const calls = [1, 2, 3].map(step => `f${(index + step) % 10}(p);`).join(' ');
    const result = index === 0 ? `const result = flag ? p + '/suffix' : '${expectedPath}';` : '';
    return `function f${index}(p: string${index === 5 ? " = '/default'" : ''}) { ${calls} ${result} }`;
  });
  await withEvaluator([...helpers, "f0('/input');"].join('\n'), evaluator => {
    const result = evaluator.declarations[0]!.initializer;
    const parameter = evaluator.calls[0]!.arguments[0];
    const start = performance.now();
    const candidates = evaluator.values(result);
    const proven = evaluator.certain(result);
    const inputs = evaluator.values(parameter);
    expect(performance.now() - start).toBeLessThan(500);
    expect(candidates).toEqual(['*/suffix', '/input/suffix', '/default/suffix', expectedPath]);
    expect(proven).toBe(false);
    expect(inputs).toEqual(['*', '/input', '/default']);
  });
});

test('path operations inside a cycle contribute their external inputs to the shared summary', async () => {
  await withEvaluator("const a = b + '/suffix'; const b = a; const derived = b + '/outside';", evaluator => {
    const [operation, binding, derived] = evaluator.declarations.map(decl => decl.initializer);
    expect(evaluator.values(binding)).toEqual(['*', '/suffix']);
    expect(evaluator.values(operation)).toEqual(['*', '/suffix']);
    expect(evaluator.certain(operation)).toBe(false);
    expect(evaluator.values(derived)).toEqual(['*/outside', '/suffix/outside']);
  });
});

for (const warm of [false, true]) {
  test(`depth cap applies with a ${warm ? 'warm' : 'cold'} cache`, async () => {
    await withEvaluator(sharedBindings(10), evaluator => {
      const inner = evaluator.declarations[1]!.initializer;
      const atLimit = evaluator.declarations[9]!.initializer;
      const capped = evaluator.declarations[10]!.initializer;
      if (warm) {
        expect(evaluator.values(inner)).toEqual([expectedPath]);
        expect(evaluator.certain(inner)).toBe(true);
        expect(evaluator.values(atLimit)).toEqual([expectedPath]);
        expect(evaluator.certain(atLimit)).toBe(true);
      }
      expect(evaluator.values(capped)).toEqual(['*']);
      expect(evaluator.certain(capped)).toBe(false);
      expect(evaluator.values(inner)).toEqual([expectedPath]);
      expect(evaluator.certain(inner)).toBe(true);
      expect(evaluator.values(atLimit)).toEqual([expectedPath]);
      expect(evaluator.certain(atLimit)).toBe(true);
    });
  });
}

test('path expansion still rejects more than 4096 combinations', async () => {
  const choices = Array.from({ length: 65 }, (_, index) => `'${index}'`).join(', ');
  await withEvaluator(`const path = join([${choices}], [${choices}]);`, evaluator => {
    expect(() => evaluator.values(evaluator.declarations[0]!.initializer)).toThrow('Path expansion exceeds bounded analysis');
  });
});
