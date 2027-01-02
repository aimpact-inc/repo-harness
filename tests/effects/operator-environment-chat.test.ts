import { runOperatorWrite } from '../../src/effects/operator/write-run';
import { SETUP_REPAIR_PATH,decodeSetupRepairResult,setupRepairPmMessage } from '../../src/core/setup/repair';
import { activateFreshAuditFixture,readOperatorAuditRecords } from '../helpers/read-operator-audit';
import { publicEnvironmentChatText, localEnvironmentChatText } from '../../src/core/security/chat-text';
import { afterEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import {
  checkEnvironmentDocContent,
  decodeEnvironmentChatAccepted,
  decodeEnvironmentChatMessageRequest,
  decodeEnvironmentChatView,
  decodeEnvironmentChatHistory,
  decodeEnvironmentChatDraftScope,
  ENVIRONMENT_CHAT_RUNTIME_IDS,
  ENVIRONMENT_CHAT_TEXT_MAX_CHARS,
  ENVIRONMENT_DOC_ZONES,
  environmentChatClaudeLaunchArgs,
  environmentRecheckState,
  environmentFixedChecks,
  environmentRepairPlan,
  environmentRepairPrefill,
  mergeEnvironmentDocKeys,
  placeEnvironmentDoc,
  type EnvironmentChatToolV1,
} from '../../src/core/operator/environment-chat';
import { checkSeatTiers } from '../../src/cli/commands/doctor';
import { buildSetupCheck } from '../../src/cli/commands/setup-check';
import { projectSetupBuild } from '../../src/cli/commands/setup-snapshot';
import { CLI_PORTS } from '../../src/cli/index';
import { buildManagedHooks } from '../../src/cli/installer/managed-entries';
import { sha256Prefixed } from '../../src/core/evidence/sha256';
import { decodeSetupSnapshot, unavailableSetupSnapshot } from '../../src/core/setup/decode';
import type { SetupCheck, SetupSnapshotV4 } from '../../src/core/setup/types';
import { claudeEnvironmentChatRuntime, createEnvironmentChatHost, type EnvironmentChatRuntimePort } from '../../src/effects/operator/environment-chat-host';
import { environmentChatTools, pendingSeatTiersTurn, slashPath, type EnvironmentChatToolPorts, type EnvironmentChatTurnLedger } from '../../src/effects/operator/environment-chat-tools';
import { sharedSettingsRefusal } from '../../src/effects/operator/global-cli';
import { openRestrictedClaudeSession, type ClaudeMcpServer, type ClaudeSessionOptions } from '../../src/effects/operator/restricted-claude-session';
import { startOperatorServer, type OperatorServerHandle } from '../../src/effects/operator/server';
import { operatorAuditPath } from '../../src/effects/operator/write-audit';
import { processExists } from '../../src/effects/process-group-termination';
import { version as PACKAGE_VERSION } from '../../package.json';
import { seedGlobalPackageFixture } from '../helpers/install-ownership';
import { FIXED_SEATS } from '../helpers/seat-config-fixture';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function temporary(prefix: string): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanups.push(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

const REPAIR: SetupCheck = { id: 'status.adapter.claude', status: 'needs_agent', title: 'Claude adapter', detail: 'missing', command: 'rh install --target claude --location global' };
const INIT: SetupCheck = { id: 'doctor.repo-init', status: 'needs_agent', title: 'Repository adapter', detail: 'missing', command: 'rh init --repo example' };
const WARN: SetupCheck = { id: 'doctor.skill-projection', status: 'warn', title: 'Skill projection', detail: 'drift', command: null };

function snapshot(checks: readonly SetupCheck[], collectedAt = '2026-12-10T00:00:00.000Z'): SetupSnapshotV4 {
  const hosts = ['claude', 'codex', 'pi', 'antigravity'].map(host => ({
    host, reported: false, adapter_check: null, detected: null, adapter: null, cli_version: null, ...(host === 'pi' ? { package_check: null } : {}),
  }));
  return decodeSetupSnapshot({
    ...unavailableSetupSnapshot(), status: 'ready', reason: null, collected_at: collectedAt, setup_status: 'attention',
    summary: { ok: 0, warn: 1, fail: 0, na: 0, needs_agent: checks.length }, hosts, checks,
  });
}

describe('environment chat contract', () => {
  test('the message decoder is closed and binds action_id to the repair prefill', () => {
    const sessionId = randomUUID();
    expect(decodeEnvironmentChatMessageRequest({ runtime: 'claude', text: 'fix it', source: 'typed' }))
      .toEqual({ session_id: null, runtime: 'claude', model: null, text: 'fix it', source: 'typed', action_id: null });
    expect(decodeEnvironmentChatMessageRequest({ runtime: 'claude', model: 'haiku', text: 'fix it', source: 'typed' }).model).toBe('haiku');
    expect(decodeEnvironmentChatMessageRequest({ session_id: sessionId, text: 'go', source: 'repair_prefill', action_id: REPAIR.id }).action_id).toBe(REPAIR.id);
    for (const fields of [
      { text: 'x', source: 'typed' },
      { session_id: sessionId, runtime: 'claude', text: 'x', source: 'typed' },
      { runtime: 'claude', text: '   ', source: 'typed' },
      { runtime: 'claude', text: 'bell\u0007', source: 'typed' },
      { runtime: 'claude', text: 'x', source: 'repair_prefill' },
      { runtime: 'claude', text: 'x', source: 'typed', action_id: REPAIR.id },
      { runtime: 'claude', text: 'x', source: 'auto' },
      { runtime: 'claude', text: 'x', source: 'typed', extra: 1 },
      { session_id: 'not-a-uuid', text: 'x', source: 'typed' },
      { runtime: 'claude', model: '--dangerously-skip-permissions', text: 'x', source: 'typed' },
      { session_id: sessionId, model: 'haiku', text: 'x', source: 'typed' },
    ]) expect(() => decodeEnvironmentChatMessageRequest(fields)).toThrow('environment_chat_request_invalid');
  });

  test('only claude is restrictable, and its launch arguments carry no permission bypass', () => {
    expect([...ENVIRONMENT_CHAT_RUNTIME_IDS]).toEqual(['claude']);
    const args = environmentChatClaudeLaunchArgs();
    expect(args).toEqual(['--tools', '', '--permission-mode', 'dontAsk', '--allowed-tools', 'mcp__rh_environment']);
    expect(args.some(arg => /dangerously|bypass|skip-permissions/u.test(arg))).toBe(false);
  });

  test('the public text keeps home paths as ~ paths and masks every other absolute path and secret', () => {
    const home = '/Users/someone';
    const text = publicEnvironmentChatText(`Wrote /Users/someone/.claude/settings.json and read /etc/hosts with ghp_${'a'.repeat(36)}`, home);
    expect(text).toContain('~/.claude/settings.json');
    expect(text).toContain('[private path]');
    expect(text).not.toContain('/Users/someone');
    expect(text).not.toContain('/etc/hosts');
    expect(text).not.toContain('a'.repeat(36));
    expect(publicEnvironmentChatText('/Users/someoneelse/x', home)).toBe('[private path]');
    for (const secret of ['--token hunter2', '--password=hunter2', "--api-key 'hunter2 x'", '--token "hunter2 x"', String.raw`--auth-token \"hunter2 x\"`]) {
      expect(publicEnvironmentChatText(`notify ${secret} --quiet`, home)).toMatch(/^notify --[a-z-]+[= ]\[REDACTED\] --quiet$/u);
    }
    for (const header of ['-H "x-api-key: hunter2"', "--header 'X-Auth-Token:hunter2'", '-H "Authorization: token hunter2"', String.raw`-H \"x-api-key: hunter2\"`,
      '-sH "x-api-key: hunter2"', "-H $'X-Auth-Key: hunter2'", '-H "X-Access-Key: hunter2"', '-H "Authorization: hunter2"', '-H x-api-key:hunter2',
      '-H "X-Auth-Token: Bearer hunter2"', '-H "x-api-key: Basic hunter2"', '-4H "X-Authorization: hunter2"', '--proxy-header "X-PAT: hunter2"',
      '-H \\\n  "X-AuthToken: hunter2"']) {
      expect(publicEnvironmentChatText(`curl ${header} "$URL"`, home)).toBe(`curl ${header.replace('hunter2', '[REDACTED]')} "$URL"`);
    }
    for (const [header, masked] of [
      ['-H "Authorization: ApiKey hunter2"', '-H "Authorization: [REDACTED]"'],
      ['-H "x-api-key:  hunter2 hunter2"', '-H "x-api-key:  [REDACTED]"'],
      [String.raw`-H "x-api-key: a\"hunter2"`, '-H "x-api-key: [REDACTED]"'],
      ['-H "x-api-key: ${KEY:-hunter2}"', '-H "x-api-key: [REDACTED]"'],
      ['-H "X-Auth-Token: Bearer Basic hunter2"', '-H "X-Auth-Token: Bearer [REDACTED]"'],
      ['-H x-api-key:"hunter2"', '-H x-api-key:[REDACTED]'],
      ['-H "x-api-key":hunter2', '-H "x-api-key":[REDACTED]'],
      ['-H "x-api-key: "hunter2', '-H "x-api-key: [REDACTED]"'],
      ["-H 'x-api-key: '\"hunter2\"", "-H 'x-api-key: [REDACTED]'"],
      [String.raw`-H x-api-key:\ "hunter2"`, '-H x-api-key:[REDACTED]'],
      ['-H "X-Auth: Bearer hunter2" -H x-api-key:hunter2', '-H "X-Auth: Bearer [REDACTED]" -H x-api-key:[REDACTED]'],
      [String.raw`-H x-api-key:\ hunter2`, '-H x-api-key:[REDACTED]'],
    ] as const) expect(publicEnvironmentChatText(`curl ${header} "$URL"`, home)).toBe(`curl ${masked} "$URL"`);
    for (const plain of ['curl -H "x-api-key: $KEY" "$URL"', 'curl -H "Authorization: token ${KEY}" "$URL"', 'curl -H "X-Auth-Token: Bearer $(cat key)" "$URL"', 'curl -H x-api-key:"$KEY" "$URL"', 'curl -H "Content-Type: application/json" "$URL"']) {
      expect(publicEnvironmentChatText(plain, home)).toBe(plain);
    }
    // A header mask does not make a text readable that the shared rules withhold.
    expect(publicEnvironmentChatText('curl "$URL" -H "X-Auth: Bearer hunter2" -H X-TOKEN:example_value\n', home)).toBe('[withheld]');
    for (const command of ['curl -H "X-Auth-Token: Bearer hunter2"', "curl -H 'x-api-key: hunter2'", 'curl -H x-api-key:hunter2', 'curl -H x-api-key:"hunter2"']) {
      const shown = publicEnvironmentChatText(JSON.stringify({ command, timeout: 5 }), home);
      expect(shown).not.toContain('hunter2');
      expect(JSON.parse(shown)).toMatchObject({ timeout: 5 });
    }
    // Each JSON level and each nested shell puts more backslashes and quotes before a value.
    const quoted = (command: string) => `'${command.replaceAll("'", String.raw`'\''`)}'`;
    const nested = ['-H ', '--header ', '--header='].flatMap(flag => ['"x-api-key: hunter2"', "'X-Auth-Token: Bearer hunter2'", 'x-api-key:hunter2'].flatMap(header => {
      const command = `curl ${flag}${header} -H "Accept: a" u`;
      const once = [`bash -c ${JSON.stringify(command)}`, `bash -c ${quoted(command)}`];
      return [command, ...once, ...once.flatMap(shell => [`sh -c ${JSON.stringify(shell)}`, `sh -c ${quoted(shell)}`])];
    }));
    for (const command of [...nested, `bash -c 'curl -H '"'"'x-api-key: hunter2'"'"' u'`, 'curl -H \\\n "x-api-key: hunter2" u',
      'curl -H x-api-key:\\ "hunter2" u', 'bash -c "notify --token \\"hunter2 hunter2\\" --quiet"']) {
      for (const shown of [command, JSON.stringify({ command }), JSON.stringify(JSON.stringify({ command }))].map(text => publicEnvironmentChatText(text, home))) {
        expect(shown).not.toContain('hunter2');
        expect(shown).toMatch(/\[REDACTED\].*(?: u|--quiet)/u);
      }
    }
    // A nested command that ends with a quoted header does not hide the start of the next header.
    for (const shell of nested.filter(command => command.startsWith('bash'))) {
      for (const next of ['-H "X-Auth: hunter2 b"', "--header 'Cookie: s=hunter2'", '-qfsSL4giNH "x-api-key: hunter2"', '-H \\\n  "X-Auth: hunter2"']) {
        const last = shell.replace(' -H \\"Accept: a\\" u', '').replace(' -H "Accept: a" u', '');
        expect(last).not.toBe(shell);
        for (const text of [`${last} ${next}`, JSON.stringify({ command: `${last} ${next}` })]) expect(publicEnvironmentChatText(text, home)).not.toContain('hunter2');
      }
    }
    const mixed = 'bash -c "curl u -H \\"x-api-key: $KEY\\"" && curl --header "x-api-key: hunter2" u';
    const lines = ['-H', '\t-H', '\t--header\t'].map(flag => `curl u \\\n${flag} "x-api-key: hunter2" \\\n--token hunter2`);
    for (const command of [mixed, ...lines, 'curl -H " x-api-key: hunter2" u', 'curl -H "x-api-key:\\\n hunter2" u',
      // A secret flag does not hide the start of the next header.
      ...["notify --token 'hunter2 hunter2'", "curl -H 'x-api-key: hunter2' --password 'hunter2' u"].map(command => `sh -c ${quoted(command)}`),
      "wget --password 'hunter2\\' --header 'x-api-key: hunter2' u", `bash -c 'notify --token "'hunter2'" --quiet'`, `notify --token "" --header "x-api-key: hunter2" u`]) {
      for (const text of [command, JSON.stringify({ command })]) expect(publicEnvironmentChatText(text, home)).not.toContain('hunter2');
    }
    // `$'...'` can hold an escaped `'`. A value in single quotes is not a variable. A backslash can make a quote a part of the value.
    for (const command of ["curl -H $'x-api-key: a\\' hunter2' u", "notify --token $'a\\' hunter2' u", "notify --password '$hunter2' --quiet", "notify --password='$hunter2' u",
      "notify --password '[hunter2]' u", "notify --password '<hunter2>' u", 'notify --token "a\\"hunter2" u', 'curl -H "x-api-key: a\\"b hunter2" u',
      String.raw`sh -c 'curl -H x-api-key:'\''a'\'' --password '\''hunter2\'\'''`, `curl -H "x-api-key: a"']hunter2 b' u`, "curl -H 'x-api-key: $hunter2\\' u",
      'curl -H "x-api-key: [hunter2\\"]" u', String.raw`curl -H 'x-api-key: a'\''hunter2'\'' hunter2' u`, 'notify --token `cat hunter2 b`']) {
      for (const text of [command, `bash -c ${JSON.stringify(command)}`].flatMap(text => [text, JSON.stringify({ command: text })])) {
        expect(publicEnvironmentChatText(text, home)).not.toContain('hunter2');
      }
    }
    const readable = ['notify --token "$TOKEN" --quiet', 'curl -H "x-api-key: $KEY" u'].flatMap(command => [command, `bash -c ${JSON.stringify(command)}`, `bash -c ${quoted(command)}`]);
    for (const text of [...readable, ...readable.filter(command => command.includes('$KEY')).map(command => JSON.stringify({ command }))]) {
      expect(publicEnvironmentChatText(text, home)).toBe(text);
    }
    // The scan adds to the first rules and to the shared rules. It does not take the place of a match of theirs.
    for (const text of [`curl -H "X-Auth: $(cat a | head -n 1)" -d '{\n"a": 1\n}' -u user:hunter2 u`, 'wget --password "Token [hunter2]" u', 'wget --passphrase "basic <hunter2>" u',
      'wget --password "\u2028hunter2" u', `\u{1F600}\u{1F600} bash -c "curl -H \\"x-api-key: hunter2\\" u"`, 'curl -H "x-api-key: a\u2029hunter2" u', `curl -${'s'.repeat(65)}H "x-api-key: hunter2" u`,
      `notify --token 'a -b\n-----BEGIN PRIVATE KEY-----\nhunter2\n-----END PRIVATE KEY-----'`]) expect(publicEnvironmentChatText(text, home)).not.toContain('hunter2');
    for (const text of ['{"args":["wget","--password","","u"]}', '{"args":["-H","x-api-key:","--token","","u"]}']) expect(publicEnvironmentChatText(text, home)).toBe(text);
    expect(publicEnvironmentChatText('{"args":["--ask-password","--header","x-api-key: hunter2","--password","hunter2","u"]}', home))
      .toBe('{"args":["--ask-password","--header","x-api-key: [REDACTED]","--password","[REDACTED]","u"]}');
    expect(publicEnvironmentChatText('{"args":["--header", "x-api-key: hunter2","-H","X-Auth: $KEY"],"timeout":5}', home))
      .toBe('{"args":["--header", "x-api-key: [REDACTED]","-H","X-Auth: $KEY"],"timeout":5}');
    // A value that ends in a nested command keeps the JSON text after it.
    expect(publicEnvironmentChatText(JSON.stringify({ command: 'bash -c "curl -H \\"x-api-key: hunter2\\""', timeout: 5 }), home))
      .toBe(JSON.stringify({ command: 'bash -c "curl -H \\"x-api-key: [REDACTED]\\""', timeout: 5 }));
    expect(publicEnvironmentChatText('notify --token "$TOKEN" --token <token> --token-file a', home)).toBe('notify --token "$TOKEN" --token <token> --token-file a');
  });

  test('the local view preserves ordinary references; strict tool text and credential boundaries stay separate', () => {
    const turn = (fields: Record<string, unknown> = {}) => ({
      turn_id: randomUUID(), source: 'typed', action_id: null, prompt: 'p', state: 'completed', reply: 'r', tools: [], recheck: null, ...fields,
    });
    const view = (turns: unknown[], active: string | null = null) => ({ protocol: 1, kind: 'repo-harness.environment-chat', session_id: randomUUID(), runtime: 'claude', active_turn: active, pending_seat_tiers_turn: null, turns });
    expect(decodeEnvironmentChatView(view([turn({ reply: 'see ~/.repo-harness/config.json' })])).turns).toHaveLength(1);
    const local='GET /api/v1/environment/chat/example and https://docs.example.com/guide?view=diff#overview · /Users/someone/repo/a.ts · C:\\Users\\someone\\repo · 123e4567-e89b-12d3-a456-426614174000';
    expect(localEnvironmentChatText(local)).toBe(local);
    expect(decodeEnvironmentChatView(view([turn({ prompt:local, reply:local })])).turns[0]).toMatchObject({prompt:local, reply:local});
    const strict=publicEnvironmentChatText(local,'/Users/someone');
    for(const hidden of ['/api/v1/environment/chat/example','docs.example.com','/Users/someone','C:\\Users'])expect(strict).not.toContain(hidden);
    expect(strict).toContain('~/repo/a.ts');
    const unsafe='GET /etc/passwd https://github.com/user/repo?token=private-value https://user:password@github.com/user/repo https://example.com/callback#access_token=fragment-private';
    const shown=localEnvironmentChatText(unsafe);
    expect(shown).toContain('/etc/passwd');
    for(const token of ['private-value','password@','fragment-private'])expect(shown).not.toContain(token);
    expect(()=>decodeEnvironmentChatView(view([turn({reply:unsafe})]))).toThrow('environment_chat_invalid');
    const extraToken=`glpat-${'a'.repeat(30)}`;
    expect(localEnvironmentChatText(`https://example.com/${extraToken}`)).toBe('https://example.com/[REDACTED]');
    expect(()=>decodeEnvironmentChatView(view([turn({reply:extraToken})]))).toThrow('environment_chat_invalid');
    expect(localEnvironmentChatText('curl -H "X-Auth-Token: Bearer synthetic-value" "$URL" --token hunter2')).not.toMatch(/synthetic-value|hunter2/u);

    expect(() => decodeEnvironmentChatView(view([turn({ prompt: `token ghp_${'b'.repeat(36)}` })]))).toThrow('environment_chat_invalid');
    expect(() => decodeEnvironmentChatView(view([turn({ tools: [{ name: 'write_config_file', category: 'write', state: 'ok', file: '/Users/x/.claude/settings.json', refusal: null }] })]))).toThrow('environment_chat_invalid');
    const old = turn({source:'repair_prefill',action_id:REPAIR.id,recheck:{action_id:REPAIR.id,state:'passed'}});
    const oldReceipt=decodeEnvironmentChatView(view([old])).turns[0]!.recheck!;
    expect(oldReceipt.collected_at).toBeNull();
    for(const recheck of [{action_id:REPAIR.id,state:'passed',collected_at:'not-a-date'},
      {action_id:REPAIR.id,state:'unavailable',collected_at:'2026-12-10T00:00:00Z'}]){
      expect(()=>decodeEnvironmentChatView(view([{...old,recheck}]))).toThrow('environment_chat_invalid');
    }
    expect([...environmentFixedChecks(new Map([[REPAIR.id,oldReceipt]]),'2026-12-10T00:00:00Z')]).toEqual([]);
    const running = [turn({ state: 'running' }), turn({ state: 'running' })];
    expect(() => decodeEnvironmentChatView(view(running, (running[0] as { turn_id: string }).turn_id))).toThrow('environment_chat_invalid');
    expect(() => decodeEnvironmentChatView({ ...view([]), runtime: 'codex' })).toThrow('environment_chat_invalid');
    const proposal = turn({ reply: 'Please confirm the table', tools: [{ name: 'preview_seat_tiers', category: 'read', state: 'ok', file: null, refusal: null }] });
    const proposedId = (proposal as { turn_id: string }).turn_id;
    expect(decodeEnvironmentChatView({ ...view([proposal]), pending_seat_tiers_turn: proposedId }).pending_seat_tiers_turn).toBe(proposedId);
    expect(() => decodeEnvironmentChatView({ ...view([proposal]), pending_seat_tiers_turn: randomUUID() })).toThrow('environment_chat_invalid');
  });

  test('a recheck passes only when a ready snapshot no longer lists the check', () => {
    expect(environmentRecheckState(REPAIR.id, snapshot([REPAIR]))).toBe('still_failing');
    expect(environmentRecheckState(REPAIR.id, snapshot([WARN]))).toBe('passed');
    expect(environmentRecheckState(REPAIR.id, null)).toBe('unavailable');
    expect(environmentRecheckState(REPAIR.id, unavailableSetupSnapshot('setup_check_failed'))).toBe('unavailable');
  });

  test('consecutive passed observations cannot hide a newer failure or miss a later pass',()=>{
    const at=(minutes:number)=>new Date(Date.UTC(2026,11,10,10,minutes)).toISOString();
    const pass=(collected_at:string|null)=>new Map([[REPAIR.id,{action_id:REPAIR.id,state:'passed' as const,collected_at}]]);
    expect([...environmentFixedChecks(pass(at(5)),at(0))]).toEqual([REPAIR.id]);
    expect([...environmentFixedChecks(pass(at(5)),at(10))]).toEqual([]);
    expect([...environmentFixedChecks(pass(at(15)),at(10))]).toEqual([REPAIR.id]);
    expect([...environmentFixedChecks(pass(at(10)),at(10))]).toEqual([]);
    expect([...environmentFixedChecks(pass(null),at(0))]).toEqual([]);
  });
  test('repair commands run with fixed argv; repository, credential and deletion commands come back for the user', () => {
    expect(environmentRepairPlan('rh install --target claude --location global')).toEqual({ kind: 'run', argv: ['install', '--target', 'claude', '--location', 'global'] });
    expect(environmentRepairPlan('rh install --target both')).toEqual({ kind: 'run', argv: ['install', '--target', 'both'] });
    expect(environmentRepairPlan('rh init --repo /tmp/x')).toEqual({ kind: 'command_only', reason: 'not_allowed' });
    expect(environmentRepairPlan('claude auth login')).toEqual({ kind: 'command_only', reason: 'hard_boundary' });
    expect(environmentRepairPlan('rm -rf ~/.codex')).toEqual({ kind: 'command_only', reason: 'hard_boundary' });
    expect(environmentRepairPlan('rh install --target claude --location global; rm -rf ~')).toEqual({ kind: 'command_only', reason: 'hard_boundary' });
    expect(environmentRepairPlan(null)).toEqual({ kind: 'command_only', reason: 'no_command' });
  });

  test('the repair prefill names the issue, the expected state and the command, and the message decoder accepts it', () => {
    const labels = { issue: 'Issue', expected: 'Expected', command: 'Command', expected_text: 'the check passes' };
    const text = environmentRepairPrefill({ title: 'Hooks drift', detail: 'line one\r\nline\x1b two\t', command: 'rh install --target claude --location global' }, labels);
    expect(text).toBe('Issue: Hooks drift\nline one\nline  two\nExpected: the check passes\nCommand: rh install --target claude --location global');
    expect(decodeEnvironmentChatMessageRequest({ runtime: 'claude', text, source: 'repair_prefill', action_id: 'status.hooks' }).text).toBe(text);
    expect(environmentRepairPrefill({ title: 'No command', detail: '', command: null }, labels)).toBe('Issue: No command\nExpected: the check passes');
  });
});

describe('environment chat doc whitelist', () => {
  const home = '/home/someone';
  const place = (requested: string, overrides: Partial<Parameters<typeof placeEnvironmentDoc>[0]> = {}) => {
    const relative = requested.startsWith('~/') ? requested.slice(2) : requested.slice(home.length + 1);
    return placeEnvironmentDoc({ home, requested, resolved: `${home}/${relative}`, code_roots: [], in_git_work_tree: false, ...overrides });
  };

  test('allows rh install state and each runtime hook and skill file', () => {
    for (const path of ['~/.repo-harness/config.json', '~/.claude/settings.json', '~/.claude/skills/a/SKILL.md', '~/.claude/hooks/x.sh',
      '~/.codex/hooks.json', '~/.codex/skills/a/SKILL.md', '~/.agents/skills/a/SKILL.md', '~/.pi/agent/skills/a/SKILL.md', `${home}/.claude/skills/b/SKILL.md`]) {
      const result = place(path);
      expect(result.ok ? result.display : result.code).toBe(path.startsWith('~/') ? path : `~${path.slice(home.length)}`);
    }
  });

  test('refuses paths outside the whitelist, rh operator state, credential files and links that leave the place', () => {
    expect(place('~/.ssh/config')).toEqual({ ok: false, code: 'outside_whitelist' });
    expect(place('~/.repo-harness/Config.json')).toEqual({ ok: false, code: 'outside_whitelist' });
    expect(place('~/.claude.json')).toEqual({ ok: false, code: 'outside_whitelist' });
    expect(place('~/.codex/config.toml')).toEqual({ ok: false, code: 'outside_whitelist' });
    expect(place('~/.claude/skills')).toEqual({ ok: false, code: 'outside_whitelist' });
    expect(place('/etc/hosts', { resolved: '/etc/hosts' })).toEqual({ ok: false, code: 'outside_whitelist' });
    expect(place('~/.claude/../.ssh/id_rsa')).toEqual({ ok: false, code: 'path_invalid' });
    expect(place('relative/path')).toEqual({ ok: false, code: 'path_invalid' });
    expect(place('~/.repo-harness/operator/audit.jsonl')).toEqual({ ok: false, code: 'operator_state' });
    expect(place('~/.repo-harness/credentials.json')).toEqual({ ok: false, code: 'credential_file' });
    expect(place('~/.claude/skills/a/.env')).toEqual({ ok: false, code: 'credential_file' });
    expect(place('~/.claude/skills/a/SKILL.md', { resolved: `${home}/work/repo/SKILL.md` })).toEqual({ ok: false, code: 'outside_whitelist' });
  });

  test('refuses every write in a code repository', () => {
    expect(place('~/.claude/skills/a/SKILL.md', { in_git_work_tree: true })).toEqual({ ok: false, code: 'code_repository' });
    expect(place('~/.repo-harness/repos/x/notes.md', { code_roots: [`${home}/.repo-harness/repos`] })).toEqual({ ok: false, code: 'code_repository' });
  });

  test('reads a Windows home in / form: the host turns native separators into /', () => {
    expect(slashPath('C:\\Users\\someone\\.claude\\settings.json', '\\')).toBe('C:/Users/someone/.claude/settings.json');
    expect(slashPath('/home/someone/a\\b', '/')).toBe('/home/someone/a\\b');
    const windows = 'C:/Users/someone';
    const at = (requested: string, resolved: string) => placeEnvironmentDoc({ home: windows, requested, resolved, code_roots: [], in_git_work_tree: false });
    expect(at('~/.claude/settings.json', `${windows}/.claude/settings.json`)).toMatchObject({ ok: true, display: '~/.claude/settings.json', relative: '.claude/settings.json' });
    expect(at(`${windows}/.claude/skills/a/SKILL.md`, `${windows}/.claude/skills/a/SKILL.md`)).toMatchObject({ ok: true, display: '~/.claude/skills/a/SKILL.md' });
    expect(at('D:/tools/settings.json', 'D:/tools/settings.json')).toEqual({ ok: false, code: 'outside_whitelist' });
    expect(at('~/.claude/settings.json', 'D:/elsewhere/settings.json')).toEqual({ ok: false, code: 'outside_whitelist' });
    expect(placeEnvironmentDoc({ home: 'C:/Users/someone', requested: '~/.claude/skills/a/SKILL.md', resolved: 'C:/Users/someone/.claude/skills/a/SKILL.md', code_roots: ['C:/Users/someone/.claude/skills'], in_git_work_tree: false }))
      .toEqual({ ok: false, code: 'code_repository' });
    expect(placeEnvironmentDoc({ home: 'Users/someone', requested: '~/.claude/settings.json', resolved: 'Users/someone/.claude/settings.json', code_roots: [], in_git_work_tree: false }))
      .toEqual({ ok: false, code: 'path_invalid' });
  });

  test('a key update keeps every other key on disk; only hooks may change in claude settings', () => {
    const settings = ENVIRONMENT_DOC_ZONES.find(zone => zone.id === 'claude_settings')!;
    const before = JSON.stringify({ env: { MY_TOOL: '/opt/tools/helper' }, permissions: { allow: ['Read'] }, hooks: {} }, null, 4);
    const hooks = { Stop: [{ hooks: [{ type: 'command', command: 'repo-harness-hook stop' }] }] };
    const merged = mergeEnvironmentDocKeys(settings, before, { hooks });
    expect(merged).toEqual({ ok: true, content: `${JSON.stringify({ env: { MY_TOOL: '/opt/tools/helper' }, permissions: { allow: ['Read'] }, hooks }, null, 4)}\n` });
    expect(mergeEnvironmentDocKeys(settings, null, { hooks })).toEqual({ ok: true, content: `${JSON.stringify({ hooks }, null, 2)}\n` });
    expect(mergeEnvironmentDocKeys(settings, before, { permissions: { allow: ['Bash'] } })).toEqual({ ok: false, code: 'json_key_not_allowed' });
    expect(mergeEnvironmentDocKeys(settings, before, { hooks, env: {} })).toEqual({ ok: false, code: 'json_key_not_allowed' });
    expect(mergeEnvironmentDocKeys(settings, before, {})).toEqual({ ok: false, code: 'json_invalid' });
    expect(mergeEnvironmentDocKeys(settings, before, [hooks])).toEqual({ ok: false, code: 'json_invalid' });
    expect(mergeEnvironmentDocKeys(settings, 'not json', { hooks })).toEqual({ ok: false, code: 'json_invalid' });
    expect(mergeEnvironmentDocKeys(settings, before, { hooks: { Stop: [{ hooks: [{ type: 'command', command: '[private path] stop' }] }] } })).toEqual({ ok: false, code: 'content_has_redaction' });
    const skills = ENVIRONMENT_DOC_ZONES.find(zone => zone.id === 'claude_skills')!;
    expect(mergeEnvironmentDocKeys(skills, null, { hooks })).toEqual({ ok: false, code: 'json_key_not_allowed' });
  });

  test('a write may not add a read mask to the file', () => {
    const skills = ENVIRONMENT_DOC_ZONES.find(zone => zone.id === 'claude_skills')!;
    expect(checkEnvironmentDocContent(skills, null, 'run [private path]/helper')).toBe('content_has_redaction');
    expect(checkEnvironmentDocContent(skills, null, 'token [withheld]')).toBe('content_has_redaction');
    expect(checkEnvironmentDocContent(skills, null, 'key sk-[REDACTED]')).toBe('content_has_redaction');
    expect(checkEnvironmentDocContent(skills, 'see [private path] in the docs', 'see [private path] in the docs, updated')).toBeNull();
  });

  test('claude settings may change only hooks; secrets are a hard boundary', () => {
    const settings = ENVIRONMENT_DOC_ZONES.find(zone => zone.id === 'claude_settings')!;
    const before = JSON.stringify({ permissions: { allow: ['Read'] }, hooks: {} });
    expect(checkEnvironmentDocContent(settings, before, JSON.stringify({ permissions: { allow: ['Read'] }, hooks: { Stop: [] } }))).toBeNull();
    expect(checkEnvironmentDocContent(settings, before, JSON.stringify({ permissions: { allow: ['Bash'] }, hooks: {} }))).toBe('json_key_not_allowed');
    expect(checkEnvironmentDocContent(settings, before, JSON.stringify({ hooks: {} }))).toBe('json_key_not_allowed');
    expect(checkEnvironmentDocContent(settings, null, JSON.stringify({ env: { A: '1' } }))).toBe('json_key_not_allowed');
    expect(checkEnvironmentDocContent(settings, before, 'not json')).toBe('json_invalid');
    const skills = ENVIRONMENT_DOC_ZONES.find(zone => zone.id === 'claude_skills')!;
    expect(checkEnvironmentDocContent(skills, null, `key: ghp_${'c'.repeat(36)}`)).toBe('content_has_secret');
    expect(checkEnvironmentDocContent(skills, `key: ghp_${'c'.repeat(36)}`, 'clean')).toBe('existing_has_secret');
  });
});

/** A ledger that collects what the served tools record. */
function ledger(actionId: string | null): EnvironmentChatTurnLedger & { readonly entries: EnvironmentChatToolV1[] } {
  const entries: EnvironmentChatToolV1[] = [];
  return { turn_id: randomUUID(), action_id: actionId, record: entry => entries.push(entry), entries };
}

function toolPorts(checks: () => readonly SetupCheck[], ran: (readonly string[])[] = [], roots: readonly string[] = []): EnvironmentChatToolPorts {
  return {
    check: async () => ({ ok: true, snapshot: snapshot(checks()) }),
    run_rh: async (argv) => { ran.push(argv); return { ok: true, stdout: '' }; },
    shared_settings_refusal: async () => null, code_roots: () => roots,
  };
}

/** A global rh on the PATH; `answer` is the shell line that runs for \`rh --version\`. */
function globalRh(bin: string, answer: string): void {
  writeFileSync(join(bin, 'rh'), `#!/bin/sh\n${answer}\n`, { mode: 0o755 });
}

describe('settings that Desktop shares with the global rh (#4695)', () => {
  test.skipIf(process.platform === 'win32')('refuses an older rh and an rh without a readable version, and accepts the same, a newer and no rh', async () => {
    const bin = temporary('rh-global-cli-');
    const read = () => sharedSettingsRefusal({ PATH: bin });
    expect(await read()).toBeNull();
    for (const version of [PACKAGE_VERSION, '999.0.0']) {
      globalRh(bin, `echo ${version}`);
      expect(await read()).toBeNull();
    }
    const command = `bun add -g repo-harness@${PACKAGE_VERSION} --no-cache && rh update --version ${PACKAGE_VERSION}`;
    globalRh(bin, 'echo 0.44.1');
    expect(await read()).toMatchObject({ code: 'global_cli_outdated', message: expect.stringContaining('0.44.1'), next_action: command });
    for (const answer of ['exit 1', 'echo unknown', 'exec /missing/bun']) {
      globalRh(bin, answer);
      expect(await read()).toMatchObject({ code: 'global_cli_version_unknown', next_action: command });
    }
  });
});

describe('environment chat served tools', () => {
  async function call(tools: ReturnType<typeof environmentChatTools>, name: string, input: Record<string, unknown>): Promise<{ text: string; error: boolean }> {
    const result = await tools.find(tool => tool.name === name)!.handler(input, { signal: new AbortController().signal });
    return typeof result === 'string' ? { text: result, error: false } : { text: (result.content[0] as { text: string }).text, error: result.isError === true };
  }

  function setup(actionId: string | null = null, checks: readonly SetupCheck[] = [REPAIR, INIT], roots: readonly string[] = []) {
    const home = temporary('rh-envchat-home-');
    const turn = ledger(actionId);
    const ran: (readonly string[])[] = [];
    const tools = environmentChatTools({ home, backup_dir: join(home, '.repo-harness', 'operator', 'backups'), proposal_dir: home, ports: toolPorts(() => checks, ran, roots), turn: () => turn });
    return { home, turn, ran, tools };
  }

  test('writes a whitelisted file, keeps a backup of the old file and records only the ~ path', async () => {
    const { home, turn, tools } = setup();
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: ['Read'] }, hooks: {} }));
    const next = JSON.stringify({ permissions: { allow: ['Read'] }, hooks: { Stop: [{ hooks: [] }] } });
    expect(await call(tools, 'write_config_file', { path: '~/.claude/settings.json', content: next })).toEqual({ text: JSON.stringify({ path: '~/.claude/settings.json', written: true }), error: false });
    expect(readFileSync(join(home, '.claude', 'settings.json'), 'utf8')).toBe(next);
    expect(readdirSync(join(home, '.repo-harness', 'operator', 'backups')).filter(name => name.endsWith('.bak'))).toHaveLength(1);
    expect(turn.entries).toEqual([{ name: 'write_config_file', category: 'write', state: 'ok', file: '~/.claude/settings.json', refusal: null }]);
  });

  test('refuses a path outside the whitelist, a permission change, a link out and a write in a code repository', async () => {
    const { home, turn, tools } = setup();
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: ['Read'] } }));
    expect((await call(tools, 'write_config_file', { path: '~/.ssh/config', content: 'x' })).error).toBe(true);
    expect((await call(tools, 'write_config_file', { path: '~/.claude/settings.json', content: JSON.stringify({ permissions: { allow: ['Bash(*)'] } }) })).error).toBe(true);
    const outside = temporary('rh-envchat-outside-');
    mkdirSync(join(home, '.claude', 'skills'), { recursive: true });
    symlinkSync(outside, join(home, '.claude', 'skills', 'linked'));
    expect((await call(tools, 'write_config_file', { path: '~/.claude/skills/linked/SKILL.md', content: 'x' })).error).toBe(true);
    expect(existsSync(join(outside, 'SKILL.md'))).toBe(false);
    mkdirSync(join(home, '.codex', '.git'), { recursive: true });
    expect((await call(tools, 'write_config_file', { path: '~/.codex/hooks.json', content: '{}' })).error).toBe(true);
    expect(existsSync(join(home, '.codex', 'hooks.json'))).toBe(false);
    expect(turn.entries.map(entry => entry.refusal)).toEqual(['outside_whitelist', 'json_key_not_allowed', 'outside_whitelist', 'code_repository']);
    expect(JSON.parse(readFileSync(join(home, '.claude', 'settings.json'), 'utf8'))).toEqual({ permissions: { allow: ['Read'] } });
  });

  test('updates hooks in settings that hold a path outside home, and keeps that path on disk', async () => {
    const { home, turn, tools } = setup();
    mkdirSync(join(home, '.claude'), { recursive: true });
    const settings = join(home, '.claude', 'settings.json');
    writeFileSync(settings, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'curl https://api.telegram.org/botSYNTHETIC/sendMessage' }] }] } }));
    const link = await call(tools, 'read_config_file', { path: '~/.claude/settings.json' });
    expect(link.error).toBe(false);
    expect(link.text).not.toContain('botSYNTHETIC');
    writeFileSync(settings, JSON.stringify({ env: { MY_TOOL: '/opt/tools/helper' }, hooks: {} }));
    const read = JSON.parse((await call(tools, 'read_config_file', { path: '~/.claude/settings.json' })).text) as { content: string };
    expect(read.content).toContain('[private path]');
    const hooks = { Stop: [{ hooks: [{ type: 'command', command: 'repo-harness-hook stop' }] }] };
    const masked = { ...JSON.parse(read.content) as Record<string, unknown>, hooks };
    expect((await call(tools, 'write_config_file', { path: '~/.claude/settings.json', content: JSON.stringify(masked) })).error).toBe(true);
    expect(await call(tools, 'update_config_keys', { path: '~/.claude/settings.json', values: { hooks } })).toEqual({ text: JSON.stringify({ path: '~/.claude/settings.json', written: true }), error: false });
    expect(JSON.parse(readFileSync(join(home, '.claude', 'settings.json'), 'utf8'))).toEqual({ env: { MY_TOOL: '/opt/tools/helper' }, hooks });
    expect(readdirSync(join(home, '.repo-harness', 'operator', 'backups')).filter(name => name.endsWith('.bak'))).toHaveLength(1);
    expect(turn.entries.filter(entry => entry.category === 'write').map(entry => [entry.name, entry.refusal])).toEqual([
      ['write_config_file', 'content_has_redaction'], ['update_config_keys', null],
    ]);
    expect((await call(tools, 'update_config_keys', { path: '~/.claude/settings.json', values: { permissions: { allow: ['Bash(*)'] } } })).error).toBe(true);
    expect(JSON.parse(readFileSync(join(home, '.claude', 'settings.json'), 'utf8'))).toEqual({ env: { MY_TOOL: '/opt/tools/helper' }, hooks });
  });

  test('refuses a file write that changes the reviewed security findings, and keeps other settings writable', async () => {
    const { home, turn, tools } = setup();
    const config = join(home, '.repo-harness', 'config.json');
    const reviewed = { reviewed_findings: [{ filePath: '~/.claude/settings.json', ruleId: 'unmanaged-hook-command', commandSha256: 'sha256:x', reason: 'x' }] };
    const write = (value: unknown) => call(tools, 'write_config_file', { path: '~/.repo-harness/config.json', content: JSON.stringify(value) });
    expect(JSON.parse((await write({ security: reviewed })).text)).toEqual({ refused: 'confirmation_required' });
    expect(existsSync(config)).toBe(false);
    mkdirSync(join(home, '.repo-harness'), { recursive: true });
    writeFileSync(config, JSON.stringify({ security: reviewed, note: 'a' }));
    expect((await write({ note: 'b' })).error).toBe(true);
    expect((await write({ security: reviewed, note: 'b' })).error).toBe(false);
    expect(JSON.parse(readFileSync(config, 'utf8'))).toEqual({ security: reviewed, note: 'b' });
    expect(turn.entries.map(entry => entry.refusal)).toEqual(['confirmation_required', 'confirmation_required', null]);
  });

  test('refuses a write under a registered repository', async () => {
    const home = temporary('rh-envchat-home-');
    const turn = ledger(null);
    const tools = environmentChatTools({ home, backup_dir: join(home, 'b'), proposal_dir: home, ports: toolPorts(() => [], [], [join(home, '.repo-harness', 'repos', 'app')]), turn: () => turn });
    expect((await call(tools, 'write_config_file', { path: '~/.repo-harness/repos/app/README.md', content: 'x' })).error).toBe(true);
    expect(turn.entries[0]!.refusal).toBe('code_repository');
  });

  test('runs only the repair action that the user sent, and returns repository commands for the user', async () => {
    const typed = setup(null);
    expect(await call(typed.tools, 'run_repair_action', { action_id: REPAIR.id })).toMatchObject({ error: true });
    expect(typed.ran).toEqual([]);
    expect(typed.turn.entries[0]!.refusal).toBe('action_not_authorized');

    const other = setup(REPAIR.id);
    expect((await call(other.tools, 'run_repair_action', { action_id: INIT.id })).error).toBe(true);
    expect(other.ran).toEqual([]);

    const repair = setup(REPAIR.id);
    expect(await call(repair.tools, 'run_repair_action', { action_id: REPAIR.id })).toEqual({ text: JSON.stringify({ result: 'ran' }), error: false });
    expect(repair.ran).toEqual([['install', '--target', 'claude', '--location', 'global']]);

    const init = setup(INIT.id);
    const answer = await call(init.tools, 'run_repair_action', { action_id: INIT.id });
    expect(answer.error).toBe(true);
    expect(JSON.parse(answer.text)).toEqual({ refused: 'not_allowed', command_for_user: INIT.command });
    expect(init.ran).toEqual([]);
  });

  test('an older global rh stops the repair and each write of the shared configuration, and the answer has the command', async () => {
    const home = temporary('rh-envchat-home-');
    const turn = ledger(REPAIR.id);
    const ran: (readonly string[])[] = [];
    const blocked = { code: 'global_cli_outdated', message: 'older', next_action: 'bun add -g repo-harness@1.0.0' } as const;
    const tools = environmentChatTools({ home, backup_dir: join(home, 'b'), proposal_dir: home, turn: () => turn,
      ports: { ...toolPorts(() => [REPAIR], ran), shared_settings_refusal: async () => blocked } });
    const config = join(home, '.repo-harness', 'config.json');
    mkdirSync(join(home, '.repo-harness'));
    writeFileSync(config, '{"note":"before"}');
    const refused = { refused: blocked.code, message: blocked.message, command_for_user: blocked.next_action };
    for (const [name, input] of [
      ['run_repair_action', { action_id: REPAIR.id }],
      ['write_config_file', { path: '~/.repo-harness/config.json', content: '{}' }],
      ['update_config_keys', { path: '~/.repo-harness/config.json', values: { note: 'after' } }],
    ] as const) {
      const answer = await call(tools, name, input);
      expect(answer.error).toBe(true);
      expect(JSON.parse(answer.text)).toEqual(refused);
    }
    expect(ran).toEqual([]);
    expect(readFileSync(config, 'utf8')).toBe('{"note":"before"}');
    expect(turn.entries.map(entry => entry.refusal)).toEqual([blocked.code, blocked.code, blocked.code]);
  });

  test('a write outside a turn is refused', async () => {
    const home = temporary('rh-envchat-home-');
    const tools = environmentChatTools({ home, backup_dir: join(home, 'b'), proposal_dir: home, ports: toolPorts(() => []), turn: () => null });
    expect((await call(tools, 'write_config_file', { path: '~/.claude/skills/a/SKILL.md', content: 'x' })).error).toBe(true);
    expect(existsSync(join(home, '.claude'))).toBe(false);
  });
});

interface ChatHarness {
  server: OperatorServerHandle;
  readonly home: string;
  readonly harnessHome: string;
  readonly opened: ClaudeSessionOptions[];
  readonly ran: (readonly string[])[];
  setup: SetupSnapshotV4;
  recheck: (() => readonly SetupCheck[]) | null;
}

interface ScriptedTurn {
  readonly input: string;
  readonly pid: number;
  readonly childPid: number | null;
  readonly say: (text: string, model?: string | null) => void;
  readonly tool: (name: string, input: string, run: () => string | Promise<string>) => Promise<void>;
}

interface FakeLaunch {
  readonly args: string[];
  readonly mcpServers: Record<string, unknown>;
  readonly home: string;
  readonly config: string;
  readonly autoMemory: string;
  readonly connectorDiscovery: string;
}

type Script = (turn: ScriptedTurn) => void | Promise<void>;

/** Ports that replace the default fake check and rh runner; the factory gets the temporary HOME. */
type PortOverrides = (home: string) => Partial<Pick<EnvironmentChatToolPorts, 'check' | 'run_rh' | 'shared_settings_refusal'>>;

function fakeClaude(directory: string, script: Script) {
  const peer = Bun.serve({
    hostname: '127.0.0.1', port: 0, idleTimeout: 0,
    async fetch(request) {
      const { input, pid, childPid } = await request.json() as Pick<ScriptedTurn, 'input' | 'pid' | 'childPid'>;
      const frames: object[] = [];
      const emitAssistant = (content: object[], model = 'fake-reported-model' as string | null) =>
        frames.push({ type: 'assistant', message: { ...(model === null ? {} : { model }), content } });
      await script({
        input, pid, childPid,
        say: (text, model) => emitAssistant([{ type: 'text', text }], model),
        tool: async (name, input, run) => {
          const id = randomUUID();
          emitAssistant([{ type: 'tool_use', name, id, input: JSON.parse(input) }]);
          try {
            const content = await run();
            frames.push({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } });
          } catch (error) {
            frames.push({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: true }] } });
            throw error;
          }
        },
      });
      return Response.json(frames);
    },
  });
  cleanups.push(async () => { await peer.stop(true); });
  const path = join(directory, 'claude.ts');
  const launchLog = join(directory, 'launches.jsonl');
  writeFileSync(path, `
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
const id = args.find(arg => arg.startsWith('--session-id=') || arg.startsWith('--resume=')).split('=')[1];
const history = join(process.env.HOME, id + '.history');
const resumed = args.includes('--resume=' + id);
const mcp = args.indexOf('--mcp-config');
const mcpServers = mcp < 0 ? {} : JSON.parse(readFileSync(args[mcp + 1], 'utf8')).mcpServers;
appendFileSync(${JSON.stringify(launchLog)}, JSON.stringify({
  args, mcpServers: Object.fromEntries(Object.keys(mcpServers).map(name => [name, mcpServers[name].type])),
  home: process.env.HOME, config: process.env.CLAUDE_CONFIG_DIR,
  autoMemory: process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, connectorDiscovery: process.env.ENABLE_CLAUDEAI_MCP_SERVERS,
}) + '\\n');
const emit = value => console.log(JSON.stringify({ session_id: id, ...value }));
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  if (frame.type === 'control_request') {
    if (resumed && !existsSync(history)) {
      emit({ type: 'result', subtype: 'error_during_execution', is_error: true });
      break;
    }
    emit({ type: 'control_response', response: {
      request_id: frame.request_id, subtype: 'success',
      response: { sections: [{ rows: [{ label: 'Session ID', value: id }] }] },
    } });
    continue;
  }
  const input = frame.message.content[0].text;
  const child = input === 'hold process tree'
    ? spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    : null;
  if (child && process.platform !== 'win32') {
    process.once('SIGTERM', () => {
      if (child.exitCode !== null || child.signalCode !== null) process.exit(0);
      child.once('exit', () => process.exit(0));
    });
  }
  const response = await fetch(${JSON.stringify(peer.url.href)}, {
    method: 'POST', body: JSON.stringify({ input, pid: process.pid, childPid: child?.pid ?? null }),
  });
  if (!response.ok) {
    emit({ type: 'result', subtype: 'error_during_execution', is_error: true });
    continue;
  }
  for (const record of await response.json()) emit(record);
  appendFileSync(history, input + '\\n');
  emit({ type: 'result', subtype: 'success', is_error: false });
}
`);
  return {
    command: process.execPath, args: [path],
    launches: (): FakeLaunch[] => existsSync(launchLog)
      ? readFileSync(launchLog, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [],
  };
}

async function startChat(script: Script, enabled: readonly string[] = ['claude'], overrides: PortOverrides = () => ({})): Promise<ChatHarness> {
  const home = temporary('rh-envchat-home-');
  const harnessHome = temporary('rh-envchat-state-');
  mkdirSync(join(home, '.repo-harness'), { recursive: true });
  writeFileSync(join(home, '.repo-harness', 'config.json'), JSON.stringify({ agents: { enabled, uses: { review: [] } } }));
  const opened: ClaudeSessionOptions[] = [];
  const ran: (readonly string[])[] = [];
  const fake = fakeClaude(harnessHome, script);
  const env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, 'custom-claude'), REPO_HARNESS_HOME: harnessHome };
  activateFreshAuditFixture(env);
  const port: EnvironmentChatRuntimePort = {
    open: async (_runtime, options) => {
      opened.push(options);
      return openRestrictedClaudeSession({ ...options, env }, fake);
    },
  };
  const harness = { home, harnessHome, opened, ran, setup: snapshot([REPAIR, WARN]), recheck: null } as unknown as ChatHarness;
  const ports = overrides(home);
  harness.server = await startOperatorServer({
    port: 0,
    env: { HOME: home, REPO_HARNESS_HOME: harnessHome },
    read_setup: () => harness.setup,
    environment_chat: {
      home,
      runtime: port,
      tools: {
        check: ports.check ?? (async () => harness.recheck === null ? { ok: false } : { ok: true, snapshot: snapshot(harness.recheck()) }),
        run_rh: async (argv, signal) => { ran.push(argv); return ports.run_rh === undefined ? { ok: true, stdout: '' } : ports.run_rh(argv, signal); },
        shared_settings_refusal: async () => null, code_roots: () => [],
      },
    },
  });
  cleanups.push(() => harness.server.close());
  return harness;
}

function directChat(script: Script, timeoutMs?: number, options: { readonly ports?: PortOverrides; readonly refresh_setup?: () => void } = {}) {
  const home = temporary('rh-envchat-direct-');
  const fake = fakeClaude(home, script);
  const env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, 'custom-claude'), REPO_HARNESS_HOME: home };
  const opened: ClaudeSessionOptions[] = [];
  const host = () => {
    const chat = createEnvironmentChatHost({
      env, turn_timeout_ms: timeoutMs, refresh_setup: options.refresh_setup,
      runtime: { open: (_runtime, options) => {
        opened.push(options);
        return openRestrictedClaudeSession({ ...options, env }, fake);
      } },
      tools: { check: async () => ({ ok: true, snapshot: snapshot([]) }), run_rh: async () => ({ ok: false, stderr: '' }), shared_settings_refusal: async () => null, code_roots: () => [], ...options.ports?.(home) },
    });
    cleanups.push(chat.close);
    return chat;
  };
  return { host, launches: fake.launches, opened, home };
}

function send(h: ChatHarness, path: string, body: Record<string, unknown>, requestId = randomUUID()): Promise<Response> {
  return fetch(`${h.server.url}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Repo-Harness-Write-Token': h.server.write_token },
    body: JSON.stringify({ request_id: requestId, ...body }),
  });
}

async function view(h: ChatHarness, sessionId: string) {
  const response = await fetch(`${h.server.url}/api/v1/environment/chat/${sessionId}`);
  expect(response.status).toBe(200);
  return decodeEnvironmentChatView(await response.json());
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, attempts = 200): Promise<T> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const value = await read();
    if (done(value)) return value;
    await Bun.sleep(10);
  }
  throw new Error('timed out');
}

async function errorCode(response: Response): Promise<[number, string]> {
  return [response.status, ((await response.json()) as { error: { code: string } }).error.code];
}

const MESSAGES = '/api/v1/environment/chat/messages';

describe('direct setup repair',()=>{
  test('exact observed command runs once without opening any model; fresh verification and audit replay prove completion',async()=>{
    let checks=[REPAIR];let reads=0;
    const h=await startChat(async()=>{throw new Error('must not launch an Environment model');},['claude'],()=>({
      check:async()=>{reads++;return {ok:true,snapshot:snapshot(checks)};},
      run_rh:async()=>{checks=[];return {ok:true,stdout:''};},
    }));
    const id=randomUUID();
    expect((await send(h,SETUP_REPAIR_PATH,{check_id:REPAIR.id,argv:['delete']})).status).toBe(400);
    const first=await send(h,SETUP_REPAIR_PATH,{check_id:REPAIR.id},id);
    expect(first.status).toBe(200);
    const result=decodeSetupRepairResult(await first.json(),REPAIR.id);
    expect(result).toMatchObject({outcome:'verified',observation:null});
    const replay=await send(h,SETUP_REPAIR_PATH,{check_id:REPAIR.id},id);
    expect(await replay.json()).toEqual(result);
    expect(h.ran).toEqual([['install','--target','claude','--location','global']]);
    expect(reads).toBe(2);expect(h.opened).toHaveLength(0);
  });
  test('a lost repair receipt survives native server restart; only fresh clear or a new later drift permits another CLI action',async()=>{
    let checks=[REPAIR];let launches=0;
    const h=await startChat(async()=>{throw new Error('must not launch a model');});
    const env={HOME:h.home,REPO_HARNESS_HOME:h.harnessHome};
    const old=randomUUID(),input={check_id:REPAIR.id};
    const fixtureFile=join(h.home,'partial-repair-fixture');
    const lost=await runOperatorWrite(old,{operation:'setup_repair',target:'setup_repair',input,execute:async()=>{
      writeFileSync(fixtureFile,'partially applied');throw new Error('lost outcome');
    }},env);
    expect(lost.status).toBe(409);
    expect(readFileSync(fixtureFile,'utf8')).toBe('partially applied');
    await h.server.close();
    h.server=await startOperatorServer({port:0,env,environment_chat:{home:h.home,tools:{
      check:async()=>({ok:true,snapshot:snapshot(checks)}),
      run_rh:async()=>{launches++;checks=[];return {ok:true,stdout:''};},
      shared_settings_refusal:async()=>null,code_roots:()=>[],
    }}});
    const unresolved=decodeSetupRepairResult(await (await send(h,SETUP_REPAIR_PATH,input)).json(),REPAIR.id);
    expect(unresolved).toMatchObject({outcome:'prior_unknown',observation:REPAIR});
    expect(launches).toBe(0);
    checks=[];
    const cleared=decodeSetupRepairResult(await (await send(h,SETUP_REPAIR_PATH,input)).json(),REPAIR.id);
    expect(cleared.outcome).toBe('already_clear');expect(launches).toBe(0);
    // A later genuine drift after a verified clear is not forever fenced by an old unknown receipt.
    checks=[REPAIR];
    const repaired=decodeSetupRepairResult(await (await send(h,SETUP_REPAIR_PATH,input)).json(),REPAIR.id);
    expect(repaired.outcome).toBe('verified');expect(launches).toBe(1);
    // The historic unresolved receipt remains immutable, not forged into an old success.
    const audit=readOperatorAuditRecords(operatorAuditPath(env));
    expect(audit.filter(row=>row.request_id===old).map(row=>row.phase)).toEqual(['intent']);
  });
  test('retry of the same unresolved repair UUID performs a fresh read-only reconciliation and keeps unknown results from being replayed',async()=>{
    let checks=[REPAIR],launches=0,reads=0;
    const h=await startChat(async()=>{throw new Error('must not launch a model');},['claude'],()=>({
      check:async()=>{reads++;return {ok:true,snapshot:snapshot(checks)};},
      run_rh:async()=>{launches++;checks=[];return {ok:true,stdout:''};},
    }));
    const env={HOME:h.home,REPO_HARNESS_HOME:h.harnessHome};
    const input={check_id:REPAIR.id},lost=randomUUID();
    const first=await runOperatorWrite(lost,{operation:'setup_repair',target:'setup_repair',input,execute:async()=>{throw new Error('lost result');}},env);
    expect(first.status).toBe(409);
    const reconciled=await send(h,SETUP_REPAIR_PATH,input,lost);
    expect(reconciled.status).toBe(200);
    const result=decodeSetupRepairResult(await reconciled.json(),REPAIR.id);
    expect(result.outcome).toBe('prior_unknown');expect(launches).toBe(0);expect(reads).toBe(1);
    expect(await (await send(h,SETUP_REPAIR_PATH,input,lost)).json()).toEqual(result);
    expect(reads).toBe(1);
    const still=decodeSetupRepairResult(await (await send(h,SETUP_REPAIR_PATH,input)).json(),REPAIR.id);
    expect(still.outcome).toBe('prior_unknown');expect(launches).toBe(0);
    // A lost request whose fresh check is now clear can itself reconcile without a second CLI launch.
    checks=[];const laterLost=randomUUID();
    await runOperatorWrite(laterLost,{operation:'setup_repair',target:'setup_repair',input,execute:async()=>{throw new Error('lost result');}},env);
    const cleared=decodeSetupRepairResult(await (await send(h,SETUP_REPAIR_PATH,input,laterLost)).json(),REPAIR.id);
    expect(cleared.outcome).toBe('already_clear');expect(launches).toBe(0);
    checks=[REPAIR];const fresh=decodeSetupRepairResult(await (await send(h,SETUP_REPAIR_PATH,input)).json(),REPAIR.id);
    expect(fresh.outcome).toBe('verified');expect(launches).toBe(1);
  });
  test('complex and failed repair return fresh evidence for the current PM; arbitrary command is never executed',async()=>{
    let checks=[INIT];
    const h=await startChat(async()=>{throw new Error('must not launch an Environment model');},['claude'],()=>({
      check:async()=>({ok:true,snapshot:snapshot(checks)}),run_rh:async()=>({ok:false,stderr:'private failure'}),
    }));
    const complex=decodeSetupRepairResult(await (await send(h,SETUP_REPAIR_PATH,{check_id:INIT.id})).json(),INIT.id);
    expect(complex).toMatchObject({outcome:'not_deterministic',observation:INIT});
    expect(h.ran).toEqual([]);
    expect(setupRepairPmMessage(INIT,complex)).toContain('current machine');
    checks=[REPAIR];
    const failed=decodeSetupRepairResult(await (await send(h,SETUP_REPAIR_PATH,{check_id:REPAIR.id})).json(),REPAIR.id);
    expect(failed).toMatchObject({outcome:'command_failed',observation:REPAIR});
    expect(h.ran).toHaveLength(1);expect(h.opened).toHaveLength(0);
    expect(setupRepairPmMessage(REPAIR,failed)).not.toContain('private failure');
  });
});

describe('environment chat routes', () => {
  test('a typed message opens a restricted session, answers 202 and folds the turn into a redacted view', async () => {
    const h = await startChat(async ({ say, tool }) => {
      await tool('Bash', JSON.stringify({ command: 'cat /etc/shadow', secret: 'raw-argument-value' }), () => 'terminal output line');
      say(`Wrote ~/.claude/settings.json. GET /api/v1/environment/chat/example and https://docs.example.com/guide?view=diff · /tmp/ordinary.txt · 123e4567-e89b-12d3-a456-426614174000 · Token ghp_${'d'.repeat(36)}`);
    });
    const response = await send(h, MESSAGES, { runtime: 'claude', text: `Please fix ${h.home}/.claude/settings.json`, source: 'typed' });
    expect(response.status).toBe(202);
    const accepted = decodeEnvironmentChatAccepted(await response.json());
    const current = await until(() => view(h, accepted.session_id), value => value.active_turn === null);
    expect(current.turns).toHaveLength(1);
    const [turn] = current.turns;
    expect(turn!).toMatchObject({state:'completed',launch:'confirmed',cleanup:'confirmed'});
    expect(turn!.prompt).toBe(`Please fix ${h.home}/.claude/settings.json`);
    expect(turn!.reply).toContain('~/.claude/settings.json');
    for(const reference of ['GET /api/v1/environment/chat/example','https://docs.example.com/guide?view=diff','/tmp/ordinary.txt','123e4567-e89b-12d3-a456-426614174000'])expect(turn!.reply).toContain(reference);
    expect(turn!.reply).not.toContain('d'.repeat(36));
    expect(turn!.tools).toEqual([{ name: 'Bash', category: 'other', state: 'ok', file: null, refusal: null }]);
    const raw = JSON.stringify(current);
    for (const hidden of ['raw-argument-value', '/etc/shadow', 'terminal output line']) expect(raw).not.toContain(hidden);

    const [options] = h.opened;
    expect(options!.launchArgs).toEqual(environmentChatClaudeLaunchArgs());
    expect(options!.cwd.startsWith(join(h.harnessHome, 'operator', 'environment-chat'))).toBe(true);

    const audit = readOperatorAuditRecords(operatorAuditPath({ HOME: h.home, REPO_HARNESS_HOME: h.harnessHome }));
    expect(audit.map(entry => [entry.phase, entry.phase==='intent'?entry.operation:entry.status])).toEqual([['intent', 'environment_chat_message'], ['result', 202]]);
  });

  test('one session runs one turn: a second message answers 409 turn_active; abort ends the turn aborted and keeps the session', async () => {
    const running = Promise.withResolvers<Pick<ScriptedTurn, 'pid' | 'childPid'>>();
    const gate = Promise.withResolvers<void>();
    const h = await startChat(async ({ input, pid, childPid, say }) => {
      if (input === 'hold process tree') { running.resolve({ pid, childPid }); await gate.promise; }
      say('stopped');
    });
    try {
      const start = async (body: Record<string, unknown>) => decodeEnvironmentChatAccepted(await (await send(h, MESSAGES, { source: 'typed', ...body })).json());
      const first = await start({ runtime: 'claude', text: 'first' });
      await until(() => view(h, first.session_id), value => value.active_turn === null);
      const accepted = await start({ session_id: first.session_id, text: 'hold process tree' });
      const { pid, childPid } = await running.promise;
      expect(childPid).not.toBeNull();
      expect(await errorCode(await send(h, MESSAGES, { session_id: accepted.session_id, text: 'second', source: 'typed' }))).toEqual([409, 'turn_active']);
      const abort = await send(h, `/api/v1/environment/chat/${accepted.session_id}/abort`, {});
      expect(abort.status).toBe(202);
      expect(decodeEnvironmentChatAccepted(await abort.json()).turn_id).toBe(accepted.turn_id);
      const ended = await until(() => view(h, accepted.session_id), value => value.active_turn === null);
      expect(ended.turns.map(turn => turn.state)).toEqual(['completed', 'aborted']);
      expect(processExists(pid)).toBe(false);
      expect(processExists(childPid!)).toBe(false);
      expect(await errorCode(await send(h, `/api/v1/environment/chat/${accepted.session_id}/abort`, {}))).toEqual([409, 'no_active_turn']);
      await start({ session_id: first.session_id, text: 'after abort' });
      const resumed = await until(() => view(h, first.session_id), value => value.active_turn === null);
      expect(resumed.turns.at(-1)?.state).toBe('completed');
      expect(h.opened[2]?.resume).toBeDefined();
      expect(resumed.turns.every(turn=>turn.cleanup==='confirmed')).toBe(true);
    } finally {
      gate.resolve();
    }
  });

  test('applies the restricted launch, reclaims each real process, and resumes the same native reference after explicit input', async () => {
    const pids:number[]=[];
    const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
    const h = directChat(async ({ input, say,pid }) => {pids.push(pid);if(input==='one'){entered.resolve();await release.promise;}say(input);});
    let chat = h.host();cleanups.push(()=>release.resolve());
    const start = async (session_id: string | null, text: string) => {
      const opens = session_id === null;
      const accepted = await chat.start({ session_id, text, runtime: opens ? 'claude' : null, model: opens ? 'haiku' : null, source: 'typed', action_id: null });
      await chat.settled();
      return chat.view(accepted.session_id)!;
    };
    const firstAccepted=await chat.start({session_id:null,text:'one',runtime:'claude',model:'haiku',source:'typed',action_id:null});
    await entered.promise;
    const [launch] = h.launches();
    const args = launch!.args;
    expect(args.slice(args.indexOf('--tools'), args.indexOf('--tools') + 2)).toEqual(['--tools', '']);
    expect(args.slice(args.indexOf('--setting-sources'), args.indexOf('--setting-sources') + 2)).toEqual(['--setting-sources', 'project,local']);
    expect(args).toContain('--strict-mcp-config');
    expect(args).toContain('--model=haiku');
    expect(args).not.toContain('--bare');
    expect(launch).toMatchObject({
      home: h.home, config: join(h.home, 'custom-claude'),
      autoMemory: '1', connectorDiscovery: 'false', mcpServers: { rh_environment: 'http' },
    });
    const slash = (value: string) => value.replaceAll('\\', '/');
    expect(JSON.parse(args[args.indexOf('--settings') + 1]!)).toEqual({ claudeMdExcludes: [
      slash(join(h.home, '.claude', '**')), slash(join(h.home, 'custom-claude', '**')),
      slash(join(h.home, 'CLAUDE.md')), slash(join(h.home, 'CLAUDE.local.md')),
    ] });
    const client = await connectServed(h.opened[0]!.mcpServer!);
    try {expect((await client.listTools()).tools.map(tool => tool.name).sort()).toEqual([
      'apply_seat_tiers', 'apply_security_review', 'preview_seat_tiers', 'preview_security_review', 'read_config_file', 'read_seat_tiers', 'read_security_findings', 'run_repair_action', 'setup_check', 'update_config_keys', 'write_config_file',
    ]);
    expect(await client.callTool({ name: 'Bash', arguments: {} })).toMatchObject({ isError: true });
    expect(JSON.parse(await callServed(h.opened[0]!.mcpServer, 'setup_check', {}))).toMatchObject({ checks: [] });
    }finally{await client.close();release.resolve();}
    await chat.settled();
    const first=chat.view(firstAccepted.session_id)!;
    expect(first.turns[0]!.cleanup).toBe('confirmed');
    expect(processExists(pids[0]!)).toBe(false);
    const references=`two ${h.home}/ordinary.txt 123e4567-e89b-12d3-a456-426614174000 https://example.com/guide?view=diff`;
    const second=await start(first.session_id, `${references} https://example.com/callback#access_token=synthetic-private`);
    const projected=`${references} [ENDPOINT REDACTED]`;
    expect(second.turns[1]!).toMatchObject({launch:'confirmed',cleanup:'confirmed',prompt:projected,reply:projected});
    expect(h.launches()).toHaveLength(2);
    expect(pids[1]).not.toBe(pids[0]);
    expect(processExists(pids[1]!)).toBe(false);
    const nativeId = args.find(arg => arg.startsWith('--session-id='))!.split('=')[1];
    await chat.close();
    chat = h.host();
    const third = await start(first.session_id, 'three');
    expect(third.turns.map(turn => [turn.reply, turn.state])).toEqual([
      ['one', 'completed'], [projected, 'completed'], ['three', 'completed'],
    ]);
    expect(third.turns[1]!.prompt).toBe(projected);
    expect(JSON.stringify(third)).not.toContain('synthetic-private');
    expect(h.launches()[1]?.args).toContain(`--resume=${nativeId}`);
    expect(h.launches()[2]?.args).toContain(`--resume=${nativeId}`);
    expect(h.launches()[2]?.args).toContain('--model=haiku');
    expect(third.turns.map(turn=>turn.cleanup)).toEqual(['confirmed','confirmed','confirmed']);
    expect(processExists(pids[2]!)).toBe(false);
  });

  test('durable admission precedes native open; an interrupted or refused open keeps the exact historical turn unknown without replay',async()=>{
    const home=temporary('rh-env-cleanup-open-');
    const env={...process.env,HOME:home,REPO_HARNESS_HOME:home};
    const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
    let opens=0;
    const host=()=>createEnvironmentChatHost({env,
      runtime:{open:async()=>{opens++;entered.resolve();await release.promise;throw new Error('synthetic unknown open');}},
      tools:{check:async()=>({ok:true,snapshot:snapshot([])}),run_rh:async()=>({ok:false,stderr:''}),shared_settings_refusal:async()=>null,code_roots:()=>[]},
    });
    const chat=host();cleanups.push(chat.close,()=>release.resolve());
    const accepted=await chat.start({session_id:null,runtime:'claude',model:null,text:'Prepare an owner proposal',source:'typed',action_id:null});
    await entered.promise;
    const directory=join(home,'operator','environment-chat',accepted.session_id);
    expect(JSON.parse(readFileSync(join(directory,'session.json'),'utf8')).native_session_id).toBeNull();
    const image=readFileSync(join(directory,'turns.json'),'utf8');
    expect(JSON.parse(image)).toMatchObject([{turn_id:accepted.turn_id,state:'running',launch:'pending',cleanup:'pending'}]);
    expect(chat.view(accepted.session_id)?.active_turn).toBe(accepted.turn_id);
    release.resolve();await chat.settled();
    const failed=chat.view(accepted.session_id)!;
    expect(failed.turns[0]).toMatchObject({state:'failed',launch:'unknown',cleanup:'unknown'});
    const input={session_id:accepted.session_id,runtime:null,model:null,text:'Continue',source:'typed',action_id:null} as const;
    await expect(chat.start(input)).rejects.toThrow('cleanup_unverified');
    expect(opens).toBe(1);await chat.close();
    // Reopen a synthetic persisted image captured before native identity; this
    // is not a real crash or process claim. No process or tool starts on read.
    writeFileSync(join(directory,'turns.json'),image);
    const reopened=host();cleanups.push(reopened.close);
    expect(reopened.view(accepted.session_id)?.turns[0]).toMatchObject({state:'failed',launch:'unknown',cleanup:'unknown'});
    expect(readFileSync(join(directory,'turns.json'),'utf8')).toBe(image);
    await expect(reopened.start(input)).rejects.toThrow('cleanup_unverified');
    expect(opens).toBe(1);
  });

  test('a completed model response with unconfirmed disposal stays visible and never resumes over the prior process',async()=>{
    const home=temporary('rh-env-cleanup-unknown-');
    const env={...process.env,HOME:home,REPO_HARNESS_HOME:home};
    const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
    let opens=0,disposes=0;
    const host=()=>createEnvironmentChatHost({env,
      runtime:{open:async()=>{opens++;return {id:randomUUID(),closed:false,cleanupConfirmed:false,view:()=>null,
        prompt:async()=>({state:'completed' as const,text:['Awaiting your decision'],tools:[],model:null}),
        dispose:async()=>{disposes++;entered.resolve();await release.promise;}};}},
      tools:{check:async()=>({ok:true,snapshot:snapshot([])}),run_rh:async()=>({ok:false,stderr:''}),shared_settings_refusal:async()=>null,code_roots:()=>[]},
    });
    const chat=host();cleanups.push(chat.close,()=>release.resolve());
    const accepted=await chat.start({session_id:null,runtime:'claude',model:null,text:'Prepare proposal',source:'typed',action_id:null});
    await entered.promise;
    const pending=chat.view(accepted.session_id)!;
    expect(pending.active_turn).toBe(accepted.turn_id);
    expect(pending.turns[0]).toMatchObject({state:'completed',launch:'confirmed',cleanup:'pending',reply:'Awaiting your decision'});
    const input={session_id:accepted.session_id,runtime:null,model:null,text:'Continue',source:'typed',action_id:null} as const;
    await expect(chat.start(input)).rejects.toThrow('turn_active');
    release.resolve();await chat.settled();
    expect(chat.view(accepted.session_id)?.turns[0]).toMatchObject({state:'completed',launch:'confirmed',cleanup:'unknown'});
    await expect(chat.start(input)).rejects.toThrow('cleanup_unverified');
    await chat.close();const reopened=host();cleanups.push(reopened.close);
    expect(reopened.view(accepted.session_id)?.turns[0]).toMatchObject({state:'completed',launch:'confirmed',cleanup:'unknown'});
    await expect(reopened.start(input)).rejects.toThrow('cleanup_unverified');
    expect(opens).toBe(1);expect(disposes).toBe(1);
  });

  test.each([['abort', 'aborted'], ['timeout', 'failed']] as const)('%s ends the turn and terminates the process tree', async (operation, state) => {
    const running = Promise.withResolvers<Pick<ScriptedTurn, 'pid' | 'childPid'>>();
    const gate = Promise.withResolvers<void>();
    const { host } = directChat(async ({ pid, childPid }) => {
      running.resolve({ pid, childPid });
      await gate.promise;
    }, operation === 'timeout' ? 1000 : undefined);
    const chat = host();
    try {
      const accepted = await chat.start({ runtime: 'claude', model: null, text: 'hold process tree', source: 'typed', session_id: null, action_id: null });
      const { pid, childPid } = await running.promise;
      if (operation === 'abort') chat.abort(accepted.session_id);
      await chat.settled();
      expect(chat.view(accepted.session_id)?.turns[0]?.state).toBe(state);
      expect(childPid).not.toBeNull();
      expect(processExists(pid)).toBe(false);
      expect(processExists(childPid!)).toBe(false);
    } finally {
      gate.resolve();
    }
  });

  test('Claude turn evidence uses the reported model and resets to null on the next unreported turn', async () => {
    const home = temporary('rh-claude-evidence-');
    const fake = fakeClaude(home, ({ input, say }) => say(input, input === 'reported' ? 'fake-actual-model' : null));
    const session = await openRestrictedClaudeSession({
      cwd: home, launchArgs: environmentChatClaudeLaunchArgs(), excludeUserSettings: true, appendSystemPrompt: 'fixture',
      env: { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, '.claude') },
    }, fake);
    try {
      const turn = (text: string) => session.prompt(text, { inputId: randomUUID(), signal: new AbortController().signal, timeoutMs: 1000 });
      expect(await turn('reported')).toMatchObject({ state: 'completed', model: 'fake-actual-model' });
      expect(await turn('unreported')).toMatchObject({ state: 'completed', model: null });
    } finally {
      await session.dispose();
    }
  });

  test('refuses a project .claude alias to the user configuration before launch', async () => {
    const home = temporary('rh-claude-alias-');
    const project = join(home, 'project');
    const userConfig = join(home, 'custom-claude');
    mkdirSync(project);
    mkdirSync(userConfig);
    symlinkSync(userConfig, join(project, '.claude'), process.platform === 'win32' ? 'junction' : 'dir');
    const fake = fakeClaude(home, () => {});
    await expect(openRestrictedClaudeSession({
      cwd: project, launchArgs: environmentChatClaudeLaunchArgs(), excludeUserSettings: true, appendSystemPrompt: 'fixture',
      env: { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: userConfig },
    }, fake)).rejects.toThrow('aliased ancestor');
    expect(fake.launches()).toEqual([]);
  });

  test('refuses unsupported runtimes, a long text and an unknown session', async () => {
    const h = await startChat(() => {}, ['claude', 'codex']);
    expect(await errorCode(await send(h, MESSAGES, { runtime: 'pi', text: 'x', source: 'typed' }))).toEqual([422, 'runtime_not_restrictable']);
    expect(await errorCode(await send(h, MESSAGES, { runtime: 'codex', text: 'x', source: 'typed' }))).toEqual([422, 'runtime_not_restrictable']);
    expect(await errorCode(await send(h, MESSAGES, { runtime: 'claude', text: 'x'.repeat(ENVIRONMENT_CHAT_TEXT_MAX_CHARS + 1), source: 'typed' }))).toEqual([422, 'text_too_long']);
    expect(await errorCode(await send(h, MESSAGES, { session_id: randomUUID(), text: 'x', source: 'typed' }))).toEqual([404, 'session_not_found']);
    expect(h.opened).toEqual([]);
    expect((await fetch(`${h.server.url}/api/v1/environment/chat/${randomUUID()}`)).status).toBe(404);
  });

  test('explicit repair works before RH runtime configuration is enabled or readable; plain chat needs no setup snapshot', async () => {
    const h = await startChat(({ input, say }) => say(input), ['codex']);
    const first = await send(h, MESSAGES, { runtime: 'claude', text: 'repair', source: 'repair_prefill', action_id: REPAIR.id });
    expect(first.status).toBe(202);
    const a = decodeEnvironmentChatAccepted(await first.json());
    await until(() => view(h, a.session_id), value => value.turns.at(-1)?.state === 'completed');
    writeFileSync(join(h.home, '.repo-harness', 'config.json'), '{broken');
    h.setup = unavailableSetupSnapshot('setup_check_failed');
    const second = await send(h, MESSAGES, { runtime: 'claude', text: 'inspect', source: 'typed' });
    expect(second.status).toBe(202);
    const b = decodeEnvironmentChatAccepted(await second.json());
    await until(() => view(h, b.session_id), value => value.turns.at(-1)?.state === 'completed');
    expect(h.opened).toHaveLength(2);
  });

  test('actual native discovery reports an absent Claude before admitting a repair', async () => {
    const home = temporary('rh-env-repair-no-claude-');
    const env = { HOME: home, USERPROFILE: home, PATH: home, REPO_HARNESS_HOME: home };
    const host = createEnvironmentChatHost({ env, home, runtime: claudeEnvironmentChatRuntime, tools: {
      check: async () => ({ ok: false }), run_rh: async () => ({ ok: false, stderr: '' }),
      shared_settings_refusal: async () => null, code_roots: () => [],
    } });
    try {
      await expect(host.start({ session_id: null, runtime: 'claude', model: null, text: 'inspect', source: 'typed', action_id: null }))
        .rejects.toMatchObject({ code: 'runtime_unavailable' });
      expect(host.history().sessions).toEqual([]);
    } finally { await host.close(); }
  });

  test('a repair prefill must name a needs_agent check of the current snapshot', async () => {
    const h = await startChat(() => {});
    expect(await errorCode(await send(h, MESSAGES, { runtime: 'claude', text: 'fix', source: 'repair_prefill', action_id: WARN.id }))).toEqual([422, 'action_not_repairable']);
    expect(await errorCode(await send(h, MESSAGES, { runtime: 'claude', text: 'fix', source: 'repair_prefill', action_id: 'doctor.unknown' }))).toEqual([422, 'action_not_repairable']);
    h.setup = unavailableSetupSnapshot('setup_check_failed');
    expect(await errorCode(await send(h, MESSAGES, { runtime: 'claude', text: 'fix', source: 'repair_prefill', action_id: REPAIR.id }))).toEqual([422, 'action_not_repairable']);
    expect(h.opened).toEqual([]);
  });

  test('the recheck after a repair turn never shows a failed check as passed', async () => {
    const h = await startChat(async ({ say }) => {
      await callServed(h.opened.at(-1)?.mcpServer, 'update_config_keys', { path: '~/.claude/settings.json', values: { hooks: {} } });
      say('done');
    });
    const start = async () => decodeEnvironmentChatAccepted(await (await send(h, MESSAGES, { runtime: 'claude', text: 'fix', source: 'repair_prefill', action_id: REPAIR.id })).json());
    const recheckOf = async (sessionId: string) => (await until(() => view(h, sessionId), value => {
      const recheck = value.turns.at(-1)?.recheck;
      return recheck !== null && recheck !== undefined && recheck.state !== 'running';
    })).turns.at(-1)!;

    h.recheck = () => [REPAIR];
    const failing = await recheckOf((await start()).session_id);
    expect(failing.state).toBe('completed');
    expect(failing.recheck).toEqual({ action_id: REPAIR.id, state: 'still_failing', collected_at: '2026-12-10T00:00:00.000Z' });

    h.recheck = null;
    expect((await recheckOf((await start()).session_id)).recheck).toEqual({ action_id: REPAIR.id, state: 'unavailable', collected_at: null });

    h.recheck = () => [WARN];
    expect((await recheckOf((await start()).session_id)).recheck).toEqual({ action_id: REPAIR.id, state: 'passed', collected_at: '2026-12-10T00:00:00.000Z' });
  });

  test('native history lists only recorded current-profile identities and opens a bounded read-only transcript', async () => {
    const h = await startChat(() => {});
    const root = join(h.harnessHome, 'operator', 'environment-chat');
    const path = '/api/v1/environment/chat/history';
    const post = (body: unknown, headers: Record<string,string> = {}) => fetch(h.server.url + path, {
      method:'POST', headers:{'Content-Type':'application/json','X-Repo-Harness-Write-Token':h.server.write_token,...headers},body:JSON.stringify(body),
    });
    expect((await fetch(h.server.url+path)).status).toBe(405);
    expect(await errorCode(await post({}, {'X-Repo-Harness-Write-Token':'wrong'}))).toEqual([403,'write_token_invalid']);
    expect(await errorCode(await post({}, {Origin:h.server.url}))).toEqual([403,'origin_not_allowed']);
    expect(await errorCode(await post({}, {'Sec-Fetch-Site':'same-origin'}))).toEqual([403,'origin_not_allowed']);
    expect(await errorCode(await post({path:'/external'}))).toEqual([400,'invalid_body']);
    expect(decodeEnvironmentChatHistory(await (await post({})).json())).toMatchObject({ complete:true,sessions:[] });
    expect(existsSync(root)).toBe(false);
    const scopeBody = (session_id: string | null) => ({draft_scope:true,session_id});
    const fresh = decodeEnvironmentChatDraftScope(await (await post(scopeBody(null))).json());
    expect(fresh).toMatchObject({session_id:null,thread:null});
    expect(existsSync(root)).toBe(false);
    expect(await errorCode(await post({...scopeBody(null),extra:true}))).toEqual([400,'invalid_body']);
    expect(await errorCode(await post(scopeBody(null), {'X-Repo-Harness-Write-Token':'wrong'}))).toEqual([403,'write_token_invalid']);
    expect(await errorCode(await post(scopeBody(null), {Origin:h.server.url}))).toEqual([403,'origin_not_allowed']);

    const seed = (base: string, sid: string) => {
      const dir=join(base,sid);
      mkdirSync(dir,{recursive:true});
      const record={protocol:1,session_id:sid,runtime:'claude',model:null,native_session_id:'synthetic-native-reference'};
      writeFileSync(join(dir,'session.json'),JSON.stringify(record));
      const turns=[{turn_id:randomUUID(),source:'typed',action_id:null,prompt:'Historical synthetic prompt',state:'running',
        cleanup:'pending',launch:'pending',reply:'Historical synthetic reply',tools:[],recheck:null}];
      writeFileSync(join(dir,'turns.json'),JSON.stringify(turns));
      return {dir, turns};
    };
    const sid=randomUUID(), foreign=randomUUID(), linked=randomUUID(), malformed=randomUUID();
    const seeded=seed(root,sid);
    const foreignRoot=join(h.home,'other-profile','operator','environment-chat');
    const foreignRecord=seed(foreignRoot,foreign);
    if(process.platform!=='win32')symlinkSync(foreignRecord.dir,join(root,linked));
    mkdirSync(join(root,malformed));writeFileSync(join(root,malformed,'session.json'),'{');
    const bytes=readFileSync(join(seeded.dir,'turns.json'),'utf8');
    const listResponse=await post({});
    expect(listResponse.status).toBe(200);
    const listText=await listResponse.text();
    expect(decodeEnvironmentChatHistory(JSON.parse(listText))).toEqual({protocol:1,kind:'repo-harness.environment-chat-history',complete:false,sessions:[{session_id:sid,runtime:'claude'}]});
    for (const value of ['synthetic-native-reference','Historical synthetic prompt','Historical synthetic reply',h.home,foreign,linked,malformed]) expect(listText).not.toContain(value);
    const read=await post({session_id:sid});
    expect(read.status).toBe(200);
    expect(decodeEnvironmentChatView(await read.json())).toMatchObject({session_id:sid,active_turn:null,pending_seat_tiers_turn:null,
      turns:[{turn_id:seeded.turns[0]!.turn_id,state:'failed',cleanup:'unknown',launch:'unknown',prompt:'Historical synthetic prompt'}]});
    const identity = decodeEnvironmentChatDraftScope(await (await post(scopeBody(sid))).json());
    expect(identity).toMatchObject({profile:fresh.profile,session_id:sid});
    expect(identity.thread).not.toBeNull();
    expect(decodeEnvironmentChatDraftScope(await (await post(scopeBody(sid))).json())).toEqual(identity);
    for (const unknown of [foreign,linked,malformed]) expect(await errorCode(await post(scopeBody(unknown)))).toEqual([404,'session_not_found']);
    expect(await errorCode(await post({session_id:foreign}))).toEqual([404,'session_not_found']);
    expect(await errorCode(await post({session_id:linked}))).toEqual([404,'session_not_found']);
    expect(await errorCode(await post({session_id:malformed}))).toEqual([404,'session_not_found']);
    expect(await errorCode(await post({session_id:sid,extra:true}))).toEqual([400,'invalid_body']);
    expect(readFileSync(join(seeded.dir,'turns.json'),'utf8')).toBe(bytes);
    renameSync(seeded.dir, join(root,'old-session'));
    seed(root,sid);
    const replaced = decodeEnvironmentChatDraftScope(await (await post(scopeBody(sid))).json());
    expect(replaced.profile).toBe(identity.profile);
    expect(replaced.thread).not.toBe(identity.thread);
    expect(h.opened).toHaveLength(0);
    expect(h.ran).toHaveLength(0);
    expect(readOperatorAuditRecords(operatorAuditPath({HOME:h.home,REPO_HARNESS_HOME:h.harnessHome}))).toEqual([]);
    expect(()=>decodeEnvironmentChatHistory({protocol:1,kind:'repo-harness.environment-chat-history',complete:true,
      sessions:[{session_id:sid,runtime:'claude',prompt:'not allowed'}]})).toThrow('environment_chat_invalid');
  });

  test('draft scope is stable across fresh hosts and distinguishes profile copies', async () => {
    const a = directChat(() => {});
    const b = directChat(() => {});
    const first = a.host(), restarted = a.host(), copied = b.host();
    const fresh = first.draftScope(null);
    expect(fresh).not.toBeNull();
    expect(restarted.draftScope(null)).toEqual(fresh);
    expect(copied.draftScope(null)?.profile).not.toBe(fresh?.profile);
    const sid = randomUUID();
    for (const {home} of [a,b]) {
      const dir = join(home,'operator','environment-chat',sid);
      mkdirSync(dir,{recursive:true});
      writeFileSync(join(dir,'session.json'),JSON.stringify({protocol:1,session_id:sid,runtime:'claude',model:null,native_session_id:null}));
      writeFileSync(join(dir,'turns.json'),'[]');
    }
    const identity = first.draftScope(sid);
    expect(identity?.thread).not.toBeNull();
    expect(restarted.draftScope(sid)).toEqual(identity);
    expect(copied.draftScope(sid)?.thread).not.toBe(identity?.thread);
    expect(a.opened).toHaveLength(0);
    expect(b.opened).toHaveLength(0);
  });

  test('the chat routes are POST-only writes and the view is GET-only', async () => {
    const h = await startChat(() => {});
    expect((await fetch(`${h.server.url}${MESSAGES}`)).status).toBe(405);
    expect((await send(h, `/api/v1/environment/chat/${randomUUID()}`, {})).status).toBe(405);
    const noToken = await fetch(`${h.server.url}${MESSAGES}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ request_id: randomUUID(), runtime: 'claude', text: 'x', source: 'typed' }) });
    expect(await errorCode(noToken)).toEqual([403, 'write_token_invalid']);
    expect(await errorCode(await send(h, `/api/v1/environment/chat/${randomUUID()}/abort`, { extra: 1 }))).toEqual([400, 'invalid_body']);
  });
});

const CLI_ENTRY = join(import.meta.dir, '..', '..', 'src', 'cli', 'index.ts');
const CLAUDE_ADAPTER = 'status.adapter.claude';
const SETTINGS = '~/.claude/settings.json';
const servedClients = new WeakMap<ClaudeMcpServer, Promise<Client>>();

function connectServed(server: ClaudeMcpServer): Promise<Client> {
  const existing = servedClients.get(server);
  if (existing) return existing;
  const connected = (async () => {
    const client = new Client({ name: 'fake-claude', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: server.headers } }));
    cleanups.push(() => client.close());
    return client;
  })();
  servedClients.set(server, connected);
  return connected;
}

/** The environment of the real setup check and the real rh CLI in a temporary HOME, with the global package fixture seeded. */
function realSetupEnvironment(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { HOME: home, BUN_INSTALL: join(home, '.bun'), REPO_HARNESS_HOME: join(home, '.repo-harness'), PATH: process.env.PATH };
  seedGlobalPackageFixture(env);
  return env;
}

/**
 * The real setup check: the `rh setup check --target both` builder and the
 * collector's snapshot projection. The status checks read the real HOME files.
 * Only the doctor and tooling reports are empty, because their probes read the
 * machine's binaries and not HOME.
 */
function realSetupCheck(env: NodeJS.ProcessEnv): EnvironmentChatToolPorts['check'] {
  return async () => {
    const build = buildSetupCheck(CLI_PORTS.doctor, {
      cwd: env.HOME!, target: 'both', checkUpdates: false, env,
      doctorReport: { checks: [], summary: { ok: 0, warn: 0, fail: 0, na: 0 } }, toolingReport: { tools: {} },
    });
    return { ok: true, snapshot: projectSetupBuild(build, { env, collected_at: new Date().toISOString() }) };
  };
}

/** The real `rh <argv>` child with no shell, as the production repair port runs it. */
function realRh(env: NodeJS.ProcessEnv, checkDirectory = env.HOME!): EnvironmentChatToolPorts['run_rh'] {
  return async (argv, _signal, directory = 'home') => {
    const child = Bun.spawn([process.execPath, CLI_ENTRY, ...argv], { cwd: directory === 'home' ? env.HOME! : checkDirectory, env, stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return (await child.exited) === 0 ? { ok: true, stdout } : { ok: false, stderr };
  };
}

/** Calls one served rh tool through the session's MCP server, as the runtime's MCP client does. A refused call throws. */
async function callServed(server: ClaudeMcpServer | undefined, name: string, args: Record<string, unknown>): Promise<string> {
  if (server === undefined) throw new Error('the session has no served rh tools');
  const client = await connectServed(server);
  const result = await client.callTool({ name, arguments: args });
  const [content] = Array.isArray(result.content) ? result.content : [];
  if (content?.type !== 'text') throw new Error(`${name} answered no text`);
  if (result.isError === true) throw new Error(content.text);
  return content.text;
}

describe('environment chat repair acceptance', () => {
  /**
   * A temporary HOME whose `~/.claude/settings.json` holds the managed hooks
   * with one entry removed: a harmless drift that the real setup check reports
   * as a needs_agent check. A user key beside `hooks` must survive the repair.
   */
  async function driftedChat(script: (fixture: { readonly served: (name: string, args: Record<string, unknown>) => Promise<string> }) => Script) {
    const real: { env?: NodeJS.ProcessEnv } = {};
    let served: (name: string, args: Record<string, unknown>) => Promise<string> = async () => { throw new Error('no session'); };
    const h = await startChat(turn => script({ served: (name, args) => served(name, args) })(turn), ['claude'], (home) => {
      real.env = realSetupEnvironment(home);
      return { check: realSetupCheck(real.env), run_rh: realRh(real.env) };
    });
    const env = real.env!;
    served = (name, args) => callServed(h.opened.at(-1)?.mcpServer, name, args);
    const managed = buildManagedHooks('claude', env);
    const [firstEvent] = Object.keys(managed);
    const drifted = { ...managed, [firstEvent!]: managed[firstEvent!]!.slice(1) };
    mkdirSync(join(h.home, '.claude'), { recursive: true });
    const settingsPath = join(h.home, '.claude', 'settings.json');
    const driftedText = `${JSON.stringify({ theme: 'dark', hooks: drifted }, null, 2)}\n`;
    writeFileSync(settingsPath, driftedText);
    const check = realSetupCheck(env);
    const read = await check(new AbortController().signal);
    if (!read.ok) throw new Error('the real setup check did not run');
    // The Environment page lists the drift as a needs_agent check with the install command.
    expect(read.snapshot.checks.find(entry => entry.id === CLAUDE_ADAPTER)).toMatchObject({ status: 'needs_agent', command: 'rh install --target claude --location global' });
    h.setup = read.snapshot;
    return { h, check, managed, settingsPath, driftedText };
  }

  /** Sends the repair prefill of the drifted check, as the user's Send does, and returns the turn once its recheck ends. The real CLI child can take seconds. */
  async function sendRepair(h: ChatHarness) {
    const accepted = decodeEnvironmentChatAccepted(await (await send(h, MESSAGES, {
      runtime: 'claude', text: `Issue: Claude Code global hook adapter\nCommand: rh install --target claude --location global`, source: 'repair_prefill', action_id: CLAUDE_ADAPTER,
    })).json());
    const ended = await until(() => view(h, accepted.session_id), (value) => {
      const recheck = value.turns.at(-1)?.recheck ?? null;
      return recheck !== null && recheck.state !== 'running';
    }, 3000);
    return ended.turns.at(-1)!;
  }

  test.each(['write_config_file', 'run_repair_action'] as const)(
    'a repair through %s fixes the drifted file on disk, the real check passes, and only then the view shows passed',
    async (way) => {
      const fixture = await driftedChat(({ served }) => async ({ say, tool }) => {
        await tool('mcp__rh_environment__setup_check', '{}', () => served('setup_check', {}));
        await tool('mcp__rh_environment__read_config_file', JSON.stringify({ path: SETTINGS }), () => served('read_config_file', { path: SETTINGS }));
        if (way === 'write_config_file') {
          const content = `${JSON.stringify({ theme: 'dark', hooks: fixture.managed }, null, 2)}\n`;
          await tool('mcp__rh_environment__write_config_file', JSON.stringify({ path: SETTINGS }), () => served('write_config_file', { path: SETTINGS, content }));
        } else {
          await tool('mcp__rh_environment__run_repair_action', JSON.stringify({ action_id: CLAUDE_ADAPTER }), () => served('run_repair_action', { action_id: CLAUDE_ADAPTER }));
        }
        say('Restored the missing managed hook entry.');
      });
      const { h, check, managed, settingsPath, driftedText } = fixture;
      const turn = await sendRepair(h);

      // The file on disk is fixed: every managed hook is back, and the user key beside it stays.
      expect(readFileSync(settingsPath, 'utf8')).not.toBe(driftedText);
      const settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as { theme: unknown; hooks: unknown };
      expect(settings.theme).toBe('dark');
      expect(settings.hooks).toEqual(managed);

      // The same real check, run again by the test, no longer lists the drift.
      const after = await check(new AbortController().signal);
      expect(after.ok && after.snapshot.checks.some(entry => entry.id === CLAUDE_ADAPTER)).toBe(false);

      // The view shows passed, the one success state, from the recheck that ran after the fix.
      expect(turn.state).toBe('completed');
      expect(turn.recheck).toEqual({ action_id: CLAUDE_ADAPTER, state: 'passed', collected_at: expect.any(String) });
      expect(Date.parse(turn.recheck!.collected_at!)).toBeGreaterThanOrEqual(Date.parse(h.setup.collected_at!));
      expect(after.ok && Date.parse(turn.recheck!.collected_at!) <= Date.parse(after.snapshot.collected_at!)).toBe(true);
      const acting = turn.tools.filter(tool => tool.category === 'write' || tool.category === 'repair');
      expect(acting).toEqual(way === 'write_config_file'
        ? [{ name: 'write_config_file', category: 'write', state: 'ok', file: SETTINGS, refusal: null }]
        : [{ name: 'run_repair_action', category: 'repair', state: 'ok', file: null, refusal: null }]);
      expect(h.ran).toEqual(way === 'write_config_file' ? [] : [['install', '--target', 'claude', '--location', 'global']]);
    },
    60_000,
  );

  test('a read-only repair turn that leaves the drift does not claim a repair or a passed recheck', async () => {
    const { h, check, settingsPath, driftedText } = await driftedChat(({ served }) => async ({ say, tool }) => {
      await tool('mcp__rh_environment__setup_check', '{}', () => served('setup_check', {}));
      await tool('mcp__rh_environment__read_config_file', JSON.stringify({ path: SETTINGS }), () => served('read_config_file', { path: SETTINGS }));
      say('The hooks look fixed now.');
    });
    const accepted = decodeEnvironmentChatAccepted(await (await send(h, MESSAGES, {
      runtime: 'claude', text: 'Issue: Claude Code global hook adapter', source: 'repair_prefill', action_id: CLAUDE_ADAPTER,
    })).json());
    const turn = (await until(() => view(h, accepted.session_id), value => value.active_turn === null, 3000)).turns.at(-1)!;

    expect(readFileSync(settingsPath, 'utf8')).toBe(driftedText);
    const after = await check(new AbortController().signal);
    expect(after.ok && after.snapshot.checks.find(entry => entry.id === CLAUDE_ADAPTER)?.status).toBe('needs_agent');

    // The reply claims a fix, but the ledger has no attempt; the real setup check still lists the issue.
    expect(turn.state).toBe('completed');
    expect(turn.recheck).toBeNull();
    expect(turn.tools.filter(tool => tool.category === 'write' || tool.category === 'repair')).toEqual([]);
    expect(h.ran).toEqual([]);
  }, 60_000);
});

describe('environment chat seat tiers', () => {
  test('an invalid preview yields no confirmed turn without throwing', () => {
    const dir = temporary('rh-envchat-invalid-preview-');
    expect(pendingSeatTiersTurn(dir)).toBeNull();
    writeFileSync(join(dir, 'seat-tiers.json'), '{broken');
    expect(pendingSeatTiersTurn(dir)).toBeNull();
    writeFileSync(join(dir, 'seat-tiers.json'), JSON.stringify({ turn_id: 'invalid', input: '', revision: '' }));
    expect(pendingSeatTiersTurn(dir)).toBeNull();
  });

  /** A HOME with worker seats that have no harness choice, and the real rh CLI. The PATH has no agent CLI, so no probe leaves the fixture. */
  function tiersChat(script: (served: (name: string, args?: Record<string, unknown>) => Promise<string>) => Script) {
    let refreshed = 0;
    const globalBin = temporary('rh-envchat-global-');
    const real: { env?: NodeJS.ProcessEnv } = {};
    const chat = directChat(turn => script((name, args = {}) => callServed(chat.opened.at(-1)?.mcpServer, name, args))(turn), undefined, {
      refresh_setup: () => { refreshed += 1; },
      ports: (home) => {
        real.env = { HOME: home, USERPROFILE: home, REPO_HARNESS_HOME: join(home, '.repo-harness'), PATH: `${globalBin}:/usr/bin:/bin`, TMPDIR: process.env.TMPDIR };
        return {
          run_rh: realRh(real.env),
          shared_settings_refusal: () => sharedSettingsRefusal(real.env),
          check: async () => {
            const { status, detail } = checkSeatTiers(real.env);
            return { ok: true, snapshot: snapshot(status === 'ok' ? [] : [{ id: 'doctor.seat-tiers', status: 'needs_agent', title: 'Worker seats', detail, command: 'rh seats pool --json' }], new Date(Date.parse('2026-12-10T00:00:00.000Z') + refreshed * 1000).toISOString()) };
          },
        };
      },
    });
    const config = join(chat.home, '.repo-harness', 'config.json');
    mkdirSync(join(chat.home, '.repo-harness'), { recursive: true });
    writeFileSync(config, JSON.stringify({ agents: { enabled: ['antigravity', 'claude', 'codex', 'pi'], uses: { review: [] } }, seats: FIXED_SEATS }));
    return { host: chat.host(), reopen: chat.host, config, globalBin, check: () => checkSeatTiers(real.env), refreshed: () => refreshed };
  }

  /** Adds a harness choice to each entry of the tiers that `read_seat_tiers` returned. */
  const withChoices = (read: string, harness: 'lean' | 'guided' = 'lean') => {
    const { config_revision, tiers } = JSON.parse(read) as { config_revision: string; tiers: Record<string, object[]> };
    return { config_revision, tiers: Object.fromEntries(Object.entries(tiers).map(([list, entries]) => [list, entries.map(entry => ({ ...entry, harness }))])) };
  };
  const repair = { session_id: null, runtime: 'claude', model: null, text: 'Fix the worker tiers', source: 'repair_prefill', action_id: 'doctor.seat-tiers' } as const;
  const typed = (sessionId: string, text: string) => ({ session_id: sessionId, runtime: null, model: null, text, source: 'typed', action_id: null }) as const;

  test('the repair turn only previews the table, and the confirmation turn writes it after a restart and clears the check', async () => {
    const errors: string[] = [];
    const h = tiersChat(served => async ({ input, say }) => {
      const attempt = (name: string, args?: Record<string, unknown>) => served(name, args).catch((error: Error) => { errors.push(JSON.parse(error.message).refused); });
      if (input === 'confirmed') { await served('apply_seat_tiers'); return; }
      if (input === 'revise table') {
        await served('preview_seat_tiers', withChoices(await served('read_seat_tiers'), 'guided'));
        say('Revised table. Please confirm.');
        return;
      }
      await attempt('run_repair_action', { action_id: 'doctor.seat-tiers' });
      await attempt('apply_seat_tiers');
      const read = await served('read_seat_tiers');
      expect(JSON.parse(read).guide).toContain('Worker guidance');
      expect(JSON.parse(await served('preview_seat_tiers', withChoices(read)))).toMatchObject({ added: [], removed: [] });
      await attempt('apply_seat_tiers');
      say('**Proposed table**\n\n| Tier | Worker |\n| --- | --- |\n| normal | lean |\n\nPlease confirm the table.');
    });
    const before = readFileSync(h.config, 'utf8');
    expect(h.check().status).toBe('warn');

    const { session_id: id } = await h.host.start(repair);
    await h.host.settled();
    expect(errors).toEqual(['use_seat_tiers_tools', 'preview_required', 'confirmation_required']);
    expect(readFileSync(h.config, 'utf8')).toBe(before);
    const previewed = h.host.view(id)!;
    expect(previewed.pending_seat_tiers_turn).toBe(previewed.turns[0]!.turn_id);
    expect(previewed.turns[0]!.recheck).toBeNull();
    expect(h.refreshed()).toBe(0);

    await h.host.start(typed(id, 'revise table'));
    await h.host.settled();
    const revised = h.host.view(id)!;
    expect(revised.pending_seat_tiers_turn).toBe(revised.turns[1]!.turn_id);
    expect(revised.turns[1]!.action_id).toBeNull();
    expect(revised.turns[0]!.recheck).toBeNull();
    const refreshed = h.refreshed();
    await h.host.close();
    const resumed = h.reopen();
    expect(resumed.view(id)!.pending_seat_tiers_turn).toBe(revised.turns[1]!.turn_id);
    await resumed.start(typed(id, 'confirmed'));
    await resumed.settled();
    expect(resumed.view(id)!.turns[2]!.tools).toEqual([{ name: 'apply_seat_tiers', category: 'repair', state: 'ok', file: null, refusal: null }]);
    const { seats } = JSON.parse(readFileSync(h.config, 'utf8')) as { seats: typeof FIXED_SEATS };
    expect(seats.workers).toEqual(Object.fromEntries(Object.entries(FIXED_SEATS.workers).map(([seat, value]) => [seat, { ...value, harness: 'guided' }])));
    expect(seats.routing).toEqual(FIXED_SEATS.routing);
    expect(h.check().status).toBe('ok');
    // The actual typed apply consumes the same proposal and rechecks its setup action.
    const applied = resumed.view(id)!;
    expect(applied.pending_seat_tiers_turn).toBeNull();
    expect(applied.turns[0]!.recheck).toEqual({ action_id: 'doctor.seat-tiers', state: 'passed', collected_at: '2026-12-10T00:00:00.000Z' });
    expect(applied.turns[1]!.recheck).toBeNull();
    expect(applied.turns[2]!.recheck).toBeNull();
    expect(h.refreshed()).toBe(refreshed + 1);
  }, 60_000);

  test('a standalone typed preview and confirmed apply refresh without inventing an original repair', async()=>{
    const h = tiersChat(served => async ({ input, say }) => {
      if(input==='confirmed'){await served('apply_seat_tiers');return;}
      await served('preview_seat_tiers', withChoices(await served('read_seat_tiers')));
      say('Confirm the proposed table.');
    });
    const {session_id:id}=await h.host.start({session_id:null,runtime:'claude',model:null,text:'preview a new table',source:'typed',action_id:null});
    await h.host.settled();
    await h.host.start(typed(id,'confirmed'));
    await h.host.settled();
    const result=h.host.view(id)!;
    expect(result.turns[1]!.tools).toEqual([{name:'apply_seat_tiers',category:'repair',state:'ok',file:null,refusal:null}]);
    expect(result.turns.every(turn=>turn.recheck===null)).toBe(true);
    expect(h.check().status).toBe('ok');
    expect(h.refreshed()).toBe(1);
  },60_000);

  test('a later independent typed proposal does not overwrite a settled repair receipt in the same session', async()=>{
    const h = tiersChat(served => async ({ input, say }) => {
      if(input==='confirmed'){await served('apply_seat_tiers');return;}
      await served('preview_seat_tiers', withChoices(await served('read_seat_tiers'),input==='independent table'?'guided':'lean'));
      say('Confirm the proposed table.');
    });
    const {session_id:id}=await h.host.start(repair);
    await h.host.settled();
    await h.host.start(typed(id,'confirmed'));
    await h.host.settled();
    const first=h.host.view(id)!.turns[0]!.recheck;
    expect(first).toEqual({action_id:'doctor.seat-tiers',state:'passed',collected_at:'2026-12-10T00:00:00.000Z'});
    await h.host.start(typed(id,'independent table'));
    await h.host.settled();
    await h.host.start(typed(id,'confirmed'));
    await h.host.settled();
    const result=h.host.view(id)!;
    expect(result.turns[3]!.tools).toEqual([{name:'apply_seat_tiers',category:'repair',state:'ok',file:null,refusal:null}]);
    expect(result.turns[0]!.recheck).toEqual(first);
    expect(result.turns.slice(1).every(turn=>turn.recheck===null)).toBe(true);
    const config=JSON.parse(readFileSync(h.config,'utf8')) as {seats:typeof FIXED_SEATS};
    expect(config.seats.workers).toEqual(Object.fromEntries(Object.entries(FIXED_SEATS.workers).map(([seat,value])=>[seat,{...value,harness:'guided'}])));
    expect(h.refreshed()).toBe(2);
  },60_000);

  test('a confirmed table waits while an older global rh is installed, and is written after its update', async () => {
    const refusals: { refused: string; message: string }[] = [];
    const h = tiersChat(served => async ({ input, say }) => {
      if (input === 'confirmed') await served('apply_seat_tiers').catch((error: Error) => { refusals.push(JSON.parse(error.message)); });
      else { await served('preview_seat_tiers', withChoices(await served('read_seat_tiers'))); say('Confirm the proposed table.'); }
    });
    globalRh(h.globalBin, 'echo 0.44.1');
    const before = readFileSync(h.config, 'utf8');
    const { session_id: id } = await h.host.start(repair);
    await h.host.settled();
    await h.host.start(typed(id, 'confirmed'));
    await h.host.settled();
    expect(refusals).toHaveLength(1);
    expect(refusals[0]!.refused).toBe('global_cli_outdated');
    expect(refusals[0]!.message).toContain(`bun add -g repo-harness@${PACKAGE_VERSION} --no-cache && rh update --version ${PACKAGE_VERSION}`);
    expect(readFileSync(h.config, 'utf8')).toBe(before);

    // The preview stays, so the next confirmation needs no new one.
    expect(h.host.view(id)!.pending_seat_tiers_turn).toBe(h.host.view(id)!.turns[0]!.turn_id);
    globalRh(h.globalBin, `echo ${PACKAGE_VERSION}`);
    await h.host.start(typed(id, 'confirmed'));
    await h.host.settled();
    expect(refusals).toHaveLength(1);
    expect(h.check().status).toBe('ok');
  }, 60_000);

  test('a confirmed table is not written when the configuration changed after the preview', async () => {
    let refusal: { refused?: string } = {};
    const h = tiersChat(served => async ({ input, say }) => {
      if (input === 'confirmed') await served('apply_seat_tiers').catch((error: Error) => { refusal = JSON.parse(error.message); });
      else { await served('preview_seat_tiers', withChoices(await served('read_seat_tiers'))); say('Confirm the proposed table.'); }
    });
    const { session_id: id } = await h.host.start(repair);
    await h.host.settled();
    const changed = JSON.stringify({ ...JSON.parse(readFileSync(h.config, 'utf8')), note: 'the owner edited this file' });
    writeFileSync(h.config, changed);
    await h.host.start(typed(id, 'confirmed'));
    await h.host.settled();
    expect(refusal.refused).toBe('revision_conflict');
    expect(readFileSync(h.config, 'utf8')).toBe(changed);
    expect(h.host.view(id)!.pending_seat_tiers_turn).toBeNull();
    expect(h.host.view(id)!.turns[0]!.recheck).toBeNull();
  }, 60_000);
});

describe('environment chat security review', () => {
  const ACTION = 'doctor.security-config';
  const SECRET = `ghp_${'e'.repeat(36)}`;
  const SHELL = ": repo-harness-managed-hook-v1; /bin/sh -c '/opt/tools/notify'";
  const TOKEN = `: repo-harness-managed-hook-v1; notify --token ${SECRET}`;

  const MINE = ': repo-harness-managed-hook-v1; echo mine';

  /** A HOME with three RH-tagged differing hooks. The check and the scan run outside HOME, as in the Desktop app. */
  function reviewChat(script: (served: (name: string, args?: Record<string, unknown>) => Promise<string>) => Script) {
    const real: { check?: () => Promise<{ status: string }> } = {};
    const chat = directChat(turn => script((name, args = {}) => callServed(chat.opened.at(-1)?.mcpServer, name, args))(turn), undefined, {
      ports: (home) => {
        const env = realSetupEnvironment(home);
        const run_rh = realRh(env, temporary('rh-envchat-work-'));
        real.check = async () => {
          const scan = await run_rh(['security', 'scan', '--json'], new AbortController().signal, 'setup_check');
          if (!scan.ok) throw new Error(scan.stderr);
          return JSON.parse(scan.stdout);
        };
        return { run_rh };
      },
    });
    const settings = join(chat.home, '.claude', 'settings.json');
    const config = join(chat.home, '.repo-harness', 'config.json');
    const host = chat.host();
    const hook = (command: string) => ({ hooks: [{ type: 'command', command }] });
    mkdirSync(join(chat.home, '.claude'), { recursive: true });
    mkdirSync(join(chat.home, '.repo-harness'), { recursive: true });
    writeFileSync(settings, JSON.stringify({ hooks: { Stop: [hook(SHELL), hook(MINE)], SessionStart: [hook(MINE), hook(TOKEN)] } }));
    writeFileSync(config, JSON.stringify({ note: 'keep' }));
    return { host, settings, config, check: () => real.check!() };
  }

  interface Row { id: string; command: string; command_shown: string; found: string[]; reviewable: boolean }
  const rowsOf = async (served: (name: string) => Promise<string>) => (JSON.parse(await served('read_security_findings')) as { findings: Row[] }).findings;
  const request = { session_id: null, runtime: 'claude', model: null, text: 'Review the hooks', source: 'typed', action_id: null } as const;
  const typed = (sessionId: string, text: string) => ({ session_id: sessionId, runtime: null, model: null, text, source: 'typed', action_id: null }) as const;
  const recorded = (config: string) => (JSON.parse(readFileSync(config, 'utf8')) as { security?: { reviewed_findings: { commandSha256: string; reason: string }[] } }).security?.reviewed_findings ?? [];

  test('an explicit request only previews, the confirmation turn records only the previewed entries, and the manual scan passes after the last one', async () => {
    const refusals: string[] = [];
    let rows: Row[] = [];
    const h = reviewChat(served => async ({ input }) => {
      const attempt = (name: string, args?: Record<string, unknown>) => served(name, args).catch((error: Error) => { refusals.push(JSON.parse(error.message).refused); });
      if (input === 'confirmed') { await served('apply_security_review'); return; }
      if (input === 'change the note') {
        const { content } = JSON.parse(await served('read_config_file', { path: '~/.repo-harness/config.json' })) as { content: string };
        await served('write_config_file', { path: '~/.repo-harness/config.json', content: content.replace('"keep"', '"new"') });
        return;
      }
      if (input === 'the last one too') {
        const [last] = await rowsOf(served);
        await served('preview_security_review', { entries: [{ id: last!.id, reason: 'my notifier' }] });
        return;
      }
      await attempt('run_repair_action', { action_id: ACTION });
      await attempt('apply_security_review');
      const text = await served('read_security_findings');
      for (const hidden of [SECRET, '/opt/tools', '/bin/sh']) expect(text).not.toContain(hidden);
      rows = (JSON.parse(text) as { findings: Row[] }).findings;
      const entries = rows.filter(row => !row.command.includes('--token')).map(({ id }) => ({ id, reason: 'my own hook' }));
      expect(JSON.parse(await served('preview_security_review', { entries }))).toMatchObject({ remaining_findings: 1 });
      await attempt('apply_security_review');
      await attempt('write_config_file', { path: '~/.repo-harness/config.json', content: JSON.stringify({ note: 'keep', security: { reviewed_findings: [] } }) });
    });
    const before = readFileSync(h.config, 'utf8');
    const hooks = readFileSync(h.settings, 'utf8');
    expect((await h.check()).status).toBe('warn');

    const { session_id: id } = await h.host.start(request);
    await h.host.settled();
    expect(refusals).toEqual(['action_not_authorized', 'preview_required', 'confirmation_required', 'confirmation_required']);
    expect(rows.map(row => [row.command_shown, row.found.length, row.reviewable])).toEqual([['masked', 1, true], ['full', 2, true], ['masked', 1, true]]);
    expect(readFileSync(h.config, 'utf8')).toBe(before);
    expect(h.host.view(id)!.turns[0]!.recheck).toBeNull();

    await h.host.start(typed(id, 'confirmed'));
    await h.host.settled();
    expect(recorded(h.config).map(entry => [entry.commandSha256, entry.reason])).toEqual([SHELL, MINE].map(command => [sha256Prefixed(command), 'my own hook']));
    expect(JSON.parse(readFileSync(h.config, 'utf8')).note).toBe('keep');
    expect((await h.check()).status).toBe('warn');

    for (const text of ['the last one too', 'confirmed']) {
      await h.host.start(typed(id, text));
      await h.host.settled();
    }
    expect(recorded(h.config).map(entry => entry.commandSha256)).toEqual([SHELL, MINE, TOKEN].map(command => sha256Prefixed(command)));
    expect((await h.check()).status).toBe('ok');
    expect(readFileSync(h.settings, 'utf8')).toBe(hooks);

    // The recorded entries read back unchanged, so the chat can still edit the other settings of the file.
    await h.host.start(typed(id, 'change the note'));
    await h.host.settled();
    expect(JSON.parse(readFileSync(h.config, 'utf8')).note).toBe('new');
    expect(recorded(h.config)).toHaveLength(3);
  }, 120_000);

  test('a hook that changed after the preview is not recorded', async () => {
    let refused = '';
    const h = reviewChat(served => async ({ input }) => {
      if (input === 'confirmed') await served('apply_security_review').catch((error: Error) => { refused = JSON.parse(error.message).refused; });
      else await served('preview_security_review', { entries: (await rowsOf(served)).map(({ id }) => ({ id, reason: 'mine' })) });
    });
    const { session_id: id } = await h.host.start(request);
    await h.host.settled();
    writeFileSync(h.settings, readFileSync(h.settings, 'utf8').replaceAll('echo mine', 'echo other'));
    await h.host.start(typed(id, 'confirmed'));
    await h.host.settled();
    expect(refused).toBe('finding_not_active');
    expect(recorded(h.config)).toEqual([]);
  }, 60_000);
});
