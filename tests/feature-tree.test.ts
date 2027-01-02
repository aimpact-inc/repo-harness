import { describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FEATURE_TREE_PATH, parseFeatureTree } from '../src/core/ci/feature-tree';
import { validateFeatureTreeTransition } from '../src/core/ci/feature-tree-transition';
import { withStates, sumStates, findFeature, featureText, decodeFeatureTree } from '../src/core/operator/feature-tree-view';
import { commitAll, initGitRepo, run, withTempRepo } from './helpers/repo-fixture';

const ROOT = join(import.meta.dir, '..');
const SCRIPT = join(ROOT, 'scripts', 'check-feature-tree.ts');

const tree = (features: string, journey = '') => `schema: repo-harness.feature-tree/v2
needs:
  - id: direction
    name: See where it goes
${journey}    features:
${features}`;
const CHAT = `      - id: pm-chat
        name: Talk with the PM
        story: The owner says what is wrong, and the PM corrects it.
        scenarios:
          - { id: quote, name: Quote, given: the board is open, when: the user presses a box, then: its title is above the input }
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

  test('the PM authoring skill example is a real v2 tree with observable boundaries', () => {
    const skill = readFileSync(join(ROOT, 'assets/skills/repo-harness-feature-tree/SKILL.md'), 'utf8');
    expect(skill).toContain('references/pm-authoring.md');
    const guide = readFileSync(join(ROOT, 'assets/skills/repo-harness-feature-tree/references/pm-authoring.md'), 'utf8');
    const source = guide.match(/```yaml\n([\s\S]*?)\n```/u)?.[1];
    expect(source).toBeDefined();
    const [need] = parseFeatureTree(source!).needs;
    expect(need?.journey.at(-1)?.features).toEqual(['project-switch','project-conversation']);
    const [feature,planned] = need!.features;
    expect(feature?.scenarios.map(scenario => scenario.id)).toEqual(['select-project','no-access']);
    expect(feature?.excludes).toEqual(['registering an additional project']);
    expect(planned?.scenarios).toEqual([]);
  });

  test('a full feature and a feature with only a name are both read', () => {
    const [need] = parseFeatureTree(tree(CHAT + NOTES, '    journey:\n      - { id: follow, step: The work follows the new text, features: [pm-chat, notes] }\n')).needs;
    expect(need!.journey).toEqual([{ id: 'follow', step: 'The work follows the new text', features: ['pm-chat', 'notes'] }]);
    expect(need!.features[0]).toMatchObject({ id: 'pm-chat', excludes: ['merging'], cancelled: null });
    expect(need!.features[0]!.scenarios[0]!.then).toBe('its title is above the input');
    expect(need!.features[1]).toMatchObject({ id: 'notes', name: 'Pin a note', story: null, scenarios: [], excludes: [], cancelled: null, package: null, features: [], replaces:[], evidence:[] });
  });

  test('deep product structures are not rejected by an arbitrary five-level gate', () => {
    expect(() => parseFeatureTree(tree(`      - ${nested(5)}\n`))).not.toThrow();
    expect(() => parseFeatureTree(tree(`      - ${nested(6)}\n`))).not.toThrow();
  });

  const refused: readonly [string, string, string][] = [
    ['a duplicate id', tree(CHAT + NOTES.replace('notes', 'pm-chat')), 'the id "pm-chat" is used twice'],
    ['a need and a feature with one id', tree(NOTES.replace('notes', 'direction')), 'the id "direction" is used twice'],
    ['an unknown feature in a journey', tree(NOTES, '    journey:\n      - { id: go, step: Go, features: [gone] }\n'), 'direction.journey[0]: names the unknown feature "gone"'],
    ['a state', tree('      - { id: notes, name: Pin a note, state: shipped }\n'), '"state" is not a field'],
    ['a scenario without a result', tree('      - { id: notes, name: N, story: S, scenarios: [{ id: a, name: A, given: B, when: C }] }\n'), 'notes.scenarios[0]: "then" is missing'],
    ['scenarios on a feature with parts', tree('      - { id: notes, name: N, story: S, scenarios: [{ id: a, name: A, given: B, when: C, then: D }], features: [{ id: part, name: P }] }\n'), 'go on those features'],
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
    ['code and a changed scenario', base, base.replace('its title is above the input', 'nothing happens'), true, 0, 'pass'],
    ['the same scenario change alone', base, base.replace('its title is above the input', 'nothing happens'), false, 0, 'pass'],
    ['code and a removed limit', base, base.replace('        excludes:\n          - merging\n', ''), true, 0, 'pass'],
    ['code and a removed feature', base, tree(CHAT), true, 0, 'pass'],
    ['code and a cancellation', base, base.replace('name: Pin a note', 'name: Pin a note, cancelled: { reason: Not used }'), true, 0, 'pass'],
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

  test('optional authoring uses exact local base and historical tree, not new CI policy', () => {
    withTempRepo('feature-authoring-', repo => {
      initGitRepo(repo);
      mkdirSync(join(repo,'docs'));
      const file=join(repo,FEATURE_TREE_PATH);
      writeFileSync(file,base);
      commitAll(repo,'old tree');
      const historical=run('git',['rev-parse','HEAD'],repo).stdout.trim();
      writeFileSync(join(repo,'README.md'),'new base');
      commitAll(repo,'base');
      const cut=run('git',['rev-parse','HEAD'],repo).stdout.trim();
      const check=(mode:string,...extra:string[])=>run('bun',[SCRIPT,'--base',cut,'--transition',mode,...extra],repo);
      writeFileSync(file,base.replace('Talk with the PM','Talk to PM'));
      expect(check('structural').status).toBe(0);
      writeFileSync(file,base.replace('its title is above the input','nothing happens'));
      expect(check('structural').stderr).toContain('semantic change');
      expect(check('owner_direction').stdout).toContain('authority and acceptance not verified');
      expect(run('bun',[SCRIPT,'--base',cut],repo).status).toBe(0);
      const revision=parseFeatureTree(base).needs[0]!.features[0]!.behavior_revision;
      const evidence='        evidence:\n          - {scenario: quote, revision: '+revision+', tree_commit: '+historical+', tested_commit: '+historical+', record_commit: '+historical+', record_path: docs/not-verified.md, kind: paper}\n';
      writeFileSync(file,tree(CHAT+evidence+NOTES));
      expect(check('structural').stdout).toContain('authority and acceptance not verified');
      writeFileSync(file,tree(CHAT+evidence.replace(revision,'sha256:'+'a'.repeat(64))+NOTES));
      expect(check('structural').stderr).toContain('unverified evidence definition');
      const replacement=tree(CHAT+'      - {id: new-notes, name: New notes, replaces: [{id: notes, at: '+historical+'}]}\n');
      writeFileSync(file,replacement);
      expect(check('owner_direction').stderr).toContain('explicit prune');
      expect(check('owner_direction','--prune','notes:Owner approved replacement').status).toBe(0);
      writeFileSync(file,replacement.replace(historical,'a'.repeat(40)));
      expect(check('owner_direction','--prune','notes:Owner approved replacement').status).toBe(1);
      expect(run('bun',[SCRIPT,'--base','HEAD','--transition','owner_direction'],repo).status).toBe(2);
      expect(run('bun',[SCRIPT,'--base',cut,'--transition','structural','--prune','notes:No'],repo).status).toBe(2);
      // A source object may exist locally while still not belonging to base history.
      writeFileSync(file,base);
      writeFileSync(join(repo,'README.md'),'not base history');
      commitAll(repo,'child');
      const descendant=run('git',['rev-parse','HEAD'],repo).stdout.trim();
      writeFileSync(file,replacement.replace(historical,descendant));
      expect(check('owner_direction','--prune','notes:Owner approved replacement').status).toBe(1);
    });
  });

  test('a revised definition lands first, then its real immutable tree can be linked as evidence', () => {
    withTempRepo('feature-revision-', repo => {
      initGitRepo(repo);
      mkdirSync(join(repo, 'docs'));
      const file = join(repo, FEATURE_TREE_PATH);
      const revised = base.replace('its title is above the input', 'the quote appears in the draft');
      writeFileSync(file, base);
      commitAll(repo, 'old canonical definition');
      const old = run('git', ['rev-parse', 'HEAD'], repo).stdout.trim();
      const revision = parseFeatureTree(revised).needs[0]!.features[0]!.behavior_revision;
      const attach = (at: string, record: string) => revised.replace(NOTES, '        evidence:\n          - {scenario: quote, revision: '+revision+', tree_commit: '+at+', tested_commit: '+at+', record_commit: '+record+', record_path: docs/acceptance.md, kind: automated-test}\n'+NOTES);
      const check = (at: string, mode: string) => run('bun', [SCRIPT, '--base', at, '--transition', mode], repo);

      writeFileSync(file, attach(old, old));
      expect(check(old, 'owner_direction').stderr).toContain('unverified evidence definition');
      writeFileSync(file, revised);
      expect(check(old, 'owner_direction').status).toBe(0);
      commitAll(repo, 'land revised feature definition');
      const definition = run('git', ['rev-parse', 'HEAD'], repo).stdout.trim();
      writeFileSync(join(repo, 'docs/acceptance.md'), 'Observed result from the tested commit: '+definition+'\n');
      commitAll(repo, 'record tested result');
      const record = run('git', ['rev-parse', 'HEAD'], repo).stdout.trim();
      writeFileSync(file, attach(definition, record));
      expect(check(record, 'structural').stdout).toContain('authority and acceptance not verified');
      expect(check(record, 'structural').status).toBe(0);
      writeFileSync(file, attach('f'.repeat(40), record));
      expect(check(record, 'structural').status).toBe(1);
    });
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

describe('v2 authoring, cancellation and current behavior', () => {
  const at = 'a'.repeat(40);
  const work = new Map([['part', {open:true, merged:[at], complete:true}]]);
  const release = {files:[], missing:new Set<string>(), included:new Set([at])};
  test('a whole cancelled branch and need never contribute old shipped or active children', () => {
    const source = tree('      - {id: group, name: Group, cancelled: {reason: Reframed, disposition: superseded}, features: [{id: part, name: Part}]}\n');
    const parsed = parseFeatureTree(source);
    const needs = withStates(parsed,work,release);
    expect(needs[0]?.features[0]).toMatchObject({id:'group',state:'cancelled',released:null,features:[]});
    expect(sumStates(needs)).toEqual({shipped:0,doing:0,waiting:0,planned:0,unknown:0,cancelled:1});
    expect(findFeature(needs,'part')).toBeNull();
    expect(()=>parseFeatureTree(source.replace('    features:', '    journey:\n      - {id: go, step: Go, features: [part]}\n    features:'))).toThrow('inactive feature');
    const retired=withStates(parseFeatureTree(source.replace('    name: See where it goes','    name: See where it goes\n    cancelled: {reason: Old need}')),work,release);
    expect(retired[0]?.features).toEqual([]);
    expect(sumStates(retired).cancelled).toBe(1);
    expect(decodeFeatureTree({protocol:1,kind:'operator_feature_tree',repository_id:'fixture',collected_at:'2027-01-01T00:00:00Z',needs:retired}).needs).toEqual(retired);
  });

  test('one scenario without story, many siblings, and historical rather than claimed current evidence', () => {
    const source=tree(CHAT.replace('        story: The owner says what is wrong, and the PM corrects it.\n',''));
    const current=parseFeatureTree(source).needs[0]!.features[0]!;
    const refs='        evidence:\n          - {scenario: quote, revision: '+current.behavior_revision+', tree_commit: '+at+', tested_commit: '+at+', record_commit: '+at+', record_path: docs/test-result.md, kind: paper}\n';
    const original=parseFeatureTree(source+refs);
    const changed=parseFeatureTree((source+refs).replace('its title is above the input','nothing happens'));
    expect(withStates(original,new Map(),null)[0]!.features[0]!.evidence[0]).toMatchObject({definition_matches:true,kind:'paper'});
    expect(withStates(changed,new Map(),null)[0]!.features[0]!.evidence[0]?.definition_matches).toBe(false);
    expect(featureText(findFeature(withStates(original,new Map(),null),'pm-chat')!)).toContain('Unverified evidence reference (paper, matching definition)');
    expect(featureText(findFeature(withStates(changed,new Map(),null),'pm-chat')!)).toContain('historical definition');
    const renamed=parseFeatureTree((source+refs).replace('Talk with the PM','Talk to PM').replace('name: Quote','name: Retitled'));
    expect(withStates(renamed,new Map(),null)[0]!.features[0]!.evidence[0]?.definition_matches).toBe(true);
    const introducedStory=parseFeatureTree((source+refs).replace('        scenarios:', '        story: The owner changes the goal.\n        scenarios:'));
    expect(withStates(introducedStory,new Map(),null)[0]!.features[0]!.evidence[0]?.definition_matches).toBe(false);
    const base=parseFeatureTree(source);
    const change={mode:'structural' as const,base_commit:at,prune:[],history:new Map<string,ReturnType<typeof parseFeatureTree>>()};
    expect(()=>validateFeatureTreeTransition(base,original,change)).not.toThrow();
    expect(()=>validateFeatureTreeTransition(original,renamed,change)).not.toThrow();
    expect(()=>validateFeatureTreeTransition(original,base,change)).toThrow('evidence removal needs explicit owner direction');
    expect(()=>validateFeatureTreeTransition(original,introducedStory,change)).toThrow('semantic change');
    expect(()=>validateFeatureTreeTransition(base,original,{...change,base_commit:'b'.repeat(40)})).toThrow('unverified evidence definition');
    const many=Array.from({length:12},(_,i)=>'      - {id: item-'+i+', name: Item}\n').join('');
    expect(parseFeatureTree(tree(many)).needs[0]?.features.length).toBe(12);
    expect(()=>parseFeatureTree((source+refs).replace('docs/test-result.md','../other.md'))).toThrow('repository-relative file path');
  });

  test('structural move preserves stable behavior; explicit owner pruning and immutable replacement only', () => {
    const base=parseFeatureTree(tree(CHAT+NOTES));
    const cosmetic=parseFeatureTree(tree(NOTES+CHAT.replace('Talk with the PM','Talk to PM').replace('name: Quote','name: New label')));
    const change={mode:'structural' as const,base_commit:at,prune:[],history:new Map<string,ReturnType<typeof parseFeatureTree>>()};
    expect(()=>validateFeatureTreeTransition(base,cosmetic,change)).not.toThrow();
    const changed=parseFeatureTree(tree(CHAT.replace('its title is above the input','nothing happens')+NOTES));
    expect(()=>validateFeatureTreeTransition(base,changed,change)).toThrow('semantic change');
    const renamedNameOnly=parseFeatureTree(tree(CHAT+NOTES.replace('Pin a note','Delete all notes')));
    expect(()=>validateFeatureTreeTransition(base,renamedNameOnly,change)).toThrow('semantic change');
    const moved=parseFeatureTree(tree(CHAT.replace('        story:', '        package: other-app\n        story:')+NOTES));
    expect(()=>validateFeatureTreeTransition(base,moved,change)).toThrow('semantic change');
    const replacement=parseFeatureTree(tree(CHAT+'      - {id: new-notes, name: New notes, replaces: [{id: notes, at: '+at+'}]}\n'));
    expect(()=>validateFeatureTreeTransition(base,replacement,{...change,mode:'owner_direction'})).toThrow('explicit prune');
    expect(()=>validateFeatureTreeTransition(base,replacement,{...change,mode:'owner_direction',prune:[{id:'notes',at,reason:'Owner approved replacement'}]})).not.toThrow();
    expect(()=>validateFeatureTreeTransition(base,replacement,{...change,mode:'owner_direction',base_commit:'b'.repeat(40),prune:[{id:'notes',at:'b'.repeat(40),reason:'Owner approved replacement'}]})).toThrow('unverified replacement');
    expect(()=>parseFeatureTree(tree(CHAT+NOTES+'      - {id: new-notes, name: New notes, replaces: [{id: notes, at: '+at+'}]}\n'))).toThrow('target is still active');
  });
});
