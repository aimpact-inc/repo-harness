import { afterEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import {
  checkEnvironmentDocContent,
  decodeEnvironmentChatAccepted,
  decodeEnvironmentChatMessageRequest,
  decodeEnvironmentChatView,
  ENVIRONMENT_CHAT_RUNTIME_IDS,
  ENVIRONMENT_CHAT_TEXT_MAX_CHARS,
  ENVIRONMENT_DOC_ZONES,
  environmentChatClaudeLaunchArgs,
  environmentChatShowsSecret,
  environmentRecheckState,
  environmentRepairPlan,
  environmentRepairPrefill,
  mergeEnvironmentDocKeys,
  placeEnvironmentDoc,
  isPublicEnvironmentChatText,
  publicEnvironmentChatText,
  type EnvironmentChatToolV1,
} from '../../src/core/operator/environment-chat';
import { checkSeatTiers, checkSecurityConfig } from '../../src/cli/commands/doctor';
import { buildSetupCheck } from '../../src/cli/commands/setup-check';
import { projectSetupBuild } from '../../src/cli/commands/setup-snapshot';
import { CLI_PORTS } from '../../src/cli/index';
import { buildManagedHooks } from '../../src/cli/installer/managed-entries';
import { sha256Prefixed } from '../../src/core/evidence/sha256';
import { decodeSetupSnapshot, unavailableSetupSnapshot } from '../../src/core/setup/decode';
import type { SetupCheck, SetupSnapshotV2 } from '../../src/core/setup/types';
import { createEnvironmentChatHost, type EnvironmentChatRuntimePort } from '../../src/effects/operator/environment-chat-host';
import { environmentChatTools, slashPath, type EnvironmentChatToolPorts, type EnvironmentChatTurnLedger } from '../../src/effects/operator/environment-chat-tools';
import { sharedSettingsRefusal } from '../../src/effects/operator/global-cli';
import { openRestrictedClaudeSession, type ClaudeMcpServer, type ClaudeSessionOptions } from '../../src/effects/operator/restricted-claude-session';
import { startOperatorServer, type OperatorServerHandle } from '../../src/effects/operator/server';
import { operatorAuditPath } from '../../src/effects/operator/write-audit';
import { processExists } from '../../src/effects/process-group-termination';
import { assertLinearRedactionScaling } from '../helpers/redaction-scaling';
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

function snapshot(checks: readonly SetupCheck[]): SetupSnapshotV2 {
  const hosts = ['claude', 'codex', 'pi', 'antigravity'].map(host => ({
    host, reported: false, adapter_check: null, detected: null, adapter: null, cli_version: null, ...(host === 'pi' ? { package_check: null } : {}),
  }));
  return decodeSetupSnapshot({
    ...unavailableSetupSnapshot(), status: 'ready', reason: null, collected_at: '2026-12-10T00:00:00.000Z', setup_status: 'attention',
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

  test('a value stored under a secret name is masked in JSON, TOML and header lines, and the text stays valid', () => {
    const json = ['{"env":{"OPENAI_API_KEY":"hunter2"}}', '{"api_key": "hunter2"}', '{"token":"hunter2","n":1}', '{"headers":{"x-api-key":"hunter2"}}', '{"headers":{"Authorization":"Bearer hunter2","b":"c"}}',
      '{"clientSecret":"a\\"hunter2","password":"-hunter2","b":"c"}', '{"headers":["x-api-key: hunter2","b"]}', '{"args":["--token","","--password","\\"hunter2","u"]}'];
    const text = ['api_key = "hunter2"', "api_key = 'hunter2' # c", 'headers = { "X-Api-Key" = "hunter2" }', '[mcp.headers]\n"X-Api-Key" = "hunter2"\na = "b"', 'password = """\nhunter2\nhunter2"""\nb = 1',
      'x-api-key: hunter2', 'X-Auth: Bearer hunter2', '  - x-api-key: hunter2 b', 'a: b\n  - x-api-key: hunter2 hunter2\nb: c', 'const apiKey = "hunter2";'];
    for (const plain of [...json, ...text]) {
      const nested = JSON.stringify({ text: plain });
      for (const raw of [plain, nested, JSON.stringify({ text: nested })]) {
        const shown = publicEnvironmentChatText(raw, null);
        expect(shown).not.toContain('hunter2');
        expect(shown).toContain('[REDACTED]');
        expect(isPublicEnvironmentChatText(shown)).toBe(true);
        if (raw !== plain || json.includes(plain)) expect(Object.keys(JSON.parse(shown))).toEqual(Object.keys(JSON.parse(raw)));
      }
    }
    for (const plain of ['{"env":{"OPENAI_API_KEY":"$OPENAI_API_KEY"},"api_key":"${KEY}","token":"","max_tokens":"8","token_count":3,"token":true}', '{"key":"ctrl+a","cache_key":"k","env_key":"OPENAI_API_KEY"}',
      'bearer_token_env_var = "MY_TOKEN"', 'X-Token: $TOKEN', 'persist-credentials: false', '- Authorization: the owner approved it.', 'github-token: ${{ github.token }}', 'token="$(cat "$file")"', 'The token: use it. Password: see the docs.']) {
      expect(publicEnvironmentChatText(plain, null)).toBe(plain);
    }
    // A mask that makes a text shorter does not lift the length limit.
    expect(publicEnvironmentChatText(JSON.stringify({ a: 'a'.repeat(19_951), args: ['--password', 'hunter2 hunter2 hunter2'] }), null)).toBe('[withheld]');
    expect(publicEnvironmentChatText('password = """\nhunter2\n"""\nb = 1', null)).toBe('password = """[REDACTED]"""\nb = 1');
  });

  test('each secret name, value and form is masked at each JSON level, and the text stays valid', () => {
    const names = ['password', 'api_key', 'apiKey', 'DB__PASSWORD', '_authToken', 'AZURE_OPENAI_KEY', 'DD-APPLICATION-KEY', 'X-Api-Key', 'my.token'];
    const values = ['hunter2', '-hunter2', '--hunter2 x', '$(x)hunter2', '$(hunter2', '""hunter2', "'hunter2", 'a "b" hunter2', 'hunter2\\', 'a\\nhunter2', '[hunter2', 'a, hunter2 }'];
    const forms: ((name: string, value: string) => string)[] = [
      (name, value) => JSON.stringify({ env: { [name]: value }, n: 1 }),
      (name, value) => JSON.stringify({ prompt: 'Enter the password: ', [name]: value, match: 'token=' }, null, 2),
      (name, value) => JSON.stringify({ a: [`${name}: `, `\t${name.replace('.', '-')}: ${value}`].slice(/^(?:DD|X)-/u.test(name) ? 0 : 2), args: ['wget', '--password', value, 'u'] }),
      (_, value) => JSON.stringify({ text: `next: a\nx-api-key: ${value}\nb: c` }, null, 2),
      (name, value) => JSON.stringify({ toml: `${name.includes('.') ? name : `env.${name}`} = ${JSON.stringify(value)}\nb = 1` }),
      (name, value) => JSON.stringify({ toml: `headers."${name}" = ${JSON.stringify(value)}\n{ a = "token: ", ${JSON.stringify(name)} = ${JSON.stringify(value)} }` }),
    ];
    const strings = (value: unknown): string[] => typeof value === 'string' ? [value] : typeof value === 'object' && value !== null ? Object.entries(value).flatMap(([key, entry]) => [key, ...strings(entry)]) : [];
    for (const name of names) for (const value of values) for (const form of forms) {
      let text = form(name, value);
      for (let depth = 0; depth < 3; depth++) {
        const shown = publicEnvironmentChatText(text, null);
        expect(shown).not.toContain('hunter2');
        // The shared rules withhold some texts with an upper-case name.
        if (name === 'DB__PASSWORD' && shown === '[withheld]') break;
        expect(strings(JSON.parse(shown))).toHaveLength(strings(JSON.parse(text)).length);
        text = JSON.stringify({ text });
      }
    }
    for (const [text, masked] of [
      ['env.api_key = "hunter2"', 'env.api_key = "[REDACTED]"'],
      ['DD-APPLICATION-KEY: hunter2', 'DD-APPLICATION-KEY: [REDACTED]'],
      ['ApiKey: hunter2', 'ApiKey: [REDACTED]'],
      ['Token: hunter2', 'Token: [REDACTED]'],
      ['use `x-api-key: hunter2` here', 'use `x-api-key: [REDACTED]` here'],
      ["['x-api-key: hunter2', 'b']", "['x-api-key: [REDACTED]', 'b']"],
      ['const q = "password: "; const apiKey = "hunter2";', 'const q = "password: "; const apiKey = "[REDACTED]";'],
      ['{"a":"--password","_authToken":"hunter2"}', '{"a":"--password","[REDACTED]":"[REDACTED]"}'],
      ['{"text":"x-api-key: hunter2\\nx-auth-token: $TOKEN\\nend"}', '{"text":"x-api-key: [REDACTED]\\nx-auth-token: $TOKEN\\nend"}'],
      ['password = "\\"\\"hunter2"\nn = 1', 'password = "[REDACTED]"\nn = 1'],
    ] as const) expect(publicEnvironmentChatText(text, null)).toBe(masked);
    for (const plain of ['{"match":"password=","n":1}', '{"prompt":"Password: ","n":1}', '{"a":["--ask-password","-x"]}', 'It sends the key in `Authorization: Bearer` headers.', 'KEY="$2"']) {
      expect(publicEnvironmentChatText(plain, null)).toBe(plain);
    }
  });

  test('each credential in an argument list is masked, also after another credential', () => {
    const values = ['hunter2', '-hunter2', '$hunter2', '${hunter2}', '$(hunter2)', 'a hunter2', "it's hunter2", '"hunter2', 'hunter2 --x'];
    const items = (value: string) => [[`--password=${value}`], [`--proxy-password=${value}`], ['--password', value], [`--header=Authorization: Basic ${value}`], [`--proxy-header=X-Auth-Token: a ${value}`],
      ['-H', `Authorization: Bearer ${value}`], ['--header', `apikey: a ${value}`]];
    // `$x` in a header is a variable.
    const secret = (item: readonly string[], value: string) => !value.startsWith('$') || !/header|-H/u.test(item[0]!);
    for (const value of values) for (const first of items(value)) for (const second of items(value)) {
      if (!secret(first, value) || !secret(second, value)) continue;
      for (const args of [['wget', ...first, ...second, 'u'], ['wget', '-x', ...first, 'u', ...second]]) {
        let text = JSON.stringify({ args });
        for (let depth = 0; depth < 3; depth++) {
          const shown = publicEnvironmentChatText(text, null);
          expect(shown).not.toContain('hunter2');
          expect(isPublicEnvironmentChatText(shown)).toBe(true);
          text = JSON.stringify({ text });
        }
      }
    }
    for (const name of ['apikey', 'apiKey', 'token', 'auth', 'jwt', 'pat', 'authorization', 'Token']) {
      const text = JSON.stringify({ headers: [`${name}: hunter2`] });
      const masked = JSON.stringify({ headers: [`${name}: [REDACTED]`] });
      expect(publicEnvironmentChatText(text, null)).toBe(masked);
      expect(publicEnvironmentChatText(JSON.stringify({ text }), null)).toBe(JSON.stringify({ text: masked }));
      const lines = `GET / HTTP/1.1\r\nAccept: text/plain\r\n${name}: hunter2\r\nHost: a`;
      const expected = lines.replace('hunter2', '[REDACTED]');
      expect(publicEnvironmentChatText(JSON.stringify({ lines }), null)).toBe(JSON.stringify({ lines: expected }));
      for (const [start, end] of [['"', '"'], ['"""\n', '"""'], ["'''\n", "'''"], ['"""\nHost: a\n', '\nb: c"""']] as const) {
        const toml = `header = ${start}${name}: hunter2${end}\nn = 1`;
        expect(publicEnvironmentChatText(toml, null)).toBe(toml.replace('hunter2', '[REDACTED]'));
        expect(publicEnvironmentChatText(JSON.stringify({ toml }), null)).toBe(JSON.stringify({ toml: toml.replace('hunter2', '[REDACTED]') }));
      }
    }
    for (const code of ['interface A {\n  token: string;\n  auth: {\n    pat: number;\n  }\n}', 'const a = {\n  token: null,\n  auth: true,\n  password: 5,\n  api_key: ${PW},\n  pat: $PW;\n};', 'auth: (\ntoken: [\n']) {
      for (const text of [code, JSON.stringify({ code }), JSON.stringify({ text: JSON.stringify({ code }) })]) expect(publicEnvironmentChatText(text, null)).toBe(text);
    }
  });

  test('only a complete word before key makes a name public', () => {
    for (const name of ['DAEMON_KEY', 'SCREENSHOT_KEY', 'CLOUDFLARE_TURN_KEY', 'COMMON_KEY', 'RETURN_KEY', 'CONVERSION_KEY', 'screenshotKey', 'daemonKey',
      'turnKey', 'openai.api.key', 'API Key', 'private key']) {
      const text = JSON.stringify({ env: { [name]: 'hunter2' } });
      const masked = JSON.stringify({ env: { [name]: '[REDACTED]' } });
      expect(publicEnvironmentChatText(text, null)).toBe(masked);
      expect(publicEnvironmentChatText(JSON.stringify({ text }), null)).toBe(JSON.stringify({ text: masked }));
    }
    expect(publicEnvironmentChatText('x-daemon-key: hunter2', null)).toBe('x-daemon-key: [REDACTED]');
    for (const name of ['key', 'hotkey', 'hotKey', 'globalHotkey', 'monkey', 'turnkey', 'TURNKEY', 'CACHE_KEY', 'cacheKey', 'sshPublicKey', 'SSHPublicKey', 'home.problem.key']) {
      const text = JSON.stringify({ [name]: 'text' });
      expect(publicEnvironmentChatText(text, null)).toBe(text);
    }
  });

  test('a value under a secret name is masked in each kind of TOML string, and the TOML stays valid', () => {
    const documents = [
      `env = { SIZE = '6"', password = ",hunter2" }`,
      `env = { NOTE = "it's ok", password = "example',hunter2" }`,
      `header = '''x-api-key: hunter2'''\nn = 1`,
      `header = '''\nX-Auth-Token: hunter2\nAccept: text'''\nn = 1`,
      `header = """\nx-api-key: hunter2"""\nn = 1`,
      `password = 'hunter2\\'\nn = 1`,
      `env = { password = 'hunter2\\', a."b" = 'c' }`,
      `args = ['a\\', 'token=']\nm = { u = """\n--flag"\\"""", password = """\n'hunter2\\\\""" }`,
      `c = { p.x = '''""v6"''', p.x-api-key = "'hunter2, hunter2" }`,
      `a = "b" # password: \n'apiKey' = 'hunter2' # it's "x`,
      `api_key = """"hunter2""""\nb = '''\'hunter'''\'`,
      `db.password = "basic hunter2"\nn = ["password: ", 'token=']`,
      ...['"', "'", "'''", '"""'].map(quote => ['password = ', 'password='].flatMap(start => ['# note', '#note'].map(note => `${start}${quote}hunter2${quote}${note}\nn = 1`))).flat(),
      `aws.secret.key = "hunter2"\nn = 1`,
    ];
    for (const document of documents) {
      const before = Bun.TOML.parse(document);
      const shown = publicEnvironmentChatText(document, null);
      expect(shown).not.toContain('hunter2');
      expect(Object.keys(Bun.TOML.parse(shown))).toEqual(Object.keys(before));
      let text = document;
      for (let depth = 0; depth < 2; depth++) {
        text = JSON.stringify({ text });
        expect(publicEnvironmentChatText(text, null)).toBe(depth === 0 ? JSON.stringify({ text: shown }) : JSON.stringify({ text: JSON.stringify({ text: shown }) }));
      }
    }
    for (const [text, masked] of [
      ['{"env":{"DB_PASSWORD":"basic"},"password":"bearer"}', '{"env":{"DB_PASSWORD":"[REDACTED]"},"password":"[REDACTED]"}'],
      ['{"s":"- authorization: hunter2"}', '{"s":"- authorization: [REDACTED]"}'],
      ['["> authorization: ApiKey hunter2"]', '["> authorization: [REDACTED]"]'],
      ["- '- x-api-key: hunter2'", "- '- x-api-key: [REDACTED]'"],
      [`{"h":"x-api-key: '''hunter2","b":1}`, '{"h":"x-api-key: [REDACTED]","b":1}'],
      [`{"doc":"use password = '''","api_key":"hunter2","b":"c"}`, `{"doc":"use password = '''","api_key":"[REDACTED]","b":"c"}`],
      ['{"pass\\u0077ord":"hunter2"}', '{"pass\\u0077ord":"[REDACTED]"}'],
      ['("wget", "--password=two hunter2")', '("wget", "--password=[REDACTED]")'],
      // The text starts and ends inside a string.
      ['nter2","api_key":"hunter2","b":"c', 'nter2","api_key":"[REDACTED]","b":"c'],
      ["const dir = 'a\\\\'; const apiKey = '-hunter2';", "const dir = 'a\\\\'; const apiKey = '[REDACTED]';"],
      ["`config.toml`'s password = '!hunter2'", "`config.toml`'s password = '[REDACTED]'"],
      ['{"db-password":"basic hunter2"}', '{"db-password":"[REDACTED]"}'],
      ["**x**'s password = '!hunter2'", "**x**'s password = '[REDACTED]'"],
      [`"config.toml"'s password = '!hunter2'`, `"config.toml"'s password = '[REDACTED]'`],
      ["password: 'it''s hunter2'", "password: '[REDACTED]'"],
      ['aws.secret."key" = "hunter2"', 'aws.secret."key" = "[REDACTED]"'],
      ['"password": # the login\n  "hunter2"', '"password": # the login\n  "[REDACTED]"'],
      ['"deploy key": "hunter2"', '"deploy key": "[REDACTED]"'],
      ['x-api-key: # hunter2', 'x-api-key: [REDACTED]'],
      ['Host: a\napikey:hunter2', 'Host: a\napikey:[REDACTED]'],
      ['{"headers":["password:!!!!!!!!"]}', '{"headers":["password:[REDACTED]"]}'],
      ['Host: a\npassword:!@#$%^&*', 'Host: a\npassword:[REDACTED]'],
      ['see `password:!@#$`', 'see `password:[REDACTED]`'],
      ['{password: ${PW:-hunter2}, a: b}', '{password: [REDACTED], a: b}'],
      ['{password: ${PW}, token: hunter2}', '{password: ${PW}, token: [REDACTED]}'],
      ['see `Authorization: a hunter2`', 'see `Authorization: [REDACTED]`'],
      ['x-api-key: [a\n  hunter2]\nb: c', 'x-api-key: [REDACTED]\nb: c'],
      ...['[a]', '[]', '{}', '[a]:', '{{X}}'].flatMap(start => [
        [`Token: ${start}hunter2`, 'Token: [REDACTED]'],
        [`a: b\ntoken: ${start}hunter2\nc: d`, 'a: b\ntoken: [REDACTED]\nc: d'],
        [JSON.stringify({ headers: [`apikey: ${start}hunter2`] }), '{"headers":["apikey: [REDACTED]"]}'],
      ] as const),
      ...['[{hunter2', '[$hunter2', "{'hunter2", '{"hunter2', '{$:hunter2', '[1{hunter2~', '""]hunter2', "''${x}hunter2", '{{#k!hunter2}}', '[{hunter2}]'].flatMap(value => [
        [`Host: a\r\npassword: ${value}\r\n\r\n`, 'Host: a\npassword: [REDACTED]\n\n'],
        [JSON.stringify({ headers: [`password: ${value}`] }), '{"headers":["password: [REDACTED]"]}'],
      ] as const),
      ...['"$hunter2', '"<hunter2>', "'$hunter2"].flatMap(value => [
        [`password: ${value}\na: b`, `password: ${value[0]}[REDACTED]\na: b`],
        [`Authorization: ${value}`, 'Authorization: [REDACTED]'],
      ] as const),
      ['secrets:\n  - "{hunter2 # hunter2"\n  - b', 'secrets:\n  - "[REDACTED]"\n  - [REDACTED]'],
      ['Host: a\napikey:hunter2 b, hunter2\nc: d', 'Host: a\napikey:[REDACTED]\nc: d'],
      ['x-api-key: > #hunter2', 'x-api-key: [REDACTED]'],
      ['Authorization: &[hunter2, |', 'Authorization: [REDACTED]'],
      ['Authorization: &hunter2 |\nHost: a', 'Authorization: [REDACTED]\nHost: a'],
      ['token: [redacted]hunter2', 'token: [REDACTED]'],
      ['password: {a: b}hunter2', 'password: [REDACTED]'],
      ['{token: []hunter2, a: b}', '{token: [][REDACTED], a: b}'],
      ['x-api-key: |#hunter2', 'x-api-key: [REDACTED]'],
      ['x-api-key: | # hunter2', 'x-api-key: [REDACTED]'],
      [`ab''", env._authToken = '# hunter2:' }`, `ab''", env._authToken = '[REDACTED]' }`],
      ['"apiKey = \\"# hunter2{', '"apiKey = \\"[REDACTED]'],
      [`api_key="it"'s hunter2'`, `api_key="[REDACTED]"'[REDACTED]'`],
      ['password="a"b"hunter2"', 'password="[REDACTED]"[REDACTED]"[REDACTED]"'],
      ["client_secret = '''a hunter2 token=", "client_secret = '''[REDACTED]"],
      ['token: {value:\n  a: hunter2', 'token: {value:\n  a: [REDACTED]'],
    ] as const) expect(publicEnvironmentChatText(text, null)).toBe(masked);
    for (const plain of ['{"hotkey":"ctrl+k","monkey":"example"}', `a = 'token=' # c\nn = "password: "`, 'token: [$a,$b]', 'token: {{ .Values.token | quote }}', '"api_key": [{\n', 'token: {value:', 'failed: token=[redacted]. Run: rh upgrade', 'token: [redacted]. Run it again', "'home.problem.key': 'Problem'"]) {
      expect(publicEnvironmentChatText(plain, null)).toBe(plain);
    }
    expectLinear('a_', ': "a"');
  });

  // Four times the text takes less than eight times the CPU time.
  const expectLinear = (unit: string, end = '') => {
    const run = (length: number) => () => { publicEnvironmentChatText(unit.repeat(length / unit.length | 0) + end, null); };
    assertLinearRedactionScaling(JSON.stringify(unit), run(4_900), run(19_600));
  };

  // Each text also comes as JSON text, one and two levels deep. The mask is the same at each level.
  const expectMasked = (cases: readonly (readonly [string, string])[]) => {
    for (const [text, masked] of cases) {
      let [raw, shown] = [text, masked];
      for (let depth = 0; depth < 3; depth++) {
        expect(publicEnvironmentChatText(raw, null)).toBe(shown);
        // An agent can quote a masked text: a second pass changes nothing.
        expect(publicEnvironmentChatText(shown, null)).toBe(shown);
        [raw, shown] = [JSON.stringify({ text: raw }), JSON.stringify({ text: shown })];
      }
    }
  };

  test('a YAML value without quotes is masked under a secret name, with the lines that continue it', () => {
    expectMasked([
      ['api_key: hunter2', 'api_key: [REDACTED]'],
      ['password: hunter2 # old: hunter2\nb: c', 'password: [REDACTED]\nb: c'],
      ['"db_password": hunter2', '"db_password": [REDACTED]'],
      ['app:\n  - name: b\n    client_secret: correct horse hunter2\n    c: d', 'app:\n  - name: b\n    client_secret: [REDACTED]\n    c: d'],
      ['- token: hunter2', '- token: [REDACTED]'],
      ['> authorization: token hunter2', '> authorization: token [REDACTED]'],
      ['spring.datasource.password: hunter2', 'spring.datasource.password: [REDACTED]'],
      ['password: 20261230', 'password: [REDACTED]'],
      ['password: {hunter2', 'password: [REDACTED]'],
      ['password: $x hunter2', 'password: [REDACTED]'],
      ['password: &a !!str hunter2', 'password: [REDACTED]'],
      ['password: |\n  hunter2\n\n  a: hunter2\nb: c', 'password: |\n  [REDACTED]\nb: c'],
      ['password: !vault >- # c\n  hunter2\nb: c', 'password: !vault >- # c\n  [REDACTED]\nb: c'],
      ['password: a\n  hunter2\nb: c', 'password: [REDACTED]\nb: c'],
      ['password: "a\n  hunter2"\nb: c', 'password: "[REDACTED]"\nb: c'],
      ['password:\n  hunter2\nb: c', 'password:\n  [REDACTED]\nb: c'],
      ["password: 'it''s hunter2'\nb: '''c'", "password: '[REDACTED]'\nb: '''c'"],
      ['password:\n\n  # c\n  hunter2\nb: c', 'password:\n\n  # c\n  [REDACTED]\nb: c'],
      ['set `db_password: hunter2` in it', 'set `db_password: [REDACTED]` in it'],
      ['Authorization: a\n  hunter2\nb: c', 'Authorization: [REDACTED]\nb: c'],
      ['x-api-key: a\n  hunter2\nb: c', 'x-api-key: [REDACTED]\nb: c'],
      ["a: {password: &b 'a hunter2', b: c}", 'a: {password: [REDACTED], b: c}'],
      ['a: {password: b\n  hunter2, c: d}', 'a: {password: [REDACTED], c: d}'],
      ['a: {password: x"y hunter2, b: "c"}', 'a: {password: [REDACTED]}'],
      ['api_key: x"y hunter2\\\npassword: "hunter2 # hunter2"', 'api_key: [REDACTED]\npassword: "[REDACTED]"'],
      ['a: {password: hunter2, b: c}', 'a: {password: [REDACTED], b: c}'],
      ['  12\tpassword: |\n  13\t  hunter2\n  14\tb: c', '  12\tpassword: |\n  13\t  [REDACTED]\n  14\tb: c'],
    ]);
  });

  test('each item of a list with a secret name is masked', () => {
    expectMasked([
      ['{"db_password":["hunter2",["hunter2"],"$KEY",7],"b":["c"]}', '{"db_password":["[REDACTED]",["[REDACTED]"],"$KEY",7],"b":["c"]}'],
      ['{"api_keys":["hunter2"],"keys":["ctrl","k"],"tokens":["hunter2"]}', '{"api_keys":["[REDACTED]"],"keys":["ctrl","k"],"tokens":["[REDACTED]"]}'],
      ['{"credentials":[{"name":"a","password":"hunter2"}]}', '{"credentials":[{"name":"a","password":"[REDACTED]"}]}'],
      ["passwords = [ # it's [\n  'hunter2\\', # c ]\n  \"hunter2\",\n]\nb = \"c\"", "passwords = [ # it's [\n  '[REDACTED]', # c ]\n  \"[REDACTED]\",\n]\nb = \"c\""],
      ['token: [hunter2, a hunter2]\nb: [c]', 'token: [[REDACTED], [REDACTED]]\nb: [c]'],
      ['api_keys:\n  # c\n\n  - hunter2\n  # d\n  - hunter2\nb: c', 'api_keys:\n  # c\n\n  - [REDACTED]\n  # d\n  - [REDACTED]\nb: c'],
      ['api_keys:\n- hunter2\n- "hunter2"\n- a: b\nc:\n- d', 'api_keys:\n- [REDACTED]\n- "[REDACTED]"\n- a: [REDACTED]\nc:\n- d'],
    ]);
    // The text ends or starts inside a list.
    for (const text of ['{"db_password":["a","hunter2', '{"db_password":["a", hunter2"]}', 'x","api_keys":["hunter2","hunter2"],"b']) expect(publicEnvironmentChatText(text, null)).not.toContain('hunter2');
  });

  test('cookies, bearer values, connection strings and header lines with a log prefix are masked', () => {
    expectMasked([
      ['{"cookie":"hunter2","bearer":"hunter2","sessionCookie":"hunter2"}', '{"cookie":"[REDACTED]","bearer":"[REDACTED]","sessionCookie":"[REDACTED]"}'],
      ['connection_string = "Server=a;Password=hunter2;"', 'connection_string = "[REDACTED]"'],
      ['connectionString: Server=a;Password=hunter2;', 'connectionString: [REDACTED]'],
      ['+x-api-key: hunter2', '+x-api-key: [REDACTED]'],
      ['   12\tx-api-key: hunter2', '   12\tx-api-key: [REDACTED]'],
      ['* [HTTP/2] [1] [x-api-key: hunter2]', '* [HTTP/2] [1] [x-api-key: [REDACTED]]'],
      ['app.yml:12:  password: hunter2', 'app.yml:12:  password: [REDACTED]'],
      ['2026-12-30T19:00:00Z INFO x-api-key: hunter2', '2026-12-30T19:00:00Z INFO x-api-key: [REDACTED]'],
      ['bash -c "curl --cacert \\"a b\\" -u user:hunter2 h"', 'bash -c "curl --cacert \\"a b\\" -u [REDACTED] h"'],
    ]);
    // The path mask takes the quote before `-u`.
    for (const command of ['bash -c "curl --cacert \\"/home/u/x\\" -u user:hunter2 h"', "curl --cacert '/home/u/x' -u user:hunter2 h"]) {
      for (const text of [command, JSON.stringify({ command }), JSON.stringify(JSON.stringify({ command }))]) expect(publicEnvironmentChatText(text, null)).not.toContain('hunter2');
    }
  });

  test('a value that a JSON, TOML or YAML parser finds under a secret name is masked, and other values stay readable', () => {
    const http = (field: string) => `GET / HTTP/1.1\r\nHost: example.org\r\n${field}\r\n\r\n`;
    for (const text of [
      // A capital name.
      'Password:\n  hunter2', 'Token:\n- hunter2', 'Token:\n  - hunter2', 'Password: first hunter2', 'Password: first\n  hunter2', 'Password: "first\n  hunter2"', 'Password: !!str hunter2', 'Password: hunter2 #note',
      'Authorization:\n  Token hunter2', 'headers:\n  Authorization:\n    - Token hunter2\n  Token:\n  - "a hunter2"\nb: 1',
      // Comments, tags, anchors and nested lists between a name and its value.
      'passwords:\n  - [a, hunter2]', 'passwords:\n  - [[a, "b # hunter2"]]', 'api_keys: #items\n  - hunter2', '{password: # note\n  hunter2}', '{password: # note\n  "hunter2"}', '{password: # note\n  [hunter2]}',
      'password: # note\n  [a, hunter2]', 'api_keys: &items\n  - hunter2', 'passwords: &items [hunter2]', 'passwords: !!seq [hunter2]', 'a: &x hunter2\npassword: *x', 'api_key:\n  value: hunter2',
      // A number that is a part of the value, not the line number of a file.
      'password: |\n  12:hunter2', 'password: a\n  12:hunter2', 'password: >\n  12|hunter2', 'password: |\n  12\thunter2', 'password:\n  12→hunter2', 'password: |\n  a\n  12:hunter2\nb: c', 'passwords:\n  - a\n    12:hunter2',
      // The complete field of an HTTP header.
      ...['apikey: "a", "hunter2"', 'apikey: # hunter2', 'Token: prefix hunter2', 'token: > #hunter2', 'apikey: "a" hunter2'].map(http), 'Content-Type: a\napikey: # hunter2', 'INFO apikey:hunter2', http('token:\r\n  - a]\r\n  Authorization : hunter2'), 'Password: !hunter2\n  apikey: >\n  a', 'password: null, hunter2: a',
      // A header line after a log prefix, a request line or a line prefix, and a complete field with brackets in it.
      'INFO: Token:hunter2', 'header: Password:hunter2', 'INFO: Authorization: Scheme hunter2', 'INFO: Authorization: Digest a="b", c="hunter2"', '2026-01-01 ERROR: token:\n  hunter2', 'INFO: note: Token:\n  hunter2', 'x: 1\n  INFO: apikey:\n    - hunter2\n  n: 2',
      'apikey: [], user:hunter2', 'apikey: [a], [b] hunter2', 'apikey: "a", user:hunter2', 'token:\n  [a], [b] hunter2', 'Send these headers\nContent-Type: application/json\nx-api-key:\n- hunter2', http('Token:\r\n- hunter2'),
      ...['+', '> ', '1\t', '12: '].flatMap(prefix => [`${prefix}token:\n${prefix}  ["hunter2"]`, `${prefix}x-api-key:\n${prefix}  ["a",\n${prefix}   hunter2]`, `${prefix}token:\n${prefix}  {value: hunter2}`]),
      'password: {dev: hunter2}\nb: 1', '{"api_key": {"dev": "hunter2", "test": ["a", "hunter2"]}}', '[api]\nkey = "\\u0068unter2"\nb = "[REDACTED]"',
      // An object below a secret name, in a text that no parser reads.
      'api_key: {value: "hunter2"};', 'token: {name: a, value: "hunter2"', '{"token":{"name":"a","dev":"hunter2"}}', 'token:\n  name: a\n  dev: hunter2\n}', 'token: {value: "hunter2"}\n}', '+password: {value: "hunter2"}', 'INFO password: {value: hunter2}', 'Api-Key:\npassword:{ hunter2', 'password: {a: {b: "hunter2"}, "c":[hunter2]', 'password: {a: x:hunter2}}',
      'password:\n  dev: hunter2\n}', 'password:\n  a:\n    b: hunter2\n  c:\n  - hunter2\n}', 'passwords: [{name: a, value: "hunter2"}, {name: b, c: hunter2}', 'passwords:\n  - name: a\n    value: hunter2\n}', 'password:\n-\n "n": hunter2',
      ...['+', '-', '> ', '1\t'].flatMap(prefix => ['password: {\n  a: 1,\n  "b": "hunter2"\n}', 'password:\n  a: hunter2'].map(text => text.replace(/^/gmu, prefix))),
      // The same text before each line, and text below a complete value.
      'INFO Password:\nINFO   hunter2', '# token:\n#   hunter2', '// token:\n//   a: hunter2', 'Client-Secret:\n []\n hunter2', 'Password: ""\n  hunter2', 'Client-Secret: 7 #hunter2', 'password:\n- # hunter2', 'token:# hunter2', 'secret:\n #hunter2',
      // A list below a header with only a comment, a tag or an anchor.
      ...['# keys', '&items', '!!seq', '!!seq &items # keys'].flatMap(mark => [`Send these headers\nContent-Type: application/json\nx-api-key: ${mark}\n- hunter2`, http(`apikey: ${mark}\n- hunter2`)]), 'Send these headers\nContent-Type: a\nx-api-key:\n  # keys\n- hunter2',
      // The next lines of an object with the same or less indentation.
      'auth: {\n+  user: a, password: hunter2', ' auth: {\n-  user: hunter2, password: hunter2\n+  user: a, password: hunter2\n }', 'app.yml:12: auth: {\napp.yml:13:  user: a, password: hunter2', 'auth: { user: a,\nhost: b, password: hunter2 }', 'passwords: [{ a: b,\nc: d }, hunter2]', 'token: {a: b\npassword: hunter2',
      'token: {name: a, type: "Bearer hunter2"}', '{"token":{"type":"Bearer hunter2"}}', 'passwords: "12345hunter2"',
      'tokens: hunter2', 'tokens:\n  - hunter2', '{"tokens":"hunter2"}', 'tokens = ["hunter2"]', 'tokens: [hunter2, b', '{"password":{"tokens":{"a":"hunter2"}}}', 'password: {tokens: {a: hunter2}', 'password:\n  tokens:\n    a: hunter2\n}',
      // A placeholder has no digit and stands on the line of its name.
      'password: "[hunter2]"', 'x-api-key: <hunter2>', 'Client-Secret: |\n  [hunter2]\n}',
      'passwords:\n  - {name: a, value: hunter2}', 'token:\n  {name: a, b: "hunter2, c"}', '{"token":{"name":\n"a","b":\n"hunter2"}', 'use `Api-Key: 123456hunter2` here',
      // A plural name with one value.
      'passwords: hunter2', 'api_tokens: "hunter2"', '{"passwords": "hunter2"}', 'secrets: hunter2 # c\n}', 'x: {api_keys: hunter2, b: c',
      // Escapes and parts of a name.
      '"pass\\U00000077ord" = "hunter2"', '"pass\\x77ord": hunter2', '"pass\\x77ord" = "hunter2"', '"password\\U00000073" = ["a", "hunter2"]', 'aws.secret . key = "hunter2"', 'aws."secret".key = "hunter2"', '"api"."key" = "hunter2"', '[aws.secret]\nkey = "hunter2"',
      // A document in a text.
      'I read it:\n\n```yaml\npasswords:\n  - [a, hunter2]\n```\nIt is ok.', '---\napi_keys: &x\n  - hunter2\n---\nThe text: it is ok: yes',
    ]) {
      for (const raw of [text, JSON.stringify({ text }), JSON.stringify({ text: JSON.stringify({ text }) })]) {
        const shown = publicEnvironmentChatText(raw, null);
        expect(shown).not.toContain('hunter2');
        expect(shown).toContain('[REDACTED]');
        if (raw !== text) JSON.parse(shown);
      }
    }
    for (const text of [
      ...['true', 'false', 'null', '12', '[]', '{}', '["${A}"]', '{"a": 1}'].map(value => `{\n  "password": ${value}, "n": 1\n}`),
      'api_keys: 12', 'secrets: inherit', 'tokens: 4096', 'list.map(token => { return ok; })', 'token: {type: string, max: 12}', 'password: {a: $x, b: "${y}"}', 'passwords: [{name: "ok", id: 12}]', 'imagePullSecrets:\n- name: regcred', 'imagePullSecrets:\n  - {name: regcred}', 'token:\n  {name: "a b", id: 5}', '{"token":{"name":\n  "a"}}', 'password = { value = "$x", a = 1_000, b = +1, c = 0xff, d = inf, e = 10:20:30 }', 'password = [1_000, 2026-01-01]', '{"token":{"type":"string","description":"The key"}}', 'token: {name: "a b", id: x', 'token:\n  name: a\n  id: b\n}', 'auth: # note\n  name: a', 'Client-Secret: 7 # note',
      'Api-Key: ${VAR},', 'Client-Secret: 5,', 'x-api-key: ${VAR},', 'x-api-key: true,', 'x-api-key: 5,', 'db-password: $PW;', 'authorization: $PW,', 'db-password: 25 # note', 'x-api-key: {{ .Values.token | quote }}',
      'password: $PW #comment', 'password: true #comment', 'password: 5 #comment', 'Password: the password of the account', 'Password:\n- see the docs', 'RECOVER_KEY="$2"',
      'a: &x\n  b: 1\nc: *x', '- Authorization: the owner approved pinning archctx 0.5.13 and preparing this release.',
    ]) for (const raw of [text, JSON.stringify({ text })]) expect(publicEnvironmentChatText(raw, null)).toBe(raw);
    for (const field of ['X-API-Key', 'apikey', 'Token', 'authorization']) for (const raw of [http(`${field}: 481529`), JSON.stringify({ text: http(`${field}: 481529`) })]) expect(publicEnvironmentChatText(raw, null)).not.toContain('481529');
    // A valid document stays valid.
    for (const [text, masked] of [
      ['[{\n "password": "hunter2"}, 1]', '[{\n "password": "[REDACTED]"}, 1]'], ['{\n "password": "hunter2", "a\\"b": 1}', '{\n "password": "[REDACTED]", "a\\"b": 1}'],
      [JSON.stringify({ password: { value: '\\hunter2' } }), '{"password":{"value":"[REDACTED]"}}'], [JSON.stringify({ password: { value: '"hunter2\\' } }), '{"password":{"value":"[REDACTED]"}}'],
      ['[api]\nkey = "\\\\hunter2"', '[api]\nkey = "[REDACTED]"'], ['password = [1, 4068]', 'password = [1, 4068]'],
    ] as const) expect(publicEnvironmentChatText(text, null)).toBe(masked);
    for (const text of ['passwords: "1234567890"', '{"api_keys": "1234567890"}', 'api_keys: 874354194', 'passwords:\n  679594145', 'a: {passwords: 679594145}']) expect(publicEnvironmentChatText(text, null)).not.toMatch(/\d/u);
    expect(publicEnvironmentChatText("[api]\nauthorization = [''''\nhunter2password: , ''', 'b']", null)).toBe("[api]\nauthorization = ['''[REDACTED]''', '[REDACTED]']");
    // The mask of a path or a cookie keeps the escape after it.
    for (const text of ['/x"y', 'Cookie: "hunter2"', '{"path":"/x"}', '  cookie: &a\n    - "hunter2"']) for (const raw of [JSON.stringify({ text }), JSON.stringify({ text: JSON.stringify({ text }) })]) {
      const shown = publicEnvironmentChatText(raw, null);
      expect(shown).not.toContain('hunter2');
      expect(Object.keys(JSON.parse(shown))).toEqual(['text']);
    }
    expect(publicEnvironmentChatText('use `Api-Key: 123456` here', null)).toBe('use `Api-Key: [REDACTED]` here');
    // A complete mask of the shared rules stays, so the text is not withheld.
    expect(publicEnvironmentChatText(`TOKEN='sk-${'hunter2'.repeat(4)}'`, null)).toBe("TOKEN='sk-[REDACTED]'");
    expect(publicEnvironmentChatText('INFO a: 1\nINFO: Proxy-Authorization: hunter2', null)).toBe('INFO a: 1\nINFO: Proxy-Authorization: [REDACTED]');
    // The line numbers of a file are no part of a value.
    expect(publicEnvironmentChatText('  1:password: a\n  2:  hunter2\n  3:b: c', null)).toBe('  1:password: [REDACTED]\n  3:b: c');
  });

  test('a complete document hides each string below a secret name', () => {
    expectMasked([
      // Names with a space and other letters.
      ...['API Key', 'client secret', 'DB Password', 'deploy key', '数据库_password', 'müller_password', 'db+password', 'db~password', 'db:password', "Bob's password", 'Connection String'].map(name => [`${name}: hunter2`, `${name}: [REDACTED]`] as const),
      ['env:\n  API Key: hunter2', 'env:\n  API Key: [REDACTED]'],
      ['env: {API Key: hunter2}', 'env: {API Key: [REDACTED]}'],
      ['API Keys:\n  - hunter2', 'API Keys:\n  - [REDACTED]'],
      ['API Key: |\n  hunter2', 'API Key: |\n  [REDACTED]'],
      ['# Setup\n\nAPI Key: hunter2', '# Setup\n\nAPI Key: [REDACTED]'],
      // A comment next to a TOML value, with quotes in it.
      ['[api]\nfoo = 1# use """ for text\nkey = "hunter2"\nnote = """line"""', '[api]\nfoo = 1# use """ for text\nkey = "[REDACTED]"\nnote = """line"""'],
      ['password = "hunter2"# it\'s old\nb = "c"', 'password = "[REDACTED]"# it\'s old\nb = "c"'],
      // Values without a letter or a digit.
      ['[api]\nkey = "!!!!!!!!"', '[api]\nkey = "[REDACTED]"'],
      ['{"api":{"key":"!!!!!!!!"}}', '{"api":{"key":"[REDACTED]"}}'],
      [`{"db_password":["''''''"]}`, '{"db_password":["[REDACTED]"]}'],
      ['s: &p "🔑🔑"\npassword: *p', 's: &p "[REDACTED]"\npassword: [REDACTED]'],
      ['s: &p |\n  !!!!\n  ####\npassword: *p', 's: &p |\n  [REDACTED]\npassword: [REDACTED]'],
      // Words and placeholders that are values here.
      ['[api]\nkey = "basic"', '[api]\nkey = "[REDACTED]"'],
      ['[db.password]\nvalue = "Bearer"', '[db.password]\nvalue = "[REDACTED]"'],
      ['x-api-key: Basic', 'x-api-key: [REDACTED]'],
      ['{"passwords":"inherit"}', '{"passwords":"[REDACTED]"}'],
      ['api_keys: inherit', 'api_keys: [REDACTED]'],
      ['s: &p |\n  [hunter]\npassword: *p', 's: &p |\n  [REDACTED]\npassword: [REDACTED]'],
      ['[db.password]\nvalue = "[REDACTED] hunter2"', '[db.password]\nvalue = "[REDACTED]"'],
      [`{"token":"'$hunter2'"}`, '{"token":"[REDACTED]"}'],
      ['password: "[]"', 'password: "[REDACTED]"'],
      // A name can have more than three words, and a place after it.
      ...['hunter2', 'correct horse battery staple'].flatMap(value => ['AWS Secret Access Key', 'secret access key for the db'].map(name => [`${name}: ${value}`, `${name}: [REDACTED]`] as const)),
      ['GitHub Personal Access Token:\n  - "hunter2"', 'GitHub Personal Access Token:\n  - "[REDACTED]"'],
      ['Read the docs for the token: "it was expired yesterday"', 'Read the docs for the token: "[REDACTED]"'],
      ['{"secret access key for s3":"it was expired yesterday"}', '{"secret access key for s3":"[REDACTED]"}'],
      ['"API key (prod)" = "hunter2"', '"API key (prod)" = "[REDACTED]"'],
      // The state of a credential is a value in quotes, and below a name without a space.
      ['GitHub token: "missing"', 'GitHub token: "[REDACTED]"'],
      ['password: missing', 'password: [REDACTED]'],
      ['GitHub token: missing hunter2', 'GitHub token: [REDACTED]'],
    ]);
    // A mask that keeps a prefix.
    for (const [value, mask] of [[`sk-${'a1'.repeat(12)}`, 'sk-[REDACTED]'], [`ghp_${'a1'.repeat(12)}`, 'ghp_[REDACTED]']] as const) {
      expectMasked([`api_key: ${mask}`, `api_key = "${mask}"`, `{"api_key":"${mask}"}`, `passwords:\n  - ${mask}\n  - ${mask}`, `Your file:\n\n\`\`\`yaml\napi_key: ${mask}\nport: 1\n\`\`\`\nIt is set.`]
        .map(shown => [shown.replaceAll(mask, value), shown] as const));
    }
    for (const plain of ['authorization: Basic', 'secrets: "inherit"', 'password: []', '[api]\nkey = "$API_KEY"', 'api_key: "<your-key>"', 'Read the docs for the token: here it stands', 'Rotated the GitHub token: it was expired', 'Codex auth: expired', '- GitHub token: not set\n- API key: signed in.', 'GitHub token: 已过期', 'let heldKey: string | null = null;']) {
      expect(publicEnvironmentChatText(plain, null)).toBe(plain);
    }
  });

  test('the last check finds a value that the masks leave in a complete document', () => {
    for (const text of ['API Key: hunter2', 'a: b\napi:\n  key: "!!!!"', '[db.password]\nvalue = "basic"', '{"passwords":["inherit"]}', 'AWS Secret Access Key: hunter2']) {
      for (const raw of [text, JSON.stringify({ text })]) {
        expect(environmentChatShowsSecret(raw, raw)).toBe(true);
        expect(environmentChatShowsSecret(raw, publicEnvironmentChatText(raw, null))).toBe(false);
      }
    }
    // The shown text is no document, but the value is still in it.
    expect(environmentChatShowsSecret('token: hunter2-abc\na: b', 'token: [REDACTED] x\na: hunter2-abc')).toBe(true);
    // A value after a mask is not masked.
    expect(environmentChatShowsSecret('token: hunter2-abc\na: b', 'token: [REDACTED] x\na: b')).toBe(true);
    expect(environmentChatShowsSecret('token: hunter2-abc\na: b', 'token: [REDACTED]\na: b')).toBe(false);
    for (const text of ['token: $TOKEN', 'token: null', 'user: hunter2', '{"api_key":"<your-key>"}', 'tokens: 12k', 'authorization: Basic', 'api_key: sk-[REDACTED]', '{"api_key":"ghp_[REDACTED]"}', 'GitHub token: missing']) expect(environmentChatShowsSecret(text, text)).toBe(false);
  });

  test('the forms of a complete document do not change what the parser finds', () => {
    const [key, symbols] = [String.raw`"\x70\x61\x73\x73\x77\x6f\x72\x64"`, '!!!!'];
    for (const text of [
      // A name with escapes, with quotes and brackets, or with an apostrophe at the end of a word.
      `s: &p hunter2\n${key}: *p`, '"\\x61\\x70\\x69":\n  key: hunter2', '? "[prod] my api key"\n: hunter2', 's: &p hunter2\n"[prod] my api key": *p', '? \'"prod" api_key\'\n: hunter2', 's: &p hunter2\n" let api_key": *p', "users' password: hunter2",
      // A colon without a space, and YAML that is almost JSON.
      "{'api':{'key':'hunter2'}}", '{"api":{"key":"hunter2"},}', '{"api":{"key":hunter2}}', '# config\n{"api":{"key":"hunter2"}}', '{"api":{"key":"hunter2"}} # note', '{"s":&p "hunter2","password":*p}', '[{"api":{"key":"hunter2"},}]', '{"API Key":hunter2}',
      // A value on more than one line.
      `s: &p "${symbols}\n  hunter2"\npassword: *p`, `s: &p\n  - '${symbols}\n    hunter2'\npassword: *p`, `api:\n  key:\n    alpha\n    hunter2`, `api:\n  key: ["alpha\n    hunter2"]`, `password: >-\n\n  hunter2\n`,
      // A value after a mask, and a reference in a block scalar.
      'password: [REDACTED] hunter2', 's: &p |\n  $hunter2\npassword: *p', `s: &p | # ${'c'.repeat(260)}\n  [hunter2]\npassword: *p`,
      // A TOML part with a comment that has quotes.
      '```yaml\ncommand: /usr/local/bin/tool --flag\n```\n\n```toml\n[api]\nfoo = 1# use """ for multiline text\nkey = "hunter2"\nnote = """line"""\n```',
      // JSON that touches other text, also more than one object.
      ...['{"api":{"key":"hunter2"}}', '{\n  "connection": {\n\n    "string": "hunter2"\n  }\n}', "{'api': {'key': 'hunter2'}}", '[{"name":"DB_PASSWORD","value":"hunter2"}]'].flatMap(json => [`The file has:\n${json}`, `${json}\nIt's all.`, `2026-12-31T08:00:00Z ${json}`, `// note\n${json}`, `config = ${json};`, `[info] {x} ${json}`, `it's {${json}`]),
      '{"a":1}\n{"api":{"key":"hunter2"}}\n{"user":"sam","pass":"hunter2"}', '```\n{"a":1}\n{"api":{"key":"hunter2"}}\n```', '{"a":1} {"api":{"key":"hunter2"}}', 'Use `{"api":{"key":"hunter2"}}` here.', '> {"api":{"key":"hunter2"}}', '| a | {"api":{"key":"hunter2"}} |', 'note: see {"api":{"key":"hunter2"}} here',
      // A fence in a fence, and YAML with an empty line in it.
      '````\n```\n~~~\napi:\n  key: hunter2\n~~~\n```\n````', '```yaml\nnote: |\n  ~~~\napi:\n  key: hunter2\n```', 'Your file is this.\n\napi:\n\n  keys:\n    - hunter2\n\nThat is all.',
      '```toml\napikey="hunter2"#x\n```',
      // Plural names and names in parts.
      '{"api":{"keys":["hunter2"]}}', '[api]\nkeys = ["hunter2"]', 'api:\n  keys:\n    - hunter2', 'api.keys = ["hunter2"]', '{"api.keys":["hunter2"]}', '{"private":{"keys":["hunter2"]}}', '{"signing":{"keys":["hunter2"]}}', '{"connection":{"string":"hunter2"}}', '[connection]\nstring = "hunter2"',
      'connection:\n  string: hunter2', 'connection.string = "hunter2"', '{"connection.string":"hunter2"}', 'connection.strings = ["hunter2"]', '{"api.keys":"hunter2"}',
      // A pair of a name and a value, and a password beside a user name.
      'env:\n  - name: DB_PASSWORD\n    value: hunter2 # note', 'env:\n  - value: hunter2\n    name: DB_PASSWORD', '{"key":"api_key","value":"hunter2"}', '[{"Value":"hunter2","Name":"Authorization"}]', '[[env]]\nname = "API_KEY"\nvalue = "hunter2"',
      '{"auth":{"user":"sam","pass":"hunter2"}}', 'smtp:\n  pwd: hunter2\n  email: a@example.org', '[db]\nusername = "sam"\npass = "hunter2"', 's: &p hunter2\na: {name: token, value: *p}',
    ]) {
      for (const raw of [text, JSON.stringify({ text }), JSON.stringify({ text: JSON.stringify({ text }) })]) {
        const shown = publicEnvironmentChatText(raw, null);
        expect(shown).not.toContain('hunter2');
        expect(shown).toContain('[REDACTED]');
        if (raw !== text) JSON.parse(shown);
        expect(publicEnvironmentChatText(shown, null)).toBe(shown);
      }
    }
    // The words of these values can also stand in a readable text.
    for (const [text, value] of [['api:\n  key: "\n    string"', 'string'], ['api:\n  key: "\n    the password of the account"', 'the password'], ['api:\n  key: "alpha\n    !!!!"', '!!!!'], ['s: &p |\n  $1\npassword: *p', '$1'], ['s: &p |\n  basic\nauthorization: *p', 'basic'], ['api:\n  key: "sec\\\n    \\x72\\x65\\x74"', '\\x72'], ['s: &p\n  ++++\n  ????\npassword: *p', '????'], ['x-api-key: """"""', '""""']] as const) {
      const shown = publicEnvironmentChatText(text, null);
      expect(shown).not.toContain(value);
      expect(shown).toContain('[REDACTED]');
    }
    for (const text of ['env:\n  - name: LOG_LEVEL\n    value: debug', 'env:\n  - name: DB_PASSWORD\n    value: $DB_PASSWORD', 'env:\n  - name: DB_PASSWORD\n    valueFrom:\n      secretKeyRef: {name: db, key: password}', 'pwd: ~/x\npass: some', 'if (a) {\n  save({ mode: "x", token: options.token });\n}', 'The list [a: b] and {c: d}.', '{"pass":"12","fail":"0"}', '{"name":"token","title":"a"}', 'x-api-key: ""', 'password = """"""', 'note: "\\U000FFFFFa"', '"a\\U000FFFFF": 1', 'a: &x\n  - *x']) expect(publicEnvironmentChatText(text, null)).toBe(text);
  });

  test('a document that the masks cannot repair is written again as JSON', () => {
    // The alias gives the value two names, and `other` has the same value.
    const shown = publicEnvironmentChatText('Notes:\n\n```yaml\nport: 8080 # the port\nname: &p hunter2\npassword: *p\nother: hunter2\n```\nEnd.', null);
    expect(shown).not.toContain('hunter2');
    expect(shown).toStartWith('Notes:\n\n```yaml\n');
    expect(shown).toEndWith('\n```\nEnd.');
    // The JSON text around the document stays complete, also with a header at its end.
    const text = JSON.stringify({ t: '1\tCookie: [`hunter2`];\r\n2\tHost: example.org\r\n3\tAuthorization: Basic hunter2 # c\n' });
    expect(JSON.parse(publicEnvironmentChatText(text, null)).t).not.toContain('hunter2');
    // The normal rules read each other string, and a part that they hid stays hidden.
    expect(publicEnvironmentChatText('{Cookie: Digest a=hunter2, b1 hunter2, n: 1}', null)).not.toContain('hunter2');
    // No JSON text can hold a cycle.
    expect(publicEnvironmentChatText('a: &x\n  password: hunter2\n  s: hunter2\n  next: *x', null)).toBe('[withheld]');
  });

  test('usual YAML, code and prose lines stay readable', () => {
    for (const text of ['api_key: $API_KEY # from the shell', 'password: ${{ secrets.PASSWORD }}', 'token: null', 'token: true', 'password: ""', 'secrets: inherit', 'secrets:\n  deploy:\n    required: true',
      'key: value', 'keys:\n- a', 'cache_key: a', 'max_tokens: 4096', 'tokens: 12k', 'tokens: 4,096 # c', 'tokens: [4096, 12k]', 'tokens:\n  color: {a: red}\n  b: c', '{"tokens":[{"a":"b"}]}', 'tokens: string[]', 'keys: many', 'hotkey: ctrl+k', 'token: string;', 'token: options.token,', 'use `token: string` here', 'apiKey: process.env.API_KEY,', 'pnpm check:token a',
      'Password: see the docs.', 'password: the password of the account', 'Set the token: it is in the file.', 'pallbearer: a', 'a: b # password: ']) {
      for (const raw of [text, JSON.stringify({ a: { text } })]) expect(publicEnvironmentChatText(raw, null)).toBe(raw);
    }
    // An empty comment does not stop the scan.
    expect(publicEnvironmentChatText('#\na #\nb: c', null)).toBe('#\na #\nb: c');
    for (const unit of ['a', 'password: ', 'password:\n- a\n', '1-', '{token: ', '["', 'password: [']) {
      expectLinear(unit);
    }
  });

  test('the view decoder refuses an absolute path, a secret and two running turns', () => {
    const turn = (fields: Record<string, unknown> = {}) => ({
      turn_id: randomUUID(), source: 'typed', action_id: null, prompt: 'p', state: 'completed', reply: 'r', tools: [], recheck: null, ...fields,
    });
    const view = (turns: unknown[], active: string | null = null) => ({ protocol: 1, kind: 'repo-harness.environment-chat', session_id: randomUUID(), runtime: 'claude', active_turn: active, turns });
    expect(decodeEnvironmentChatView(view([turn({ reply: 'see ~/.repo-harness/config.json' })])).turns).toHaveLength(1);
    expect(() => decodeEnvironmentChatView(view([turn({ reply: 'see /etc/passwd' })]))).toThrow('environment_chat_invalid');
    expect(() => decodeEnvironmentChatView(view([turn({ prompt: `token ghp_${'b'.repeat(36)}` })]))).toThrow('environment_chat_invalid');
    expect(() => decodeEnvironmentChatView(view([turn({ tools: [{ name: 'write_config_file', category: 'write', state: 'ok', file: '/Users/x/.claude/settings.json', refusal: null }] })]))).toThrow('environment_chat_invalid');
    const running = [turn({ state: 'running' }), turn({ state: 'running' })];
    expect(() => decodeEnvironmentChatView(view(running, (running[0] as { turn_id: string }).turn_id))).toThrow('environment_chat_invalid');
    expect(() => decodeEnvironmentChatView({ ...view([]), runtime: 'codex' })).toThrow('environment_chat_invalid');
  });

  test('a recheck passes only when a ready snapshot no longer lists the check', () => {
    expect(environmentRecheckState(REPAIR.id, snapshot([REPAIR]))).toBe('still_failing');
    expect(environmentRecheckState(REPAIR.id, snapshot([WARN]))).toBe('passed');
    expect(environmentRecheckState(REPAIR.id, null)).toBe('unavailable');
    expect(environmentRecheckState(REPAIR.id, unavailableSetupSnapshot('setup_check_failed'))).toBe('unavailable');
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
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ env: { MY_TOOL: '/opt/tools/helper' }, hooks: {} }));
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
  setup: SetupSnapshotV2;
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

describe('environment chat routes', () => {
  test('a typed message opens a restricted session, answers 202 and folds the turn into a redacted view', async () => {
    const h = await startChat(async ({ say, tool }) => {
      await tool('Bash', JSON.stringify({ command: 'cat /etc/shadow', secret: 'raw-argument-value' }), () => 'terminal output line');
      say(`Wrote ~/.claude/settings.json. Token ghp_${'d'.repeat(36)}`);
    });
    const response = await send(h, MESSAGES, { runtime: 'claude', text: `Please fix ${h.home}/.claude/settings.json`, source: 'typed' });
    expect(response.status).toBe(202);
    const accepted = decodeEnvironmentChatAccepted(await response.json());
    const current = await until(() => view(h, accepted.session_id), value => value.active_turn === null);
    expect(current.turns).toHaveLength(1);
    const [turn] = current.turns;
    expect(turn!.state).toBe('completed');
    expect(turn!.prompt).toBe('Please fix ~/.claude/settings.json');
    expect(turn!.reply).toContain('~/.claude/settings.json');
    expect(turn!.reply).not.toContain('d'.repeat(36));
    expect(turn!.tools).toEqual([{ name: 'Bash', category: 'other', state: 'ok', file: null, refusal: null }]);
    const raw = JSON.stringify(current);
    for (const hidden of ['raw-argument-value', '/etc/shadow', 'terminal output line', h.home]) expect(raw).not.toContain(hidden);

    const [options] = h.opened;
    expect(options!.launchArgs).toEqual(environmentChatClaudeLaunchArgs());
    expect(options!.cwd.startsWith(join(h.harnessHome, 'operator', 'environment-chat'))).toBe(true);

    const audit = readFileSync(operatorAuditPath({ HOME: h.home, REPO_HARNESS_HOME: h.harnessHome }), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(audit.map(entry => [entry.phase, entry.operation ?? entry.status])).toEqual([['intent', 'environment_chat_message'], ['result', 202]]);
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
      expect(h.opened[1]?.resume).toBeDefined();
    } finally {
      gate.resolve();
    }
  });

  test('applies the restricted launch, serves only rh tools, and resumes one native session after restart', async () => {
    const h = directChat(({ input, say }) => say(input));
    let chat = h.host();
    const start = async (session_id: string | null, text: string) => {
      const opens = session_id === null;
      const accepted = await chat.start({ session_id, text, runtime: opens ? 'claude' : null, model: opens ? 'haiku' : null, source: 'typed', action_id: null });
      await chat.settled();
      return chat.view(accepted.session_id)!;
    };
    const first = await start(null, 'one');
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
    expect((await client.listTools()).tools.map(tool => tool.name).sort()).toEqual([
      'apply_seat_tiers', 'apply_security_review', 'preview_seat_tiers', 'preview_security_review', 'read_config_file', 'read_seat_tiers', 'read_security_findings', 'run_repair_action', 'setup_check', 'update_config_keys', 'write_config_file',
    ]);
    expect(await client.callTool({ name: 'Bash', arguments: {} })).toMatchObject({ isError: true });
    expect(JSON.parse(await callServed(h.opened[0]!.mcpServer, 'setup_check', {}))).toMatchObject({ checks: [] });
    await start(first.session_id, 'two');
    expect(h.launches()).toHaveLength(1);
    const nativeId = args.find(arg => arg.startsWith('--session-id='))!.split('=')[1];
    await chat.close();
    chat = h.host();
    const third = await start(first.session_id, 'three');
    expect(third.turns.map(turn => [turn.reply, turn.state])).toEqual([
      ['one', 'completed'], ['two', 'completed'], ['three', 'completed'],
    ]);
    expect(h.launches()[1]?.args).toContain(`--resume=${nativeId}`);
    expect(h.launches()[1]?.args).toContain('--model=haiku');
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

  test('refuses a runtime that is not enabled, a runtime that cannot be restricted, a long text and an unknown session', async () => {
    const h = await startChat(() => {}, ['claude', 'codex']);
    expect(await errorCode(await send(h, MESSAGES, { runtime: 'pi', text: 'x', source: 'typed' }))).toEqual([422, 'runtime_not_enabled']);
    expect(await errorCode(await send(h, MESSAGES, { runtime: 'codex', text: 'x', source: 'typed' }))).toEqual([422, 'runtime_not_restrictable']);
    expect(await errorCode(await send(h, MESSAGES, { runtime: 'claude', text: 'x'.repeat(ENVIRONMENT_CHAT_TEXT_MAX_CHARS + 1), source: 'typed' }))).toEqual([422, 'text_too_long']);
    expect(await errorCode(await send(h, MESSAGES, { session_id: randomUUID(), text: 'x', source: 'typed' }))).toEqual([404, 'session_not_found']);
    expect(h.opened).toEqual([]);
    expect((await fetch(`${h.server.url}/api/v1/environment/chat/${randomUUID()}`)).status).toBe(404);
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
    const h = await startChat(({ say }) => { say('done'); });
    const start = async () => decodeEnvironmentChatAccepted(await (await send(h, MESSAGES, { runtime: 'claude', text: 'fix', source: 'repair_prefill', action_id: REPAIR.id })).json());
    const recheckOf = async (sessionId: string) => (await until(() => view(h, sessionId), value => {
      const recheck = value.turns.at(-1)?.recheck;
      return recheck !== null && recheck !== undefined && recheck.state !== 'running';
    })).turns.at(-1)!;

    h.recheck = () => [REPAIR];
    const failing = await recheckOf((await start()).session_id);
    expect(failing.state).toBe('completed');
    expect(failing.recheck).toEqual({ action_id: REPAIR.id, state: 'still_failing' });

    h.recheck = null;
    expect((await recheckOf((await start()).session_id)).recheck).toEqual({ action_id: REPAIR.id, state: 'unavailable' });

    h.recheck = () => [WARN];
    expect((await recheckOf((await start()).session_id)).recheck).toEqual({ action_id: REPAIR.id, state: 'passed' });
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
      expect(turn.recheck).toEqual({ action_id: CLAUDE_ADAPTER, state: 'passed' });
      const acting = turn.tools.filter(tool => tool.category === 'write' || tool.category === 'repair');
      expect(acting).toEqual(way === 'write_config_file'
        ? [{ name: 'write_config_file', category: 'write', state: 'ok', file: SETTINGS, refusal: null }]
        : [{ name: 'run_repair_action', category: 'repair', state: 'ok', file: null, refusal: null }]);
      expect(h.ran).toEqual(way === 'write_config_file' ? [] : [['install', '--target', 'claude', '--location', 'global']]);
    },
    60_000,
  );

  test('a repair turn that leaves the drift ends still_failing and the view never shows passed', async () => {
    const { h, check, settingsPath, driftedText } = await driftedChat(({ served }) => async ({ say, tool }) => {
      await tool('mcp__rh_environment__setup_check', '{}', () => served('setup_check', {}));
      await tool('mcp__rh_environment__read_config_file', JSON.stringify({ path: SETTINGS }), () => served('read_config_file', { path: SETTINGS }));
      say('The hooks look fixed now.');
    });
    const turn = await sendRepair(h);

    expect(readFileSync(settingsPath, 'utf8')).toBe(driftedText);
    const after = await check(new AbortController().signal);
    expect(after.ok && after.snapshot.checks.find(entry => entry.id === CLAUDE_ADAPTER)?.status).toBe('needs_agent');

    // The reply claims a fix, but the recheck decides: the turn completed and the check still fails.
    expect(turn.state).toBe('completed');
    expect(turn.recheck).toEqual({ action_id: CLAUDE_ADAPTER, state: 'still_failing' });
    expect(turn.tools.filter(tool => tool.category === 'write' || tool.category === 'repair')).toEqual([]);
    expect(h.ran).toEqual([]);
  }, 60_000);
});

describe('environment chat seat tiers', () => {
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
            return { ok: true, snapshot: snapshot(status === 'ok' ? [] : [{ id: 'doctor.seat-tiers', status: 'needs_agent', title: 'Worker seats', detail, command: 'rh seats pool --json' }]) };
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
  const withChoices = (read: string) => {
    const { config_revision, tiers } = JSON.parse(read) as { config_revision: string; tiers: Record<string, object[]> };
    return { config_revision, tiers: Object.fromEntries(Object.entries(tiers).map(([list, entries]) => [list, entries.map(entry => ({ ...entry, harness: 'lean' }))])) };
  };
  const repair = { session_id: null, runtime: 'claude', model: null, text: 'Fix the worker tiers', source: 'repair_prefill', action_id: 'doctor.seat-tiers' } as const;
  const typed = (sessionId: string, text: string) => ({ session_id: sessionId, runtime: null, model: null, text, source: 'typed', action_id: null }) as const;

  test('the repair turn only previews the table, and the confirmation turn writes it after a restart and clears the check', async () => {
    const errors: string[] = [];
    const h = tiersChat(served => async ({ input }) => {
      const attempt = (name: string, args?: Record<string, unknown>) => served(name, args).catch((error: Error) => { errors.push(JSON.parse(error.message).refused); });
      if (input === 'confirmed') { await served('apply_seat_tiers'); return; }
      await attempt('run_repair_action', { action_id: 'doctor.seat-tiers' });
      await attempt('apply_seat_tiers');
      const read = await served('read_seat_tiers');
      expect(JSON.parse(read).guide).toContain('Worker guidance');
      expect(JSON.parse(await served('preview_seat_tiers', withChoices(read)))).toMatchObject({ added: [], removed: [] });
      await attempt('apply_seat_tiers');
    });
    const before = readFileSync(h.config, 'utf8');
    expect(h.check().status).toBe('warn');

    const { session_id: id } = await h.host.start(repair);
    await h.host.settled();
    expect(errors).toEqual(['use_seat_tiers_tools', 'preview_required', 'confirmation_required']);
    expect(readFileSync(h.config, 'utf8')).toBe(before);
    expect(h.host.view(id)!.turns[0]!.recheck).toEqual({ action_id: 'doctor.seat-tiers', state: 'still_failing' });

    const refreshed = h.refreshed();
    await h.host.close();
    const resumed = h.reopen();
    await resumed.start(typed(id, 'confirmed'));
    await resumed.settled();
    expect(resumed.view(id)!.turns[1]!.tools).toEqual([{ name: 'apply_seat_tiers', category: 'repair', state: 'ok', file: null, refusal: null }]);
    const { seats } = JSON.parse(readFileSync(h.config, 'utf8')) as { seats: typeof FIXED_SEATS };
    expect(seats.workers).toEqual(Object.fromEntries(Object.entries(FIXED_SEATS.workers).map(([seat, value]) => [seat, { ...value, harness: 'lean' }])));
    expect(seats.routing).toEqual(FIXED_SEATS.routing);
    expect(h.check().status).toBe('ok');
    // The page reads the new state now, although a typed turn has no recheck.
    expect(h.refreshed()).toBe(refreshed + 1);
  }, 60_000);

  test('a confirmed table waits while an older global rh is installed, and is written after its update', async () => {
    const refusals: { refused: string; message: string }[] = [];
    const h = tiersChat(served => async ({ input }) => {
      if (input === 'confirmed') await served('apply_seat_tiers').catch((error: Error) => { refusals.push(JSON.parse(error.message)); });
      else await served('preview_seat_tiers', withChoices(await served('read_seat_tiers')));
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
    globalRh(h.globalBin, `echo ${PACKAGE_VERSION}`);
    await h.host.start(typed(id, 'confirmed'));
    await h.host.settled();
    expect(refusals).toHaveLength(1);
    expect(h.check().status).toBe('ok');
  }, 60_000);

  test('a confirmed table is not written when the configuration changed after the preview', async () => {
    let refusal: { refused?: string } = {};
    const h = tiersChat(served => async ({ input }) => {
      if (input === 'confirmed') await served('apply_seat_tiers').catch((error: Error) => { refusal = JSON.parse(error.message); });
      else await served('preview_seat_tiers', withChoices(await served('read_seat_tiers')));
    });
    const { session_id: id } = await h.host.start(repair);
    await h.host.settled();
    const changed = JSON.stringify({ ...JSON.parse(readFileSync(h.config, 'utf8')), note: 'the owner edited this file' });
    writeFileSync(h.config, changed);
    await h.host.start(typed(id, 'confirmed'));
    await h.host.settled();
    expect(refusal.refused).toBe('revision_conflict');
    expect(readFileSync(h.config, 'utf8')).toBe(changed);
  }, 60_000);
});

describe('environment chat security review', () => {
  const ACTION = 'doctor.security-config';
  const SECRET = `ghp_${'e'.repeat(36)}`;
  const SHELL = "/bin/sh -c '/opt/tools/notify'";
  const TOKEN = `notify --token ${SECRET}`;

  /** A HOME with three user hooks that repo-harness does not manage. The check and the scan run outside HOME, as in the Desktop app. */
  function reviewChat(script: (served: (name: string, args?: Record<string, unknown>) => Promise<string>) => Script) {
    const real: { check?: () => Promise<ReturnType<typeof checkSecurityConfig>> } = {};
    const chat = directChat(turn => script((name, args = {}) => callServed(chat.opened.at(-1)?.mcpServer, name, args))(turn), undefined, {
      ports: (home) => {
        const env = realSetupEnvironment(home);
        const run_rh = realRh(env, temporary('rh-envchat-work-'));
        real.check = async () => {
          const scan = await run_rh(['security', 'scan', '--json'], new AbortController().signal, 'setup_check');
          if (!scan.ok) throw new Error(scan.stderr);
          return checkSecurityConfig(JSON.parse(scan.stdout));
        };
        return {
          run_rh,
          check: async () => {
            const build = buildSetupCheck(CLI_PORTS.doctor, {
              cwd: home, target: 'both', checkUpdates: false, env, toolingReport: { tools: {} },
              doctorReport: { checks: [await real.check!()], summary: { ok: 0, warn: 0, fail: 0, na: 0 } },
            });
            return { ok: true, snapshot: projectSetupBuild(build, { env, collected_at: new Date().toISOString() }) };
          },
        };
      },
    });
    const settings = join(chat.home, '.claude', 'settings.json');
    const config = join(chat.home, '.repo-harness', 'config.json');
    const host = chat.host();
    const hook = (command: string) => ({ hooks: [{ type: 'command', command }] });
    mkdirSync(join(chat.home, '.claude'), { recursive: true });
    mkdirSync(join(chat.home, '.repo-harness'), { recursive: true });
    writeFileSync(settings, JSON.stringify({ hooks: { Stop: [hook(SHELL), hook('echo mine')], SessionStart: [hook('echo mine'), hook(TOKEN)] } }));
    writeFileSync(config, JSON.stringify({ note: 'keep' }));
    return { host, settings, config, check: () => real.check!() };
  }

  interface Row { id: string; command: string; command_shown: string; found: string[]; reviewable: boolean }
  const rowsOf = async (served: (name: string) => Promise<string>) => (JSON.parse(await served('read_security_findings')) as { findings: Row[] }).findings;
  const repair = { session_id: null, runtime: 'claude', model: null, text: 'Review the hooks', source: 'repair_prefill', action_id: ACTION } as const;
  const typed = (sessionId: string, text: string) => ({ session_id: sessionId, runtime: null, model: null, text, source: 'typed', action_id: null }) as const;
  const recorded = (config: string) => (JSON.parse(readFileSync(config, 'utf8')) as { security?: { reviewed_findings: { commandSha256: string; reason: string }[] } }).security?.reviewed_findings ?? [];

  test('the repair turn only previews, the confirmation turn records only the previewed entries, and the check passes after the last one', async () => {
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

    const { session_id: id } = await h.host.start(repair);
    await h.host.settled();
    expect(refusals).toEqual(['use_security_review_tools', 'preview_required', 'confirmation_required', 'confirmation_required']);
    expect(rows.map(row => [row.command_shown, row.found.length, row.reviewable])).toEqual([['masked', 1, true], ['full', 2, true], ['masked', 1, true]]);
    expect(readFileSync(h.config, 'utf8')).toBe(before);
    expect(h.host.view(id)!.turns[0]!.recheck).toEqual({ action_id: ACTION, state: 'still_failing' });

    await h.host.start(typed(id, 'confirmed'));
    await h.host.settled();
    expect(recorded(h.config).map(entry => [entry.commandSha256, entry.reason])).toEqual([SHELL, 'echo mine'].map(command => [sha256Prefixed(command), 'my own hook']));
    expect(JSON.parse(readFileSync(h.config, 'utf8')).note).toBe('keep');
    expect((await h.check()).status).toBe('warn');

    for (const text of ['the last one too', 'confirmed']) {
      await h.host.start(typed(id, text));
      await h.host.settled();
    }
    expect(recorded(h.config).map(entry => entry.commandSha256)).toEqual([SHELL, 'echo mine', TOKEN].map(command => sha256Prefixed(command)));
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
    const { session_id: id } = await h.host.start(repair);
    await h.host.settled();
    writeFileSync(h.settings, readFileSync(h.settings, 'utf8').replaceAll('echo mine', 'echo other'));
    await h.host.start(typed(id, 'confirmed'));
    await h.host.settled();
    expect(refused).toBe('finding_not_active');
    expect(recorded(h.config)).toEqual([]);
  }, 60_000);
});
