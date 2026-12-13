import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { checkStateBoundaries as checkWithAuthority } from '../src/effects/rules/code-boundaries';
import { type StateBoundaryCheckResult } from '../src/core/ci/state-boundaries';
import { resolveTierCheckAuthority } from '../src/effects/architecture/architecture-read';

function checkStateBoundaries(root: string, allowances?: Readonly<Record<string, string>>): Promise<StateBoundaryCheckResult> {
  return checkWithAuthority(root, resolveTierCheckAuthority, allowances);
}

const ROOT = join(import.meta.dir, '..');
const CLI = join(ROOT, 'src/cli/index.ts');
const FIXTURES = new Set<string>();

function write(root: string, path: string, content: string): void {
  const target = join(root, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function sourceHash(root: string): string {
  return createHash('sha256')
    .update(readFileSync(join(root, 'src/core/capabilities/registry.ts')))
    .digest('hex');
}

function capabilityNode(name: string, include: readonly string[], extensions: readonly string[]): string {
  return [
    'schemaVersion: archcontext.node/v2',
    `id: capability.fixture.${name}`,
    'kind: capability',
    `name: ${name}`,
    'status: active',
    'layer: core',
    `summary: ${name} fixture capability`,
    'responsibilities:',
    `  - Own the ${name} fixture files`,
    'source:',
    '  include:',
    ...include.map((path) => `    - "${path}"`),
    'extensions:',
    '  contractFiles:',
    '    agents: AGENTS.md',
    '    claude: CLAUDE.md',
    '  lspProfile: typescript-lsp',
    '  verification: []',
    ...extensions.map((line) => `  ${line}`),
    '',
  ].join('\n');
}

function writeNode(root: string, id: string, content: string): void {
  write(root, `.archcontext/model/nodes/${id}.yaml`, content);
}

/** One core capability owns the layer roots; tests add plugin and composition nodes. */
function writeTierModel(root: string): void {
  write(root, '.archcontext/manifest.yaml', readFileSync(join(ROOT, '.archcontext/manifest.yaml'), 'utf8'));
  write(root, 'AGENTS.md', '# fixture\n');
  write(root, 'CLAUDE.md', '# fixture\n');
  writeNode(root, 'capability.fixture.core', capabilityNode('core', ['src/core/**', 'src/cli/**', 'src/effects/**', 'scripts/**'], ['harnessTier: core']));
  // The native model export reads a Git worktree.
  spawnSync('git', ['init', '-q'], { cwd: root });
  spawnSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '--allow-empty', '-m', 'fixture'], { cwd: root });
}

function createFixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'repo-harness-state-boundaries-'));
  FIXTURES.add(root);

  for (const path of [
    'src/core/state',
    'src/core/workflow',
    'src/core/capabilities',
  ]) {
    cpSync(join(ROOT, path), join(root, path), { recursive: true });
  }
  write(root, 'src/effects/state/placeholder.ts', 'export {};\n');
  cpSync(
    join(ROOT, 'src/cli/hook/state-snapshot.ts'),
    join(root, 'src/cli/hook/state-snapshot.ts'),
  );
  cpSync(
    join(ROOT, 'scripts/capability-resolver.ts'),
    join(root, 'scripts/capability-resolver.ts'),
  );
  write(
    root,
    'tsconfig.json',
    `${JSON.stringify({
      compilerOptions: {
        module: 'Preserve',
        moduleResolution: 'Bundler',
        noEmit: true,
        strict: true,
        target: 'ES2022',
        types: [],
      },
      include: ['src/**/*.ts', 'scripts/capability-resolver.ts'],
    }, null, 2)}\n`,
  );
  const projectionPath = join(root, 'assets/templates/helpers/capability-resolver.ts');
  mkdirSync(dirname(projectionPath), { recursive: true });
  cpSync(join(ROOT, 'assets/templates/helpers/capability-resolver.ts'), projectionPath);
  write(root, '.ai/harness/policy.json', readFileSync(join(ROOT, '.ai/harness/policy.json'), 'utf8'));
  writeTierModel(root);
  return root;
}

async function checkWith(
  mutate?: (root: string) => void,
): Promise<{ root: string; result: StateBoundaryCheckResult }> {
  const root = createFixture();
  mutate?.(root);
  return { root, result: await checkStateBoundaries(root) };
}

function codes(result: StateBoundaryCheckResult): string[] {
  return result.violations.map((item) => item.code);
}

function messages(result: StateBoundaryCheckResult, code: string): string[] {
  return result.violations.filter((item) => item.code === code).map((item) => item.message);
}

afterAll(() => {
  for (const root of FIXTURES) rmSync(root, { recursive: true, force: true });
});

describe('state architecture boundary checker', () => {
  test('accepts the canonical core/effects/adapter layout and source-bound helper', async () => {
    const { result } = await checkWith();
    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
    expect(result.filesChecked).toBeGreaterThan(5);
  });

  test('rejects every forbidden core runtime module in static imports', async () => {
    const forbidden = [
      'fs',
      'node:fs',
      'path',
      'node:path',
      'child_process',
      'node:child_process',
      'process',
      'node:process',
      'commander',
      '@modelcontextprotocol/sdk/server/index.js',
    ];
    const { result } = await checkWith((root) => {
      write(
        root,
        'src/core/state/forbidden-imports.ts',
        `${forbidden.map((specifier, index) =>
          `import * as forbidden${index} from ${JSON.stringify(specifier)};`).join('\n')}\n`,
      );
    });
    const violations = result.violations.filter((item) => item.code === 'CORE_FORBIDDEN_IMPORT');
    expect(result.ok).toBe(false);
    expect(violations).toHaveLength(forbidden.length);
    for (const specifier of forbidden) {
      expect(violations.some((item) => item.message.includes(specifier))).toBe(true);
    }
  });

  test('checks every src/core subdirectory and exempts no file', async () => {
    const { result } = await checkWith((root) => {
      write(
        root,
        'src/core/upgrade/inventory.ts',
        "import { readFileSync } from 'fs';\nimport { hashManagedTree } from '../../cli/installer/install-profile';\n",
      );
      write(root, 'src/core/adoption/plan.ts', "import { join } from 'path';\n");
    });
    expect(result.violations.map((item) => `${item.code} ${item.file}`)).toEqual([
      'CORE_FORBIDDEN_IMPORT src/core/adoption/plan.ts',
      'CORE_FORBIDDEN_IMPORT src/core/upgrade/inventory.ts',
      'CORE_REVERSE_IMPORT src/core/upgrade/inventory.ts',
    ]);
  });

  test('checks literal and non-literal dynamic loads and reverse core dependencies', async () => {
    const { result } = await checkWith((root) => {
      write(
        root,
        'src/core/state/dynamic-imports.ts',
        [
          "let target = 'node:path';",
          'export async function loadForbiddenModules(): Promise<void> {',
          "  await import('node:fs');",
          "  await import('../../cli/hook/state-snapshot');",
          "  await import('../../effects/state/placeholder');",
          '  await import(target);',
          '}',
          '',
        ].join('\n'),
      );
    });
    expect(codes(result)).toContain('CORE_FORBIDDEN_IMPORT');
    expect(messages(result, 'CORE_REVERSE_IMPORT')).toHaveLength(2);
    expect(codes(result)).toContain('CORE_DYNAMIC_IMPORT_UNRESOLVED');
  });

  test('rejects src imports of the scripts layer', async () => {
    const { result } = await checkWith((root) => {
      write(
        root,
        'src/effects/state/imports-script.ts',
        [
          "import '../../../scripts/capability-resolver';",
          "const script = '../../../scripts/capability-resolver';",
          "export async function load(): Promise<void> {",
          "  await import('../../../scripts/capability-resolver');",
          '  await import(script);',
          '}',
          "export type ScriptType = import('../../../scripts/capability-resolver').CapabilitySourceError;",
          '',
        ].join('\n'),
      );
    });
    expect(result.ok).toBe(false);
    expect(messages(result, 'SRC_SCRIPT_IMPORT')).toHaveLength(4);
  });

  test('forbids effect modules from importing CLI adapters', async () => {
    const { result } = await checkWith((root) => {
      write(
        root,
        'src/effects/state/reverse-cli.ts',
        [
          "import '../../cli/hook/state-snapshot';",
          "export async function load(): Promise<void> { await import('../../cli/hook/state-snapshot'); }",
          '',
        ].join('\n'),
      );
    });
    expect(messages(result, 'EFFECTS_REVERSE_IMPORT')).toHaveLength(2);
  });

  test('accepts the real host SDK probe loads without source hashes', async () => {
    const paths = ['src/effects/setup/agent-runtime-probe.ts', 'src/effects/pi-capability-child.ts'];
    const { root, result } = await checkWith((root) => {
      for (const path of paths) write(root, path, readFileSync(join(ROOT, path), 'utf8'));
    });
    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
    for (const path of paths) {
      write(root, path, `${readFileSync(join(ROOT, path), 'utf8')}\n// Unrelated source edit.\n`);
    }
    expect((await checkStateBoundaries(root)).violations).toEqual([]);
  });

  test('resolves the Cursor const through the normal reverse CLI rule', async () => {
    const path = 'src/effects/setup/agent-runtime-probe.ts';
    const { result } = await checkWith((root) => {
      write(root, path, readFileSync(join(ROOT, path), 'utf8')
        .replace("const CURSOR_SDK_PACKAGE = '@cursor/sdk'", "const CURSOR_SDK_PACKAGE = '../../cli/hook/state-snapshot'"));
    });
    expect(result.ok).toBe(false);
    expect(result.violations.map(item => [item.code, item.file])).toEqual([
      ['EFFECTS_REVERSE_IMPORT', path],
    ]);
    expect(messages(result, 'EFFECTS_REVERSE_IMPORT')).toEqual([
      expect.stringContaining('../../cli/hook/state-snapshot'),
    ]);
  });

  test('keeps mutable, reassigned, non-literal and shadowed import arguments unresolved', async () => {
    const cases = [
      "let target = '@cursor/sdk'; export const load = () => import(target);",
      "const target = '@cursor/sdk'; target = 'other'; export const load = () => import(target);",
      "const target = '@cursor/' + 'sdk'; export const load = () => import(target);",
      "const target = '@cursor/sdk'; export const load = (target: string) => import(target);",
      "const target = '@cursor/sdk'; export function load() { const target = 'other'; return import(target); }",
      "export function load() { const target = '@cursor/sdk'; return import(target); }",
      "const target = '@cursor/sdk'; export const load = () => import(target, {});",
      "const target = '@cursor/sdk'; target += '/other'; export const load = () => import(target);",
      "const target = '@cursor/sdk'; [target] = ['other']; export const load = () => import(target);",
      "const target = '@cursor/sdk'; ({ target } = { target: 'other' }); export const load = () => import(target);",
    ];
    const { result } = await checkWith((root) => {
      cases.forEach((source, index) => write(root, `src/effects/setup/computed-${index}.ts`, source));
    });
    expect(result.violations.map(item => [item.code, item.file])).toEqual(
      cases.map((_, index) => ['EFFECTS_DYNAMIC_IMPORT_UNRESOLVED', `src/effects/setup/computed-${index}.ts`]),
    );
  });

  test('resolves top-level const imports in core and in directory cycles', async () => {
    const { result } = await checkWith((root) => {
      write(root, 'src/core/state/const-import.ts', "const target = 'node:path'; export const load = () => import(target);\n");
      write(root, 'src/effects/alpha/a.ts', "const target = '../beta/b'; export const load = () => import(target);\n");
      write(root, 'src/effects/beta/b.ts', "import '../alpha/a';\n");
    });
    expect(codes(result).sort()).toEqual(['CORE_FORBIDDEN_IMPORT', 'INTRA_LAYER_CYCLE']);
  });

  test('keeps a const import resolved when another scope writes its own binding', async () => {
    const { result } = await checkWith((root) => {
      write(root, 'src/effects/setup/const-import.ts', [
        "const target = '@cursor/sdk';",
        "function unrelated(target: string) { target = 'other'; return target; }",
        'export const load = () => import(target);',
      ].join('\n'));
    });
    expect(result.violations).toEqual([]);
  });

  test('rejects a changed Pi expression at the exception path', async () => {
    const path = 'src/effects/pi-capability-child.ts';
    const { result } = await checkWith((root) => {
      write(root, path, readFileSync(join(ROOT, path), 'utf8')
        .replace("'dist/config.js'", "'../../cli/hook/state-snapshot.ts'"));
    });
    expect(result.violations.map(item => [item.code, item.file])).toEqual([
      ['EFFECTS_DYNAMIC_IMPORT_UNRESOLVED', path],
    ]);
  });

  test('does not extend the Pi exception to other files or extra computed imports', async () => {
    const { result } = await checkWith((root) => {
      const path = 'src/effects/pi-capability-child.ts';
      const source = readFileSync(join(ROOT, path), 'utf8');
      write(root, path, `${source}\nlet target = '../../cli/hook/state-snapshot'; await import(target);\n`);
      write(root, 'src/effects/copied-probe.ts', source);
    });
    expect(result.violations.map(item => [item.code, item.file])).toEqual([
      ['EFFECTS_DYNAMIC_IMPORT_UNRESOLVED', 'src/effects/copied-probe.ts'],
      ['EFFECTS_DYNAMIC_IMPORT_UNRESOLVED', 'src/effects/pi-capability-child.ts'],
    ]);
  });

  test('reports an intra-layer directory cycle across import forms', async () => {
    const { result } = await checkWith((root) => {
      write(root, 'src/effects/alpha/a.ts', "export { b } from '../beta/b';\nexport const a = 1;\n");
      write(root, 'src/effects/beta/b.ts', "export const b = 2;\nexport type A = typeof import('../alpha/a').a;\n");
    });
    expect(result.violations.map((item) => `${item.code} ${item.file}:${item.line}`)).toEqual([
      'INTRA_LAYER_CYCLE src/effects/alpha/a.ts:1',
    ]);
    expect(messages(result, 'INTRA_LAYER_CYCLE')).toEqual([
      'intra-layer directory cycle src/effects/alpha <-> src/effects/beta: '
        + 'src/effects/alpha/a.ts:1 imports ../beta/b; src/effects/beta/b.ts:2 imports ../alpha/a',
    ]);

    const dynamic = await checkWith((root) => {
      write(root, 'src/cli/alpha/a.ts', "export async function load(): Promise<unknown> { return import('../beta/b'); }\n");
      write(root, 'src/cli/beta/b.ts', "import '../alpha/a';\n");
    });
    expect(messages(dynamic.result, 'INTRA_LAYER_CYCLE')).toEqual([
      expect.stringContaining('src/cli/alpha <-> src/cli/beta'),
    ]);
  });

  test('accepts an allowed cycle and rejects a stale allowance', async () => {
    const pair = 'src/effects/alpha <-> src/effects/beta';
    const cyclic = createFixture();
    write(cyclic, 'src/effects/alpha/a.ts', "import '../beta/b';\n");
    write(cyclic, 'src/effects/beta/b.ts', "import '../alpha/a';\n");
    const allowed = await checkStateBoundaries(cyclic, { [pair]: 'fixture reason' });
    expect(allowed.ok).toBe(true);
    expect(allowed.violations).toEqual([]);

    const acyclic = createFixture();
    write(acyclic, 'src/effects/alpha/a.ts', "import '../beta/b';\n");
    write(acyclic, 'src/effects/beta/b.ts', 'export {};\n');
    const stale = await checkStateBoundaries(acyclic, { [pair]: 'fixture reason' });
    expect(stale.violations.map((item) => `${item.code} ${item.file}`)).toEqual([
      'INTRA_LAYER_CYCLE_ALLOWANCE_STALE src/effects/alpha',
    ]);
  });

  test('ignores one-way, top-level-file and cross-layer directory imports', async () => {
    const { result } = await checkWith((root) => {
      write(root, 'src/effects/alpha/a.ts', "import '../beta/b';\nimport '../top';\n");
      write(root, 'src/effects/beta/b.ts', "import '../top';\n");
      write(root, 'src/effects/top.ts', "import './alpha/a';\nimport './beta/b';\n");
      write(root, 'src/cli/alpha/a.ts', "import '../../effects/alpha/a';\n");
    });
    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
  });

  test('rejects process execution from pure core', async () => {
    const { result } = await checkWith((root) => {
      write(
        root,
        'src/core/state/process-execution.ts',
        [
          'declare const spawnSync: (command: string) => unknown;',
          'export function execute(): void {',
          '  process.exit(1);',
          "  Bun.spawn(['echo']);",
          "  spawnSync('echo');",
          "  new Deno.Command('echo');",
          '  Bun.$`echo`;',
          '}',
          '',
        ].join('\n'),
      );
    });
    expect(messages(result, 'CORE_PROCESS_EXECUTION')).toHaveLength(5);
  }, 30_000);

  test('keeps canonical symbols in their core owners and catches renamed CLI authority', async () => {
    const { result } = await checkWith((root) => {
      write(
        root,
        'src/cli/redeclared-authority.ts',
        [
          'export function resolveWorkflowProfile(): string { return "lite"; }',
          'export function validateCapabilityRegistryValue(): boolean { return true; }',
          'export function parseAllowedPaths(): string[] { return []; }',
          'export function calculateWorkflowProfile(): string { return "strict"; }',
          '',
        ].join('\n'),
      );
    });
    expect(messages(result, 'CANONICAL_SYMBOL_OWNER')).toEqual([
      expect.stringContaining('resolveWorkflowProfile'),
      expect.stringContaining('validateCapabilityRegistryValue'),
    ]);
    expect(messages(result, 'CLI_AUTHORITY_REDECLARATION')).toEqual([
      expect.stringContaining('parseAllowedPaths'),
      expect.stringContaining('calculateWorkflowProfile'),
    ]);
  });

  test('catches a renamed CLI authority in a file with no canonical symbol', async () => {
    const { result } = await checkWith((root) => {
      write(
        root,
        'src/cli/renamed-authority-only.ts',
        'export function deriveWorkflowProfile() { return null; }\n',
      );
    });
    expect(messages(result, 'CLI_AUTHORITY_REDECLARATION')).toEqual([
      expect.stringContaining('deriveWorkflowProfile'),
    ]);
  });

  test('allows retired plan helpers in CLI adapters while preserving active artifact authority', async () => {
    const { result } = await checkWith((root) => {
      write(
        root,
        'src/cli/redeclared-artifact-authority.ts',
        [
          'export function getPlanStatus(): string { return "Executing"; }',
          'export function artifactStemFromPlanPath(): string { return "task"; }',
          'export function evidenceContractComplete(): boolean { return true; }',
          'export function firstOpenTask() {}',
          'export function parseIsoOrLocalTimestamp() {}',
          'export function markdownBullet() {}',
          'export function markdownSection() {}',
          'export function markdownSectionHeader() {}',
          'export function markdownHeader() {}',
          'export function extractWorkflowArtifact() {}',
          '',
        ].join('\n'),
      );
    });
    expect(messages(result, 'CANONICAL_SYMBOL_OWNER')).toEqual([expect.stringContaining('markdownHeader')]);
    expect(messages(result, 'CLI_AUTHORITY_REDECLARATION')).toEqual([expect.stringContaining('extractWorkflowArtifact')]);
  });

  test('requires the standalone capability script to import canonical registry operations', async () => {
    const { result } = await checkWith((root) => {
      write(
        root,
        'scripts/capability-resolver.ts',
        'export function parseCapabilityRegistry(): object { return {}; }\n',
      );
    });
    expect(codes(result)).toContain('CAPABILITY_HELPER_NOT_CANONICAL');
    expect(codes(result)).toContain('CANONICAL_SYMBOL_OWNER');
  });

  test('forbids the retired adapter re-export path', async () => {
    const { result } = await checkWith((root) => {
      write(
        root,
        'src/cli/hook/workflow-profile.ts',
        "export * from '../../core/workflow/profile';\n",
      );
    });
    expect(codes(result)).toContain('RETIRED_ADAPTER_PATH');
  });

  test('keeps state-snapshot free of parser, Git, lock, cache, and host-I/O authority', async () => {
    const { result } = await checkWith((root) => {
      write(
        root,
        'src/cli/hook/state-snapshot.ts',
        [
          "import { readFileSync } from 'node:fs';",
          "const stateCache = readFileSync('cache.json', 'utf8');",
          'export function runStateSnapshotCli(): boolean {',
          '  return /allowed_paths/.test(stateCache);',
          '}',
          '',
        ].join('\n'),
      );
    });
    expect(result.ok).toBe(false);
    expect(messages(result, 'STATE_SNAPSHOT_AUTHORITY').length).toBeGreaterThanOrEqual(4);
  });

  test('recomputes the generated helper source hash and requires one exact marker', async () => {
    const stale = await checkWith((root) => {
      write(
        root,
        'src/core/capabilities/registry.ts',
        `${readFileSync(join(root, 'src/core/capabilities/registry.ts'), 'utf8')}\n// source changed\n`,
      );
    });
    expect(codes(stale.result)).toContain('CAPABILITY_PROJECTION_HASH');

    const missing = await checkWith((root) => {
      write(root, 'assets/templates/helpers/capability-resolver.ts', '// no source marker\n');
    });
    expect(codes(missing.result)).toContain('CAPABILITY_PROJECTION_MARKER');

    const wrongSource = await checkWith((root) => {
      write(
        root,
        'assets/templates/helpers/capability-resolver.ts',
        `// @generated-from src/cli/capabilities.ts sha256:${sourceHash(root)}\n`,
      );
    });
    expect(codes(wrongSource.result)).toContain('CAPABILITY_PROJECTION_SOURCE');
  });

  test('never executes target-owned projection scripts while checking an arbitrary root', async () => {
    const noExecRoot = mkdtempSync(join(tmpdir(), 'repo-harness-boundary-no-exec-'));
    FIXTURES.add(noExecRoot);
    const marker = join(noExecRoot, 'executed');
    const safe = await checkWith((root) => {
      write(
        root,
        'scripts/sync-helper-sources.ts',
        `await Bun.write(${JSON.stringify(marker)}, 'executed');\n`,
      );
    });
    expect(safe.result.ok).toBe(true);
    expect(() => readFileSync(marker, 'utf8')).toThrow();
  });

  test('rejects core imports of plugin and composition files and names the plugin contract', async () => {
    const { result } = await checkWith((root) => {
      writeNode(root, 'capability.fixture.console', capabilityNode('console', ['src/console/**'], ['harnessTier: plugin', 'harnessContract: Surface']));
      writeNode(root, 'component.fixture.root', [
        'schemaVersion: archcontext.node/v2',
        'id: component.fixture.root',
        'kind: component',
        'name: Composition Root',
        'status: active',
        'parent: capability.fixture.core',
        'layer: cli',
        'summary: Registers every command module.',
        'responsibilities:',
        '  - Register every command module.',
        'source:',
        '  include:',
        '    - "src/app/root.ts"',
        'extensions:',
        '  harnessTier: composition',
        '',
      ].join('\n'));
      write(root, 'src/core/state/tier-base.ts', 'export const base = 1;\n');
      write(root, 'src/console/view.ts', "import { base } from '../core/state/tier-base';\nexport const view = base;\n");
      write(root, 'src/app/root.ts', "import { view } from '../console/view';\nimport { base } from '../core/state/tier-base';\nexport const registered = [view, base];\n");
      write(root, 'src/core/state/uses-plugin.ts', "import { view } from '../../console/view';\nexport const used = view;\n");
      write(root, 'src/core/state/uses-root.ts', "import { registered } from '../../app/root';\nexport const used = registered;\n");
    });
    expect(result.violations.map((item) => `${item.code} ${item.file}:${item.line}`)).toEqual([
      'CORE_IMPORTS_PLUGIN src/core/state/uses-plugin.ts:1',
      'CORE_IMPORTS_COMPOSITION src/core/state/uses-root.ts:1',
    ]);
    expect(messages(result, 'CORE_IMPORTS_PLUGIN')).toEqual([
      'core imports src/console/view.ts (plugin capability.fixture.console) through ../../console/view; '
        + 'depend on the core Surface contract, or move or re-own the code',
    ]);
  });

  test('fails closed on an unowned or ambiguous endpoint, a missing or unknown tier, a plugin without a contract and an unreadable model', async () => {
    const { result } = await checkWith((root) => {
      writeNode(root, 'capability.fixture.untiered', capabilityNode('untiered', ['src/untiered/**'], []));
      writeNode(root, 'capability.fixture.unknown', capabilityNode('unknown', ['src/unknown/**', 'src/shared/pair.ts'], ['harnessTier: plugins']));
      writeNode(root, 'capability.fixture.uncontracted', capabilityNode('uncontracted', ['src/uncontracted/**', 'src/shared/pair.ts'], ['harnessTier: plugin']));
      write(root, 'src/orphan/helper.ts', 'export const helper = 1;\n');
      write(root, 'src/shared/pair.ts', 'export const pair = 1;\n');
      write(root, 'src/untiered/a.ts', 'export const a = 1;\n');
      write(root, 'src/core/state/uses-unknown.ts', [
        "import { helper } from '../../orphan/helper';",
        "import { pair } from '../../shared/pair';",
        "import { a } from '../../untiered/a';",
        'export const used = [helper, pair, a];',
        '',
      ].join('\n'));
    });
    expect(result.violations.map((item) => `${item.code} ${item.file}`)).toEqual([
      'HARNESS_CONTRACT_INVALID .archcontext/model/nodes/capability.fixture.uncontracted.yaml',
      'HARNESS_TIER_INVALID .archcontext/model/nodes/capability.fixture.unknown.yaml',
      'HARNESS_TIER_MISSING .archcontext/model/nodes/capability.fixture.untiered.yaml',
      'HARNESS_TIER_OWNER_MISSING src/orphan/helper.ts',
      'HARNESS_TIER_OWNER_AMBIGUOUS src/shared/pair.ts',
    ]);

    const unreadable = await checkWith((root) => {
      writeNode(root, 'capability.fixture.broken', 'schemaVersion: archcontext.node/v2\nid: capability.fixture.broken\n');
    });
    expect(codes(unreadable.result)).toEqual(['HARNESS_TIER_AUTHORITY_UNAVAILABLE']);
  });

  test('fails closed on TypeScript syntax errors and missing architecture roots', async () => {
    const syntax = await checkWith((root) => {
      write(root, 'src/core/state/broken.ts', 'export function broken( {\n');
    });
    expect(codes(syntax.result)).toContain('TYPESCRIPT_SYNTAX_ERROR');

    const missingRoot = await checkWith((root) => {
      rmSync(join(root, 'src/core'), { recursive: true, force: true });
    });
    expect(codes(missingRoot.result)).toContain('REQUIRED_PATH_MISSING');

    const missingOwner = await checkWith((root) => {
      rmSync(join(root, 'src/core/workflow'), { recursive: true, force: true });
    });
    expect(codes(missingOwner.result)).toContain('CANONICAL_SYMBOL_MISSING');
  });

  test('CLI output is deterministic, actionable, and non-zero on a violation', () => {
    const root = createFixture();
    write(root, 'src/core/state/forbidden.ts', "import 'node:fs';\n");
    const run = spawnSync('bun', [CLI, 'rules', 'check', 'StateBoundaries', '--repo', root], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toBe('');
    expect(run.stdout).toContain('CORE_FORBIDDEN_IMPORT src/core/state/forbidden.ts:1:1');
    expect(run.stdout).toContain('[state-boundaries] failed: 1 violation(s)');
  }, 30_000);

  test('enforces BossCommandSend synchronous critical sections and retired operator-web paths', async () => {
    const bossAwait = await checkWith((root) => {
      write(
        root,
        'src/effects/operator/write-run.ts',
        [
          'declare function withAuditLock<T>(root: string, fn: () => T): T;',
          'export async function runOperatorWrite(): Promise<void> {',
          "  withAuditLock('/tmp', async () => { await Promise.resolve(); });",
          "  withAuditLock('/tmp', () => true);",
          '}',
          '',
        ].join('\n'),
      );
      write(
        root,
        'src/effects/operator/advisor-seat-route.ts',
        [
          'declare function advisorBossCooldownSeconds(cmd: string, sent: number[], now: number): number;',
          'export function advisorBossCommandWriteRoute() {',
          '  return {',
          '    decode() {',
          '      return {',
          '        execute: async () => {',
          '          await Promise.resolve();',
          "          return advisorBossCooldownSeconds('plan', [], 0);",
          '        },',
          '      };',
          '    },',
          '  };',
          '}',
          '',
        ].join('\n'),
      );
      mkdirSync(join(root, 'src/operator-web'), { recursive: true });
    });
    expect(bossAwait.result.violations.map((v) => `${v.code} ${v.file}`)).toEqual(
      expect.arrayContaining([
        'BOSS_COMMAND_AWAIT_UNDER_LOCK src/effects/operator/write-run.ts',
        'BOSS_COMMAND_AWAIT_UNDER_LOCK src/effects/operator/advisor-seat-route.ts',
        'RETIRED_ADAPTER_PATH src/operator-web',
      ]),
    );
  });

  test('enforces HOST_CLI_DIRECT_SPAWN outside owning launcher modules and names the owner', async () => {
    const { result } = await checkWith((root) => {
      write(
        root,
        'src/cli/commands/example.ts',
        [
          "import { execFile, execSync, spawnSync } from 'node:child_process';",
          "import { promisify } from 'node:util';",
          'declare function findCommandOnPath(name: string): string;',
          'declare function resolvePiPathTarget(env: Record<string, string>): { command: string; args: string[] };',
          'const runAcp = promisify(execFile);',
          'export function directSpawns(env: Record<string, string>, piParam: NonNullable<ReturnType<typeof resolvePiPathTarget>>): void {',
          "  spawnSync('hc', ['--version']);",
          "  spawnSync('agy', ['--version']);",
          "  const codexBin = findCommandOnPath('codex');",
          "  spawnSync(codexBin, ['--version']);",
          '  const pi = resolvePiPathTarget(env);',
          "  execFile(pi.command, ['--offline']);",
          "  void runAcp(piParam.command, ['--offline']);",
          "  Bun.spawn(['claude', '--version']);",
          "  execSync('herdr-app --version');",
          "  spawnSync('git', ['status']);",
          "  /hc/.exec('hc');",
          '}',
          '',
        ].join('\n'),
      );
      write(
        root,
        'src/effects/terminal/herdr-core.ts',
        [
          "import { spawnSync } from 'node:child_process';",
          "export const ok = () => spawnSync('hc', ['--skill']);",
          '',
        ].join('\n'),
      );
      write(
        root,
        'src/effects/pi-host-probe.ts',
        [
          "import { execFile } from 'node:child_process';",
          'declare function resolvePiPathTarget(): { command: string; args: string[] };',
          "export const ok = () => { const pi = resolvePiPathTarget(); execFile(pi.command, ['--offline']); };",
          '',
        ].join('\n'),
      );
      write(
        root,
        'src/effects/board/seats-catalog.ts',
        [
          "import { spawnSync } from 'node:child_process';",
          "export const ok = () => spawnSync('agy', ['--version']);",
          '',
        ].join('\n'),
      );
    });
    const hostViolations = result.violations.filter((item) => item.code === 'HOST_CLI_DIRECT_SPAWN');
    expect(hostViolations.map((item) => item.file)).toEqual(Array(7).fill('src/cli/commands/example.ts'));
    expect(hostViolations.map((item) => item.message)).toEqual([
      expect.stringContaining('src/effects/terminal/herdr-core.ts'),
      expect.stringContaining('src/effects/board/seats-catalog.ts'),
      expect.stringContaining('src/effects/board/seats-catalog.ts'),
      expect.stringContaining('src/effects/pi-host-probe.ts'),
      expect.stringContaining('src/effects/pi-host-probe.ts'),
      expect.stringContaining('src/effects/board/seats-catalog.ts'),
      expect.stringContaining('src/effects/terminal/herdr-core.ts'),
    ]);
  });

  test('HOST_CLI_DIRECT_SPAWN catches JS/module-suffixed files, Bun.which, aliased/bracket/require/dynamic forms, quoted cmd, and semicolon exec', async () => {
    const extensionCases = [
      ['src/cli/commands/ex-tsx.tsx', "import { spawnSync } from 'node:child_process';\nspawnSync('agy', ['--version']);\n", 'src/effects/board/seats-catalog.ts'],
      ['src/cli/commands/ex-mjs.mjs', "import { spawnSync } from 'node:child_process';\nspawnSync('agy', ['--version']);\n", 'src/effects/board/seats-catalog.ts'],
      ['src/cli/commands/ex-mts.mts', "import { spawnSync } from 'node:child_process';\nspawnSync('hc', ['--version']);\n", 'src/effects/terminal/herdr-core.ts'],
      ['src/cli/commands/ex-cts.cts', "import cp = require('node:child_process');\ncp.spawnSync('codex', ['--version']);\n", 'src/effects/board/seats-catalog.ts'],
      ['src/cli/commands/ex-js.js', "import { spawnSync } from 'node:child_process';\nspawnSync('pi', ['--version']);\n", 'src/effects/pi-host-probe.ts'],
      ['src/cli/commands/ex-jsx.jsx', "import { spawnSync } from 'node:child_process';\nspawnSync('claude', ['--version']);\n", 'src/effects/board/seats-catalog.ts'],
      ['src/cli/commands/ex-cjs.cjs', "const { spawnSync } = require('node:child_process');\nspawnSync('herdr-app', ['commands']);\n", 'src/effects/terminal/herdr-core.ts'],
    ] as const;

    const { result } = await checkWith((root) => {
      write(root, 'src/effects/pi-executable.ts', 'export function resolvePiPathTarget(_env: Record<string, string>) { return { command: "pi", args: [] as string[] }; }\n');
      for (const [file, content] of extensionCases) write(root, file, content);
      write(
        root,
        'src/cli/commands/ex-forms.ts',
        [
          "import * as cp from 'node:child_process';",
          "import { execFile, execSync, spawnSync } from 'node:child_process';",
          "import { resolvePiPathTarget as findPi } from '../../effects/pi-executable';",
          'declare function require(id: string): typeof cp;',
          'export async function indirectSpawns(env: Record<string, string>): Promise<void> {',
          "  const bin = Bun.which('agy');",
          "  if (bin) spawnSync(bin, ['--version']);",
          '  const pi = findPi(env);',
          "  execFile(pi['command'], ['--offline']);",
          '  const { spawnSync: runDestructured } = cp;',
          "  runDestructured('agy', ['--version']);",
          "  cp['execFileSync']('hc', ['--version']);",
          "  const reqCp = require('node:child_process');",
          "  reqCp.spawnSync('codex', ['--version']);",
          "  const dynCp = await import('node:child_process');",
          "  dynCp.spawnSync('claude', ['--version']);",
          "  Bun.spawn({ 'cmd': ['agy', '--version'] });",
          "  execSync('agy; echo done');",
          "  let reassigned = 'git';",
          "  reassigned = 'pi';",
          "  spawnSync(reassigned, ['--version']);",
          '}',
          '',
        ].join('\n'),
      );
    });

    const hostViolations = result.violations.filter((item) => item.code === 'HOST_CLI_DIRECT_SPAWN');
    for (const [file, , expectedOwner] of extensionCases) {
      expect(hostViolations.filter((item) => item.file === file).map((item) => item.message)).toEqual([
        expect.stringContaining(expectedOwner),
      ]);
    }
    expect(hostViolations.filter((item) => item.file === 'src/cli/commands/ex-forms.ts').map((item) => item.message)).toEqual([
      expect.stringContaining('src/effects/board/seats-catalog.ts'),
      expect.stringContaining('src/effects/pi-host-probe.ts'),
      expect.stringContaining('src/effects/board/seats-catalog.ts'),
      expect.stringContaining('src/effects/terminal/herdr-core.ts'),
      expect.stringContaining('src/effects/board/seats-catalog.ts'),
      expect.stringContaining('src/effects/board/seats-catalog.ts'),
      expect.stringContaining('src/effects/board/seats-catalog.ts'),
      expect.stringContaining('src/effects/board/seats-catalog.ts'),
      expect.stringContaining('src/effects/pi-host-probe.ts'),
    ]);
  });

  test('HOST_CLI_DIRECT_SPAWN avoids false attribution on local helpers, shadowed imports/Bun, unrelated resolvers, and reassigned vars', async () => {
    const { result } = await checkWith((root) => {
      write(
        root,
        'src/cli/commands/safe-bindings.ts',
        [
          "import { spawnSync, spawnSync as run } from 'node:child_process';",
          'function exec(value: string): string { return value.trim(); }',
          'function resolvePiPathTarget(): { command: string; args: string[] } {',
          "  return { command: 'git', args: [] };",
          '}',
          'export function safeCases(run: (cmd: string, args: string[]) => void): string {',
          "  const formatted = exec('agy');",
          "  run('agy', ['--version']);",
          "  const Bun = { spawn: (cmd: string[]) => cmd, which: (_name: string) => 'git' };",
          "  Bun.spawn(['agy', '--version']);",
          "  const fakeBin = Bun.which('agy');",
          '  const pi = resolvePiPathTarget();',
          "  spawnSync(pi.command, ['status']);",
          "  let cmd = 'pi';",
          "  cmd = 'git';",
          "  spawnSync(cmd, ['status']);",
          '  return formatted + fakeBin;',
          '}',
          '',
        ].join('\n'),
      );
    });
    expect(result.violations.filter((item) => item.code === 'HOST_CLI_DIRECT_SPAWN')).toEqual([]);
    expect(result.ok).toBe(true);
  });

  test('HOST_CLI_DIRECT_SPAWN preserves closure, compound-append, inner-scope, createRequire, and POSIX hash semantics', async () => {
    const caughtCases = [
      [
        'src/cli/commands/r2-closure.ts',
        "import { spawnSync } from 'node:child_process';\nlet command = 'pi';\nrun();\ncommand = 'git';\nfunction run() { spawnSync(command, ['--version']); }\n",
        'src/effects/pi-host-probe.ts',
      ],
      [
        'src/cli/commands/r2-closure-after.ts',
        "import { spawnSync } from 'node:child_process';\nlet command = 'git';\nconst run = () => spawnSync(command, ['--version']);\ncommand = 'agy';\nrun();\n",
        'src/effects/board/seats-catalog.ts',
      ],
      [
        'src/cli/commands/r2-append.ts',
        "import { spawnSync } from 'node:child_process';\nlet cli = 'pi';\ncli += process.platform === 'win32' ? '.cmd' : '';\nspawnSync(cli, ['--version']);\n",
        'src/effects/pi-host-probe.ts',
      ],
      [
        'src/cli/commands/r2-scope.ts',
        "import { spawnSync } from 'node:child_process';\nlet cli = 'pi';\n{ const selection = 'pi'; cli = selection; spawnSync(cli, ['--version']); }\n",
        'src/effects/pi-host-probe.ts',
      ],
      [
        'src/cli/commands/r2-create-require.ts',
        "import { createRequire } from 'node:module';\nconst require = createRequire(import.meta.url);\nconst { spawnSync } = require('node:child_process') as typeof import('node:child_process');\nspawnSync('pi', ['--version']);\n",
        'src/effects/pi-host-probe.ts',
      ],
      [
        'src/cli/commands/r2-create-require-alias.ts',
        "import { createRequire as makeRequire } from 'module';\nconst req = makeRequire(import.meta.url);\nreq('child_process').spawnSync('codex', ['--version']);\n",
        'src/effects/board/seats-catalog.ts',
      ],
      [
        'src/cli/commands/r2-create-require-inline.ts',
        "import { createRequire } from 'node:module';\ncreateRequire(import.meta.url)('node:child_process').execFileSync('hc', ['--version']);\n",
        'src/effects/terminal/herdr-core.ts',
      ],
      [
        'src/cli/commands/r2-hash-path.ts',
        "import { execSync } from 'node:child_process';\nexecSync('/opt/release#2/bin/agy --version');\n",
        'src/effects/board/seats-catalog.ts',
      ],
      [
        'src/cli/commands/r2-hash-multiline.ts',
        "import { execSync } from 'node:child_process';\nexecSync('# agy --version\\nTAG=release#2 /opt/release#2/bin/hc --version');\n",
        'src/effects/terminal/herdr-core.ts',
      ],
    ] as const;

    const { result } = await checkWith((root) => {
      for (const [file, content] of caughtCases) write(root, file, content);
      write(
        root,
        'src/cli/commands/r2-safe.ts',
        [
          "import { execSync, spawnSync } from 'node:child_process';",
          "execSync('git status # local check; agy --version is a separate probe');",
          "let command = 'pi';",
          "export function safeClosure(): void { command = 'git'; spawnSync(command, ['status']); }",
          "let cli = 'pi';",
          "{ const selection = 'git'; cli = selection; spawnSync(cli, ['status']); }",
          "let cmd = 'pi';",
          "cmd = 'git';",
          "cmd += ' status';",
          'spawnSync(cmd, []);',
          'function createRequire(_url: string) { return (_id: string) => ({ spawnSync: () => {} }); }',
          'const fakeReq = createRequire(import.meta.url);',
          "fakeReq('node:child_process').spawnSync('pi', ['--version']);",
          '',
        ].join('\n'),
      );
    });

    const hostViolations = result.violations.filter((item) => item.code === 'HOST_CLI_DIRECT_SPAWN');
    for (const [file, , expectedOwner] of caughtCases) {
      expect(hostViolations.filter((item) => item.file === file).map((item) => item.message)).toEqual([
        expect.stringContaining(expectedOwner),
      ]);
    }
    expect(hostViolations.filter((item) => item.file === 'src/cli/commands/r2-safe.ts')).toEqual([]);
  });

  test('HOST_CLI_DIRECT_SPAWN handles shell comment dialects, captured computed methods, rebound launchers, and definite literal appends', async () => {
    const caughtCases = [
      [
        'src/cli/commands/r3-cmd-hash-dialect.ts',
        "import { execSync } from 'node:child_process';\nexecSync('echo # Checking agy && agy --version');\n",
        'src/effects/board/seats-catalog.ts',
      ],
      [
        'src/cli/commands/r3-posix-nbsp-hash.ts',
        "import { execSync } from 'node:child_process';\nexecSync('echo checking\\u00a0#agy; agy --version');\n",
        'src/effects/board/seats-catalog.ts',
      ],
      [
        'src/cli/commands/r3-posix-vtab-hash.ts',
        "import { execSync } from 'node:child_process';\nexecSync('echo checking\\u000b#hc; hc --version');\n",
        'src/effects/terminal/herdr-core.ts',
      ],
      [
        'src/cli/commands/r3-cmd-explicit-shell.ts',
        "import { execSync } from 'node:child_process';\nexecSync('echo # Checking agy && agy --version', { shell: 'cmd.exe' });\n",
        'src/effects/board/seats-catalog.ts',
      ],
      [
        'src/cli/commands/r3-captured-method.ts',
        "import * as cp from 'node:child_process';\nlet method: 'spawn' | 'spawnSync' = 'spawn';\nmethod = 'spawnSync';\nexport function probe() { return cp[method]('agy', ['--version']); }\n",
        'src/effects/board/seats-catalog.ts',
      ],
      [
        'src/cli/commands/r3-captured-method-mixed.ts',
        "import * as cp from 'node:child_process';\nlet method: 'spawnSync' | 'execSync' = 'spawnSync';\nmethod = 'execSync';\nexport function probe() { return (cp as Record<string, (...a: unknown[]) => unknown>)[method]!('echo ok && hc --version'); }\n",
        'src/effects/terminal/herdr-core.ts',
      ],
      [
        'src/cli/commands/r3-captured-bun-method.ts',
        "let method: 'spawn' | 'spawnSync' = 'spawn';\nmethod = 'spawnSync';\nexport function probe() { return Bun[method](['pi', '--version']); }\n",
        'src/effects/pi-host-probe.ts',
      ],
      [
        'src/cli/commands/r3-rebound-launcher.ts',
        "import * as cp from 'node:child_process';\nlet { spawnSync: run } = cp;\nrun = run.bind(cp);\nrun('agy', ['--version']);\n",
        'src/effects/board/seats-catalog.ts',
      ],
      [
        'src/cli/commands/r3-rebound-chained.ts',
        "import * as cp from 'node:child_process';\nlet { spawnSync: run } = cp;\nrun = run.bind(cp);\nrun = run.bind(null);\nrun('codex', ['--version']);\n",
        'src/effects/board/seats-catalog.ts',
      ],
      [
        'src/cli/commands/r3-rebound-bound-arg.ts',
        "import * as cp from 'node:child_process';\nlet { spawnSync: run } = cp;\nconst runHc = run.bind(cp, 'hc');\nrunHc(['--version']);\n",
        'src/effects/terminal/herdr-core.ts',
      ],
      [
        'src/cli/commands/r3-append-builds-cli.ts',
        "import { spawnSync } from 'node:child_process';\nlet cmd = 'a';\ncmd += 'gy';\nspawnSync(cmd, ['--version']);\n",
        'src/effects/board/seats-catalog.ts',
      ],
      [
        'src/cli/commands/r3-append-conditional.ts',
        "import { spawnSync } from 'node:child_process';\nexport function probe(flag: boolean) { let cmd = 'pi'; if (flag) cmd += 'p'; spawnSync(cmd, ['--version']); }\n",
        'src/effects/pi-host-probe.ts',
      ],
      [
        'src/cli/commands/r3-append-unknown.ts',
        "import { spawnSync } from 'node:child_process';\nexport function probe(ext: string) { let cmd = 'pi'; cmd += ext; spawnSync(cmd, ['--version']); }\n",
        'src/effects/pi-host-probe.ts',
      ],
      [
        'src/cli/commands/r3-append-closure.ts',
        "import { spawnSync } from 'node:child_process';\nlet cmd = 'pi';\nrun();\ncmd += 'p';\nfunction run() { spawnSync(cmd, ['--version']); }\n",
        'src/effects/pi-host-probe.ts',
      ],
    ] as const;

    const { result } = await checkWith((root) => {
      for (const [file, content] of caughtCases) write(root, file, content);
      write(
        root,
        'src/cli/commands/r3-safe.ts',
        [
          "import * as cp from 'node:child_process';",
          "import { execSync, spawnSync } from 'node:child_process';",
          "let cmd = 'pi';",
          "cmd += 'p';",
          "spawnSync(cmd, ['--version']);",
          "let cmd2 = 'pi';",
          "cmd2 = cmd2 + 'p';",
          "spawnSync(cmd2, ['--version']);",
          "execSync('echo # Checking agy && agy --version', { shell: '/bin/sh' });",
          "execSync('echo a # comment\\ragy --version', { shell: '/bin/sh' });",
          "execSync('rem Checking agy && agy --version', { shell: 'cmd.exe' });",
          'let { spawnSync: boundGit } = cp;',
          "const runGit = boundGit.bind(cp, 'git');",
          "runGit(['agy']);",
          'let { spawnSync: overwritten } = cp;',
          'overwritten = overwritten.bind(cp);',
          'overwritten = (() => ({}) as ReturnType<typeof cp.spawnSync>);',
          "overwritten('agy', ['--version']);",
          "let shared = 'pi';",
          "export function safeLocal() { shared = 'git'; spawnSync(shared, ['status']); }",
          "export function otherWriter() { shared = 'agy'; }",
          '',
        ].join('\n'),
      );
    });

    const hostViolations = result.violations.filter((item) => item.code === 'HOST_CLI_DIRECT_SPAWN');
    for (const [file, , expectedOwner] of caughtCases) {
      expect(hostViolations.filter((item) => item.file === file).map((item) => item.message)).toEqual([
        expect.stringContaining(expectedOwner),
      ]);
    }
    expect(hostViolations.filter((item) => item.file === 'src/cli/commands/r3-safe.ts')).toEqual([]);
  });

  test('HOST_CLI_DIRECT_SPAWN detects shell-enabled spawn/execFile overloads, POSIX/cmd forms, and spread-preserved shell dialects', async () => {
    const caughtCases = [
      [
        'src/cli/commands/r4-shell-spawnsync.ts',
        "import { spawnSync } from 'node:child_process';\nspawnSync('agy --version', [], { shell: true });\n",
        'src/effects/board/seats-catalog.ts',
      ],
      [
        'src/cli/commands/r4-shell-spawn.ts',
        "import { spawn } from 'node:child_process';\nspawn('codex --version', [], { shell: true });\n",
        'src/effects/board/seats-catalog.ts',
      ],
      [
        'src/cli/commands/r4-shell-spawn-2arg.ts',
        "import { spawn } from 'node:child_process';\nspawn('claude --version', { shell: '/bin/sh' });\n",
        'src/effects/board/seats-catalog.ts',
      ],
      [
        'src/cli/commands/r4-shell-execfile-4arg.ts',
        "import { execFile } from 'node:child_process';\nexecFile('hc --version', [], { shell: true }, () => {});\n",
        'src/effects/terminal/herdr-core.ts',
      ],
      [
        'src/cli/commands/r4-shell-execfile-3arg.ts',
        "import { execFile } from 'node:child_process';\nexecFile('herdr-app commands', { shell: true }, () => {});\n",
        'src/effects/terminal/herdr-core.ts',
      ],
      [
        'src/cli/commands/r4-shell-execfilesync.ts',
        "import { execFileSync } from 'node:child_process';\nexecFileSync('pi --version', [], { shell: 'cmd.exe' });\n",
        'src/effects/pi-host-probe.ts',
      ],
      [
        'src/cli/commands/r4-shell-args-join.ts',
        "import { spawnSync } from 'node:child_process';\nspawnSync('echo', ['ok', '&&', 'agy', '--version'], { shell: true });\n",
        'src/effects/board/seats-catalog.ts',
      ],
      [
        'src/cli/commands/r4-posix-then.ts',
        "import { execSync } from 'node:child_process';\nexecSync('if true; then agy --version; fi', { shell: '/bin/sh' });\n",
        'src/effects/board/seats-catalog.ts',
      ],
      [
        'src/cli/commands/r4-posix-exec.ts',
        "import { execSync } from 'node:child_process';\nexecSync('exec -a fake codex --version', { shell: '/bin/sh' });\n",
        'src/effects/board/seats-catalog.ts',
      ],
      [
        'src/cli/commands/r4-posix-command.ts',
        "import { execSync } from 'node:child_process';\nexecSync('command -p hc --version', { shell: '/bin/sh' });\n",
        'src/effects/terminal/herdr-core.ts',
      ],
      [
        'src/cli/commands/r4-posix-redir.ts',
        "import { execSync } from 'node:child_process';\nexecSync('2>&1 </dev/null pi --version', { shell: '/bin/sh' });\n",
        'src/effects/pi-host-probe.ts',
      ],
      [
        'src/cli/commands/r4-posix-subst.ts',
        "import { execSync } from 'node:child_process';\nexecSync('echo \"$(agy --version)\"', { shell: '/bin/sh' });\n",
        'src/effects/board/seats-catalog.ts',
      ],
      [
        'src/cli/commands/r4-posix-backtick.ts',
        "import { execSync } from 'node:child_process';\nexecSync('echo `claude --version`', { shell: '/bin/sh' });\n",
        'src/effects/board/seats-catalog.ts',
      ],
      [
        'src/cli/commands/r4-cmd-call.ts',
        "import { execSync } from 'node:child_process';\nexecSync('call agy --version', { shell: 'cmd.exe' });\n",
        'src/effects/board/seats-catalog.ts',
      ],
      [
        'src/cli/commands/r4-cmd-if-exist.ts',
        "import { execSync } from 'node:child_process';\nexecSync('if exist C:\\\\bin\\\\agy.exe agy --version', { shell: 'cmd.exe' });\n",
        'src/effects/board/seats-catalog.ts',
      ],
      [
        'src/cli/commands/r4-cmd-if-else.ts',
        "import { execSync } from 'node:child_process';\nexecSync('if exist foo.txt (echo ok) else (hc --version)', { shell: 'cmd.exe' });\n",
        'src/effects/terminal/herdr-core.ts',
      ],
      [
        'src/cli/commands/r4-cmd-redir.ts',
        "import { execSync } from 'node:child_process';\nexecSync('2>&1 codex --version', { shell: 'cmd.exe' });\n",
        'src/effects/board/seats-catalog.ts',
      ],
      [
        'src/cli/commands/r4-spread-conditional-shell.ts',
        "import { execSync } from 'node:child_process';\nexport function run(flag: boolean) { const maybe = flag ? { shell: '/bin/sh' } : {}; execSync('echo # agy && agy --version', { shell: 'cmd.exe', ...maybe }); }\n",
        'src/effects/board/seats-catalog.ts',
      ],
      [
        'src/cli/commands/r4-exec-conditional-default-shell.ts',
        "import { execSync } from 'node:child_process';\nexport function probe(usePosix = false) { return execSync('echo # ready && agy --version', usePosix ? { shell: '/bin/sh' } : {}); }\n",
        'src/effects/board/seats-catalog.ts',
      ],
      [
        'src/cli/commands/r4-exec-conditional-undef-shell.ts',
        "import { execSync } from 'node:child_process';\nexport function probe(usePosix = false) { return execSync('echo # ready && codex --version', usePosix ? { shell: '/bin/sh' } : { shell: undefined }); }\n",
        'src/effects/board/seats-catalog.ts',
      ],
    ] as const;

    const { result } = await checkWith((root) => {
      for (const [file, content] of caughtCases) write(root, file, content);
      write(
        root,
        'src/cli/commands/r4-shell-safe.ts',
        [
          "import { execSync, spawnSync } from 'node:child_process';",
          "const extra = { encoding: 'utf8' as const };",
          "execSync('echo # agy && agy --version', { shell: '/bin/sh', ...extra });",
          "const posixBase = { shell: '/bin/sh' };",
          "execSync('echo # agy && agy --version', { ...posixBase, encoding: 'utf8' });",
          'export function withUnknownSpread(opts: Record<string, unknown>) {',
          "  execSync('echo # agy && agy --version', { ...opts, shell: '/bin/sh' });",
          '}',
          'export function bothPosix(flag: boolean) {',
          "  execSync('echo # ready && agy --version', flag ? { shell: '/bin/sh' } : { shell: '/bin/bash' });",
          '}',
          "spawnSync('agy --version', [], { shell: false });",
          "execSync('command -v agy', { shell: '/bin/sh' });",
          "execSync(\"echo '$(agy --version)'\", { shell: '/bin/sh' });",
          "execSync('echo # $(agy --version)', { shell: '/bin/sh' });",
          '',
        ].join('\n'),
      );
    });

    const hostViolations = result.violations.filter((item) => item.code === 'HOST_CLI_DIRECT_SPAWN');
    for (const [file, , expectedOwner] of caughtCases) {
      expect(hostViolations.filter((item) => item.file === file).map((item) => item.message)).toEqual([
        expect.stringContaining(expectedOwner),
      ]);
    }
    expect(hostViolations.filter((item) => item.file === 'src/cli/commands/r4-shell-safe.ts')).toEqual([]);
  });

  test('HOST_CLI_DIRECT_SPAWN resolves destructuring, var hoisting, for-of, spreads, and definite nested-block/switch kills', async () => {
    const caughtCases = [
      [
        'src/cli/commands/r4-array-destruct.ts',
        "import { spawnSync } from 'node:child_process';\nconst [command] = ['agy'];\nspawnSync(command, ['--version']);\n",
        'src/effects/board/seats-catalog.ts',
      ],
      [
        'src/cli/commands/r4-array-default.ts',
        "import { spawnSync } from 'node:child_process';\nconst [, bin = 'codex'] = ['git', undefined];\nspawnSync(bin, ['--version']);\n",
        'src/effects/board/seats-catalog.ts',
      ],
      [
        'src/cli/commands/r4-obj-alias-destruct.ts',
        "import { spawnSync } from 'node:child_process';\nconst spec = { command: 'hc' };\nconst { command } = spec;\nspawnSync(command, ['--version']);\n",
        'src/effects/terminal/herdr-core.ts',
      ],
      [
        'src/cli/commands/r4-obj-reassign.ts',
        "import { spawnSync } from 'node:child_process';\nlet command = 'git';\n({ command } = { command: 'pi' });\nspawnSync(command, ['--version']);\n",
        'src/effects/pi-host-probe.ts',
      ],
      [
        'src/cli/commands/r4-arr-reassign.ts',
        "import { spawnSync } from 'node:child_process';\nlet command = 'git';\n[command] = ['claude'];\nspawnSync(command, ['--version']);\n",
        'src/effects/board/seats-catalog.ts',
      ],
      [
        'src/cli/commands/r4-block-var.ts',
        "import { spawnSync } from 'node:child_process';\nexport function probe(flag: boolean) { if (flag) { var command = 'agy'; } spawnSync(command!, ['--version']); }\n",
        'src/effects/board/seats-catalog.ts',
      ],
      [
        'src/cli/commands/r4-block-var-redecl.ts',
        "import { spawnSync } from 'node:child_process';\nexport function probe(flag: boolean) { var command = 'git'; if (flag) { var command = 'agy'; } spawnSync(command, ['--version']); }\n",
        'src/effects/board/seats-catalog.ts',
      ],
      [
        'src/cli/commands/r4-for-of.ts',
        "import { spawnSync } from 'node:child_process';\nfor (const cmd of ['git', 'herdr-app']) { spawnSync(cmd, ['--version']); }\n",
        'src/effects/terminal/herdr-core.ts',
      ],
      [
        'src/cli/commands/r4-for-of-assign.ts',
        "import { spawnSync } from 'node:child_process';\nlet cmd = 'git';\nfor (cmd of ['codex']) { spawnSync(cmd, ['--version']); }\n",
        'src/effects/board/seats-catalog.ts',
      ],
      [
        'src/cli/commands/r4-tuple-spread.ts',
        "import { spawnSync } from 'node:child_process';\nconst tuple = ['agy', ['--version']] as const;\nspawnSync(...tuple);\n",
        'src/effects/board/seats-catalog.ts',
      ],
      [
        'src/cli/commands/r4-tuple-spread-shell.ts',
        "import { execFileSync } from 'node:child_process';\nconst tuple = ['hc --version', [], { shell: true }] as const;\nexecFileSync(...tuple);\n",
        'src/effects/terminal/herdr-core.ts',
      ],
      [
        'src/cli/commands/r4-bun-spread.ts',
        "const prefix = ['pi'];\nBun.spawn([...prefix, '--version']);\n",
        'src/effects/pi-host-probe.ts',
      ],
      [
        'src/cli/commands/r4-bun-conditional.ts',
        "export function probe(flag: boolean) { Bun.spawnSync(flag ? ['git', 'status'] : ['agy', '--version']); }\n",
        'src/effects/board/seats-catalog.ts',
      ],
      [
        'src/cli/commands/r4-switch-nonexhaustive.ts',
        "import { spawnSync } from 'node:child_process';\nexport function probe(mode: string) { let cmd = 'pi'; switch (mode) { case 'a': cmd = 'git'; break; } spawnSync(cmd, ['--version']); }\n",
        'src/effects/pi-host-probe.ts',
      ],
      [
        'src/cli/commands/r4-labeled-block-break.ts',
        "import { spawnSync } from 'node:child_process';\nexport function probe(flag: boolean) { let cmd = 'agy'; outer: { if (flag) break outer; cmd = 'git'; } spawnSync(cmd, ['--version']); }\n",
        'src/effects/board/seats-catalog.ts',
      ],
      [
        'src/cli/commands/r4-computed-key-preserve.ts',
        "import { spawnSync } from 'node:child_process';\nexport function probe(useAgy: boolean) { const targets = { command: 'agy', path: 'git' }; return spawnSync(targets[useAgy ? 'command' : 'path'], ['--version']); }\n",
        'src/effects/board/seats-catalog.ts',
      ],
      [
        'src/cli/commands/r4-computed-key-spread.ts',
        "import { spawnSync } from 'node:child_process';\nexport function probe(useHc: boolean) { const base = { command: 'hc', path: 'git' }; const merged = { ...base, path: 'ls' }; return spawnSync(merged[useHc ? 'command' : 'path'], ['--version']); }\n",
        'src/effects/terminal/herdr-core.ts',
      ],
    ] as const;

    const { result } = await checkWith((root) => {
      for (const [file, content] of caughtCases) write(root, file, content);
      write(
        root,
        'src/cli/commands/r4-bindings-safe.ts',
        [
          "import { spawnSync } from 'node:child_process';",
          "let cmd = 'pi';",
          "{ cmd = 'git'; }",
          "spawnSync(cmd, ['status']);",
          "let cmd2 = 'agy';",
          "{ { cmd2 = 'git'; } }",
          "spawnSync(cmd2, ['status']);",
          'export function exhaustiveSwitch(mode: string) {',
          "  let s = 'pi';",
          '  switch (mode) {',
          "    case 'a':",
          "    case 'b': s = 'git'; break;",
          "    case 'c': return;",
          "    default: s = 'ls';",
          '  }',
          "  spawnSync(s, ['status']);",
          '}',
          'export function exhaustiveBlockSwitch(mode: string) {',
          "  let s = 'agy';",
          '  switch (mode) {',
          "    case 'a': { const x = 'git'; s = x; break; }",
          "    default: { s = 'ls'; break; }",
          '  }',
          "  spawnSync(s, ['status']);",
          '}',
          "let d = 'pi';",
          "({ d } = { d: 'git' });",
          "spawnSync(d, ['status']);",
          "const safeArgv = ['git', 'status'];",
          "Bun.spawn([...safeArgv, 'agy']);",
          'export function hoistedVarOverwritten() {',
          "  var v = 'pi';",
          "  { var v = 'git'; }",
          "  spawnSync(v, ['status']);",
          '}',
          'export function computedKeyOverwritten(flag: boolean) {',
          "  const base = { command: 'agy', path: 'git' };",
          "  const merged = { ...base, command: 'ls' };",
          "  spawnSync(merged[flag ? 'command' : 'path'], ['status']);",
          '}',
          '',
        ].join('\n'),
      );
    });

    const hostViolations = result.violations.filter((item) => item.code === 'HOST_CLI_DIRECT_SPAWN');
    for (const [file, , expectedOwner] of caughtCases) {
      expect(hostViolations.filter((item) => item.file === file).map((item) => item.message)).toEqual([
        expect.stringContaining(expectedOwner),
      ]);
    }
    expect(hostViolations.filter((item) => item.file === 'src/cli/commands/r4-bindings-safe.ts')).toEqual([]);
  });

  test('HOST_CLI_DIRECT_SPAWN preserves Pi resolver provenance across type aliases, re-exports, &&, and property boundaries', async () => {
    const caughtCases = [
      [
        'src/cli/commands/r4-pi-local-alias.ts',
        "import { execFile } from 'node:child_process';\nimport { resolvePiPathTarget } from '../../effects/pi-executable';\ntype PiTarget = NonNullable<ReturnType<typeof resolvePiPathTarget>>;\nexport function probe(pi: PiTarget) { execFile(pi.command, ['--version']); }\n",
        'src/effects/pi-host-probe.ts',
      ],
      [
        'src/cli/commands/r4-pi-imported-alias.ts',
        "import { execFile } from 'node:child_process';\nimport type { SharedPiTarget } from './pi-types';\nexport function probe(pi: SharedPiTarget) { const target = pi; execFile(target.command, ['--version']); }\n",
        'src/effects/pi-host-probe.ts',
      ],
      [
        'src/cli/commands/r4-pi-reexport-named.ts',
        "import { execFile } from 'node:child_process';\nimport { findPi } from '../../effects/pi-reexport-named';\nexport function probe(env: Record<string, string>) { const pi = findPi(env); if (pi) execFile(pi.command, ['--version']); }\n",
        'src/effects/pi-host-probe.ts',
      ],
      [
        'src/cli/commands/r4-pi-reexport-star.ts',
        "import { execFile } from 'node:child_process';\nimport { resolvePiPathTarget } from '../../effects/pi-reexport-star';\ntype T = NonNullable<ReturnType<typeof resolvePiPathTarget>>;\nexport function probe(pi: T) { execFile(pi.command, ['--version']); }\n",
        'src/effects/pi-host-probe.ts',
      ],
      [
        'src/cli/commands/r4-pi-reexport-local.ts',
        "import { execFile } from 'node:child_process';\nimport { resolvePiPathTarget } from '../../effects/pi-reexport-local';\nexport function probe(env: Record<string, string>) { const pi = resolvePiPathTarget(env); if (pi) execFile(pi.command, ['--version']); }\n",
        'src/effects/pi-host-probe.ts',
      ],
      [
        'src/cli/commands/r4-pi-and-call.ts',
        "import { execFile } from 'node:child_process';\nimport { resolvePiPathTarget } from '../../effects/pi-executable';\nexport function probe(env: Record<string, string>) { const pi = resolvePiPathTarget(env); const cmd = pi && pi.command; if (cmd) execFile(cmd, ['--version']); }\n",
        'src/effects/pi-host-probe.ts',
      ],
      [
        'src/cli/commands/r4-pi-and-type.ts',
        "import { execFile } from 'node:child_process';\nimport { resolvePiPathTarget } from '../../effects/pi-executable';\ntype PiTarget = ReturnType<typeof resolvePiPathTarget>;\nexport function probe(pi: PiTarget) { const cmd = pi && pi.command; if (cmd) execFile(cmd, ['--version']); }\n",
        'src/effects/pi-host-probe.ts',
      ],
      [
        'src/cli/commands/r4-pi-nested-config.ts',
        "import { execFile } from 'node:child_process';\nimport { resolvePiPathTarget } from '../../effects/pi-executable';\nexport function probe(config: { pi: NonNullable<ReturnType<typeof resolvePiPathTarget>>; command: string }) { execFile(config.pi.command, ['--version']); }\n",
        'src/effects/pi-host-probe.ts',
      ],
      [
        'src/cli/commands/r4-pi-destruct-config.ts',
        "import { execFile } from 'node:child_process';\nimport { resolvePiPathTarget } from '../../effects/pi-executable';\nexport function probe(config: { pi: NonNullable<ReturnType<typeof resolvePiPathTarget>>; command: string }) { const { pi } = config; execFile(pi.command, ['--version']); }\n",
        'src/effects/pi-host-probe.ts',
      ],
    ] as const;

    const { result } = await checkWith((root) => {
      write(root, 'src/effects/pi-executable.ts', 'export function resolvePiPathTarget(_env: Record<string, string>) { return { command: "pi", args: [] as string[] } as { command: string; args: string[] } | null; }\n');
      write(root, 'src/effects/pi-reexport-named.ts', "export { resolvePiPathTarget as findPi } from './pi-executable';\n");
      write(root, 'src/effects/pi-reexport-star.ts', "export * from './pi-executable';\n");
      write(root, 'src/effects/pi-reexport-local.ts', "import { resolvePiPathTarget } from './pi-executable';\nexport { resolvePiPathTarget };\n");
      write(root, 'src/cli/commands/pi-types.ts', "import { resolvePiPathTarget } from '../../effects/pi-executable';\nexport type SharedPiTarget = NonNullable<ReturnType<typeof resolvePiPathTarget>>;\n");
      for (const [file, content] of caughtCases) write(root, file, content);
      write(
        root,
        'src/cli/commands/r4-pi-safe.ts',
        [
          "import { execFile } from 'node:child_process';",
          "import { resolvePiPathTarget } from '../../effects/pi-executable';",
          'type PiTarget = ReturnType<typeof resolvePiPathTarget>;',
          'interface ProbeConfig { pi: PiTarget; command: string; }',
          'export function probeInline(config: { pi: ReturnType<typeof resolvePiPathTarget>; command: string }) {',
          "  execFile(config.command, ['--version']);",
          '  const { command } = config;',
          "  execFile(command, ['--version']);",
          '}',
          'export function probeInterface(config: ProbeConfig | null) {',
          "  if (config) execFile(config.command, ['--version']);",
          '  const cmd = config && config.command;',
          "  if (cmd) execFile(cmd, ['--version']);",
          '}',
          'export function probeAndSafe(pi: PiTarget) {',
          "  const cmd = pi && 'git';",
          "  if (cmd) execFile(cmd, ['status']);",
          '}',
          '',
        ].join('\n'),
      );
    });

    const hostViolations = result.violations.filter((item) => item.code === 'HOST_CLI_DIRECT_SPAWN');
    for (const [file, , expectedOwner] of caughtCases) {
      expect(hostViolations.filter((item) => item.file === file).map((item) => item.message)).toEqual([
        expect.stringContaining(expectedOwner),
      ]);
    }
    expect(hostViolations.filter((item) => item.file === 'src/cli/commands/r4-pi-safe.ts')).toEqual([]);
  });

  test('passes with zero violations on the live repository', async () => {
    const result = await checkStateBoundaries(ROOT);
    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
  }, 30_000);
});
