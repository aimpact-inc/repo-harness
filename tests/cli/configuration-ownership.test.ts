import { test, expect } from 'bun:test';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync, existsSync, symlinkSync, lstatSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { version as PACKAGE_VERSION } from '../../package.json';
import { configurationReceiptPath } from '../../src/cli/installer/configuration-ownership';
import { assertDirectUpgrade } from '../../src/cli/installer/host-state';
import { adoptReleasedHooks, planReleasedHookAdoption } from '../../src/cli/installer/released-hook-adoption';
import { buildManagedHooks, managedStatusLine } from '../../src/cli/installer/managed-entries';
import { beginInstallHostTransaction, installProfileTransactionPaths, rollbackInstallHostTransaction } from '../../src/cli/installer/install-profile';
import { jsonFragment, removeJsonFragment } from '../../src/core/host-config/json-fragment';
import { claudeTarget } from '../../src/cli/installer/targets/claude';
import { runUserUninstall } from '../../src/cli/installer/uninstall';
import { codexConfigFragment, tomlFragment } from '../../src/core/host-config/toml-fragment';
import { planFile } from '../../src/core/host-config/plan';
import { openHostConfigGate } from '../../src/effects/host-config/gate';
import { recordPluginSelection, seedGlobalPackageFixture } from '../helpers/install-ownership';
import { acquireRuntimeTransactionLock, globalRuntimeScope, runtimeTransactionRoot, withRuntimeTransactionLock } from '../../src/effects/locking/runtime-transaction-lock';

function fixture(run: (home: string, env: NodeJS.ProcessEnv) => void) {
  const home = mkdtempSync(join(tmpdir(), 'configuration-ownership-'));
  try { run(home, { HOME: home }); } finally { rmSync(home, { recursive: true, force: true }); }
}
/** A Claude install under a temporary HOME, as `rh install` runs it. */
function withClaudeHome(run: (home: string, settings: string) => void) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'json-fragment-')));
  const previous = { HOME: process.env.HOME, BUN_INSTALL: process.env.BUN_INSTALL };
  process.env.HOME = home;
  process.env.BUN_INSTALL = join(home, '.bun');
  try {
    seedGlobalPackageFixture();
    mkdirSync(join(home, '.claude'));
    run(home, join(home, '.claude/settings.json'));
  } finally {
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(home, { recursive: true, force: true });
  }
}
/** Every byte of `before` is still in `after`, in order: the edit only inserted text. */
function onlyInserted(before: string, after: string): boolean {
  let at = 0;
  for (const char of after) if (char === before[at]) at += 1;
  return at === before.length;
}

test('issue 698 TOML fragment selects the root key and preserves profile keys', () => {
  const raw = 'default_mode_request_user_input = false\n[profiles.work]\ndefault_mode_request_user_input = false\n';
  expect(codexConfigFragment(raw, 'default_mode_request_user_input')).toBe('default_mode_request_user_input = false\n');
  const { result } = planFile('config.toml', raw, [{ owner: 'core', selector: 'default_mode_request_user_input', kind: 'override', selected: true, strategy: tomlFragment, value: 'default_mode_request_user_input = true\n' }], []);
  expect(result).toBe('default_mode_request_user_input = true\n[profiles.work]\ndefault_mode_request_user_input = false\n');
});

test('issue 698 ambiguous top-level TOML keys refuse a fragment mutation', () => {
  for (const raw of ['default_mode_request_user_input = false\ndefault_mode_request_user_input = true\n', '"default_mode_request_user_input" = false\n']) {
    expect(() => tomlFragment.apply(raw, 'default_mode_request_user_input', 'default_mode_request_user_input = true\n')).toThrow();
  }
});
test('A1: a Claude install only inserts text into settings.json, and a revert gives back its exact bytes', () => {
  // A 4-space file, a one-line file, and a file without a final newline that holds a user hook of an event that rh also uses.
  for (const original of ['{\n    "theme": "dark"\n}\n', '{"theme":"dark"}', '{\n  "hooks": {\n    "UserPromptSubmit": [\n      {"hooks": [{"type": "command", "command": "rtk hook claude"}]}\n    ]\n  }\n}']) withClaudeHome((home, settings) => {
    writeFileSync(settings, original);
    claudeTarget.install('global', {});
    const installed = readFileSync(settings, 'utf8');
    expect(onlyInserted(original, installed), installed).toBe(true);
    expect(JSON.parse(installed).hooks.UserPromptSubmit.at(-1).hooks[0].command === 'rtk hook claude').toBe(original.includes('rtk'));
    expect(openHostConfigGate({ env: process.env }).revert().map((entry) => entry.action)).toEqual(['text_removed']);
    expect(readFileSync(settings, 'utf8')).toBe(original);
  });
});

test('A9: after a user edit, uninstall removes the intact managed entries, keeps the user hook, the edited entry and a hook array of the user, and reports the edited one', () => withClaudeHome((home, settings) => {
  // The empty SessionStart array was there before rh; the other event arrays and the statusLine are rh's.
  writeFileSync(settings, '{\n    "theme": "dark",\n    "hooks": {\n        "SessionStart": []\n    }\n}\n');
  claudeTarget.install('global', {});
  const data = JSON.parse(readFileSync(settings, 'utf8'));
  data.hooks.Stop.push({ hooks: [{ type: 'command', command: 'user-stop-hook' }] });
  data.hooks.PreToolUse[0].hooks[0].timeout = 99;
  writeFileSync(settings, `${JSON.stringify(data, null, 4)}\n`);
  const result = runUserUninstall({ target: 'claude', env: process.env });
  expect(result.status).toBe('partial');
  expect(result.lines).toContain(`[unresolved] ${settings}: changed since rh wrote it; preserved: hooks.PreToolUse[subagent]`);
  const after = JSON.parse(readFileSync(settings, 'utf8'));
  expect({ theme: after.theme, statusLine: after.statusLine, events: Object.keys(after.hooks).sort() }).toEqual({ theme: 'dark', statusLine: undefined, events: ['PreToolUse', 'SessionStart', 'Stop'] });
  expect(after.hooks.SessionStart).toEqual([]);
  expect(after.hooks.PreToolUse).toEqual([data.hooks.PreToolUse[0]]);
  expect(after.hooks.Stop).toEqual([{ hooks: [{ type: 'command', command: 'user-stop-hook' }] }]);
}));

const INLINE_TOKEN = 'synthetic-inline-segment-not-a-key';

test('the JSON migration adopts a tagged entry with the old writer shape, keeps its preimage and reports its refresh; another shape or a hash mismatch stays and refuses', () => {
  type Row = [kept: string | null, edit: (data: any) => void, hashed?: boolean];
  const rows: Record<string, Row> = {
    'within the shape': [null, (data) => { data.hooks.PreToolUse[0].hooks[0].timeout = 99; }],
    'an extra hook field': ['hooks.PreToolUse[subagent]', (data) => { data.hooks.PreToolUse[0].hooks[0].async = true; }],
    'an extra entry field': ['hooks.PreToolUse[subagent]', (data) => { data.hooks.PreToolUse[0].description = 'user note'; }],
    'a status line command edit': ['statusLine', (data) => { data.statusLine.command += '; user-status-command'; }],
    // The tag and the suffix stay, so only an exact match against rh's rendering finds the edit (#3232).
    'a status line inline segment': ['statusLine', (data) => { data.statusLine.command = data.statusLine.command.replace('; exec ', `; EXAMPLE_TOKEN=${INLINE_TOKEN} exec `); }],
    // No manifest hash, so only an exact match against rh's rendering finds the edit (#3237).
    'a hook command inline segment': ['hooks.PreToolUse[subagent]', (data) => { data.hooks.PreToolUse[0].hooks[0].command = data.hooks.PreToolUse[0].hooks[0].command.replace('; export ', `; EXAMPLE_TOKEN=${INLINE_TOKEN}; export `); }],
    // Text inside a quoted path proves only as the path of an existing file with the released name.
    'a hook Bun path segment': ['hooks.PreToolUse[subagent]', (data) => { data.hooks.PreToolUse[0].hooks[0].command = data.hooks.PreToolUse[0].hooks[0].command.replace(/ exec '([^']*)'/, ` exec '$1 --token=${INLINE_TOKEN}'`); }],
    'a status line bundle path segment': ['statusLine', (data) => { data.statusLine.command = data.statusLine.command.replace("/dist/hook-entry.js'", `/${INLINE_TOKEN}/dist/hook-entry.js'`); }],
    // A path segment longer than a file name can be: its lookup fails, and the error would name the path.
    'an overlong Bun path segment': ['hooks.PreToolUse[subagent]', (data) => { data.hooks.PreToolUse[0].hooks[0].command = data.hooks.PreToolUse[0].hooks[0].command.replace(/ exec '[^']*'/, ` exec '/opt/${INLINE_TOKEN.repeat(10)}/bun'`); }],
  };
  for (const [name, [kept, edit]] of Object.entries(rows)) withClaudeHome((home, settings) => {
    const env = process.env;
    const hooks = buildManagedHooks('claude', env);
    const data = { theme: 'dark', statusLine: managedStatusLine(env), hooks: structuredClone(hooks) };
    edit(data);
    writeFileSync(settings, `${JSON.stringify(data, null, 2)}\n`);
    if (!kept) {
      // Adopted: the record keeps the adopted bytes as its preimage, and the install refresh names the changed field.
      adoptReleasedHooks(env);
      expect(openHostConfigGate({ env }).recorded(settings).find((entry) => entry.selector === 'statusLine')!.preimage, name).toBe(`"statusLine": ${JSON.stringify(data.statusLine, null, 2).replaceAll('\n', '\n  ')}`);
      const installed = claudeTarget.install('global', {});
      const record = openHostConfigGate({ env }).recorded(settings).find((entry) => entry.selector === 'hooks.PreToolUse[subagent]')!;
      expect(record.preimage, name).toBe(JSON.stringify(data.hooks.PreToolUse[0], null, 2).replaceAll('\n', '\n      '));
      expect(installed.notes, name).toContain(`refreshed the adopted entry hooks.PreToolUse[subagent] in ${settings}: timeout 99 -> 30`);
      expect(JSON.parse(readFileSync(settings, 'utf8')).hooks.PreToolUse[0], name).toEqual(hooks.PreToolUse![0]);
      return;
    }
    // An unproved fragment gets a record with no text: neither the uninstall preview nor ledger.json holds a copy of the edited value.
    expect(runUserUninstall({ target: 'claude', env, dryRun: true }).lines.join('\n').includes(INLINE_TOKEN), name).toBe(false);
    adoptReleasedHooks(env);
    const records = openHostConfigGate({ env }).recorded(settings);
    for (const selector of kept.split(', ')) {
      const record = records.find((entry) => entry.selector === selector)!;
      expect({ selector, inserted: record.inserted, preimage: record.preimage }, name).toEqual({ selector, inserted: '', preimage: undefined });
    }
    expect(readFileSync(join(home, '.repo-harness/config/ledger.json'), 'utf8').includes(INLINE_TOKEN), name).toBe(false);
    const result = runUserUninstall({ target: 'claude', env });
    expect(result.status, name).toBe('partial');
    expect(result.lines, name).toContain(`[unresolved] ${settings}: changed since rh wrote it; preserved: ${kept}`);
    if (kept === 'statusLine') return;
    expect(() => claudeTarget.install('global', {}), name).toThrow(`${settings}: ${kept} are not rh's text any more, so rh kept them. Delete those hook entries, then run rh install again; rh writes them anew`);
    if (name === 'an extra entry field') {
      // The user's override selection lets rh write its entry over the edited one.
      claudeTarget.install('global', { overrides: [{ path: realpathSync(settings), selector: 'hooks.PreToolUse[subagent]' }] });
      expect(JSON.parse(readFileSync(settings, 'utf8')).hooks.PreToolUse[0], name).toEqual(hooks.PreToolUse![0]);
    }
    if (name !== 'an extra hook field') return;
    // The user deletes the refused entry by a text edit; rh writes it anew.
    const content = readFileSync(settings, 'utf8');
    const deletion = removeJsonFragment(content, 'hooks.PreToolUse[subagent]');
    writeFileSync(settings, content.slice(0, deletion.at) + content.slice(deletion.at + deletion.removed.length));
    claudeTarget.install('global', {});
    expect(JSON.parse(readFileSync(settings, 'utf8')).hooks.PreToolUse.map((entry: any) => entry.hooks[0].async), name).toStrictEqual([undefined]);
  });
});

test('an adopted or directly selected Codex override keeps its kind and its backup across a refresh, so revert restores the user setting', () => {
  for (const [selected, external] of [[false, false], [false, true], [true, false]]) fixture((home, env) => {
    const path = join(home, '.codex/config.toml');
    const userLine = 'default_mode_request_user_input = false\n';
    const rhLine = 'default_mode_request_user_input = true\n';
    const gate = openHostConfigGate({ env });
    mkdirSync(join(home, '.codex'));
    if (selected) {
      writeFileSync(path, `${userLine}model = "user"\n`);
      gate.apply([{ path, fragments: [{ owner: 'core', selector: 'default_mode_request_user_input', kind: 'override', selected: true, strategy: tomlFragment, value: rhLine }] }]);
    } else {
      writeFileSync(path, `${rhLine}model = "user"\n`);
      gate.adopt(path, { backup: Buffer.from(`${userLine}model = "user"\n`), kind: 'text_block', externalChange: false,
        fragments: [{ owner: 'core', selector: 'default_mode_request_user_input', kind: 'override', inserted: rhLine }] });
    }
    const adopted = JSON.parse(readFileSync(join(home, '.repo-harness/config/ledger.json'), 'utf8')).files[realpathSync(path)].backup;
    if (external) writeFileSync(path, readFileSync(path, 'utf8').replace('model = "user"', 'model = "edited"'));
    gate.apply([{ path, fragments: [{ owner: 'core', selector: 'default_mode_request_user_input', kind: 'refresh', strategy: tomlFragment, value: 'default_mode_request_user_input = true # rh\n' }] }]);
    const ledger = JSON.parse(readFileSync(join(home, '.repo-harness/config/ledger.json'), 'utf8'));
    expect([ledger.fragments[0].kind, ledger.files[realpathSync(path)].backup, ledger.files[realpathSync(path)].external_backup !== undefined], `selected ${selected}, external ${external}`).toEqual(['override', adopted, external]);
    gate.revert([path], { owner: 'core' });
    expect(readFileSync(path, 'utf8'), `selected ${selected}, external ${external}`).toBe(`${userLine}model = "${external ? 'edited' : 'user'}"\n`);
  });
});

test('a failed install undoes its gate writes through linked host files outside the managed roots, refreshes and created files included, with no copy of ~/.claude.json outside the vault', () => withClaudeHome((home, settings) => {
  const env = process.env;
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'dotfiles-')));
  try {
    const rootTarget = join(outside, 'claude.json');
    const settingsTarget = join(outside, 'settings.json');
    const secret = 'sk-rollback-not-a-key';
    writeFileSync(rootTarget, `{\n  "primaryApiKey": "${secret}",\n  "numStartups": 1\n}\n`);
    writeFileSync(settingsTarget, '{\n  "theme": "user"\n}\n');
    symlinkSync(rootTarget, join(home, '.claude.json'));
    symlinkSync(settingsTarget, settings);
    // A committed earlier install: its status line is rh's recorded text before the transaction.
    claudeTarget.install('global', {});
    const before = [readFileSync(rootTarget, 'utf8'), readFileSync(settingsTarget, 'utf8')];
    const gate = openHostConfigGate({ env });
    const hooks = join(home, '.codex/hooks.json');
    const transaction = beginInstallHostTransaction(installProfileTransactionPaths(env), env);
    gate.apply([{ path: join(home, '.claude.json'), backup: 'overrides-only', fragments: [{ owner: 'architecture', selector: 'mcpServers.codegraph', kind: 'add', strategy: jsonFragment, value: { command: 'codegraph' } }] }]);
    gate.apply([{ path: settings, fragments: [{ owner: 'core', selector: 'statusLine', kind: 'refresh', strategy: jsonFragment, value: { type: 'command', command: 'refreshed' } }] }]);
    gate.apply([{ path: hooks, fragments: [{ owner: 'core', selector: 'hooks.Stop[default]', kind: 'add', strategy: jsonFragment, value: buildManagedHooks('codex', env).Stop![0] }] }]);
    expect([readFileSync(rootTarget, 'utf8'), readFileSync(settingsTarget, 'utf8')]).not.toEqual(before);
    rollbackInstallHostTransaction(transaction);
    expect([readFileSync(rootTarget, 'utf8'), readFileSync(settingsTarget, 'utf8')]).toEqual(before);
    expect([lstatSync(join(home, '.claude.json')).isSymbolicLink(), lstatSync(settings).isSymbolicLink(), existsSync(join(home, '.codex'))]).toEqual([true, true, false]);
    const harness = join(home, '.repo-harness');
    const copies = readdirSync(harness, { recursive: true }).map(String).map((name) => join(harness, name))
      .filter((path) => lstatSync(path).isFile() && readFileSync(path, 'utf8').includes(secret));
    expect(copies).toEqual([]);
  } finally { rmSync(outside, { recursive: true, force: true }); }
}));

test('the hook adoption proves a tagged hook only under a route that a release wrote', () => withClaudeHome((home, settings) => {
  // The route comes from the command itself, so a released template with another route proves nothing.
  const entry = buildManagedHooks('claude', process.env).Stop![0]!;
  entry.hooks[0]!.command = entry.hooks[0]!.command.replace(' Stop --route default', ' Stop --route quality');
  writeFileSync(settings, JSON.stringify({ hooks: { Stop: [entry] } }, null, 2));
  expect(planReleasedHookAdoption(process.env)[0]!.adoption.fragments.map((fragment) => [fragment.selector, fragment.inserted])).toEqual([['hooks.Stop[quality]', '']]);
}));

test('refresh retires the old managed edit hook but preserves a user edit hook', () => withClaudeHome((_home, settings) => {
  const hooks = buildManagedHooks('claude', process.env);
  const edit = structuredClone(hooks.SessionStart![0]!);
  edit.matcher = 'Edit|Write';
  edit.hooks[0]!.command = edit.hooks[0]!.command.replace(' SessionStart --route default', ' PreToolUse --route edit');
  const user = { matcher: 'Edit', hooks: [{ type: 'command', command: 'echo user' }] };
  writeFileSync(settings, JSON.stringify({ hooks: { PreToolUse: [edit, user] } }, null, 2));
  adoptReleasedHooks(process.env);
  claudeTarget.install('global', {});
  expect(JSON.parse(readFileSync(settings, 'utf8')).hooks.PreToolUse).toEqual([...hooks.PreToolUse!, user]);
}));

test('the hook adoption accepts only exact released guard and marker combinations', () => {
  const currentMarker = '[ -f "$repo/.ai/harness/policy.json" ]';
  const bridgeMarker = '{ [ -f "$repo/.ai/harness/policy.json" ] || [ -f "$repo/.ai/harness/workflow-contract.json" ]; }';
  const formerMarker = '[ -f "$repo/.ai/harness/workflow-contract.json" ]';
  const cases = [
    { label: 'current guarded', transform: (command: string) => command, proved: true },
    { label: 'bridge guarded', transform: (command: string) => command.replace(currentMarker, bridgeMarker), proved: true },
    { label: 'current unguarded', transform: (command: string) => command.replace(/(^: repo-harness-managed-hook-v1; ).*?(repo=\$\()/, '$1$2'), proved: true },
    { label: 'former unguarded', transform: (command: string) => command.replace(/(^: repo-harness-managed-hook-v1; ).*?(repo=\$\()/, '$1$2').replace(currentMarker, formerMarker), proved: true },
    { label: 'hybrid guarded with former marker', transform: (command: string) => command.replace(currentMarker, formerMarker), proved: false },
  ] as const;
  for (const { label, transform, proved } of cases) {
    withClaudeHome((_home, settings) => {
      const managed = buildManagedHooks('claude', process.env);
      const question = structuredClone(managed.PreToolUse![0]!);
      question.matcher = 'AskUserQuestion';
      question.hooks[0]!.command = question.hooks[0]!.command.replace('repo=$(git', '[ "${REPO_HARNESS_SEAT-}" = orchestrator ] || exit 0; repo=$(git').replace('--route subagent', '--route question');
      const inbox = structuredClone(managed.UserPromptSubmit![0]!);
      question.hooks[0]!.command = transform(question.hooks[0]!.command);
      inbox.hooks[0]!.command = transform(inbox.hooks[0]!.command);
      writeFileSync(settings, JSON.stringify({ hooks: { PreToolUse: [question], UserPromptSubmit: [inbox] } }, null, 2));
      const [planned] = planReleasedHookAdoption(process.env, [settings]);
      expect(planned?.adoption.externalChange, label).toBe(!proved);
      for (const selector of ['hooks.PreToolUse[question]', 'hooks.UserPromptSubmit[inbox]']) {
        const fragment = planned!.adoption.fragments.find((entry) => entry.selector === selector)!;
        expect(fragment.inserted.length > 0, `${label}: ${selector}`).toBe(proved);
        expect(fragment.preimage !== undefined, `${label}: ${selector}`).toBe(proved);
      }
    });
  }
});

test('the hook adoption fails closed on an rh command inside a user hook entry', () => withClaudeHome((home, settings) => {
  const env = process.env;
  const managed = buildManagedHooks('claude', env).Stop![0]!.hooks[0]!;
  const original = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'user-stop-hook' }, managed] }] } });
  writeFileSync(settings, original);
  expect(() => adoptReleasedHooks(env)).toThrow('a hook entry in Stop holds a repo-harness command together with other commands. Move that command into its own entry, or delete it, then run rh again');
  expect(readFileSync(settings, 'utf8')).toBe(original);
}));

test('the upgrade floor refuses a host that still has an ownership store of an older release', () => {
  const change = { path: '/x', selector: 'statusLine', before: null, installed: '1' };
  const receipt = (path: string) => `${path} holds ownership records that the host-config ledger replaced`;
  const interrupted = (path: string) => `the "pending" block of ${path} holds an interrupted configuration change (restore each fragment from its value, then remove its entry from the block)`;
  for (const [file, content, refused] of [
    ['configuration-restore.json', { protocol: 1, changes: [{ ...change, active: true }] }, receipt],
    // The bridge release keeps an empty block after the user restored each fragment. A block with an entry still needs that restore.
    ['configuration-restore.json', { protocol: 1, changes: [], pending: { id: 'x', before: [] } }, null],
    ['configuration-restore.json', { protocol: 1, changes: [], pending: { id: 'x', before: [change] } }, interrupted],
    ['agent-fleet-user-managed.json', { protocol: 1, files: [] }, receipt],
    ['config/ledger.json', { protocol: 4 }, (path: string) => `${path} is protocol 4`],
    ['configuration-restore.json', { protocol: 1, changes: [{ ...change, active: false }] }, null],
  ] as const) fixture((home, env) => {
    const path = join(home, '.repo-harness', file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(content));
    if (refused === null) return expect(() => assertDirectUpgrade(env)).not.toThrow();
    // This host has no install state, so the bridge release first records one.
    expect(() => assertDirectUpgrade(env)).toThrow(`${refused(path)}, so this installation is older than 0.46.0. repo-harness ${PACKAGE_VERSION} changed nothing. `
      + `Preserve the existing host and project data. A fresh install in a clean host environment is required; no automatic migration is supported.`);
  });
  fixture((home, env) => {
    mkdirSync(join(home, '.repo-harness'));
    writeFileSync(configurationReceiptPath(home), '{"protocol":2}');
    expect(() => assertDirectUpgrade(env)).toThrow(`invalid configuration receipt: ${configurationReceiptPath(home)}`);
  });
});

test('refuses a receipt path symlink before any write', () => fixture((home, env) => {
  mkdirSync(join(home, '.repo-harness'));
  const victim = join(home, 'victim'); writeFileSync(victim, 'untouched');
  symlinkSync(victim, configurationReceiptPath(home));
  expect(() => assertDirectUpgrade(env)).toThrow();
  expect(readFileSync(victim, 'utf8')).toBe('untouched');
  expect(existsSync(join(home, '.repo-harness/config'))).toBe(false);
}));

test.skipIf(process.platform === 'win32')('issue 922 the account scope keeps global-runtime.lock', () => fixture((home, env) => {
  const global = globalRuntimeScope(env);
  expect(global).toEqual({ kind: 'global', root: home });
  expect(runtimeTransactionRoot(global)).toBe(join(home, '.repo-harness', 'transactions'));
  withRuntimeTransactionLock(global, (lock) => {
    expect(lock.lockPath).toBe(join(realpathSync(home), '.repo-harness/transactions/global-runtime.lock'));
  });
}));


test('candidate parent context accepts EPERM, rejects ESRCH and preserves unexpected probe errors', () => fixture((home) => {
  const lock = acquireRuntimeTransactionLock({ kind: 'global', root: home });
  try {
    const modulePath = join(import.meta.dir, '../../src/effects/locking/runtime-transaction-lock.ts');
    const result = Bun.spawnSync([process.execPath, '-e', `
      import { strict as assert } from 'assert';
      import { parentRuntimeTransactionContext } from ${JSON.stringify(modulePath)};
      const scope = { kind: 'global', root: ${JSON.stringify(home)} };
      const parent = ${JSON.stringify({ pid: process.pid, lockPath: lock.lockPath, ownerToken: lock.ownerToken })};
      for (const code of ['EPERM', 'ESRCH', 'EIO']) {
        const failure = Object.assign(new Error(code), { code });
        process.kill = () => { throw failure; };
        const create = () => parentRuntimeTransactionContext(scope, parent);
        if (code === 'EPERM') create().assertOwned();
        else if (code === 'ESRCH') assert.throws(create, /candidate parent no longer owns the global runtime lock/);
        else assert.throws(create, error => error === failure);
      }
    `], { stdout: 'pipe', stderr: 'pipe' });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  } finally { lock.release(); }
}));

test('installer rollback refuses a competing configuration writer before it can report success', async () => {
  const home = mkdtempSync(join(tmpdir(), 'configuration-rollback-lock-'));
  const env = { ...process.env, HOME: home, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' };
  const path = join(home, '.repo-harness/config.json');
  const modulePath = join(import.meta.dir, '../../src/effects/configuration/global-configuration.ts');
  const code = `import {mutateGlobalConfiguration} from ${JSON.stringify(modulePath)}; try { mutateGlobalConfiguration(process.env, (config) => ({ config: { ...config, security: { mode: 'relaxed' } }, value: undefined })); } catch (error) { console.error(error.code); process.exit(75); }`;
  const { beginInstallHostTransaction, rollbackInstallHostTransaction } = await import('../../src/cli/installer/install-profile');
  try {
    mkdirSync(join(home, '.repo-harness'));
    const original = JSON.stringify({ security: { mode: 'strict' } });
    writeFileSync(path, original);
    const lock = acquireRuntimeTransactionLock(globalRuntimeScope(env));
    try {
      const transaction = beginInstallHostTransaction([path], env, { runtimeLock: lock });
      const child = Bun.spawn([process.execPath, '-e', code], { env, stdout: 'pipe', stderr: 'pipe' });
      const stderr = await new Response(child.stderr).text();
      expect(await child.exited).toBe(75);
      expect(stderr).toContain('busy');
      expect(readFileSync(path, 'utf8')).toBe(original);
      lock.assertOwned();
      rollbackInstallHostTransaction(transaction);
      expect(readFileSync(path, 'utf8')).toBe(original);
    } finally { lock.release(); }
    const child = Bun.spawn([process.execPath, '-e', code], { env, stdout: 'pipe', stderr: 'pipe' });
    const stderr = await new Response(child.stderr).text();
    expect(await child.exited, stderr).toBe(0);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ security: { mode: 'relaxed' } });
  } finally { rmSync(home, { recursive: true, force: true }); }
});


test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('failed commit cleanup retains its lock and permits rollback', async () => {
  const home = mkdtempSync(join(tmpdir(), 'configuration-commit-cleanup-'));
  const env = { ...process.env, HOME: home, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' };
  const path = join(home, '.repo-harness/config.json');
  const { beginInstallHostTransaction, commitInstallHostTransaction, rollbackInstallHostTransaction } = await import('../../src/cli/installer/install-profile');
  let transaction: ReturnType<typeof beginInstallHostTransaction> | undefined;
  try {
    mkdirSync(join(home, '.repo-harness'));
    const original = JSON.stringify({ security: { mode: 'strict' } });
    writeFileSync(path, original);
    transaction = beginInstallHostTransaction([path], env);
    writeFileSync(path, JSON.stringify({ security: { mode: 'during-install' } }));
    chmodSync(transaction.backup_root, 0o500);
    try {
      expect(() => commitInstallHostTransaction(transaction!)).toThrow();
    } finally { if (existsSync(transaction.backup_root)) chmodSync(transaction.backup_root, 0o700); }
    const modulePath = join(import.meta.dir, '../../src/effects/configuration/global-configuration.ts');
    const child = Bun.spawn([process.execPath, '-e', `import {mutateGlobalConfiguration} from ${JSON.stringify(modulePath)}; try { mutateGlobalConfiguration(process.env, (config) => ({ config: { ...config, security: { mode: 'competing' } }, value: undefined })); } catch (error) { console.error(error.code); process.exit(75); }`], { env, stdout: 'pipe', stderr: 'pipe' });
    const stderr = await new Response(child.stderr).text();
    expect(await child.exited).toBe(75);
    expect(stderr).toContain('busy');
    rollbackInstallHostTransaction(transaction);
    transaction = undefined;
    expect(readFileSync(path, 'utf8')).toBe(original);
    const { mutateGlobalConfiguration } = await import('../../src/effects/configuration/global-configuration');
    mutateGlobalConfiguration(env, (config) => ({ config: { ...config, security: { mode: 'after-rollback' } }, value: undefined }));
    expect(JSON.parse(readFileSync(path, 'utf8')).security.mode).toBe('after-rollback');
  } finally {
    if (transaction && existsSync(transaction.backup_root)) {
      chmodSync(transaction.backup_root, 0o700);
      rollbackInstallHostTransaction(transaction);
    }
    rmSync(home, { recursive: true, force: true });
  }
});

test('configuration writes preserve sibling sections and reject invalid input or foreign lock contexts', async () => {
  const { ensureGlobalArchitectureProjection } = await import('../../src/cli/commands/architecture-configuration');
  const { applyAgentsSettings } = await import('../../src/effects/configuration/agents-configuration');
  const { globalConfigurationWriter, readGlobalConfiguration, mutateGlobalConfiguration } = await import('../../src/effects/configuration/global-configuration');
  fixture((home, env) => {
    const path = join(home, '.repo-harness/config.json');
    mkdirSync(join(home, '.repo-harness'));
    writeFileSync(path, JSON.stringify({ security: { mode: 'strict' } }));
    expect(ensureGlobalArchitectureProjection(env, globalConfigurationWriter(env)).status).toBe('ok');
    const before = readGlobalConfiguration(env);
    // A review use is a valid agents write; a new docs use is refused while no runtime has verified docs isolation.
    applyAgentsSettings({ expected_revision: before.revision, changes: [{ runtime: 'codex', enabled: true, uses: ['review'] }] }, ['codex'], env);
    const result = readGlobalConfiguration(env);
    expect(result.config).toMatchObject({ security: { mode: 'strict' }, architecture: { projection_provider: 'archctx' }, agents: { enabled: ['codex'], uses: { review: ['codex'] } } });
    expect(() => applyAgentsSettings({ expected_revision: before.revision, changes: [] }, ['codex'], env)).toThrow('changed after it was read');
    expect(readGlobalConfiguration(env).revision).toBe(result.revision);
    expect(() => mutateGlobalConfiguration(env, () => ({ config: {}, value: undefined }), {
      runtimeLock: { scope: globalRuntimeScope(env), assertOwned() {} },
    })).toThrow('does not own this scope');
    expect(readGlobalConfiguration(env).revision).toBe(result.revision);
    writeFileSync(path, '{invalid');
    expect(() => mutateGlobalConfiguration(env, () => ({ config: {}, value: undefined }))).toThrow('not a valid JSON object');
    expect(readFileSync(path, 'utf8')).toBe('{invalid');
  });
});


test.skipIf(process.platform !== 'win32')('Windows explicit configuration targets share the account lock', async () => {
  const { mutateGlobalConfiguration } = await import('../../src/effects/configuration/global-configuration');
  const write = (env: NodeJS.ProcessEnv, mode: string) => mutateGlobalConfiguration(env, (config) => ({ config: { ...config, security: { mode } }, value: undefined }));
  fixture((home) => {
    const firstHome = join(home, 'first');
    const secondHome = join(home, 'second');
    mkdirSync(firstHome); mkdirSync(secondHome);
    const first = { HOME: firstHome }, second = { HOME: secondHome };
    expect(globalRuntimeScope(first)).toEqual(globalRuntimeScope(second));
    const lock = acquireRuntimeTransactionLock(globalRuntimeScope(first));
    try {
      expect(() => write(second, 'locked')).toThrow('runtime transaction');
      expect(existsSync(join(firstHome, '.repo-harness/config.json'))).toBe(false);
      expect(existsSync(join(secondHome, '.repo-harness/config.json'))).toBe(false);
    } finally { lock.release(); }
    const result = write(second, 'unlocked');
    expect(result.path).toBe(join(secondHome, '.repo-harness/config.json'));
    expect(JSON.parse(readFileSync(result.path, 'utf8')).security.mode).toBe('unlocked');
    expect(existsSync(join(firstHome, '.repo-harness/config.json'))).toBe(false);
  });
});
