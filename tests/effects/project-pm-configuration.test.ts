import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { botRegistryPath, registerBot } from '../../src/effects/bot-registry';
import { globalConfigurationPath } from '../../src/effects/configuration/global-configuration';
import { readProjectPmConfiguration } from '../../src/effects/configuration/project-pm-configuration';

function home() {
  const root = mkdtempSync(join(tmpdir(), 'rh-project-pm-'));
  const env = { HOME: root, REPO_HARNESS_HOME: join(root, '.repo-harness') };
  const path = globalConfigurationPath(env);
  const save = (config: unknown) => {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, JSON.stringify(config));
  };
  return { env, path, save, cleanup: () => rmSync(root, { force: true, recursive: true }) };
}

const claude = { harness: 'claude', model: 'opus' };
const codex = { harness: 'codex', model: 'gpt-5.4' };
const pi = { harness: 'pi', model: 'provider/model' };
const pm = { repository_database_id: 101, pm_id: 'pm', bot_id: null, brains: [claude, codex] };
const otherPm = { ...pm, repository_database_id: 202 };

test('an explicitly configured project PM has a stable identity across reads and project-local Brain changes', () => {
  const h = home();
  try {
    h.save({ project_pm: { 'owner/repo': pm, 'owner/other': otherPm } });
    const raw = readFileSync(h.path, 'utf8');
    // Both entrances may read the same repository. The reader takes no session,
    // entrance, caller binding or worktree path, and writes nothing.
    const desktop = readProjectPmConfiguration('Owner/Repo', h.env)!;
    const terminal = readProjectPmConfiguration('owner/repo', h.env)!;
    const other = readProjectPmConfiguration('owner/other', h.env)!;
    expect(desktop).toEqual(terminal);
    expect(desktop.identity).toEqual({ repository_database_id: 101, pm_id: 'pm' });
    expect(desktop.repository).toBe('owner/repo');
    expect(desktop.revision).toMatch(/^sha256:[0-9a-f]{64}$/u);
    expect(desktop.identity).not.toEqual(other.identity);
    expect(desktop.bot_id).toBeNull();
    expect(desktop.brains).toEqual([claude, codex]);
    expect(readFileSync(h.path, 'utf8')).toBe(raw);
    expect(existsSync(botRegistryPath(h.env))).toBe(false);

    h.save({ project_pm: { 'owner/repo': { ...pm, brains: [pi, claude] }, 'owner/other': otherPm } });
    const next = readProjectPmConfiguration('owner/repo', h.env)!;
    expect(next.identity).toEqual(desktop.identity);
    expect(next.revision).not.toBe(desktop.revision);
    expect(next.brains).toEqual([pi, claude]);
    expect(readProjectPmConfiguration('owner/other', h.env)).toEqual(other);
  } finally { h.cleanup(); }
});

test('a future harness ID can be stored as a preference without claiming it is installed or eligible', () => {
  const h = home();
  try {
    const future = { harness: 'future-harness', model: 'provider/future-model' };
    h.save({ project_pm: { 'owner/repo': { ...pm, brains: [future, claude] } } });
    const bytes = readFileSync(h.path, 'utf8');
    const configured = readProjectPmConfiguration('owner/repo', h.env)!;
    expect(configured.brains).toEqual([future, claude]);
    expect(Object.keys(configured.brains[0]!).sort()).toEqual(['harness', 'model']);
    expect(Object.keys(configured).sort()).toEqual(['bot_id', 'brains', 'identity', 'repository', 'revision']);
    expect(readFileSync(h.path, 'utf8')).toBe(bytes);
    expect(existsSync(botRegistryPath(h.env))).toBe(false);
  } finally { h.cleanup(); }
});

test('an account Bot can attribute two project PMs without making their identities equal', () => {
  const h = home();
  try {
    registerBot({ bot_id: 'shared', name: 'Shared', host: 'Dot' }, h.env);
    h.save({ project_pm: {
      'owner/repo': { ...pm, bot_id: 'shared' },
      'other/repo': { ...otherPm, bot_id: 'shared' },
    } });
    const first = readProjectPmConfiguration('owner/repo', h.env)!;
    const second = readProjectPmConfiguration('other/repo', h.env)!;
    expect(first.bot_id).toBe(second.bot_id);
    expect(first.identity).not.toEqual(second.identity);
    expect(readProjectPmConfiguration('owner/new-repo', h.env)).toBeNull();
  } finally { h.cleanup(); }
});

test('unconfigured projects do not acquire a PM or write a registry on read', () => {
  const h = home();
  try {
    expect(readProjectPmConfiguration('owner/repo', h.env)).toBeNull();
    expect(existsSync(h.path)).toBe(false);
    registerBot({ bot_id: 'owner-bot', name: 'Bot', host: 'Dot' }, h.env);
    expect(readProjectPmConfiguration('owner/repo', h.env)).toBeNull();
    expect(existsSync(h.path)).toBe(false);
    h.save({ project_pm: {} });
    expect(readProjectPmConfiguration('owner/repo', h.env)).toBeNull();
  } finally { h.cleanup(); }
});

test('another canonical project with a malformed body or missing Bot does not block a valid or absent project', () => {
  const h = home();
  try {
    registerBot({ bot_id: 'known', name: 'Known', host: 'Dot' }, h.env);
    const configured = { ...pm, bot_id: 'known' };
    for (const [other, error] of [
      [null, 'project_pm_invalid'],
      [{ pm_id: 'pm', bot_id: null, brains: [claude] }, 'project_pm_invalid'],
      [{ ...otherPm, bot_id: 'missing' }, 'project_pm_bot_unknown'],
    ] as const) {
      h.save({ project_pm: { 'owner/repo': configured, 'other/repo': other } });
      expect(readProjectPmConfiguration('owner/repo', h.env)?.bot_id).toBe('known');
      expect(readProjectPmConfiguration('owner/absent', h.env)).toBeNull();
      expect(() => readProjectPmConfiguration('other/repo', h.env)).toThrow(error);
    }
    h.save({ project_pm: { 'owner/repo': pm, 'Owner/Repo': null } });
    expect(() => readProjectPmConfiguration('owner/repo', h.env)).toThrow('project_pm_invalid');
  } finally { h.cleanup(); }
});

test('invalid project config fails rather than selecting an inferred or default PM', () => {
  const h = home();
  try {
    const valid = { 'owner/repo': pm };
    for (const section of [
      null,
      [],
      { 'Owner/Repo': pm },
      { ...valid, 'Owner/Repo': pm },
      { 'owner/repo': { pm_id: 'pm', bot_id: null, brains: [claude] } },
      ...[0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '101', null, {}, true].map(repository_database_id => ({ 'owner/repo': { ...pm, repository_database_id } })),
      { 'owner/repo': { ...pm, pm_id: '../escape' } },
      { 'owner/repo': { ...pm, brains: [] } },
      { 'owner/repo': { ...pm, brains: [claude, claude] } },
      { 'owner/repo': { ...pm, brains: Array.from({ length: 33 }, (_, i) => ({ ...claude, model: `m-${i}` })) } },
      { 'owner/repo': { ...pm, brains: [{ ...claude, harness: '../escape' }] } },
      { 'owner/repo': { ...pm, brains: [{ ...claude, harness: 'future.harness' }] } },
      { 'owner/repo': { ...pm, brains: [{ ...claude, harness: 'future_harness' }] } },
      { 'owner/repo': { ...pm, brains: [{ ...claude, model: '--flag' }] } },
      { 'owner/repo': { ...pm, brains: [{ ...claude, model: `ghp_${'A'.repeat(36)}` }] } },
      { 'owner/repo': { ...pm, brains: [{ ...claude, granted: true }] } },
      { 'owner/repo': { ...pm, assignment_id: 'execution' } },
    ]) {
      h.save({ project_pm: section });
      expect(() => readProjectPmConfiguration('owner/repo', h.env)).toThrow('project_pm_invalid');
    }
    h.save({ project_pm: { 'owner/repo': { ...pm, bot_id: 'missing' } } });
    expect(() => readProjectPmConfiguration('owner/repo', h.env)).toThrow('project_pm_bot_unknown');
  } finally { h.cleanup(); }
});

test('the selected entry revision tracks its logical configuration without adopting a renamed repository', () => {
  const h = home();
  try {
    h.save({ project_pm: { 'owner/repo': pm, 'owner/other': otherPm } });
    const initial = readProjectPmConfiguration('owner/repo', h.env)!;
    // Object order, a sibling's data and unrelated host config are not changes to this entry.
    const reordered = { brains: [{ model: claude.model, harness: claude.harness }, codex], bot_id: null, pm_id: 'pm', repository_database_id: 101 };
    h.save({ other_config: true, project_pm: { 'owner/other': { ...otherPm, brains: [pi] }, 'owner/repo': reordered } });
    expect(readProjectPmConfiguration('owner/repo', h.env)).toEqual(initial);

    h.save({ project_pm: { 'owner/repo': { ...pm, repository_database_id: 303 } } });
    const recycledSlug = readProjectPmConfiguration('owner/repo', h.env)!;
    expect(recycledSlug.identity).not.toEqual(initial.identity);
    expect(recycledSlug.revision).not.toBe(initial.revision);
    h.save({ project_pm: { 'owner/repo': { ...pm, pm_id: 'new-pm' } } });
    const replacedPm = readProjectPmConfiguration('owner/repo', h.env)!;
    expect(replacedPm.identity).not.toEqual(initial.identity);
    expect(replacedPm.revision).not.toBe(initial.revision);

    // Only an explicit config change can associate the immutable identity with a new slug.
    h.save({ project_pm: { 'owner/renamed': pm } });
    const bytes = readFileSync(h.path, 'utf8');
    expect(readProjectPmConfiguration('owner/repo', h.env)).toBeNull();
    const renamed = readProjectPmConfiguration('owner/renamed', h.env)!;
    expect(renamed.identity).toEqual(initial.identity);
    expect(renamed.repository).toBe('owner/renamed');
    expect(renamed.revision).not.toBe(initial.revision);
    expect(readFileSync(h.path, 'utf8')).toBe(bytes);
  } finally { h.cleanup(); }
});
