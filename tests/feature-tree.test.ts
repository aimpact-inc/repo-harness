import { describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FEATURE_TREE_PATH, parseFeatureTree } from '../src/core/ci/feature-tree';
import { commitAll, initGitRepo, run, withTempRepo } from './helpers/repo-fixture';

const ROOT = join(import.meta.dir, '..');
const SCRIPT = join(ROOT, 'scripts', 'check-feature-tree.ts');

const tree = (features: string, journey = '') => `schema: repo-harness.feature-tree/v1
needs:
  - id: direction
    name: See where it goes
${journey}    features:
${features}`;
const CHAT = `      - id: pm-chat
        name: Talk with the PM
        story: The owner says what is wrong, and the PM corrects it.
        scenarios:
          - { name: Quote, given: the board is open, when: the user presses a box, then: its title is above the input }
        excludes:
          - merging
`;
const NOTES = '      - { id: notes, name: Pin a note }\n';
/** One feature on each level from 2 to `level`. */
const nested = (level: number, at = 2): string => `{ id: level-${at}, name: Level ${at}${at < level ? `, features: [${nested(level, at + 1)}]` : ''} }`;

describe('the format of the feature tree', () => {
  test('the tree of this repository is valid', () => {
    const parsed = parseFeatureTree(readFileSync(join(ROOT, FEATURE_TREE_PATH), 'utf8'));
    expect(parsed.needs.length).toBeGreaterThan(0);
  });

  test('a full feature and a feature with only a name are both read', () => {
    const [need] = parseFeatureTree(tree(CHAT + NOTES, '    journey:\n      - { step: The work follows the new text, features: [pm-chat, notes] }\n')).needs;
    expect(need!.journey).toEqual([{ step: 'The work follows the new text', features: ['pm-chat', 'notes'] }]);
    expect(need!.features[0]).toMatchObject({ id: 'pm-chat', excludes: ['merging'], cancelled: null });
    expect(need!.features[0]!.scenarios[0]!.then).toBe('its title is above the input');
    expect(need!.features[1]).toEqual({ id: 'notes', name: 'Pin a note', story: null, scenarios: [], excludes: [], cancelled: null, package: null, features: [] });
  });

  test('five levels pass and a sixth fails', () => {
    expect(() => parseFeatureTree(tree(`      - ${nested(5)}\n`))).not.toThrow();
    expect(() => parseFeatureTree(tree(`      - ${nested(6)}\n`))).toThrow('level-5.features[0]: is on level 6');
  });

  const refused: readonly [string, string, string][] = [
    ['a duplicate id', tree(CHAT + NOTES.replace('notes', 'pm-chat')), 'the id "pm-chat" is used twice'],
    ['a need and a feature with one id', tree(NOTES.replace('notes', 'direction')), 'the id "direction" is used twice'],
    ['an unknown feature in a journey', tree(NOTES, '    journey:\n      - { step: Go, features: [gone] }\n'), 'direction.journey[0]: names the unknown feature "gone"'],
    ['a state', tree('      - { id: notes, name: Pin a note, state: shipped }\n'), '"state" is not a field'],
    ['a scenario without a result', tree('      - { id: notes, name: N, story: S, scenarios: [{ name: A, given: B, when: C }] }\n'), 'notes.scenarios[0]: "then" is missing'],
    ['scenarios without a story', tree('      - { id: notes, name: N, scenarios: [{ name: A, given: B, when: C, then: D }] }\n'), 'needs a "story"'],
    ['scenarios on a feature with parts', tree('      - { id: notes, name: N, story: S, scenarios: [{ name: A, given: B, when: C, then: D }], features: [{ id: part, name: P }] }\n'), 'go on those features'],
    ['a cancellation without a reason', tree('      - { id: notes, name: N, cancelled: { removed_by: 7 } }\n'), '"reason" is missing'],
    ['an empty list', tree('      - { id: notes, name: N, excludes: [] }\n'), 'at least one entry'],
    ['an empty file', '', 'file: must be a map'],
    ['text that is not YAML', 'needs: [', 'feature tree invalid: file:'],
  ];
  for (const [name, source, message] of refused) test(`refuses ${name}`, () => expect(() => parseFeatureTree(source)).toThrow(message));
});

describe('scripts/check-feature-tree.ts', () => {
  /** The exit status and output for a branch that turns `base` into `head` and may add a code file. */
  function check(base: string | null, head: string | null, code: boolean) {
    let result!: ReturnType<typeof run>;
    withTempRepo('feature-tree-', (repo) => {
      initGitRepo(repo);
      mkdirSync(join(repo, 'docs'));
      writeFileSync(join(repo, 'README.md'), 'fixture\n');
      if (base !== null) writeFileSync(join(repo, FEATURE_TREE_PATH), base);
      commitAll(repo, 'base');
      const cut = run('git', ['rev-parse', 'HEAD'], repo).stdout.trim();
      if (head === null) rmSync(join(repo, FEATURE_TREE_PATH), { force: true });
      else writeFileSync(join(repo, FEATURE_TREE_PATH), head);
      if (code) writeFileSync(join(repo, 'code.ts'), 'export {};\n');
      if (code || head !== base) commitAll(repo, 'change');
      result = run('bun', [SCRIPT, '--base', cut], repo);
    });
    return result;
  }

  const base = tree(CHAT + NOTES);
  const cases: readonly [string, string | null, string | null, boolean, number, string][] = [
    ['code and a changed scenario', base, base.replace('its title is above the input', 'nothing happens'), true, 1, 'pm-chat'],
    ['the same scenario change alone', base, base.replace('its title is above the input', 'nothing happens'), false, 0, 'pass'],
    ['code and a removed limit', base, base.replace('        excludes:\n          - merging\n', ''), true, 1, 'pm-chat'],
    ['code and a removed feature', base, tree(CHAT), true, 1, 'notes'],
    ['code and a cancellation', base, base.replace('name: Pin a note', 'name: Pin a note, cancelled: { reason: Not used }'), true, 1, 'notes'],
    ['code and a new name', base, base.replace('Pin a note', 'Pin a memo'), true, 0, 'pass'],
    ['code and an unchanged tree', base, base, true, 0, 'pass'],
    ['code and the first tree', null, base, true, 0, 'pass'],
    ['a deleted tree', base, null, false, 1, 'was deleted'],
    ['an invalid tree', base, `${base}extra: 1\n`, false, 1, 'feature tree invalid'],
    ['a project without a tree', null, null, true, 0, 'no tree'],
  ];
  for (const [name, from, to, code, status, output] of cases) test(`${name} exits ${status}`, () => {
    const result = check(from, to, code);
    expect(`${result.stdout}${result.stderr}`).toContain(output);
    expect(result.status).toBe(status);
  });

  test('a base that git cannot read is an error and not a pass', () => {
    withTempRepo('feature-tree-', (repo) => {
      initGitRepo(repo);
      writeFileSync(join(repo, 'README.md'), 'fixture\n');
      commitAll(repo, 'base');
      expect(run('bun', [SCRIPT, '--base', 'no-such-ref'], repo).status).toBe(2);
    });
  });
});
