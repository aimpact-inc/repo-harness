import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'fs';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { readWorkflowPolicy } from '../../src/effects/state/state-policy';
import { DEFAULT_RETENTION_DAYS, readRetentionConfig } from '../../src/effects/artifact-retention';
import { mergeBackTarget } from '../../src/effects/state/coordination-worktree-topology';
import { publishFileByRename, retryWindowsSharingRace } from '../../src/effects/atomic-append';
import { capabilitySource } from '../../src/effects/architecture/archctx-provider';
import { assertArchitecturePolicySelection } from '../../src/cli/installer/install-profile';

describe('policy loader: one reader of the file from disk', () => {
  test('a policy key outside the tree loads and does not fail a reader', () => {
    expect(() => readWorkflowPolicy('/repo', () => JSON.stringify({
      agentic_development: { routing: { design_plan: 'parent-agent:geju' } },
      worktree_strategy: { base_branch: 'main', review_base: 'main', merge_back: { target: 'main' } },
    }))).not.toThrow();
  });

  test('the loader keeps its two malformed-input messages and its absent-file null', () => {
    expect(() => readWorkflowPolicy('/repo', () => '{"context": ')).toThrow(
      'invalid workflow policy JSON: .ai/harness/policy.json',
    );
    expect(() => readWorkflowPolicy('/repo', () => '[]')).toThrow(
      'invalid workflow policy object: .ai/harness/policy.json',
    );
    expect(readWorkflowPolicy('/repo', () => null)).toBeNull();
  });
});

describe('each policy reader validates only the keys it reads', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'policy-reader-')));
  afterAll(() => { rmSync(root, { recursive: true, force: true }); });
  const repoWith = (name: string, policy: unknown): string => {
    const repo = join(root, name);
    mkdirSync(join(repo, '.ai/harness'), { recursive: true });
    writeFileSync(join(repo, '.ai/harness/policy.json'), `${JSON.stringify(policy)}\n`);
    return repo;
  };
  const env = { HOME: root } as NodeJS.ProcessEnv;

  test('a value that the policy reader rejects does not stop another reader', () => {
    const repo = repoWith('other-key', { worktree_strategy: { base_branch: 123 } });
    expect(readRetentionConfig(repo).days).toBe(DEFAULT_RETENTION_DAYS);
    expect(capabilitySource(repo)).toBe('registry');
    expect(() => assertArchitecturePolicySelection(repo, ['product'], env)).not.toThrow();
  });

  test('the merge-back reader keeps its own message for its own key', () => {
    for (const target of [123, '']) {
      const repo = repoWith(`merge-back-${String(target)}`, { worktree_strategy: { merge_back: { target } } });
      expect(() => mergeBackTarget(repo)).toThrow('integration target is invalid');
    }
  });

  test('a [] or null root, or a non-object section, gives each lenient reader its absent result', () => {
    const policies: Array<[string, unknown]> = [
      ['array-root', []],
      ['null-root', null],
      ['scalar-sections', { worktree_strategy: 5, context: 5, information_lifecycle: 5, tooling: { codegraph: 5 } }],
    ];
    for (const [name, policy] of policies) {
      const repo = repoWith(name, policy);
      expect(readRetentionConfig(repo).days).toBe(DEFAULT_RETENTION_DAYS);
      expect(capabilitySource(repo)).toBe('registry');
      expect(() => assertArchitecturePolicySelection(repo, ['product'], env)).not.toThrow();
      expect(() => mergeBackTarget(repo)).toThrow('local integration target is unavailable: refs/remotes/origin/main');
    }
  });

  test('the policy reader keeps its non-object parent message', () => {
    expect(() => readWorkflowPolicy('/repo', () => '{"worktree_strategy":5}'))
      .toThrow('invalid workflow policy field .worktree_strategy.review_base: non-object parent');
  });
});

describe('publish by rename', () => {
  test('a rename that throws removes the temporary file and rethrows', () => {
    const root = mkdtempSync(join(tmpdir(), 'publish-by-rename-'));
    try {
      const target = join(root, 'record.json');
      mkdirSync(join(target, 'occupied'), { recursive: true });
      const temporary = `${target}.tmp`;
      expect(() => publishFileByRename(target, Buffer.from('{}'), temporary)).toThrow();
      expect(existsSync(temporary)).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('windows sharing race', () => {
  function onPlatform<T>(value: NodeJS.Platform, run: () => T): T {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...platform, value });
    try { return run(); } finally { Object.defineProperty(process, 'platform', platform); }
  }
  const failure = (code: string) => Object.assign(new Error(`${code}: injected`), { code });

  test.each([
    ['a win32 EPERM that clears runs the operation again', 'win32', 1, 'EPERM', 2, true],
    ['a win32 EPERM that lasts past the bound throws the first error', 'win32', Infinity, 'EPERM', 8, false],
    ['an EPERM on another platform throws at once', 'darwin', 1, 'EPERM', 1, false],
    ['another win32 code throws at once', 'win32', 1, 'EACCES', 1, false],
  ] as const)('%s', (_name, platform, failures, code, attempts, resolves) => {
    const errors: Error[] = [];
    const operation = () => {
      if (errors.length < failures) {
        errors.push(failure(code));
        throw errors.at(-1);
      }
      return 'done';
    };
    let thrown: unknown = null;
    const result = onPlatform(platform, () => {
      try { return retryWindowsSharingRace(operation); } catch (error) { thrown = error; return null; }
    });
    expect(errors.length + (resolves ? 1 : 0)).toBe(attempts);
    if (resolves) expect(result).toBe('done');
    else expect(thrown).toBe(errors[0]);
  });

  test('publish by rename replaces a target that a reader held open for one attempt', () => {
    const root = mkdtempSync(join(tmpdir(), 'publish-by-rename-'));
    const rename = spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw failure('EPERM'); });
    try {
      const target = join(root, 'record.json');
      writeFileSync(target, 'old');
      onPlatform('win32', () => publishFileByRename(target, Buffer.from('new'), `${target}.tmp`));
      expect(readFileSync(target, 'utf-8')).toBe('new');
      expect(rename).toHaveBeenCalledTimes(2);
    } finally {
      rename.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
