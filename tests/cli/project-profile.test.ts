import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runConfigRestore } from '../../src/cli/commands/config';
import { setProjectProfile, showProjectProfile } from '../../src/cli/commands/project-profile';
import { decodeWorkflowPolicy, pruneUnknownPolicyKeys } from '../../src/core/workflow/policy-schema';
import { PROJECT_PROFILE_QUESTION, readProjectProfile } from '../../src/core/workflow/project-profile';

const NOW = new Date('2026-12-14T23:30:00Z');
const read = (value: unknown, now = NOW) => readProjectProfile(decodeWorkflowPolicy(JSON.stringify(value)), now);

function repository(policy: string | null, run: (root: string, path: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'project-profile-'));
  const path = join(root, '.ai', 'harness', 'policy.json');
  mkdirSync(dirname(path), { recursive: true });
  if (policy !== null) writeFileSync(path, policy);
  try { run(root, path); } finally { rmSync(root, { recursive: true, force: true }); }
}

describe('project profile', () => {
  test('set keeps all other bytes, and the same value again moves the confirmation date', () => {
    const raw = '{\r\n\t"other": [1,  2] \t,\r\n\t"project_profile": { "users":"seed", "confirmed_on": "2026-01-01" }\r\n}\r\n';
    repository(raw, (root, path) => {
      expect(setProjectProfile(root, 'seed', NOW).exitCode).toBe(0);
      expect(readFileSync(path, 'utf8')).toBe(raw.replace('2026-01-01', '2026-12-14'));
      expect(readdirSync(dirname(path))).toEqual(['policy.json']);
      expect(showProjectProfile(root, NOW).stdout).toStartWith('users: seed (confirmed 2026-12-14)\nA few early users');
    });
  });

  test('set refuses an unknown value and a missing or broken policy without a write', () => {
    repository('{}\n', (root, path) => {
      expect(setProjectProfile(root, 'many', NOW)).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('none, seed, production') });
      expect(readFileSync(path, 'utf8')).toBe('{}\n');
    });
    repository(null, (root, path) => {
      expect(setProjectProfile(root, 'seed', NOW)).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('rh init') });
      expect(readdirSync(dirname(path))).toEqual([]);
    });
    repository('{broken', (root, path) => {
      expect(setProjectProfile(root, 'seed', NOW).exitCode).toBe(1);
      expect(readFileSync(path, 'utf8')).toBe('{broken');
    });
  });

  test('rh config restore --repo takes the saved answer back', () => {
    const raw = '{ "mine": 1 }\n';
    repository(raw, (root, path) => {
      expect(Bun.spawnSync(['git', 'init', '-q', root]).exitCode).toBe(0);
      const env = { ...process.env, HOME: join(root, '.git') };
      expect(setProjectProfile(root, 'seed', NOW, env).exitCode).toBe(0);
      expect(readFileSync(path, 'utf8')).toContain('"users": "seed"');
      expect(runConfigRestore(env, undefined, { repo: root }).exitCode).toBe(0);
      expect(readFileSync(path, 'utf8')).toBe(raw);
    });
  });

  test('init keeps the saved profile', () => {
    const policy = { project_profile: { users: 'none', confirmed_on: '2026-12-14' } };
    expect(pruneUnknownPolicyKeys(policy)).toEqual({ policy, removed: [] });
  });

  test('a value that is absent, wrong or without a real date is not a saved answer', () => {
    expect(read({})).toEqual({ status: 'unset' });
    for (const project_profile of [null, {}, { users: 'many', confirmed_on: '2026-12-14' }, { users: 'seed' }, { users: 'seed', confirmed_on: '2026-02-30' }]) {
      expect(read({ project_profile }).status).toBe('invalid');
    }
    expect(read([]).status).toBe('invalid');
  });

  test('none and seed need a new answer after 90 days; production does not', () => {
    const due = (users: string, confirmed_on: string) => read({ project_profile: { users, confirmed_on } }, new Date('2026-12-14T00:00:00Z'));
    expect(due('seed', '2026-09-15')).toMatchObject({ due: false });
    expect(due('seed', '2026-09-14')).toMatchObject({ due: true });
    expect(due('none', '2026-09-14')).toMatchObject({ due: true });
    expect(due('production', '2020-01-01')).toMatchObject({ due: false });
  });

  test('production profile provides consumer facts without mandating a migration or deciding the Work Intent', () => {
    repository('{}', (root) => {
      const set = setProjectProfile(root, 'production', NOW);
      expect(set.exitCode).toBe(0);
      const shown = showProjectProfile(root, NOW);
      expect(shown.stdout).toBe(set.stdout);
      expect(shown.stdout).toContain('Paying users');
      expect(shown.stdout).toContain('current Work Intent and owner decision');
      expect(shown.stdout).not.toContain('Add a one-time migration');
      expect(JSON.parse(showProjectProfile(root, NOW, true).stdout)).toEqual({
        status: 'set', profile: { users: 'production', confirmed_on: '2026-12-14' }, due: false,
      });
    });
  });

  test('show asks for a missing or old answer, and only then', () => {
    const show = (policy: string) => {
      let stdout = '';
      repository(policy, (root) => { stdout = showProjectProfile(root, NOW).stdout; });
      return stdout;
    };
    const saved = (confirmed_on: string) => JSON.stringify({ project_profile: { users: 'seed', confirmed_on } });
    expect(show('{}')).toBe(`users: not set\n${PROJECT_PROFILE_QUESTION}\n`);
    expect(show(saved('2026-01-01'))).toContain(PROJECT_PROFILE_QUESTION);
    expect(show(saved('2026-12-01'))).not.toContain(PROJECT_PROFILE_QUESTION);
  });
});
