import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { recordPluginSelection } from '../helpers/install-ownership';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { assertBotEvent } from '../../assets/herdr/github-events/bot-event.mjs';
import { askMasked } from '../../src/cli/commands/herdr-actions';
import type { HcEventStream, HcStreamItem, HcTerminal } from '../../src/effects/terminal/herdr-core';
import { NOTIFY_CHANNEL_SECRET_KEYS } from '../../src/core/decision/notify-secret-keys';
import { OWNER_INBOX_KIND, OWNER_INBOX_PROTOCOL, formatOwnerInboxDigest } from '../../src/core/board/attention-inbox/owner-inbox';
import { containsSecret, hasUnredactedSecret, isSecretFieldName, redactSecretAssignments, replaceSecrets } from '../../src/core/security/secret-patterns';
import { stagePrivateWindowsFileForTests, WindowsPrivateAclInvalidError, WindowsPrivateAclTimeoutError } from '../../src/effects/git/windows-private-acl';
import { writePrivateFile } from '../../src/effects/terminal/herdr-notify-install';
import { notifyConfigPath, notifyDeliveriesPath, notifyInstallRecordPath } from '../../src/effects/terminal/notify-read';
import { createNotifyRelay, postNotifyEvent, postNotifyEventDetailed, runNotifyRelay } from '../../src/effects/terminal/notify-relay';
import { encodeOsc7577Clear, encodeOsc7577Register } from '../../src/core/terminal/osc7577';
import type { Osc7577Stdout } from '../../src/effects/terminal/osc7577';
import { tmpWorkspace } from '../helpers/repo-fixture';

const ROOT = join(import.meta.dir, '../..');
const KEY = 'fixture-secret-key';
const SLACK = 'https://slack.example/hook/slack-secret';
const DISCORD = 'https://discord.example/hook/discord-secret';
const TOKEN = '123:telegram-secret';
const FULL_CONFIG = [`WEBHOOK_URL='https://bot.example/routine'`, `WEBHOOK_KEY='${KEY}'`, `SLACK_WEBHOOK_URL='${SLACK}'`,
  `DISCORD_WEBHOOK_URL='${DISCORD}'`, `TELEGRAM_BOT_TOKEN='${TOKEN}'`, `TELEGRAM_CHAT_ID='-42'`].join('\n') + '\n';
const AT = Date.parse('2026-11-03T08:00:00.000Z');

function terminal(address: string, labels: Record<string, string>, status: HcTerminal['status'] = null): HcTerminal {
  return { address, name: `agent-${address}`, state: 'live', labels, status, turn: 0, pid: null, foreground: null, reason: null };
}
const event = (terminal: string, type: string, data: Record<string, unknown>, seq = 1): HcStreamItem => ({ type: 'event', seq, terminal, event: type, data });
const turn = (terminal: string, state: string, n = 1) => event(terminal, 'turn', { state, turn: n });

interface Call { readonly url: string; readonly init: RequestInit; readonly body: Record<string, unknown> }

function relayFixture(config = FULL_CONFIG, respond: (url: string) => Promise<Response> | Response = () => new Response('{"ok":true}', { status: 200 })) {
  const home = tmpWorkspace('rh-notify-relay');
  const env: NodeJS.ProcessEnv = { REPO_HARNESS_HOME: home };
  mkdirSync(join(home, 'herdr'), { recursive: true, mode: 0o700 });
  writeFileSync(notifyConfigPath(env), config, { mode: 0o600 });
  const calls: Call[] = [];
  const log: string[] = [];
  let now = AT;
  const send = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init!, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    return respond(String(url));
  }) as typeof fetch;
  const relay = createNotifyRelay({ env, send, now: () => now, host: 'mac', log: line => log.push(line) });
  const feed = async (...items: HcStreamItem[]) => { for (const item of items) relay.handle(item); await relay.settled(); };
  const record = () => JSON.parse(readFileSync(notifyDeliveriesPath(env), 'utf8')) as Record<string, unknown>;
  return { home, env, calls, log, feed, record, tick: (ms: number) => { now += ms; }, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

const labels = { 'repo-harness.notify': 'on', 'repo-harness.task': '1479', 'repo-harness.request': 'r-7', 'repo-harness.repository': 'repo-harness' };
const snapshot = (...terminals: HcTerminal[]): HcStreamItem => ({ type: 'snapshot', seq: 0, terminals });

// Measure per-call synchronous CPU time on POSIX (ignoring OS preemption under parallel CI jobs)
// and wall time on Windows (where GetProcessTimes ticks at 15.6 ms and CI runs sequentially).
function measureSyncCallMs(fn: () => void, minSampleMs = 4): number {
  const wallStart = performance.now();
  if (process.platform === 'win32') {
    let calls = 0;
    do {
      fn();
      calls += 1;
    } while (performance.now() - wallStart < minSampleMs);
    return (performance.now() - wallStart) / calls;
  }
  const cpuStart = process.cpuUsage();
  let calls = 0;
  let cpuMs = 0;
  do {
    fn();
    calls += 1;
    const delta = process.cpuUsage(cpuStart);
    cpuMs = (delta.user + delta.system) / 1000;
  } while (cpuMs < minSampleMs && performance.now() - wallStart < 200);
  return (cpuMs > 0 ? cpuMs : performance.now() - wallStart) / calls;
}

// Compare 4x vs 1x input cost (~4x linear vs ~16x quadratic) while keeping the large input at the
// original 64-240 KiB size (below JSC's >=384 KiB regex mode-switch cliff). Two small warm-ups let
// JSC tier up before sampling; alternating pairs and min-sampling cancel transient spikes.
function assertLinearRedactionScaling(label: string, runSmall: () => void, runLarge: () => void): void {
  runSmall();
  runSmall();
  const start = performance.now();
  let fastestSmall = Infinity;
  let fastestLarge = Infinity;
  let ratio = Infinity;
  for (
    let pair = 1;
    pair <= 2
      || (pair <= 3 && performance.now() - start < 3000)
      || (ratio >= 8 && performance.now() - start < 3000);
    pair += 1
  ) {
    if (pair % 2 === 1) {
      fastestSmall = Math.min(fastestSmall, measureSyncCallMs(runSmall));
      fastestLarge = Math.min(fastestLarge, measureSyncCallMs(runLarge));
    } else {
      fastestLarge = Math.min(fastestLarge, measureSyncCallMs(runLarge));
      fastestSmall = Math.min(fastestSmall, measureSyncCallMs(runSmall));
    }
    ratio = fastestLarge / fastestSmall;
  }
  expect(ratio, `${label} (small=${fastestSmall.toFixed(2)}ms, large=${fastestLarge.toFixed(2)}ms)`).toBeLessThan(8);
}

describe('notify relay', () => {
  test('a worker permission blocked turn hits the Bot webhook only and is suppressed on human channels', async () => {
    const f = relayFixture();
    try {
      await f.feed(snapshot(terminal('t7', labels, { state: 'blocked', app: 'codex', kind: 'permission' })), turn('t7', 'blocked'));
      expect(f.calls.map(call => call.url)).toEqual(['https://bot.example/routine']);
      expect(f.calls[0]!.init.headers).toMatchObject({ authorization: `Bearer ${KEY}`, 'x-webhook-key': KEY });
      expect(assertBotEvent(f.calls[0]!.body)).toEqual({ protocol: 'repo-harness.bot-event/v1', source: 'herdr', repository: 'repo-harness',
        kind: 'agent.blocked', ts: '2026-11-03T08:00:00.000Z',
        data: { host: 'mac', terminal: 't7', name: 'agent-t7', agent: 'codex', blocked_kind: 'permission', task: '1479', request_id: 'r-7' } });
      const at = '2026-11-03T08:00:00.000Z';
      expect(f.record()).toEqual({ protocol: 1, kind: 'notify_relay_deliveries', last: { at, result: 'succeeded' },
        channels: { webhook: { at, result: 'succeeded' }, slack: null, discord: null, telegram: null } });
    } finally { f.cleanup(); }
  });

  test('an owner-park or I1/I2 blocked turn reaches the Bot and every human channel with native bodies and is recorded per channel', async () => {
    const f = relayFixture();
    try {
      await f.feed(snapshot(terminal('t7', labels, { state: 'blocked', app: 'codex', kind: 'high_security_uncertain' })), turn('t7', 'blocked'));
      expect(f.calls.map(call => call.url)).toEqual(['https://bot.example/routine', SLACK, DISCORD, `https://api.telegram.org/bot${TOKEN}/sendMessage`]);
      expect(f.calls[0]!.init.headers).toMatchObject({ authorization: `Bearer ${KEY}`, 'x-webhook-key': KEY });
      expect(assertBotEvent(f.calls[0]!.body)).toEqual({ protocol: 'repo-harness.bot-event/v1', source: 'herdr', repository: 'repo-harness',
        kind: 'agent.blocked', ts: '2026-11-03T08:00:00.000Z',
        data: { host: 'mac', terminal: 't7', name: 'agent-t7', agent: 'codex', blocked_kind: 'high_security_uncertain', task: '1479', request_id: 'r-7' } });
      expect(f.calls[1]!.body.text).toBe('hc blocked: codex @ agent-t7\nterminal t7 · mac\nrepo repo-harness · task 1479 · request r-7');
      expect(f.calls[2]!.body.allowed_mentions).toEqual({ parse: [] });
      expect(f.calls[3]!.body.chat_id).toBe('-42');
      expect(f.calls.every(call => call.init.redirect === 'error' && call.init.signal instanceof AbortSignal)).toBe(true);
      const at = '2026-11-03T08:00:00.000Z';
      expect(f.record()).toEqual({ protocol: 1, kind: 'notify_relay_deliveries', last: { at, result: 'succeeded' },
        channels: { webhook: { at, result: 'succeeded' }, slack: { at, result: 'succeeded' }, discord: { at, result: 'succeeded' }, telegram: { at, result: 'succeeded' } } });
      if (process.platform !== 'win32') expect(statSync(notifyDeliveriesPath(f.env)).mode & 0o777).toBe(0o600);
      // The next hc turn (an I2 block) is sent at once; a turn is sent once per channel, however late it repeats.
      f.tick(1_000);
      await f.feed(event('t7', 'status', { status: { state: 'blocked', app: 'codex', kind: 'i2' } }, 2), turn('t7', 'working', 2), turn('t7', 'blocked', 2));
      expect(f.calls).toHaveLength(8);
      expect(f.calls.filter(call => call.url.includes('bot.example')).map(call => call.body.kind)).toEqual(['agent.blocked', 'agent.blocked']);
      f.tick(120_000);
      await f.feed(turn('t7', 'blocked'), turn('t7', 'blocked', 2));
      expect(f.calls).toHaveLength(8);
    } finally { f.cleanup(); }
  });

  test('done is opt-in for each channel, and other turn states send nothing', async () => {
    for (const [channel, prefix] of [['WEBHOOK', 'https://bot.example'], ['SLACK', SLACK], ['DISCORD', DISCORD], ['TELEGRAM', 'https://api.telegram.org']] as const) {
      const f = relayFixture();
      try {
        await f.feed(snapshot(terminal('t7', labels)), turn('t7', 'done'), turn('t7', 'idle'), turn('t7', 'error'));
        expect(f.calls).toHaveLength(0);
        writeFileSync(notifyConfigPath(f.env), `${FULL_CONFIG}${channel}_NOTIFY_DONE='1'\n`);
        await f.feed(turn('t7', 'done'));
        expect(f.calls.map(call => call.url.startsWith(prefix))).toEqual([true]);
        if (channel === 'WEBHOOK') expect(f.calls[0]!.body.kind).toBe('agent.done');
      } finally { f.cleanup(); }
    }
  });

  test('one failing channel is recorded for that channel only, and it retries without repeating the channels that succeeded', async () => {
    let failing = true;
    const f = relayFixture(FULL_CONFIG, url => {
      if (failing && url.includes('bot.example')) throw new Error(`refused ${url}`);
      if (failing && url.includes('discord.example')) return new Response('', { status: 429 });
      if (failing && url.includes('telegram.org')) return new Response('{"ok":false}', { status: 200 });
      return new Response('{"ok":true}', { status: 200 });
    });
    try {
      await f.feed(snapshot(terminal('t7', labels, { state: 'blocked', app: 'codex', kind: 'owner_question' })), turn('t7', 'blocked'));
      expect(f.calls).toHaveLength(4);
      const at = '2026-11-03T08:00:00.000Z';
      expect(f.record()).toMatchObject({ last: { at, result: 'failed' }, channels: {
        webhook: { at, result: 'failed' }, slack: { at, result: 'succeeded' }, discord: { at, result: 'failed' }, telegram: { at, result: 'failed' } } });
      expect([...f.log].sort()).toEqual(['DISCORD: HTTP 429', 'SLACK: HTTP 200', 'TELEGRAM: HTTP 200 app-failed', 'WEBHOOK: delivery failed.']);
      failing = false;
      f.tick(1_000);
      await f.feed(turn('t7', 'blocked'));
      expect(f.calls.slice(4).map(call => new URL(call.url).hostname)).toEqual(['bot.example', 'discord.example', 'api.telegram.org']);
      // The newest event decides `last`; Slack keeps its own older result.
      expect(f.record()).toMatchObject({ last: { result: 'succeeded' }, channels: { slack: { at, result: 'succeeded' }, webhook: { result: 'succeeded' } } });
    } finally { f.cleanup(); }
  });

  test('Slack escapes broadcast and user mentions in every message field', async () => {
    const f = relayFixture();
    try {
      await f.feed(snapshot({ ...terminal('t7', labels, { state: 'blocked', app: '<!channel>', kind: 'high_security_uncertain' }), name: '<!everyone> <@U123|user> & text' }), turn('t7', 'blocked'));
      const slack = String(f.calls[1]!.body.text);
      for (const token of ['!channel', '!everyone', '@U123|user']) expect(slack).toContain(`&lt;${token}&gt;`);
      expect(slack).toContain('&amp; text');
      expect(slack).not.toMatch(/[<>]/);
      expect((f.calls[0]!.body.data as Record<string, unknown>).name).toBe('<!everyone> <@U123|user> & text');
    } finally { f.cleanup(); }
  });

  test('task, request and repository come only from valid labels, and a terminal labeled after start is known', async () => {
    const f = relayFixture();
    try {
      await f.feed(snapshot(terminal('t7', { 'repo-harness.notify': 'on', 'repo-harness.task': 'bad task', 'repo-harness.repository': '/Users/someone/repo' })), turn('t7', 'blocked'));
      expect(f.calls[0]!.body.repository).toBeNull();
      expect(f.calls[0]!.body.data).toEqual({ host: 'mac', terminal: 't7', name: 'agent-t7', agent: null, blocked_kind: null });
      expect(JSON.stringify(f.calls)).not.toContain('/Users/someone');
      // A Herdr.app pane that gains the notify label later arrives as a labels event with its record.
      await f.feed(event('t9', 'labels', { labels, record: { ...terminal('t9', {}), name: 'late', status: { state: 'working', app: 'claude' } } }),
        event('t9', 'status', { status: { state: 'blocked', app: 'claude', kind: 'question' } }), turn('t9', 'blocked'));
      expect(f.calls[1]!.body).toMatchObject({ repository: 'repo-harness', data: { terminal: 't9', name: 'late', agent: 'claude', blocked_kind: 'question', task: '1479', request_id: 'r-7' } });
    } finally { f.cleanup(); }
  });

  test('a missed snapshot replaces all terminal state, and events at or below its seq are ignored', async () => {
    const f = relayFixture();
    try {
      await f.feed(snapshot(terminal('t7', labels), terminal('t9', labels)),
        { type: 'missed', seq: 10, terminals: [{ ...terminal('t9', labels), name: 'renamed' }] },
        { ...turn('t9', 'blocked'), seq: 10 }, { type: 'event', seq: 11, terminal: 't9', event: 'foreground', data: null },
        { ...turn('t9', 'blocked'), seq: 11 }, { ...turn('t7', 'blocked'), seq: 12 });
      expect(f.calls.filter(call => call.url.includes('bot.example')).map(call => call.body.data))
        .toMatchObject([{ terminal: 't9', name: 'renamed' }, { terminal: 't7', name: null }]);
    } finally { f.cleanup(); }
  });

  test('a missing config or Bot webhook sends nothing, and no payload, log line or record holds a config value', async () => {
    const f = relayFixture(`SLACK_WEBHOOK_URL='${SLACK}'\n`);
    try {
      await f.feed(snapshot(terminal('t7', labels, { state: 'blocked', app: 'codex', kind: 'deployment_request' })), turn('t7', 'blocked'));
      expect(f.calls).toHaveLength(0);
      rmSync(notifyConfigPath(f.env));
      await f.feed(turn('t7', 'blocked'));
      expect(f.calls).toHaveLength(0);
      expect(existsSync(notifyDeliveriesPath(f.env))).toBe(false);
      // Each reload passes the install rules: a plain-HTTP Bot webhook sends nothing and names the rule.
      writeFileSync(notifyConfigPath(f.env), FULL_CONFIG.replace('https://bot.example', 'http://bot.example'), { mode: 0o600 });
      await f.feed(turn('t7', 'blocked'));
      expect(f.calls).toHaveLength(0);
      expect(f.log.at(-1)).toBe('The notify config is invalid: WEBHOOK_URL must be an HTTPS URL without user information. Run: rh herdr notify install');
      writeFileSync(notifyConfigPath(f.env), FULL_CONFIG, { mode: 0o600 });
      await f.feed(turn('t7', 'blocked'));
      const everything = JSON.stringify(f.calls.map(call => call.body)) + f.log.join('\n') + readFileSync(notifyDeliveriesPath(f.env), 'utf8');
      for (const secret of [KEY, SLACK, DISCORD, TOKEN, 'bot.example']) expect(everything).not.toContain(secret);
    } finally { f.cleanup(); }
  });

  test('one bot event outside the relay reaches every channel, and a failure or a missing config is a result (#1972)', async () => {
    const event = { repository: '1186405141', kind: 'seat.reset_failed', data: { seat: 'advisor' }, text: 'seat reset resume: advisor (no_signal)' };
    const f = relayFixture();
    let status = 200;
    const send = (async (url: string | URL | Request, init?: RequestInit) => {
      f.calls.push({ url: String(url), init: init!, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return new Response('{"ok":true}', { status });
    }) as typeof fetch;
    try {
      expect(await postNotifyEvent(f.env, event, send)).toBe('sent');
      expect(f.calls).toHaveLength(4);
      expect(assertBotEvent(f.calls[0]!.body)).toMatchObject({ source: 'herdr', repository: '1186405141', kind: 'seat.reset_failed', data: { seat: 'advisor' } });
      status = 500;
      expect(await postNotifyEvent(f.env, event, send)).toBe('failed');
      rmSync(notifyConfigPath(f.env));
      expect(await postNotifyEvent(f.env, event, send)).toBe('not_configured');
      expect(f.calls).toHaveLength(8);
    } finally { f.cleanup(); }
  });

  test('postNotifyEventDetailed splits long Discord/Telegram digests, validates Telegram { ok: true }, skips delivered channels on retry, and accepts dotted merge.outcome_unknown', async () => {
    const f = relayFixture();
    let telegramOk = false;
    const send = (async (url: string | URL | Request, init?: RequestInit) => {
      const targetUrl = String(url);
      f.calls.push({ url: targetUrl, init: init!, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      if (targetUrl.includes('telegram.org')) return new Response(JSON.stringify({ ok: telegramOk }), { status: 200 });
      return new Response('{"ok":true}', { status: 200 });
    }) as typeof fetch;
    const longDigest = [
      'Owner inbox (o/r) — 20 open items:',
      ...Array.from({ length: 20 }, (_, i) => [
        `${i + 1}. [owner_question] issue #${100 + i} (parent #1)`,
        `   Question: Approve decision #${i + 1} ${'q'.repeat(160)}`,
        `   URL: https://github.com/o/r/issues/${100 + i}#issuecomment-${2000 + i}`,
      ].join('\n')),
      'Reply in one message in the orchestrator or advisor pane. A GitHub comment or notify reply never starts an action.',
    ].join('\n');
    try {
      const first = await postNotifyEventDetailed(f.env, {
        repository: 'repo-harness',
        kind: 'owner.digest',
        data: { slot: '2026-12-03@09:00', item_count: 20, text: longDigest, items: [{ target_number: 100 }] },
        text: longDigest,
      }, send);
      expect(first).toMatchObject({
        status: 'failed',
        succeeded_channels: ['webhook', 'slack', 'discord'],
        failed_channels: ['telegram'],
      });
      const discordPosts = f.calls.filter(call => call.url === DISCORD);
      expect(discordPosts.length).toBeGreaterThan(2);
      expect(discordPosts.every(call => typeof call.body.content === 'string' && call.body.content.length <= 2000)).toBe(true);
      const discordText = discordPosts.map(call => String(call.body.content)).join('\n');
      expect(discordText).toContain('https://github.com/o/r/issues/119#issuecomment-2019');
      expect(discordText).toContain('A GitHub comment or notify reply never starts an action.');

      const callsBeforeRetry = f.calls.length;
      telegramOk = true;
      const retry = await postNotifyEventDetailed(f.env, {
        repository: 'repo-harness',
        kind: 'owner.digest',
        data: { slot: '2026-12-03@09:00', item_count: 20, text: longDigest, items: [{ target_number: 100 }] },
        text: longDigest,
        skip_channels: first.succeeded_channels,
      }, send);
      expect(retry).toMatchObject({ status: 'sent', succeeded_channels: ['telegram'], failed_channels: [] });
      const retryCalls = f.calls.slice(callsBeforeRetry);
      expect(retryCalls.every(call => call.url.includes('telegram.org'))).toBe(true);
      expect(retryCalls.length).toBeGreaterThan(1);
      expect(retryCalls.every(call => typeof call.body.text === 'string' && call.body.text.length <= 4096)).toBe(true);
      expect(retryCalls.map(call => String(call.body.text)).join('\n')).toContain('A GitHub comment or notify reply never starts an action.');

      const callsBeforeMerge = f.calls.length;
      const mergeOutcome = await postNotifyEventDetailed(f.env, {
        repository: 'repo-harness',
        kind: 'merge.outcome_unknown',
        data: { pr: 401, error: 'merge_outcome_unknown' },
        text: 'P0 merge_outcome_unknown on PR #401',
      }, send);
      expect(mergeOutcome.status).toBe('sent');
      expect(f.calls.slice(callsBeforeMerge)).toHaveLength(4);
      expect(assertBotEvent(f.calls[callsBeforeMerge]!.body)).toMatchObject({ kind: 'merge.outcome_unknown', data: { pr: 401 } });
    } finally { f.cleanup(); }
  });

  test('postNotifyEventDetailed and relay redact env secrets, high-entropy tokens, and credentialed URLs across text and data while keeping public GitHub links', async () => {
    const f = relayFixture();
    const ghToken = 'ghp_TestSecretToken1234567890abcdefghij';
    const anthropicKey = 'sk-ant-api03-SecretAnthropicValue9876543210';
    const rawCredUrl = 'https://alice:shortpass@github.com/aimpact-inc/repo-harness.git';
    const rawBearer = 'Authorization: Bearer short-bearer-secret';
    const rawBasic = 'Authorization: Basic dXNlcjpzZWNyZXQ=';
    const rawProseToken = 'Zx9Qm2Lp7Rt4Vb8Nc3Wd6Yh1Ks5Jf0Ag2Bd';
    const proseWithRepoPath = `Rotate the deploy token ${rawProseToken} before merging src/core/board/owner-inbox.ts`;
    const proseWithRunbook = `Rotate the deploy token ${rawProseToken} per ops/runbook.md before v0.39.0`;
    const headSha = 'a'.repeat(40);
    const safeUrl = 'https://github.com/aimpact-inc/repo-harness/issues/3819#issuecomment-1234';
    const secretEnv: NodeJS.ProcessEnv = { ...f.env, GH_TOKEN: ghToken, ANTHROPIC_API_KEY: anthropicKey };
    const send = (async (url: string | URL | Request, init?: RequestInit) => {
      f.calls.push({ url: String(url), init: init!, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return new Response('{"ok":true}', { status: 200 });
    }) as typeof fetch;
    try {
      expect(containsSecret(rawBasic)).toBe(true);
      expect(replaceSecrets(rawBasic)).toBe('Authorization: Basic [REDACTED]');
      expect(hasUnredactedSecret(replaceSecrets(rawBasic))).toBe(false);

      const digestResult = await postNotifyEventDetailed(secretEnv, {
        repository: 'repo-harness',
        kind: 'owner.digest',
        data: {
          slot: '2026-12-03@09:00',
          repository: 'aimpact-inc/repo-harness',
          head_sha: headSha,
          item_count: 1,
          text: `Digest error: ${ghToken} ${anthropicKey} ${KEY} ${rawCredUrl} ${rawBearer} ${rawBasic} ${proseWithRepoPath}\nURL: ${safeUrl}`,
          items: [{
            target_number: 3819,
            question: `${rawBasic} ${proseWithRepoPath}`,
            recommendation: proseWithRunbook,
            url: safeUrl,
          }],
        },
        text: `Owner inbox: ${ghToken} ${anthropicKey} ${KEY} ${rawCredUrl} ${rawBearer} ${rawBasic} ${proseWithRepoPath}\nURL: ${safeUrl}`,
      }, send);
      expect(digestResult.status).toBe('sent');
      expect(f.calls).toHaveLength(4);
      const digestWire = JSON.stringify(f.calls.map(call => call.body));
      for (const leaked of [ghToken, anthropicKey, KEY, 'alice:shortpass', 'short-bearer-secret', 'dXNlcjpzZWNyZXQ=', rawProseToken]) {
        expect(digestWire).not.toContain(leaked);
      }
      expect(digestWire).toContain(safeUrl);
      expect(String(f.calls[1]!.body.text)).toContain(safeUrl);
      const botData = f.calls[0]!.body.data as { head_sha: string; repository: string; slot: string; items: Array<{ url: string; question: string; recommendation: string }> };
      expect(botData.head_sha).toBe(headSha);
      expect(botData.repository).toBe('aimpact-inc/repo-harness');
      expect(botData.slot).toBe('2026-12-03@09:00');
      expect(botData.items[0]!.url).toBe(safeUrl);
      expect(botData.items[0]!.question).not.toContain('dXNlcjpzZWNyZXQ=');
      expect(botData.items[0]!.question).not.toContain(rawProseToken);
      expect(botData.items[0]!.recommendation).not.toContain(rawProseToken);

      // Unknown / unlisted event kinds fail closed on human channels (Bot webhook only).
      const beforeUnknown = f.calls.length;
      const unknownResult = await postNotifyEventDetailed(secretEnv, {
        repository: 'repo-harness',
        kind: 'worker.debug',
        data: { detail: `failed with ${anthropicKey} on ${rawCredUrl}` },
        text: `debug ${ghToken}`,
      }, send);
      expect(unknownResult).toMatchObject({ status: 'sent', succeeded_channels: ['webhook'], failed_channels: [] });
      expect(f.calls.slice(beforeUnknown).map(call => call.url)).toEqual(['https://bot.example/routine']);
      const unknownWire = JSON.stringify(f.calls.slice(beforeUnknown).map(call => call.body));
      for (const leaked of [ghToken, anthropicKey, 'alice:shortpass']) expect(unknownWire).not.toContain(leaked);

      // Relay `agent.blocked` also redacts env secrets embedded in terminal metadata.
      const relayCalls: Call[] = [];
      const relaySend = (async (url: string | URL | Request, init?: RequestInit) => {
        relayCalls.push({ url: String(url), init: init!, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        return new Response('{"ok":true}', { status: 200 });
      }) as typeof fetch;
      const secretRelay = createNotifyRelay({ env: secretEnv, send: relaySend, now: () => AT, host: 'mac', log: () => {} });
      secretRelay.handle(snapshot({ ...terminal('t7', labels, { state: 'blocked', app: 'codex', kind: 'high_security_uncertain' }), name: `pane-${ghToken}` }));
      secretRelay.handle(turn('t7', 'blocked'));
      await secretRelay.settled();
      expect(relayCalls).toHaveLength(4);
      expect(JSON.stringify(relayCalls.map(call => call.body))).not.toContain(ghToken);

      // Relay top-level identity fields (`name`, `request_id`, `task`, `terminal`, `host`, `agent`) preserve
      // benign high-entropy/task-prefixed IDs while still redacting real secrets in those same fields.
      const idName = 'task-0123456789abcdef0123';
      const idRequest = '550e8400-e29b-41d4-a716-446655440000';
      const idTask = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
      const beforeIdentity = relayCalls.length;
      secretRelay.handle(snapshot({
        ...terminal('t-id-1', { ...labels, 'repo-harness.task': idTask, 'repo-harness.request': idRequest }, { state: 'blocked', app: 'codex', kind: 'permission' }),
        name: idName,
      }));
      secretRelay.handle(turn('t-id-1', 'blocked'));
      await secretRelay.settled();
      const identityWebhook = relayCalls.slice(beforeIdentity).find(call => call.url === 'https://bot.example/routine');
      expect(identityWebhook?.body.data).toMatchObject({
        host: 'mac',
        terminal: 't-id-1',
        name: idName,
        agent: 'codex',
        task: idTask,
        request_id: idRequest,
      });

      const syntheticOpenAi = `${'sk'}-${'A'.repeat(24)}`;
      const syntheticPat = `${'ghp'}_${'B'.repeat(24)}`;
      const beforeBadIdentity = relayCalls.length;
      secretRelay.handle(snapshot({
        ...terminal('t-id-2', { ...labels, 'repo-harness.task': syntheticPat, 'repo-harness.request': `password:demo_secret_req` }, { state: 'blocked', app: 'codex', kind: 'permission' }),
        name: syntheticOpenAi,
      }));
      secretRelay.handle(turn('t-id-2', 'blocked'));
      secretRelay.handle(snapshot({
        ...terminal('t-id-3', { ...labels, 'repo-harness.task': KEY }, { state: 'blocked', app: 'codex', kind: 'permission' }),
        name: ghToken,
      }));
      secretRelay.handle(turn('t-id-3', 'blocked'));
      await secretRelay.settled();
      const badIdentityWire = JSON.stringify(relayCalls.slice(beforeBadIdentity).map(call => call.body));
      for (const leaked of [syntheticOpenAi, syntheticPat, 'demo_secret_req', KEY, ghToken]) {
        expect(badIdentityWire).not.toContain(leaked);
      }

      // Complete credential assignment redaction: literal `#` in values (`none#S3cret!`, `#secret`),
      // quoted passwords with spaces / `#`, and unquoted multi-word secrets must never leak while
      // real empty/placeholder tokens and whitespace-preceded inline `#` comments stay intact.
      expect(containsSecret('PASSWORD=none#S3cret!')).toBe(true);
      expect(containsSecret('PASSWORD="my secret pass"')).toBe(true);
      expect(containsSecret("PASSWORD='my #secret pass'")).toBe(true);
      expect(containsSecret('PASSWORD=none # inline comment')).toBe(false);
      expect(containsSecret('PASSWORD=""\nAPI_KEY=\'\'\nTOKEN=<unset>\nSECRET=redacted')).toBe(false);
      expect(redactSecretAssignments('PASSWORD=none#S3cret!')).toBe('PASSWORD=[REDACTED]');
      expect(redactSecretAssignments('PASSWORD=#S3cret!')).toBe('PASSWORD=[REDACTED]');
      expect(redactSecretAssignments('PASSWORD=foo\\ #bar')).toBe('PASSWORD=[REDACTED]');
      expect(redactSecretAssignments('PASSWORD=foo\\\\ #inline')).toBe('PASSWORD=[REDACTED] #inline');
      expect(redactSecretAssignments('PASSWORD="my secret pass"; before release')).toBe('PASSWORD=[REDACTED]; before release');
      expect(redactSecretAssignments('PASSWORD="my secret pass" extra')).toBe('PASSWORD=[REDACTED]');
      expect(redactSecretAssignments("PASSWORD='my #secret pass' # note")).toBe('PASSWORD=[REDACTED] # note');
      expect(containsSecret("PASSWORD='parents\\' house password'")).toBe(true);
      expect(redactSecretAssignments("PASSWORD='parents\\' house password'")).toBe('PASSWORD=[REDACTED]');
      expect(redactSecretAssignments("PASSWORD='parents\\' house password' # note")).toBe('PASSWORD=[REDACTED] # note');
      expect(redactSecretAssignments('PASSWORD="my \\"escaped\\" secret", API_KEY=none#Tok2')).toBe('PASSWORD=[REDACTED], API_KEY=[REDACTED]');
      expect(redactSecretAssignments('PASSWORD=my unquoted secret # inline note')).toBe('PASSWORD=[REDACTED] # inline note');
      expect(redactSecretAssignments('PASSWORD=none # inline note')).toBe('PASSWORD=none # inline note');
      expect(redactSecretAssignments('PASSWORD= # empty comment')).toBe('PASSWORD= # empty comment');
      expect(redactSecretAssignments('PASSWORD=""\nAPI_KEY=\'\'\nSECRET_TPL=``\nTOKEN=<unset>\nSECRET=redacted')).toBe('PASSWORD=""\nAPI_KEY=\'\'\nSECRET_TPL=``\nTOKEN=<unset>\nSECRET=redacted');
      expect(containsSecret('PASSWORD = ``')).toBe(false);
      expect(containsSecret('PASSWORD = `my #secret pass`')).toBe(true);
      expect(redactSecretAssignments('PASSWORD = `my #secret pass` # note')).toBe('PASSWORD = [REDACTED] # note');
      expect(redactSecretAssignments('PASSWORD="" # comment\nPASSWORD="" ;\n{"password": ""}', { caseInsensitiveKeys: true, allowQuotedKeys: true }))
        .toBe('PASSWORD="" # comment\nPASSWORD="" ;\n{"password": ""}');
      expect(containsSecret('const PASSWORD = "" + "correct horse battery staple";')).toBe(true);
      expect(containsSecret('const PASSWORD\n  = "correct horse battery staple";')).toBe(true);
      expect(containsSecret('PASSWORD = "%s" % "correct horse battery staple"')).toBe(true);
      expect(containsSecret('PASSWORD = "{0}" -f "correct horse battery staple"')).toBe(true);
      expect(containsSecret('PASSWORD = "" or "correct horse battery staple"')).toBe(true);
      expect(containsSecret('PASSWORD = "{}".format("correct horse battery staple")')).toBe(true);
      expect(redactSecretAssignments('const PASSWORD = "" + "correct horse battery staple";')).toBe('const PASSWORD = [REDACTED]');
      expect(redactSecretAssignments('PASSWORD = "%s" % "correct horse battery staple"')).toBe('PASSWORD = [REDACTED]');
      expect(redactSecretAssignments('PASSWORD = "{0}" -f "correct horse battery staple"')).toBe('PASSWORD = [REDACTED]');
      expect(redactSecretAssignments('PASSWORD = "" or "correct horse battery staple"')).toBe('PASSWORD = [REDACTED]');
      expect(redactSecretAssignments('PASSWORD = "{}".format("correct horse battery staple")')).toBe('PASSWORD = [REDACTED]');
      expect(redactSecretAssignments('PASSWORD=""#secret')).toBe('PASSWORD=[REDACTED]');
      expect(redactSecretAssignments("PASSWORD='correct horse',battery-staple")).toBe('PASSWORD=[REDACTED]');
      expect(redactSecretAssignments("PASSWORD='correct horse',battery-staple # note")).toBe('PASSWORD=[REDACTED] # note');
      expect(containsSecret("PASSWORD='',battery-staple")).toBe(true);
      expect(redactSecretAssignments("PASSWORD='',battery-staple")).toBe('PASSWORD=[REDACTED]');
      expect(redactSecretAssignments("PASSWORD='correct horse')suffix")).toBe('PASSWORD=[REDACTED]');
      expect(redactSecretAssignments("PASSWORD='correct horse']suffix")).toBe('PASSWORD=[REDACTED]');
      expect(redactSecretAssignments("PASSWORD='correct horse'}suffix")).toBe('PASSWORD=[REDACTED]');
      expect(redactSecretAssignments("PASSWORD='a'),b")).toBe('PASSWORD=[REDACTED]');
      expect(redactSecretAssignments('const PASSWORD\n  = "correct horse battery staple";')).toBe('const PASSWORD\n  = [REDACTED];');
      expect(redactSecretAssignments('const password\n  = "moss!river7";', { caseInsensitiveKeys: true, allowQuotedKeys: true }))
        .toBe('const password\n  = [REDACTED];');
      expect(redactSecretAssignments("PASSWORD = '' ?? \"secret\" # note")).toBe('PASSWORD = [REDACTED] # note');
      expect(redactSecretAssignments('PASSWORD = "" + "my #secret" # note')).toBe('PASSWORD = [REDACTED] # note');
      expect(redactSecretAssignments('{"password": "json pass", "authorization": "Basic dXNlcjpzZWNyZXQ="}', { caseInsensitiveKeys: true, allowQuotedKeys: true }))
        .toBe('{"password": [REDACTED], "authorization": [REDACTED]}');
      expect(redactSecretAssignments('password: yaml secret\napi_key: short-yaml-key', { caseInsensitiveKeys: true, allowQuotedKeys: true }))
        .toBe('password: [REDACTED]\napi_key: [REDACTED]');
      expect(redactSecretAssignments(
        [
          '`password`: moss!river7',
          '**password**: moss!river8',
          '**password:** moss!river8b',
          '__password__: moss!river9',
          '*Password*: moss!wrap1',
          '***Password***: moss!wrap2',
          '_Password_: moss!wrap3',
          '___Password___: moss!wrap4',
          '~~Password~~: moss!wrap5',
          '*`Password`*: moss!wrap6',
          '__*Password*__: moss!wrap7',
          '_*Password*_: moss!wrap8',
          '**"Password"**: moss!wrap9',
          '*Password:* moss!wrap10',
          '`Password:` moss!wrap11',
          '~~Password:~~ moss!wrap12',
          '**`Password:`** moss!wrap13',
          '**Password:**" #secret"',
          "**Password:**' #secret'",
          '**Password:**` #secret`',
          '`Password:`" #secret"',
          '`Password:`` #secret`',
          '**`Password:`**" #secret"',
          'PASSWORD:***',
          '`Authorization`: Bearer md-bearer-7',
          'Rotate apiKey: camelApi1',
          'openaiApiKey=camelApi2',
          '**apiKey:** camelApi3',
          'databaseUrl=short-db-val',
          'postgresUrl=short-pg-val',
          'mongodbUri=short-mongo-val',
          'redisUrl=short-redis-val',
          '//registry.npmjs.org/:_authToken=hunterNpm1',
          '_authToken=hunterNpm2',
          '`password`: none',
          '**password**: <unset>',
          '**Password:** <unset>',
          '*Password*: none',
        ].join('\n'),
        { caseInsensitiveKeys: true, allowQuotedKeys: true },
      )).toBe([
        '`password`: [REDACTED]',
        '**password**: [REDACTED]',
        '**password:** [REDACTED]',
        '__password__: [REDACTED]',
        '*Password*: [REDACTED]',
        '***Password***: [REDACTED]',
        '_Password_: [REDACTED]',
        '___Password___: [REDACTED]',
        '~~Password~~: [REDACTED]',
        '*`Password`*: [REDACTED]',
        '__*Password*__: [REDACTED]',
        '_*Password*_: [REDACTED]',
        '**"Password"**: [REDACTED]',
        '*Password:* [REDACTED]',
        '`Password:` [REDACTED]',
        '~~Password:~~ [REDACTED]',
        '**`Password:`** [REDACTED]',
        '**Password:**[REDACTED]',
        '**Password:**[REDACTED]',
        '**Password:**[REDACTED]',
        '`Password:`[REDACTED]',
        '`Password:`[REDACTED]',
        '**`Password:`**[REDACTED]',
        'PASSWORD:[REDACTED]',
        '`Authorization`: [REDACTED]',
        'Rotate apiKey: [REDACTED]',
        'openaiApiKey=[REDACTED]',
        '**apiKey:** [REDACTED]',
        'databaseUrl=[REDACTED]',
        'postgresUrl=[REDACTED]',
        'mongodbUri=[REDACTED]',
        'redisUrl=[REDACTED]',
        '//registry.npmjs.org/:_authToken=[REDACTED]',
        '_authToken=[REDACTED]',
        '`password`: none',
        '**password**: <unset>',
        '**Password:** <unset>',
        '*Password*: none',
      ].join('\n'));
      expect(redactSecretAssignments(
        [
          'Password: #moss!river7',
          '**Password:** #moss!river7',
          '**Database password:** #moss!river7',
          '**Database password**: #moss!river7',
          '*My API key:* moss!river7',
          'My API key: moss!river7',
          '`Database password:` #moss!river7',
          'PASSWORD="line1\nline2"',
          "PASSWORD='sline1\nsline2'",
          'PASSWORD=`tline1\ntline2`',
          'password: |-\n  indented_secret\n  line2\nvisible: ok',
          '  password: >+\n    part1\n\n    part2\n  visible: ok',
          'PASSWORD =\n  nextLineSecret\nvisible: ok',
          'PASSWORD =\nnextLineSecret\nvisible: ok',
          '**Password:**\n#moss!river7\nRecommendation: ok',
          'PASSWORD =\n  <unset>\nvisible: ok',
          'Question: Rotate PASSWORD=\nRecommendation: Keep unset.',
          '   Question: password: |-\n  moss!river7\n  second!line\n   Recommendation: none',
          '   Question: PASSWORD =\n  moss!river7\n  second!line\n   Recommendation: none',
          'password: &shared |-\n  demo_secret_yaml1\nvisible: ok',
          'password: !!str |-\n  demo_secret_yaml2\nvisible: ok',
          'password: &shared !!str |-\n  demo_secret_yaml3\n  demo_secret_yaml4\nvisible: ok',
          'password: &shared\n  demo_secret_yaml5\nvisible: ok',
          'password: !!str\n  demo_secret_yaml6\nvisible: ok',
          'password: &shared "demo_secret_yaml8\n  demo_secret_yaml9"\nvisible: ok',
          "password: !!str 'demo_secret_yaml10\n  demo_secret_yaml11'\nvisible: ok",
          '   Question: password: &shared !!str |-\n  demo_secret_yaml7\n   Recommendation: none',
          '1. [owner_question] issue #101 (parent #3800)\n   Question: PASSWORD="unclosedLine1\nunclosedLine2\n   Recommendation: none\n2. [owner_question] issue #102 (parent #3800)\n   Question: Choose "A" or "B"\n   Recommendation: none',
          'no_auth=true',
          '_auth=YWxpY2U6c2FtcGxlMTIz',
          'passphrase=cedar!cloud7',
          'SSH_PASSPHRASE=cedar!cloud8',
        ].join('\n'),
        { caseInsensitiveKeys: true, allowQuotedKeys: true, notificationProse: true },
      )).toBe([
        'Password: [REDACTED]',
        '**Password:** [REDACTED]',
        '**Database password:** [REDACTED]',
        '**Database password**: [REDACTED]',
        '*My API key:* [REDACTED]',
        'My API key: [REDACTED]',
        '`Database password:` [REDACTED]',
        'PASSWORD=[REDACTED]',
        'PASSWORD=[REDACTED]',
        'PASSWORD=[REDACTED]',
        'password: [REDACTED]\nvisible: ok',
        '  password: [REDACTED]\n  visible: ok',
        'PASSWORD =\n  [REDACTED]\nvisible: ok',
        'PASSWORD =\n[REDACTED]\nvisible: ok',
        '**Password:**\n[REDACTED]\nRecommendation: ok',
        'PASSWORD =\n  <unset>\nvisible: ok',
        'Question: Rotate PASSWORD=\nRecommendation: Keep unset.',
        '   Question: password: [REDACTED]\n   Recommendation: none',
        '   Question: PASSWORD =\n  [REDACTED]\n   Recommendation: none',
        'password: [REDACTED]\nvisible: ok',
        'password: [REDACTED]\nvisible: ok',
        'password: [REDACTED]\nvisible: ok',
        'password: [REDACTED]\nvisible: ok',
        'password: [REDACTED]\nvisible: ok',
        'password: [REDACTED]\nvisible: ok',
        'password: [REDACTED]\nvisible: ok',
        '   Question: password: [REDACTED]\n   Recommendation: none',
        '1. [owner_question] issue #101 (parent #3800)\n   Question: PASSWORD=[REDACTED]\n   Recommendation: none\n2. [owner_question] issue #102 (parent #3800)\n   Question: Choose "A" or "B"\n   Recommendation: none',
        'no_auth=true',
        '_auth=[REDACTED]',
        'passphrase=[REDACTED]',
        'SSH_PASSPHRASE=[REDACTED]',
      ].join('\n'));
      expect(isSecretFieldName('passphrase')).toBe(true);
      expect(isSecretFieldName('sshPassphrase')).toBe(true);
      expect(isSecretFieldName('_auth')).toBe(true);
      expect(isSecretFieldName('no_auth')).toBe(false);
      expect(containsSecret('SSH_PASSPHRASE=cedar!cloud8')).toBe(true);
      expect(replaceSecrets('//registry.npmjs.org/:_auth=YWxpY2U6c2FtcGxlMTIz')).toBe('[NPMRC AUTH REDACTED]');
      expect(replaceSecrets('//registry.npmjs.org/:_auth="YWxpY2U6c2FtcGxlMTIz"')).toBe('[NPMRC AUTH REDACTED]');
      expect(replaceSecrets('curl --user alice:test-only7 https://svc.example/')).toBe('curl --user [REDACTED] https://svc.example/');
      expect(replaceSecrets('curl --user=alice:test-only8 https://svc.example/')).toBe('curl --user=[REDACTED] https://svc.example/');
      expect(replaceSecrets('curl -u alice:test-only9 https://svc.example/')).toBe('curl -u [REDACTED] https://svc.example/');
      expect(replaceSecrets('curl -ualice:test-only10 https://svc.example/')).toBe('curl -u[REDACTED] https://svc.example/');
      expect(replaceSecrets('curl -U proxy:test-only11 https://svc.example/')).toBe('curl -U [REDACTED] https://svc.example/');
      expect(replaceSecrets('curl -sSu alice:test-only13 https://svc.example/')).toBe('curl -sSu [REDACTED] https://svc.example/');
      expect(replaceSecrets('curl -sSualice:test-only14 https://svc.example/')).toBe('curl -sSu[REDACTED] https://svc.example/');
      expect(replaceSecrets('curl -sSU proxy:test-only15 https://svc.example/')).toBe('curl -sSU [REDACTED] https://svc.example/');
      expect(replaceSecrets('curl --oauth2-bearer bearer-tok16 https://svc.example/')).toBe('curl --oauth2-bearer [REDACTED] https://svc.example/');
      expect(replaceSecrets('curl --oauth2-bearer=bearer-tok17 https://svc.example/')).toBe('curl --oauth2-bearer=[REDACTED] https://svc.example/');
      expect(replaceSecrets('/usr/bin/curl --user \\\n  alice:test-only18 \\\n  https://svc.example/')).toBe('/usr/bin/curl --user \\\n  [REDACTED] \\\n  https://svc.example/');
      expect(replaceSecrets('{"cmd": "curl -u alice:test-only19 https://svc.example/"}')).toBe('{"cmd": "curl -u [REDACTED] https://svc.example/"}');
      expect(replaceSecrets('{"q": "Check curl -u alice:test-only21", "url": "https://svc.example/"}')).toBe('{"q": "Check curl -u [REDACTED]", "url": "https://svc.example/"}');
      expect(replaceSecrets('{"cmd": "Run curl -u \\"alice:pass word27\\""}')).toBe('{"cmd": "Run curl -u [REDACTED]"}');
      expect(replaceSecrets('(curl -u alice:test-only20)')).toBe('(curl -u [REDACTED])');
      for (const [curlIn, curlOut] of [
        ['Check curl -H "Accept: application/json" -u alice:sec22 https://svc.example/', 'Check curl -H "Accept: application/json" -u [REDACTED] https://svc.example/'],
        ['Check curl "https://svc.example/" -u "alice:sec23"', 'Check curl "https://svc.example/" -u [REDACTED]'],
        ['curl "https://api.example.com" --user sam:moss!river7', 'curl "https://api.example.com" --user [REDACTED]'],
        ["Check curl -H 'Accept: application/json' -u alice:sec24 https://svc.example/", "Check curl -H 'Accept: application/json' -u [REDACTED] https://svc.example/"],
        ['Check curl --header="Accept: application/json" -u alice:sec25 https://svc.example/', 'Check curl --header="Accept: application/json" -u [REDACTED] https://svc.example/'],
        ['curl -u alice:"pass word26" https://svc.example/', 'curl -u [REDACTED] https://svc.example/'],
        ["curl --data 'C:\\' --user alice:demo_secret_alpha https://svc.example/", "curl --data 'C:\\' --user [REDACTED] https://svc.example/"],
        ["curl --user 'alice:'\"demo_secret_beta\" https://svc.example/", 'curl --user [REDACTED] https://svc.example/'],
        ['curl --user alice:prefix"demo_secret_gamma" https://svc.example/', 'curl --user [REDACTED] https://svc.example/'],
        ['curl --data foo:\\"bar --user alice:demo_secret_delta https://svc.example/', 'curl --data foo:\\"bar --user [REDACTED] https://svc.example/'],
        ['curl "--user" alice:demo_secret_eps https://svc.example/', 'curl "--user" [REDACTED] https://svc.example/'],
        ["curl '--user' alice:demo_secret_zeta https://svc.example/", "curl '--user' [REDACTED] https://svc.example/"],
        ['curl --"user"=alice:demo_secret_eta https://svc.example/', 'curl --"user"=[REDACTED] https://svc.example/'],
        ['curl "-u""alice:demo_secret_theta" https://svc.example/', 'curl "-u"[REDACTED] https://svc.example/'],
        ['curl "-su" alice:demo_secret_iota https://svc.example/', 'curl "-su" [REDACTED] https://svc.example/'],
        ['curl --us\\er alice:demo_secret_kappa https://svc.example/', 'curl --us\\er [REDACTED] https://svc.example/'],
        ['{"cmd": "curl \\"--user\\" \'alice:\'\\"demo_secret_lambda\\""}', '{"cmd": "curl \\"--user\\" [REDACTED]"}'],
        ['{"cmd": "curl --data foo:\\"bar --user alice:demo_secret_mu", "other": "foo:\\"baz"}', '{"cmd": "curl --data foo:\\"bar --user [REDACTED]", "other": "foo:\\"baz"}'],
        ['curl --data foo:\\"bar --user alice:demo_secret_nu --data baz:\\"qux', 'curl --data foo:\\"bar --user [REDACTED] --data baz:\\"qux'],
        ['curl --data foo:\\"bar --user alice:demo_secret_xi --header "X-Test: \\"1\\""', 'curl --data foo:\\"bar --user [REDACTED] --header "X-Test: \\"1\\""'],
        ['Error: missing " before; curl --user "alice:demo_secret_omicron" https://svc.example/', 'Error: missing " before; curl --user [REDACTED] https://svc.example/'],
        ['Error: missing " before; curl -H "Accept: application/json" --user alice:demo_secret_pi https://svc.example/', 'Error: missing " before; curl -H "Accept: application/json" --user [REDACTED] https://svc.example/'],
      ] as const) {
        expect(containsSecret(curlIn)).toBe(true);
        expect(replaceSecrets(curlIn)).toBe(curlOut);
        expect(hasUnredactedSecret(curlOut)).toBe(false);
      }
      expect(containsSecret('curl "--user" "" https://svc.example/')).toBe(false);
      expect(containsSecret('curl --"user"=none https://svc.example/')).toBe(false);
      const unclosedEscapedQuoteCurl = `printf '%s' "$(curl -u\\"sha256:${'0'.repeat(64)}" " https://example.invalid \\\n  )"`;
      expect(containsSecret(unclosedEscapedQuoteCurl)).toBe(true);
      expect(replaceSecrets(unclosedEscapedQuoteCurl)).not.toContain('0'.repeat(64));
      const multilineEscapedFlagCurl = '"curl \\"--user=example_val_r2 \\\n"';
      expect(containsSecret(multilineEscapedFlagCurl)).toBe(true);
      expect(replaceSecrets(multilineEscapedFlagCurl)).not.toContain('example_val_r2');
      expect(containsSecret('{"q": "Check curl https://svc.example/", "other": "-u notcurl"}')).toBe(false);
      expect(replaceSecrets('curl \\\n  --user alice:test-only12 \\\n  https://svc.example/')).toBe('curl \\\n  --user [REDACTED] \\\n  https://svc.example/');
      expect(replaceSecrets('curl --url https://svc.example/ && git diff -u file.ts')).toBe('curl --url https://svc.example/ && git diff -u file.ts');
      expect(containsSecret('curl --url https://svc.example/ && git diff -u file.ts')).toBe(false);
      expect(containsSecret('curl -Fupload=field -XPUT https://svc.example/ && mytool --curl -u notcurl')).toBe(false);
      expect(containsSecret('curl -sSu alice:test-only13 https://svc.example/')).toBe(true);
      expect(containsSecret('curl --oauth2-bearer bearer-tok16 https://svc.example/')).toBe(true);
      for (const query of ['access_key=fake%21access7', 'api_key=fake1', 'secret_key=fake2', 'auth_token=fake3', 'accessKey=fake4', 'password=fake5']) {
        expect(containsSecret(`https://svc.example/?${query}`)).toBe(true);
        expect(replaceSecrets(`https://svc.example/?${query}`)).toBe('[ENDPOINT REDACTED]');
      }

      // Pre-entropy structured credential scrubbing (long-username postgres URLs, long-hostname ?token= URLs,
      // JSON/lowercase YAML/markdown/Authorization/.npmrc assignments, escaped `#`, and >31-char GitHub permalinks).
      const longPgUser = 'very_long_postgres_service_username_12345';
      const longPgCredUrl = `postgres://${longPgUser}:shortDbPass@db.internal.example:5432/app`;
      const longPgBareUrl = `postgres://${longPgUser}@db.internal.example:5432/app`;
      const longHostTokenUrl = 'https://very-long-first-hostname-label-over-32-chars.example.com/hook?token=shortTok9';
      const mediumProfileUrl = 'https://medium.com/@author';
      const longOwner = 'a'.repeat(39);
      const longRepo = 'r'.repeat(64);
      const longGithubUrl = `https://github.com/${longOwner}/${longRepo}/issues/3819#issuecomment-5555`;
      const beforeAssign = f.calls.length;
      const digestBody = [
        'Owner inbox: rotate PASSWORD=none#S3cret! and PASSWORD=foo\\ #bar',
        'Use PASSWORD="my secret pass"; TOKEN=\'my #secret pass\'',
        "Escaped PASSWORD='parents\\' house password'",
        'Tpl PASSWORD = `tpl #secret pass`',
        'Empty TPL_PASSWORD = ``',
        `DB ${longPgCredUrl} and ${longPgBareUrl} and ${longHostTokenUrl}`,
        '{"password": "json secret", "authorization": "Basic dXNlcjpzZWNyZXQ="}',
        "password: yaml secret pass\n'Authorization': 'Bearer short-bearer'",
        '`password`: moss!river7',
        '**password**: moss!river8',
        '__password__: moss!river9',
        '*Password*: wrapStar1',
        '***Password***: wrapTriple2',
        '~~Password~~: wrapStrike3',
        '*`Password`*: wrapMix4',
        '_*Password*_: wrapMix5',
        '**"Password"**: wrapQuote6',
        '*Password:* wrapColon7',
        '~~Password:~~ wrapColon8',
        '**Password:**" #qsec1"',
        "**Password:**' #qsec2'",
        '**Password:**` #qsec3`',
        '`Password:`" #qsec4"',
        '`Password:`` #qsec5`',
        '`Authorization`: Bearer md-bearer-7',
        'Rotate apiKey: camelWire1',
        'openaiApiKey=camelWire2',
        '**apiKey:** camelWire3',
        'databaseUrl=camelWireDb4',
        '//registry.npmjs.org/:_authToken=hunterNpm1',
        '//registry.npmjs.org/:_auth=YWxpY2U6c2FtcGxlMTIz',
        'Password: #hashSecret1',
        '**Database password:** #hashSecret2',
        '*My API key:* multiWordKey3',
        'PASSWORD="mlQuote1\nmlQuote2"',
        'password: |-\n  yamlBlockSecret1\n  yamlBlockSecret2\nvisible_after_yaml: ok',
        "Suffix PASSWORD='correct horse',shell-suffix-9",
        'Exprs PASSWORD = "%s" % "correct horse battery staple"',
        'Ps PASSWORD = "{0}" -f "ps secret pass"',
        'Py PASSWORD = "" or "py or secret"',
        'Fmt PASSWORD = "{}".format("fmt secret pass")',
        '   Question: password: |-\n  digestBlockSecret1\n  digestBlockSecret2\n   Recommendation: none',
        '   Question: PASSWORD =\n  digestNextSecret3\n  digestNextSecret4\n   Recommendation: none',
        '1. [owner_question] issue #101 (parent #3800)\n   Question: PASSWORD="digestUnclosed1\ndigestUnclosed2\n   Recommendation: none\n2. [owner_question] issue #102 (parent #3800)\n   Question: Choose "A" or "B"',
        'PASSWORD =\n  nextLineSecret3',
        '**Password:**\n#nextLineHash4',
        'no_auth=true',
        '_auth=bareNpmAuth1',
        'passphrase=cedar!cloud7',
        'curl --user alice:curlPass1 https://svc.example/',
        'curl -ualice:curlPass2 https://svc.example/',
        'curl -sSu alice:curlCombo3 --oauth2-bearer bearerTok4 https://svc.example/',
        'https://svc.example/?access_key=fake%21access7',
        'Keep API_KEY=none',
        `Ref: ${mediumProfileUrl}`,
        `URL: ${longGithubUrl}`,
      ].join('\n');
      const assignDigest = await postNotifyEventDetailed(f.env, {
        repository: 'repo-harness',
        kind: 'owner.digest',
        data: {
          slot: '2026-12-03@18:00',
          repository: `${longOwner}/${longRepo}`,
          item_count: 1,
          apiKey: 'camelFieldApi5',
          databaseUrl: 'camelFieldDb6',
          _auth: 'camelFieldAuth7',
          text: digestBody,
          items: [{
            target_number: 3819,
            question: `Rotate apiKey: camelWire1, PASSWORD=none#S3cret!, \`password\`: moss!river7, **password**: moss!river8, //registry.npmjs.org/:_authToken=hunterNpm1, ${longPgCredUrl}, and ${longHostTokenUrl}`,
            recommendation: `Replace PASSWORD='my #secret pass'; use PASSWORD=<unset>\n{"password": "json secret", "authorization": "Basic dXNlcjpzZWNyZXQ="}\n\`Authorization\`: Bearer md-bearer-7`,
            url: longGithubUrl,
          }],
        },
        text: digestBody,
      }, send);
      expect(assignDigest.status).toBe('sent');
      const assignCalls = f.calls.slice(beforeAssign);
      expect(assignCalls).toHaveLength(4);
      const assignWire = JSON.stringify(assignCalls.map(call => call.body));
      for (const leaked of [
        'none#S3cret!', 'S3cret!', 'foo\\ #bar', '#bar', 'my secret pass', 'secret pass', 'my #secret pass', '#secret',
        longPgUser, 'shortDbPass', 'db.internal.example', 'shortTok9', 'json secret', 'dXNlcjpzZWNyZXQ=', 'yaml secret pass', 'short-bearer',
        'moss!river7', 'moss!river8', 'moss!river9', 'md-bearer-7', 'hunterNpm1',
        'wrapStar1', 'wrapTriple2', 'wrapStrike3', 'wrapMix4', 'wrapMix5', 'wrapQuote6', 'wrapColon7', 'wrapColon8',
        '#qsec1', '#qsec2', '#qsec3', '#qsec4', '#qsec5',
        'camelWire1', 'camelWire2', 'camelWire3', 'camelWireDb4', 'camelFieldApi5', 'camelFieldDb6', 'camelFieldAuth7',
        "parents\\'", 'house password', 'shell-suffix-9', 'correct horse battery staple', 'ps secret pass', 'py or secret', 'fmt secret pass', 'tpl #secret pass',
        'YWxpY2U6c2FtcGxlMTIz', '#hashSecret1', '#hashSecret2', 'multiWordKey3', 'mlQuote1', 'mlQuote2',
        'yamlBlockSecret1', 'yamlBlockSecret2', 'digestBlockSecret1', 'digestBlockSecret2', 'digestNextSecret3', 'digestNextSecret4',
        'digestUnclosed1', 'digestUnclosed2', 'bareNpmAuth1', 'nextLineSecret3', '#nextLineHash4',
        'cedar!cloud7', 'curlPass1', 'curlPass2', 'curlCombo3', 'bearerTok4', 'fake%21access7',
      ]) {
        expect(assignWire).not.toContain(leaked);
      }
      expect(assignWire).toContain('API_KEY=none');
      expect(assignWire).toContain('no_auth=true');
      expect(assignWire).toContain('Choose \\"A\\" or \\"B\\"');
      expect(assignWire).toContain('visible_after_yaml: ok');
      expect(assignWire).toContain('https://svc.example/');
      expect(assignWire).toContain('PASSWORD=<unset>');
      expect(assignWire).toContain('TPL_PASSWORD = ``');
      expect(assignWire).toContain(mediumProfileUrl);
      expect(assignWire).toContain(longGithubUrl);
      const assignBotData = assignCalls[0]!.body.data as { repository: string; apiKey: string; databaseUrl: string; _auth: string; items: Array<{ url: string }> };
      expect(assignBotData.repository).toBe(`${longOwner}/${longRepo}`);
      expect(assignBotData.apiKey).toBe('[REDACTED]');
      expect(assignBotData.databaseUrl).toBe('[REDACTED]');
      expect(assignBotData._auth).toBe('[REDACTED]');
      expect(assignBotData.items[0]!.url).toBe(longGithubUrl);
      expect(isSecretFieldName('apiKey')).toBe(true);
      expect(isSecretFieldName('openaiApiKey')).toBe(true);
      expect(isSecretFieldName('databaseUrl')).toBe(true);

      // End-to-end owner.digest verification for POSIX single-quote curl, mid-token quotes, quoted curl flags, and YAML node properties.
      const beforeEdgeDigest = f.calls.length;
      const edgeDigestBody = [
        "curl --data 'C:\\' --user alice:demo_secret_e2e1 https://svc.example/",
        "curl --user 'alice:'\"demo_secret_e2e2\" https://svc.example/",
        'curl --data foo:\\"bar --user alice:demo_secret_e2e3 https://svc.example/',
        '{"cmd": "curl \\"--user\\" \'alice:\'\\"demo_secret_e2e4\\""}',
        'password: &shared !!str |-\n  demo_secret_e2e5\nvisible_after_prop_block: ok',
        'password: &shared\n  demo_secret_e2e6\nvisible_after_prop_line: ok',
      ].join('\n');
      const edgeDigest = await postNotifyEventDetailed(f.env, {
        repository: 'repo-harness',
        kind: 'owner.digest',
        data: {
          slot: '2026-12-03@18:00',
          item_count: 1,
          text: edgeDigestBody,
          items: [{ target_number: 3819, question: edgeDigestBody, url: longGithubUrl }],
        },
        text: edgeDigestBody,
      }, send);
      expect(edgeDigest.status).toBe('sent');
      const edgeCalls = f.calls.slice(beforeEdgeDigest);
      expect(edgeCalls).toHaveLength(4);
      const edgeWire = JSON.stringify(edgeCalls.map(call => call.body));
      for (const leaked of ['demo_secret_e2e1', 'demo_secret_e2e2', 'demo_secret_e2e3', 'demo_secret_e2e4', 'demo_secret_e2e5', 'demo_secret_e2e6']) {
        expect(edgeWire).not.toContain(leaked);
      }
      expect(edgeWire).toContain('visible_after_prop_block: ok');
      expect(edgeWire).toContain('visible_after_prop_line: ok');

      // Backslash-newline shell/assignment continuations and nested/multiline quoted credentials (Round 1 P1-1 / P1-2).
      const curlCont = 'curl --user alice:\\\ndemo_cont_secret https://svc.example/';
      expect(containsSecret(curlCont)).toBe(true);
      expect(replaceSecrets(curlCont)).toBe('curl --user [REDACTED] https://svc.example/');
      expect(replaceSecrets('curl --user "alice:\\\ndemo_cont_qsecret" https://svc.example/')).toBe('curl --user [REDACTED] https://svc.example/');
      expect(replaceSecrets('curl --user=alice:\\\ndemo_cont_inline https://svc.example/')).toBe('curl --user=[REDACTED] https://svc.example/');
      expect(replaceSecrets('curl --us\\\ner alice:demo_cont_flag https://svc.example/')).toBe('curl --us\\\ner [REDACTED] https://svc.example/');
      expect(replaceSecrets('curl --user alice:\\\n   Recommendation: approve')).toBe('curl --user [REDACTED]\n   Recommendation: approve');
      expect(redactSecretAssignments('PASSWORD=part1\\\ndemo_cont_val', { caseInsensitiveKeys: true, allowQuotedKeys: true, notificationProse: true }))
        .toBe('PASSWORD=[REDACTED]');
      expect(redactSecretAssignments('PASSWORD=part1\\\n   Recommendation: approve', { caseInsensitiveKeys: true, allowQuotedKeys: true, notificationProse: true }))
        .toBe('PASSWORD=[REDACTED]\n   Recommendation: approve');
      expect(redactSecretAssignments('PASSWORD="\nTOKEN="line1\ndemo_leak6_val"\n   Recommendation: approve', { caseInsensitiveKeys: true, allowQuotedKeys: true, notificationProse: true }))
        .toBe('PASSWORD=[REDACTED]\n   Recommendation: approve');
      expect(redactSecretAssignments('PASSWORD="first\n  "middle"\n  demo_multi_val"\n   Recommendation: approve', { caseInsensitiveKeys: true, allowQuotedKeys: true, notificationProse: true }))
        .toBe('PASSWORD=[REDACTED]\n   Recommendation: approve');
      expect(redactSecretAssignments('PASSWORD="first" extra\n  demo_indent_val"\n   Recommendation: approve', { caseInsensitiveKeys: true, allowQuotedKeys: true, notificationProse: true }))
        .toBe('PASSWORD=[REDACTED]\n   Recommendation: approve');
      expect(redactSecretAssignments('PASSWORD="first" "line1\n  demo_second_val"\n   Recommendation: approve', { caseInsensitiveKeys: true, allowQuotedKeys: true, notificationProse: true }))
        .toBe('PASSWORD=[REDACTED]\n   Recommendation: approve');
      expect(redactSecretAssignments('   Question: PASSWORD="prod" rotate\ndemo_dedent_secret\n   Recommendation: safe', { caseInsensitiveKeys: true, allowQuotedKeys: true, notificationProse: true }))
        .toBe('   Question: PASSWORD=[REDACTED]\n   Recommendation: safe');
      expect(redactSecretAssignments('PASSWORD="line1\n  line2"\nother: safe', { caseInsensitiveKeys: true, allowQuotedKeys: true, notificationProse: true }))
        .toBe('PASSWORD=[REDACTED]\nother: safe');

      // Cookie / Set-Cookie headers, curl -b/--cookie flags, and single-quoted multiline curl arguments.
      const cookieHeaderCmd = 'curl -H "Cookie: session=demo_cookie_val1" https://api.example.com';
      expect(containsSecret(cookieHeaderCmd)).toBe(true);
      const redactedCookieCmd = replaceSecrets(cookieHeaderCmd);
      expect(redactedCookieCmd).toBe('curl -H "Cookie: [REDACTED]" https://api.example.com');
      expect(hasUnredactedSecret(redactedCookieCmd)).toBe(false);
      expect(containsSecret('Cookie:  [REDACTED]')).toBe(false);
      expect(containsSecret('Cookie: ')).toBe(false);
      expect(replaceSecrets('Cookie: [REDACTED] session=demo_cookie_tail')).toBe('Cookie: [REDACTED]');
      expect(replaceSecrets('Cookie: [REDACTED]; session=demo_cookie_semi')).toBe('Cookie: [REDACTED]');

      const setCookieLine = 'Set-Cookie: sid=demo_cookie_val2; HttpOnly';
      expect(containsSecret(setCookieLine)).toBe(true);
      const redactedSetCookie = replaceSecrets(setCookieLine);
      expect(redactedSetCookie).toBe('Set-Cookie: [REDACTED]');
      expect(hasUnredactedSecret(redactedSetCookie)).toBe(false);

      for (const [raw, expected] of [
        ['curl -b "session=demo_cookie_val3" https://api.example.com', 'curl -b [REDACTED] https://api.example.com'],
        ['curl -b session=demo_cookie_val4 https://api.example.com', 'curl -b [REDACTED] https://api.example.com'],
        ['curl --cookie "session=demo_cookie_val5" https://api.example.com', 'curl --cookie [REDACTED] https://api.example.com'],
        ['curl --cookie=session=demo_cookie_val6 https://api.example.com', 'curl --cookie=[REDACTED] https://api.example.com'],
        ['curl -b \\\nsession=demo_cookie_val7 https://api.example.com', 'curl -b \\\n[REDACTED] https://api.example.com'],
        ["curl -u 'alice:\ndemo_sq_secret' https://svc.example/", 'curl -u [REDACTED] https://svc.example/'],
        ["curl -u 'alice:\n   Recommendation: approve", 'curl -u [REDACTED]\n   Recommendation: approve'],
      ] as const) {
        expect(containsSecret(raw)).toBe(true);
        const redacted = replaceSecrets(raw);
        expect(redacted).toBe(expected);
        expect(hasUnredactedSecret(redacted)).toBe(false);
      }
      expect(isSecretFieldName('cookie')).toBe(true);
      expect(isSecretFieldName('session_cookie')).toBe(true);
      expect(redactSecretAssignments('cookie: sid=demo_cookie_val8\nsession_cookie=demo_cookie_val9\n{"cookie": "sid=demo_cookie_val10"}', { caseInsensitiveKeys: true, allowQuotedKeys: true, notificationProse: true }))
        .toBe('cookie: [REDACTED]\nsession_cookie=[REDACTED]\n{"cookie": [REDACTED]}');

      // End-to-end formatted owner digest through postNotifyEventDetailed for backslash-newline curl,
      // dedented early-quote continuation, Cookie/Set-Cookie/curl -b, and single-quoted multiline curl.
      const beforeContDigest = f.calls.length;
      const contDigestText = formatOwnerInboxDigest({
        protocol: OWNER_INBOX_PROTOCOL,
        kind: OWNER_INBOX_KIND,
        observed_at: '2026-12-03T10:00:00.000Z',
        repository: 'aimpact-inc/repo-harness',
        parents: [3800],
        items: [
          {
            parent: 3800,
            target_kind: 'issue',
            target_number: 3819,
            category: 'high_security_uncertain',
            question: [
              'Run:',
              'curl --user alice:\\\ndemo_cont_secret https://svc.example/',
              "curl -u 'alice:\ndemo_sq_digest_secret' https://svc.example/",
              'curl -H "Cookie: session=demo_cookie_digest1" https://api.example.com',
              'Set-Cookie: sid=demo_cookie_digest2; HttpOnly',
              'curl -b "session=demo_cookie_digest3" https://api.example.com',
              'PASSWORD="prod" rotate\ndemo_dedent_digest_val',
            ].join('\n'),
            recommendation: 'safe',
            default_action: null,
            deadline: null,
            url: 'https://github.com/aimpact-inc/repo-harness/issues/3819#issuecomment-7001',
            created_at: '2026-12-03T09:00:00.000Z',
          },
          {
            parent: 3800,
            target_kind: 'issue',
            target_number: 3820,
            category: 'high_security_uncertain',
            question: 'PASSWORD="\nTOKEN="line1\ndemo_leak6_val"',
            recommendation: 'approve',
            default_action: null,
            deadline: null,
            url: 'https://github.com/aimpact-inc/repo-harness/issues/3820#issuecomment-7002',
            created_at: '2026-12-03T09:01:00.000Z',
          },
        ],
      })!;
      const contDigest = await postNotifyEventDetailed(f.env, {
        repository: 'repo-harness',
        kind: 'owner.digest',
        data: {
          slot: '2026-12-03@18:00',
          item_count: 2,
          cookie: 'sid=demo_cookie_struct',
          text: contDigestText,
        },
        text: contDigestText,
      }, send);
      expect(contDigest.status).toBe('sent');
      const contCalls = f.calls.slice(beforeContDigest);
      const contWire = JSON.stringify(contCalls.map(call => call.body));
      for (const leaked of [
        'demo_cont_secret',
        'demo_sq_digest_secret',
        'demo_cookie_digest1',
        'demo_cookie_digest2',
        'demo_cookie_digest3',
        'demo_cookie_struct',
        'demo_dedent_digest_val',
        'demo_leak6_val',
      ]) {
        expect(contWire).not.toContain(leaked);
      }
      expect((contCalls[0]!.body.data as { cookie: string }).cookie).toBe('[REDACTED]');
      expect(contWire).toContain('Recommendation: safe');
      expect(contWire).toContain('Recommendation: approve');

      // Linear-time redaction guard on 64 KiB adversarial runs (no super-linear backtracking in assignment or bare-userinfo patterns).
      const webhookOnlyHome = tmpWorkspace('rh-notify-linear-');
      try {
        const linearEnv: NodeJS.ProcessEnv = { REPO_HARNESS_HOME: webhookOnlyHome };
        mkdirSync(join(webhookOnlyHome, 'herdr'), { recursive: true, mode: 0o700 });
        writeFileSync(notifyConfigPath(linearEnv), `WEBHOOK_URL='https://bot.example/routine'\nWEBHOOK_KEY='linear-key'\n`, { mode: 0o600 });
        const okSend = (async () => new Response('{"ok":true}', { status: 200 })) as unknown as typeof fetch;
        const noSend = (() => {
          throw new Error('delivery must stay outside the synchronous redaction timer');
        }) as unknown as typeof fetch;
        const ciQuotedOpts = { caseInsensitiveKeys: true, allowQuotedKeys: true } as const;
        const proseOpts = { caseInsensitiveKeys: true, allowQuotedKeys: true, notificationProse: true } as const;
        // Exercise postNotifyEventDetailed's synchronous pre-await redaction pipeline
        // (exact-secret replacement, replaceSecrets, bare-userinfo URL scrubbing, prose
        // assignment redaction, and high-entropy stage) with webhook delivery skipped.
        const runNotifyRedactorSync = (input: string) => {
          let syncRedactionCompleted = false;
          void postNotifyEventDetailed(linearEnv, {
            repository: 'repo-harness',
            kind: 'owner.digest',
            data: { slot: '2026-12-03@18:00', item_count: 1, text: input },
            get text() {
              syncRedactionCompleted = true;
              return input;
            },
            skip_channels: ['webhook'],
          }, noSend);
          if (!syncRedactionCompleted) {
            throw new Error('postNotifyEventDetailed redaction did not finish synchronously before delivery');
          }
        };
        for (const { label, fullCount, build } of [
          { label: 'dashes', fullCount: 65536, build: (n: number) => '-'.repeat(n) },
          { label: 'letters', fullCount: 65536, build: (n: number) => 'a'.repeat(n) },
          { label: 'underscores', fullCount: 65536, build: (n: number) => '_'.repeat(n) },
          { label: 'asterisks', fullCount: 65536, build: (n: number) => '*'.repeat(n) },
          { label: 'tildes', fullCount: 65536, build: (n: number) => '~'.repeat(n) },
          { label: 'double-quotes', fullCount: 65536, build: (n: number) => '"'.repeat(n) },
          { label: 'backticks', fullCount: 65536, build: (n: number) => '`'.repeat(n) },
          { label: 'PASSWORD+asterisks', fullCount: 65536, build: (n: number) => 'PASSWORD' + '*'.repeat(n) },
          { label: '*PASSWORD+asterisks', fullCount: 65536, build: (n: number) => '*PASSWORD' + '*'.repeat(n) },
          { label: 'PASSWORD+newlines+spaces', fullCount: 65536, build: (n: number) => 'PASSWORD' + '\n'.repeat(n) + ' '.repeat(n) },
          { label: 'empty-quoted-10k', fullCount: 10000, build: (n: number) => 'PASSWORD="";'.repeat(n) },
          { label: 'empty-quoted-20k', fullCount: 20000, build: (n: number) => 'PASSWORD="";'.repeat(n) },
          { label: 'double-slashes', fullCount: 32768, build: (n: number) => '//'.repeat(n) },
          { label: 'curl-flags', fullCount: 20000, build: (n: number) => 'curl ' + '-s '.repeat(n) },
          { label: 'curl-quoted-args', fullCount: 16384, build: (n: number) => 'curl ' + '"a" '.repeat(n) },
          { label: 'curl-unclosed-header', fullCount: 65536, build: (n: number) => 'curl -H "' + 'a'.repeat(n) },
          { label: 'curl-escaped-quotes', fullCount: 6554, build: (n: number) => 'curl ' + 'foo:\\"bar '.repeat(n) },
          { label: 'curl-unclosed-single-quotes', fullCount: 4000, build: (n: number) => "curl -s 'unclosed\n".repeat(n) },
          { label: 'cookie-redacted', fullCount: 3200, build: (n: number) => 'Cookie: [REDACTED]\n'.repeat(n) },
          { label: 'cookie-spaces', fullCount: 65536, build: (n: number) => 'Cookie:' + ' '.repeat(n) },
          { label: 'asterisk-words', fullCount: 20000, build: (n: number) => '*a '.repeat(n) },
          { label: 'url-query-underscores', fullCount: 20000, build: (n: number) => 'https://example.com/?' + 'a_'.repeat(n) },
        ]) {
          const smallPayload = build(Math.floor(fullCount / 4));
          const payload = build(fullCount);
          expect(containsSecret(payload)).toBe(false);
          expect(redactSecretAssignments(payload)).toBe(payload);
          expect(redactSecretAssignments(payload, ciQuotedOpts)).toBe(payload);
          expect(redactSecretAssignments(payload, proseOpts)).toBe(payload);
          expect(replaceSecrets(payload)).toBe(payload);
          assertLinearRedactionScaling(`${label} [containsSecret]`, () => { containsSecret(smallPayload); }, () => { containsSecret(payload); });
          assertLinearRedactionScaling(`${label} [redactSecretAssignments/default]`, () => { redactSecretAssignments(smallPayload); }, () => { redactSecretAssignments(payload); });
          assertLinearRedactionScaling(`${label} [redactSecretAssignments/ci-quoted]`, () => { redactSecretAssignments(smallPayload, ciQuotedOpts); }, () => { redactSecretAssignments(payload, ciQuotedOpts); });
          assertLinearRedactionScaling(`${label} [redactSecretAssignments/prose]`, () => { redactSecretAssignments(smallPayload, proseOpts); }, () => { redactSecretAssignments(payload, proseOpts); });
          assertLinearRedactionScaling(`${label} [replaceSecrets]`, () => { replaceSecrets(smallPayload); }, () => { replaceSecrets(payload); });
          assertLinearRedactionScaling(`${label} [notify-redactor]`, () => { runNotifyRedactorSync(smallPayload); }, () => { runNotifyRedactorSync(payload); });
          const linearRes = await postNotifyEventDetailed(linearEnv, {
            repository: 'repo-harness',
            kind: 'owner.digest',
            data: { slot: '2026-12-03@18:00', item_count: 1, text: payload },
            text: payload,
          }, okSend);
          expect(linearRes.status).toBe('sent');
        }
        const pairedMultilineQuotes = 'PASSWORD="a\nb"\n'.repeat(5000);
        const smallPairedMultilineQuotes = 'PASSWORD="a\nb"\n'.repeat(1250);
        expect(redactSecretAssignments(pairedMultilineQuotes, proseOpts))
          .toBe('PASSWORD=[REDACTED]\n'.repeat(5000));
        assertLinearRedactionScaling(
          'paired-multiline-quotes',
          () => { redactSecretAssignments(smallPairedMultilineQuotes, proseOpts); },
          () => { redactSecretAssignments(pairedMultilineQuotes, proseOpts); },
        );
        const interleavedMultilineQuotes = 'PASSWORD="a\n'.repeat(10000);
        const smallInterleavedMultilineQuotes = 'PASSWORD="a\n'.repeat(2500);
        expect(redactSecretAssignments(interleavedMultilineQuotes, proseOpts))
          .toBe('PASSWORD=[REDACTED]\n');
        assertLinearRedactionScaling(
          'interleaved-multiline-quotes',
          () => { redactSecretAssignments(smallInterleavedMultilineQuotes, proseOpts); },
          () => { redactSecretAssignments(interleavedMultilineQuotes, proseOpts); },
        );
        const unclosedQuote = 'PASSWORD="unclosed\n' + 'visible=ok\n'.repeat(5000);
        const smallUnclosedQuote = 'PASSWORD="unclosed\n' + 'visible=ok\n'.repeat(1250);
        expect(redactSecretAssignments(unclosedQuote, proseOpts))
          .toBe('PASSWORD=[REDACTED]\n' + 'visible=ok\n'.repeat(5000));
        assertLinearRedactionScaling(
          'unclosed-quote',
          () => { redactSecretAssignments(smallUnclosedQuote, proseOpts); },
          () => { redactSecretAssignments(unclosedQuote, proseOpts); },
        );
        for (const { label, fullCount, build } of [
          { label: 'yaml-block-headers', fullCount: 10000, build: (n: number) => 'password: |-\n'.repeat(n) },
          { label: 'prose-recommendation-boundary', fullCount: 5000, build: (n: number) => 'PASSWORD="\n   Recommendation: none\n'.repeat(n) },
          { label: 'yaml-anchors', fullCount: 65536, build: (n: number) => 'password: ' + '&'.repeat(n) },
          { label: 'yaml-tags', fullCount: 65536, build: (n: number) => 'password: ' + '!'.repeat(n) },
          { label: 'yaml-anchor-tag-blocks', fullCount: 3200, build: (n: number) => 'password: &a !!str |-\n'.repeat(n) },
          { label: 'yaml-anchor-lines', fullCount: 5200, build: (n: number) => 'password: &a\n'.repeat(n) },
          { label: 'backslash-continuations', fullCount: 16384, build: (n: number) => 'PASSWORD=' + 'a\\\n'.repeat(n) },
          { label: 'second-unclosed-quote', fullCount: 5000, build: (n: number) => 'PASSWORD="a" "b\n' + 'visible=ok\n'.repeat(n) },
          { label: 'quoted-semicolons', fullCount: 4096, build: (n: number) => 'PASSWORD="a" x; '.repeat(n) },
          { label: 'cookie-redacted-spaces', fullCount: 3200, build: (n: number) => 'Cookie: [REDACTED] '.repeat(n) },
        ]) {
          const smallLargeProse = build(Math.floor(fullCount / 4));
          const largeProse = build(fullCount);
          assertLinearRedactionScaling(
            label,
            () => { redactSecretAssignments(smallLargeProse, proseOpts); },
            () => { redactSecretAssignments(largeProse, proseOpts); },
          );
        }
        const curlBackslashStress = 'curl --user ' + 'a\\\n'.repeat(16384) + 'end https://svc.example/';
        const smallCurlBackslashStress = 'curl --user ' + 'a\\\n'.repeat(4096) + 'end https://svc.example/';
        expect(replaceSecrets(curlBackslashStress)).toBe('curl --user [REDACTED] https://svc.example/');
        assertLinearRedactionScaling(
          'curl-backslash-continuation',
          () => { replaceSecrets(smallCurlBackslashStress); },
          () => { replaceSecrets(curlBackslashStress); },
        );
      } finally {
        rmSync(webhookOnlyHome, { recursive: true, force: true });
      }
    } finally { f.cleanup(); }
  });

  test('hardens secret-patterns against inline-code empty assignments, odd-backslash continuations, non-colliding structured assignments, and nested/quoted curl (#4213)', () => {
    const prose = { caseInsensitiveKeys: true, allowQuotedKeys: true, notificationProse: true } as const;
    const bareProse = { notificationProse: true } as const;

    // 1. Inline-code empty and quoted boundaries preserve later Markdown Acceptance under notificationProse while redacting trailing/attached credentials and keeping containsSecret/hasUnredactedSecret fail-closed.
    for (const preserved of [
      'Set `PASSWORD=` locally before testing.\n## Acceptance\n`bun run check:type`',
      'Set ``PASSWORD=`` locally before testing.\n## Acceptance\n`bun run check:type`',
      'Set `PASSWORD= ` locally before testing.\n## Acceptance\n`bun run check:type`',
      'Set `PASSWORD=""` locally before testing.\n## Acceptance\n`bun run check:type`',
      'Set `PASSWORD=`. Locally before testing.\n## Acceptance\n`bun run check:type`',
      'Set `PASSWORD=`**',
      'Run `bun run check:type` and check `NODE_ENV=test`',
    ]) {
      const bareOut = redactSecretAssignments(preserved, bareProse);
      const proseOut = redactSecretAssignments(preserved, prose);
      if (preserved.includes('## Acceptance')) {
        expect(bareOut).toContain('## Acceptance\n`bun run check:type`');
        expect(proseOut).toContain('## Acceptance\n`bun run check:type`');
      } else {
        expect(bareOut).toBe(preserved);
        expect(proseOut).toBe(preserved);
      }
      if (preserved.includes('NODE_ENV=test')) expect(containsSecret(preserved)).toBe(false);
    }
    for (const attached of [
      'Use `PASSWORD=`demo_sec_4213',
      'Use `PASSWORD=`-demo_sec_4213',
      'Use `PASSWORD=`**demo_sec_4213**',
      'Use ``PASSWORD=``**demo_sec_4213**',
      'Use `PASSWORD="a"`demo_sec_4213',
      'Use ``PASSWORD="a"``demo_sec_4213',
      'Set `PASSWORD=` demo_sec_4213',
      'Set ``PASSWORD=`` demo_sec_4213',
      'Set `PASSWORD= ` demo_sec_4213',
      '- Test: `API_TOKEN=` `demo_sec_4213 ./verify.sh`',
      '- Test: `API_TOKEN=`; `demo_sec_4213`; `./verify.sh`',
      '- Test: `API_TOKEN=`<!-- split -->`demo_sec_4213`',
      '- Test: `API_TOKEN=`<!--\nsplit\n-->`demo_sec_4213`',
      'Set `PASSWORD=`<!-- API_KEY=demo_sec_4213 -->',
      'Set `PASSWORD=`<!-- API_KEY=demo_sec_4213 --> tail',
      'Set `PASSWORD=`<!--\nAPI_KEY=demo_sec_4213\n-->',
    ]) {
      expect(containsSecret(attached)).toBe(true);
      expect(hasUnredactedSecret(replaceSecrets(attached))).toBe(true);
      expect(redactSecretAssignments(attached, prose)).not.toContain('demo_sec_4213');
    }
    const benignHtmlComment = 'Set `PASSWORD=`<!-- note -->\n## Acceptance\n`bun run check:type`';
    expect(redactSecretAssignments(benignHtmlComment, prose)).toBe(benignHtmlComment);

    // 2. Odd-backslash shell line continuations redact split keys, values, and curl options; even `\\`, blank lines, and digest boundaries do not continue.
    for (const cont of [
      'PASSWORD=prefix\\\r\ndemo_sec_4213',
      'PASSWORD=prefix\\\ndemo_sec_4213',
      'PASSWORD="prefix\\\r\ndemo_sec_4213"',
      'PASSWORD="prefix\\\r\ndemo_sec_4213',
      'PASS\\\nWORD=demo_sec_4213',
      'PASS\\\r\nWORD=demo_sec_4213',
      'PASS\\\\\\\nWORD=demo_sec_4213',
      'PASSWORD\\\n=demo_sec_4213',
    ]) {
      expect(containsSecret(cont)).toBe(true);
      expect(redactSecretAssignments(cont)).not.toContain('demo_sec_4213');
      expect(redactSecretAssignments(cont, prose)).not.toContain('demo_sec_4213');
    }
    for (const noCont of [
      'PASS\\\\\nWORD=not_secret',
      'PASS\\\n\nWORD=not_secret',
      'PASS\\\n   Recommendation: ok\nWORD=not_secret',
    ]) {
      expect(containsSecret(noCont)).toBe(false);
      expect(redactSecretAssignments(noCont, prose)).toBe(noCont);
    }
    const evenBackslashVal = 'PASSWORD=demo_sec_4213\\\\\n## Acceptance\nVerify startup.';
    expect(redactSecretAssignments(evenBackslashVal, prose)).toBe('PASSWORD=[REDACTED]\n## Acceptance\nVerify startup.');
    expect(replaceSecrets('curl --proxy-\\\nuser $(printf %s u:demo_sec_4213) https://svc.example/')).toBe('curl --proxy-\\\nuser [REDACTED] https://svc.example/');
    expect(replaceSecrets('curl --proxy-\\\r\nuser $(printf %s u:demo_sec_4213) https://svc.example/')).toBe('curl --proxy-\\\r\nuser [REDACTED] https://svc.example/');
    expect(replaceSecrets('curl \\\n--user u:demo_sec_4213 https://svc.example/')).toBe('curl \\\n--user [REDACTED] https://svc.example/');

    // 3. Non-colliding structured Python/JS assignments: strict `=` subscripts, balanced `(...)`, template main-parity, trailing/indented `+`, and zero Markdown tail collisions.
    for (const [label, sample, preserveAccept] of [
      ['os.environ double', 'os.environ["PASSWORD"] = "demo_sec_4213"', true],
      ['os.environ single', "os.environ['PASSWORD'] = 'demo_sec_4213'", true],
      ['process.env double', 'process.env["PASSWORD"] = "demo_sec_4213"', true],
      ['process.env single', "process.env['PASSWORD'] = 'demo_sec_4213'", true],
      ['process.env backtick', 'process.env[`API_KEY`] = `demo_sec_4213`', true],
      ['python paren adjacent', "PASSWORD = (\n  'prefix'\n  'demo_sec_4213'\n)\n## Acceptance\nVerify startup.", true],
      ['python paren block comment', 'const PASSWORD = (\n  /* ); */\n  "prefix" + "demo_sec_4213"\n);\n## Acceptance\nVerify startup.', true],
      ['python triple quote', 'PASSWORD = """\nline1\ndemo_sec_4213\n"""\n## Acceptance\nVerify startup.', true],
      ['unterminated triple double quote', 'PASSWORD = """\ndemo_sec_4213', false],
      ['unterminated triple single quote', "PASSWORD = '''\ndemo_sec_4213", false],
      ['unterminated raw triple double quote', 'PASSWORD = r"""\ndemo_sec_4213', false],
      ['same-line adjacent', "PASSWORD = 'prefix' 'demo_sec_4213'\n## Acceptance\nVerify startup.", true],
      ['same-line ??', 'const PASSWORD = "prefix" ?? "demo_sec_4213";\n## Acceptance\nVerify startup.', true],
      ['trailing + with comment', "const PASSWORD = 'prefix' +\n  // split\n  'demo_sec_4213';\n## Acceptance\nVerify startup.", true],
      ['trailing + identifier', 'const PASSWORD = "a"\n  + "b" +\n  demo_sec_4213;', false],
      ['indented + quoted', 'PASSWORD = ""\n  + "ghp_abcdef1234567890demo_sec_4213"', true],
      ['indented + quoted non-empty', 'API_TOKEN = "ghp_"\n  + "abcdef1234567890demo_sec_4213"', true],
      ['indented + paren', 'PASSWORD = ""\n  + ("demo_sec_4213")', true],
      ['const leading +', 'const PASSWORD = ""\n  + "demo_sec_4213";\n## Acceptance\nVerify startup.', true],
      ['fenced indented +', '```js\nPASSWORD = ""\n  + "demo_sec_4213"\n```\n## Acceptance\nVerify startup.', true],
      ['template Unicode/shell main parity', 'const PASSWORD = `${π / 2}/\ndemo_sec_4213`;', false],
      ['template of/2 main parity', 'const PASSWORD = `${of / 2}/\ndemo_sec_4213`;', false],
      ['template shell param main parity', 'PASSWORD=`echo ${part//old/new}\ndemo_sec_4213`', false],
      ['+ part ?.concat main parity', 'const PASSWORD = "prefix" + part\n  ?.concat("demo_sec_4213");', false],
      ['chained + part ?.concat', 'const PASSWORD = "a"\n  + "b" + part\n?.concat("demo_sec_4213");', false],
    ] as const) {
      expect(containsSecret(sample), label).toBe(true);
      const out = redactSecretAssignments(sample, prose);
      expect(out, label).not.toContain('demo_sec_4213');
      if (preserveAccept && sample.includes('## Acceptance')) expect(out, label).toContain('Verify startup.');
    }
    expect(redactSecretAssignments('const PASSWORD = "a" +\n  demo_sec_4213;')).not.toContain('demo_sec_4213');
    expect(redactSecretAssignments('PASSWORD = """\ndemo_sec_4213\n', prose)).toBe('PASSWORD = [REDACTED]\n');
    expect(redactSecretAssignments("PASSWORD = '''\ndemo_sec_4213\n   Recommendation: ok\n", prose)).toBe('PASSWORD = [REDACTED]\n   Recommendation: ok\n');
    for (const benignRead of [
      'const value = useEnv ? process.env["PASSWORD"] : "" // Leave empty\n## Acceptance\nVerify startup.',
      'if (process.env["PASSWORD"] === undefined) return;\n## Acceptance\nVerify startup.',
      'if os.environ["PASSWORD"] == "":\n    pass\n## Acceptance\nVerify startup.',
    ]) {
      expect(containsSecret(benignRead)).toBe(false);
      expect(redactSecretAssignments(benignRead, prose)).toBe(benignRead);
    }
    for (const tail of [
      '- item', '- Restart', '> Note: keep defaults', '<details><summary>more</summary></details>',
      '*emphasis*', '| a | b |', '(parenthetical)', '`inline code`', '=== heading',
      '+ Enable logging', '+ Enable logging; keep defaults', '+ "quoted text"', '+ `bun run check:type`',
      '+ (parenthesized phrase)', 'in this case', 'instanceof check', '[docs](https://example.com)',
    ]) {
      const afterEmpty = `PASSWORD=""\n${tail}\n\n## Acceptance\nVerify startup.`;
      expect(redactSecretAssignments(afterEmpty, prose), tail).toBe(afterEmpty);
      const afterIndentedCode = `Setup:\n\n    const PASSWORD = ""\n      + ""\n\n${tail}\n\n## Acceptance\nVerify startup.`;
      const indentedOut = redactSecretAssignments(afterIndentedCode, prose);
      expect(indentedOut, tail).toContain(tail);
      expect(indentedOut, tail).toContain('Verify startup.');
      const afterEstablished = `const PASSWORD = "a"\n  + "b"\n${tail}\n\n## Acceptance\nVerify startup.`;
      const estOut = redactSecretAssignments(afterEstablished, prose);
      expect(estOut, tail).not.toContain('"a"');
      expect(estOut, tail).toContain('Verify startup.');
    }
    for (const proseTail of [
      'PASSWORD=""\n  + Enable logging\n## Acceptance\nVerify startup.',
      'PASSWORD=""\n  + "foo" enables logging\n## Acceptance\nVerify startup.',
      'PASSWORD=""\n  + (optional) enable logging\n## Acceptance\nVerify startup.',
      'PASSWORD=""\n  + `bun run check:type`\n  + Enable logging; keep defaults\n## Acceptance\nVerify startup.',
    ]) {
      expect(redactSecretAssignments(proseTail, prose)).toBe(proseTail);
    }
    expect(redactSecretAssignments('PASSWORD = "demo_sec_4213" +\n## Acceptance\nVerify startup.', prose)).toContain('Verify startup.');
    expect(redactSecretAssignments('PASSWORD = (\n  demo_val\n## Acceptance\nVerify startup.', prose)).toContain('Verify startup.');

    // 4. Nested & quoted curl auth redaction, >128 short clusters, and attached URL-suffix preservation.
    for (const [raw, expected] of [
      ['curl $(echo --user admin:s3cret) https://x', 'curl $(echo --user [REDACTED]) https://x'],
      ['curl $( --user admin:s3cret https://x', 'curl $( --user [REDACTED] https://x'],
      ['curl $(curl $(echo --user admin:s3cret) https://y)', 'curl $(curl $(echo --user [REDACTED]) https://y)'],
      ['curl $(echo --proxy-user p:s) https://x', 'curl $(echo --proxy-user [REDACTED]) https://x'],
      ['curl $(echo --oauth2-bearer tok123) https://x', 'curl $(echo --oauth2-bearer [REDACTED]) https://x'],
      ['curl $(echo -b sid=abc) https://x', 'curl $(echo -b [REDACTED]) https://x'],
      ['curl $(curl --user $(printf %s user:secret) ...) https://b.example/', 'curl $(curl --user [REDACTED] ...) https://b.example/'],
      ['curl $(\n  curl --user $(printf %s user:secret) https://a.example/\n) https://b.example/', 'curl $(\n  curl --user [REDACTED] https://a.example/\n) https://b.example/'],
      ['curl $((1 + 2)) --user admin:s3cret https://x', 'curl $((1 + 2)) --user [REDACTED] https://x'],
      ["curl '--user'=$(printf %s user:secret) https://svc.example/", "curl '--user'=[REDACTED] https://svc.example/"],
      ['curl "--proxy-user"=user:secret https://svc.example/', 'curl "--proxy-user"=[REDACTED] https://svc.example/'],
      ['curl --user=alice:$(printf %s secret) https://svc.example/', 'curl --user=[REDACTED] https://svc.example/'],
      ['curl -u$(printf %s user:secret) https://svc.example/', 'curl -u[REDACTED] https://svc.example/'],
      ['curl --user $(cat <<EOF\nstart\\\nEOF start)\nuser:secret\nEOF\n) https://svc.example/', 'curl --user [REDACTED] https://svc.example/'],
      [`curl -${'v'.repeat(128)}u user:secret https://svc.example/`, `curl -${'v'.repeat(128)}u [REDACTED] https://svc.example/`],
      [`curl -${'v'.repeat(127)}uuser:secret https://svc.example/`, `curl -${'v'.repeat(127)}u[REDACTED] https://svc.example/`],
      [`curl $(echo x) -d 'curl --user user:secret https://a' https://b`, `curl $(echo x) -d 'curl --user [REDACTED] https://a' https://b`],
      [`curl $(curl -d 'curl --user user:secret https://c' https://b) https://a`, `curl $(curl -d 'curl --user [REDACTED] https://c' https://b) https://a`],
      ["curl $(echo x) -d 'curl \\\n  --user user:secret \\\n  https://a' https://b", "curl $(echo x) -d 'curl \\\n  --user [REDACTED] \\\n  https://a' https://b"],
      ['curl `curl --user user:secret https://a.example/` https://b.example/', 'curl `curl --user [REDACTED] https://a.example/` https://b.example/'],
      ["curl ''$(true)--user admin:s3cret https://x", "curl ''$(true)--user [REDACTED] https://x"],
      ['curl https://example.test/$(echo --user admin:s3cret)--user https://example.test/status', 'curl https://example.test/$(echo --user [REDACTED])--user https://example.test/status'],
    ] as const) {
      expect(replaceSecrets(raw)).toBe(expected);
      expect(containsSecret(raw)).toBe(true);
    }
    for (const benignCurl of [
      'curl https://example.test/$(git rev-parse HEAD)--user https://example.test/status',
      'curl https://example.test/$((1 + 2))--user https://example.test/status',
    ]) {
      expect(replaceSecrets(benignCurl)).toBe(benignCurl);
      expect(containsSecret(benignCurl)).toBe(false);
    }

    // 5. Round-1 gatekeeper P1/P2 regressions: shell-quoted/fenced backticks, attached `//` suffix, structured JS RHS continuations, and operand-line-rescan linearity.
    for (const [label, sample, preserveAccept] of [
      ['fenced shell-quoted backtick whole value', "```sh\nprintf '%s' '`'; SAMPLE_PASSWORD=` printf %s demo_sec_r2`\n```\n\n## Acceptance\nVerify startup.", true],
      ['fenced shell-quoted backtick quoted prefix', "```sh\nprintf '%s' '`'; SAMPLE_PASSWORD=\"a\"` printf %s demo_sec_r2`\n```\n\n## Acceptance\nVerify startup.", true],
      ['unfenced double-quoted backtick', 'printf "%s" "`"; SAMPLE_PASSWORD=` printf %s demo_sec_r2`', false],
      ['shell-slash-suffix same-quote', 'export SAMPLE_PASSWORD="prefix""part"//demo_sec_r2', false],
      ['shell-slash-suffix mixed-quote', "export SAMPLE_PASSWORD=\"prefix\"'part'//demo_sec_r2", false],
      ['shell-slash-suffix plus-joined', 'export SAMPLE_PASSWORD="prefix"+"part"//demo_sec_r2', false],
      ['fenced js .concat', '```js\nconst SAMPLE_PASSWORD = "prefix" + "part"\n  .concat("demo_sec_r2");\n```\n\n## Acceptance\nVerify startup.', true],
      ['fenced js ?.concat', '```js\nconst SAMPLE_PASSWORD = "prefix" + "part"\n  ?.concat("demo_sec_r2");\n```\n\n## Acceptance\nVerify startup.', true],
      ['fenced js computed member', "```js\nconst SAMPLE_PASSWORD = \"prefix\" + \"part\"\n  ['concat']('demo_sec_r2');\n```\n\n## Acceptance\nVerify startup.", true],
      ['fenced js + call', '```js\nconst SAMPLE_PASSWORD = "prefix" + "part"\n  + getSecret("demo_sec_r2");\n```\n\n## Acceptance\nVerify startup.', true],
      ['fenced js + array.join', '```js\nconst SAMPLE_PASSWORD = "prefix" + "part"\n  + ["demo", "sec_r2"].join("_");\n```\n\n## Acceptance\nVerify startup.', true],
      ['fenced js + literal.concat', '```js\nconst SAMPLE_PASSWORD = "prefix" + "part"\n  + "c".concat("demo_sec_r2");\n```\n\n## Acceptance\nVerify startup.', true],
      ['fenced js + multiline paren.concat', '```js\nconst SAMPLE_PASSWORD = "prefix" + "part"\n  + (\n    "demo_sec_r2"\n  ).concat("tail");\n```\n\n## Acceptance\nVerify startup.', true],
      ['fenced js + // comment + lit', '```js\nconst SAMPLE_PASSWORD = "prefix" + "part"\n  + // note\n  "demo_sec_r2";\n```\n\n## Acceptance\nVerify startup.', true],
      ['fenced js operator-adjacent +// paren', '```js\nconst SAMPLE_PASSWORD = ("a")+//\n  "demo_sec_r2"\n```\n\n## Acceptance\nVerify startup.', true],
      ['fenced js operator-adjacent +// string', '```js\nconst SAMPLE_PASSWORD = "a"+//\n  "demo_sec_r2"\n```\n\n## Acceptance\nVerify startup.', true],
      ['fenced js leading +// comment', '```js\nconst SAMPLE_PASSWORD = "prefix" + "part"\n  +//note\n  "demo_sec_r2";\n```\n\n## Acceptance\nVerify startup.', true],
      ['fenced js operator-adjacent ||// and ??//', '```js\nconst SAMPLE_PASSWORD = "a"??//\n  "demo_sec_r2"\n```\n\n## Acceptance\nVerify startup.', true],
      ['fenced sh export .path backslash //demo_sec_r2', '```sh\nexport SAMPLE_CREDENTIALS="prefix""part".path\\\n//demo_sec_r2\n```', false],
      ['fenced js + /* note */ lit', '```js\nconst SAMPLE_PASSWORD = "prefix" + "part"\n  + /* note */ "demo_sec_r2";\n```\n\n## Acceptance\nVerify startup.', true],
      ['fenced js blank + comment before +', '```js\nconst SAMPLE_PASSWORD = "prefix" + "part"\n\n  // join\n  + "demo_sec_r2";\n```\n\n## Acceptance\nVerify startup.', true],
      ['fenced js || / && / ?? / ternary', '```js\nconst SAMPLE_PASSWORD = "prefix" + "part"\n  ? "a"\n  : "demo_sec_r2";\n```\n\n## Acceptance\nVerify startup.', true],
      ['fenced js unclosed call stops before fence', '```js\nconst SAMPLE_PASSWORD = "prefix" + "part"\n  .concat("demo_sec_r2"\n```\n\n## Acceptance\nVerify startup.', true],
    ] as const) {
      const out = redactSecretAssignments(sample, prose);
      expect(out, label).not.toContain('demo_sec_r2');
      expect(out, label).not.toContain('sec_r2');
      if (preserveAccept) expect(out, label).toContain('Verify startup.');
    }
    expect(redactSecretAssignments('export SAMPLE_PASSWORD="prefix""part"//demo_sec_r2')).not.toContain('demo_sec_r2');
    expect(redactSecretAssignments('const PASSWORD = "a"+#\n  "demo_sec_r2"')).not.toContain('demo_sec_r2');
    expect(redactSecretAssignments('const PASSWORD = "a"+//\n  "demo_sec_r2"')).not.toContain('demo_sec_r2');
    const nullishSemicolonless = '```js\nconst SAMPLE_PASSWORD = "prefix"\n  ?? "demo_sec_r2"\ninitApp()\nrunChecks()\n```\n\n## Acceptance\nVerify startup.';
    const nullishOut = redactSecretAssignments(nullishSemicolonless, prose);
    expect(nullishOut).not.toContain('demo_sec_r2');
    expect(nullishOut).toContain('initApp()\nrunChecks()\n```');
    expect(nullishOut).toContain('Verify startup.');
    for (const proseKeep of [
      "Don't set `PASSWORD=` locally before testing.\n## Acceptance\n`bun run check:type`",
      'He said "set `PASSWORD=` locally" before testing.\n## Acceptance\n`bun run check:type`',
      'Setup:\n\n    const PASSWORD = ""\n      + ""\n\n+ Restart\n\n## Acceptance\nVerify startup.',
      'Setup:\n\n    const PASSWORD = ""\n      + ""\n\n+ [ ] Run tests\n\n## Acceptance\nVerify startup.',
    ]) {
      const out = redactSecretAssignments(proseKeep, proseKeep.includes('`PASSWORD=`') ? bareProse : prose);
      expect(out).toContain('## Acceptance');
      if (proseKeep.includes('+ Restart')) expect(out).toContain('+ Restart');
      if (proseKeep.includes('+ [ ] Run tests')) expect(out).toContain('+ [ ] Run tests');
    }

    // 6. Active Markdown fence boundary: unfinished in-fence multiline expressions/substitutions redact up to the closing fence and never cross into later sections.
    for (const [label, body] of [
      ['paren in fence', '```python\nPASSWORD = (\n  "demo_fence_sec"\n```\n\n## Acceptance\nRun the smoke test.\nFinish with `)`.'],
      ['paren in tilde fence', '~~~python\nPASSWORD = (\n  "demo_fence_sec"\n~~~\n\n## Acceptance\nRun the smoke test.\nFinish with `)`.'],
      ['leading + paren in fence', '```python\nPASSWORD = "a"\n  + (\n  "demo_fence_sec"\n```\n\n## Acceptance\nRun the smoke test.\nFinish with `)`.'],
      ['js .concat unclosed quote in fence', '```js\nconst PASSWORD = "a" + "b"\n  .concat("demo_fence_sec\n```\n\n## Acceptance\nRun the smoke test.\nFinish with `"`.'],
      ['shell $() in fence', '```sh\nPASSWORD=$(echo x\n  echo demo_fence_sec\n```\n\n## Acceptance\nRun the smoke test.\nFinish with `)`.'],
      ['curl separated --user $( in fence', '```sh\ncurl --user $(printf %s\n  u:demo_fence_sec\n```\n\n## Acceptance\nRun the smoke test.\nFinish with `)`.'],
      ['curl inline --user=$( in fence', '```sh\ncurl --user=$(printf %s\n  u:demo_fence_sec\n```\n\n## Acceptance\nRun the smoke test.\nFinish with `)`.'],
      ['curl short -u$( in fence', '```sh\ncurl -u$(printf %s\n  u:demo_fence_sec\n```\n\n## Acceptance\nRun the smoke test.\nFinish with `)`.'],
      ["curl quoted '--user'=$( in fence", "```sh\ncurl '--user'=$(printf %s\n  u:demo_fence_sec\n```\n\n## Acceptance\nRun the smoke test.\nFinish with `)`."],
      ['curl double-quoted "$( in fence', '```sh\ncurl --user "$(printf %s\n  u:demo_fence_sec\n```\n\n## Acceptance\nRun the smoke test.\nFinish with `)"`.'],
      ['curl backtick \\ before closing ```', '```sh\ncurl --user `echo demo_fence_sec \\\n```\n\n## Acceptance\nRun the smoke test.'],
      ['curl inline --user=` before closing ```', '```sh\ncurl --user=`echo demo_fence_sec \\\n```\n\n## Acceptance\nRun the smoke test.'],
      ['curl heredoc inside $( before closing ```', '```sh\ncurl --user $(cat <<EOF\ndemo_fence_sec\n```\n\n## Acceptance\nRun the smoke test.\nEOF\n)'],
    ] as const) {
      const out = replaceSecrets(redactSecretAssignments(body, prose));
      expect(out, label).not.toContain('demo_fence_sec');
      expect(out, label).toContain(body.includes('~~~') ? '\n~~~\n' : '\n```\n');
      expect(out, label).toContain('## Acceptance\nRun the smoke test.');
    }
    const twoFenceResume = replaceSecrets(redactSecretAssignments('```python\nPASSWORD = (\n```\n```python\nAPI_KEY = (\n  "second_fence_sec"\n)\n```\n```sh\ncurl --user $(\n```\n```sh\ncurl --user $(printf %s u:second_curl_sec) https://x\n```', prose));
    expect(twoFenceResume).not.toContain('second_fence_sec');
    expect(twoFenceResume).not.toContain('second_curl_sec');
    // Container-relative fence indentation: 1-3 space root openers reject 4-space inner markers, 4-space root indented blocks are not fences, list-nested 4-space fences stay tracked, and tabs never open/close fences.
    for (const innerCurl of [
      "~~~sh\ncurl --user 'user:prefix\n\t~~~\ndemo_fence_tab_sec' https://example.invalid\n~~~",
      "~~~sh\ncurl --user 'user:prefix\n    ~~~\ndemo_fence_tab_sec' https://example.invalid\n~~~",
      "~~~sh\ncurl --user 'user:prefix\n \t~~~\ndemo_fence_tab_sec' https://example.invalid\n~~~",
      "Example\n\n  ~~~sh\n  curl --user 'user:prefix\n    ~~~\n  demo_fence_tab_sec' https://example.invalid\n  ~~~",
      "Indented example:\n\n    ~~~sh\n    curl --user 'user:prefix\n    ~~~\n    demo_fence_tab_sec' https://example.invalid",
      "- Config example:\n\n    ~~~sh\n    curl --user 'user:prefix\n      ~~~\n    demo_fence_tab_sec' https://example.invalid\n    ~~~",
    ]) {
      const out = replaceSecrets(innerCurl);
      expect(out).not.toContain('demo_fence_tab_sec');
      expect(out).toContain('https://example.invalid');
    }
    const listNestedFence = '## Do\n- Config example:\n\n    ```js\n    PASSWORD = "base"\n      || "demo_fallback_secret"\n    ```\n\n## Acceptance\nRun the smoke test.';
    const listNestedOut = redactSecretAssignments(listNestedFence, prose);
    expect(listNestedOut).not.toContain('demo_fallback_secret');
    expect(listNestedOut).toContain('    ```\n\n## Acceptance\nRun the smoke test.');
    // Adjacent word-attached shell single quotes containing backticks never invert inline-code tracking; shell suffixes stay in shell value scanning; quoted assignments and continuations never cross closing fences.
    for (const adjShell of [
      "printf '%s' x'`'; PASSWORD=` printf %s demo_adj_sec`",
      "printf '%s' x'`'; PASSWORD=\"prefix\"` printf %s demo_adj_sec`",
      "> ```sh\n> printf '%s' x'`'; PASSWORD=` printf %s demo_adj_sec`\n> ```",
      '```sh\nPASSWORD="prefix".segment\\;demo_adj_sec\n```',
      'PASSWORD="prefix""part".foo\\;demo_adj_sec',
      'PASSWORD="prefix".foo/*demo_adj_sec',
      'PASSWORD="prefix".foo+//demo_adj_sec',
      'local PASSWORD="prefix".foo\\;demo_adj_sec',
      'readonly PASSWORD="prefix".foo\\;demo_adj_sec',
    ]) {
      expect(containsSecret(adjShell)).toBe(true);
      expect(redactSecretAssignments(adjShell, prose)).not.toContain('demo_adj_sec');
    }
    for (const fencedQuoted of [
      '```python\nos.environ["PASSWORD"] = "demo_fenced_q"  # local test account\n```\n\n## Acceptance\nVerify.',
      '```python\nPASSWORD = r"demo_fenced_q"  # local test account\n```\n\n## Acceptance\nVerify.',
      '```js\nprocess.env["PASSWORD"] = "demo_fenced_q" // local test account\n```\n\n## Acceptance\nVerify.',
      '```js\nprocess.env["PASSWORD"] = "demo_fenced_q" /* local test account */\n```\n\n## Acceptance\nVerify.',
      '```sh\nPASS\\\nWORD="demo_fenced_q"  # local test account\n```\n\n## Acceptance\nVerify.',
      '```sh\nPASSWORD="demo_fenced_q\\\n```\n\n## Acceptance\nVerify.',
      '```sh\r\nPASSWORD="demo_fenced_q\\\r\n```\r\n\r\n## Acceptance\r\nVerify.',
    ]) {
      const fqOut = redactSecretAssignments(fencedQuoted, prose);
      expect(fqOut).not.toContain('demo_fenced_q');
      expect(fqOut).toContain('## Acceptance');
      expect(fqOut).toMatch(/\r?\n```/);
    }
    // Round-2 delta P1 regressions: inline-code empty trailing scan caps before next same-line assignment/curl, and next-line continuations stay active inside shell-labeled fences.
    for (const r2Case of [
      'Set ``PASSWORD=`` and set PASSPHRASE="line1_r2\nline2_r2"',
      'Set `PASSWORD= ` and set PASSPHRASE="line1_r2\nline2_r2"',
      "Set ``PASSWORD=`` and run curl --user 'u:line1_r2\nline2_r2' https://example.invalid",
      'Set ``PASSWORD=``<!-- API_KEY=s1_r2 --> PASSPHRASE="line1_r2\nline2_r2"',
      'Set ``PASSWORD=``; `foo` PASSPHRASE="line1_r2\nline2_r2"',
      'Set ``PASSWORD=`` PASS\\\nWORD="line1_r2\nline2_r2"',
      '```sh\nPASSWORD = "prefix"\n  .concat("line2_r2")\n```\n\n## Acceptance\nVerify.',
      '```bash\nPASSWORD = "prefix"\n  || "line2_r2"\n```\n\n## Acceptance\nVerify.',
      '```console\nPASSWORD = "prefix"\n  ?? "line2_r2"\n```\n\n## Acceptance\nVerify.',
      '```sh\nPASSWORD = "prefix"\n  + /* note */\n    "line2_r2"\n```\n\n## Acceptance\nVerify.',
      'Set ``PASSWORD=``   os.environ["PASSPHRASE"] = "line1_r2\nline2_r2"',
      "```sh\nnode <<'JS'\nconst PASSWORD = \"\"\n  || \"line2_r2\";\nJS\n```\n\n## Acceptance\nVerify.",
      'Set `PASSWORD=` example_first\\\nline2_r2',
      'Set ``PASSWORD=`` example_first\\\nline2_r2',
      'Set `PASSWORD=` "example_first curl line2_r2"',
      'Set ``PASSWORD=`` "example_first curl line2_r2"',
    ]) {
      const out = replaceSecrets(redactSecretAssignments(r2Case, prose));
      expect(out).not.toContain('line1_r2');
      expect(out).not.toContain('line2_r2');
      expect(out).not.toContain('s1_r2');
      if (r2Case.includes('## Acceptance')) expect(out).toContain('## Acceptance\nVerify.');
    }
    // POSIX test brackets (`[ -z ... ]`, `[ -f ... ]`) inside shell fences are not JS computed-member continuations.
    for (const posixTest of [
      '```sh\nPASSWORD=""\n[ -z "$PASSWORD" ] && echo ok\n```',
      '```sh\nPASSWORD="demo_sec_r3"\n[ -f ./config ] && echo ok\n```',
    ]) {
      const out = redactSecretAssignments(posixTest, prose);
      expect(out).toContain('[ -');
      expect(out).toContain('&& echo ok');
      expect(out).not.toContain('demo_sec_r3');
    }
    // CommonMark blockquote container exit closes an unclosed inner fence at the container boundary.
    const bqUnclosedFence = '> ```sh\n> PASSWORD="bq_sec_1\n\n## Acceptance\nVerify.';
    const bqOut = redactSecretAssignments(bqUnclosedFence, prose);
    expect(bqOut).not.toContain('bq_sec_1');
    expect(bqOut).toContain('## Acceptance\nVerify.');

    // Structured value atoms (triple-quoted strings, parens, shell `$()`) extend through trailing RHS expressions/suffixes.
    for (const structuredTail of [
      'PASSWORD = """part1""" + "tail_sec_4232"',
      'PASSWORD = """part1""" "tail_sec_4232"',
      'PASSWORD = r"""part1""" + "tail_sec_4232"',
      'PASSWORD = """part1""" f"tail_sec_4232"',
      'PASSWORD = """part1"""\n  + "tail_sec_4232"\n## Acceptance\nVerify.',
      'PASSWORD = (a)tail_sec_4232',
      'PASSWORD=$(echo a)tail_sec_4232',
      'PASSWORD=$(echo a)tail_sec_4232\\\ncont_sec_4232',
      'PASSWORD=$(echo a)"tail_sec_4232"',
      'PASSWORD=$(echo a)mid$(echo\nb)tail_sec_4232',
      '```sh\nPASSWORD=$(echo a)tail_sec_4232 && echo ok\n```',
      'Use `PASSWORD=$(echo a)tail_sec_4232` in prose.',
    ]) {
      const out = redactSecretAssignments(structuredTail, prose);
      expect(out).not.toContain('tail_sec_4232');
      expect(out).not.toContain('cont_sec_4232');
      if (structuredTail.includes('## Acceptance')) expect(out).toContain('## Acceptance\nVerify.');
      if (structuredTail.includes('&& echo ok')) expect(out).toContain('&& echo ok');
      if (structuredTail.includes('in prose.')) expect(out).toContain('in prose.');
      expect(redactSecretAssignments(structuredTail)).not.toContain('tail_sec_4232');
    }

    // Round-1 review regressions on PR #4232 (all 8 P1s + P2 linear scaling):
    for (const r1Case of [
      '```js\nconst PASSWORD = "prefix" + /* note\n*/ "example_val_r1";\n```\n\n## Acceptance\nVerify.',
      '```js\nconst PASSWORD = "prefix" /* note\n*/ + "example_val_r1";\n```\n\n## Acceptance\nVerify.',
      '```js\nconst PASSWORD = "prefix" // note\n  + "example_val_r1";\n```\n\n## Acceptance\nVerify.',
      '> ```js\n> const PASSWORD = "prefix" +\n>   "example_val_r1";\n> ```',
      'PASSWORD = "prefix" + (\n  # note\n  "example_val_r1"\n)\n## Acceptance\nVerify.',
      'GITHUB_TOKEN =\n  # example_val_r1\n   Default: none\n',
      '```js\nconst PASSWORD = `prefix${`part`}\nexample_val_r1`;\n```\n\n## Acceptance\nVerify.',
      "~~~sh\ncurl --user 'user:prefix\n~~~\nexample_val_r1' https://example.invalid\n~~~",
      '~~~py\nPASSWORD = """prefix\n~~~\nexample_val_r1"""\n~~~',
      '~~~sh\nPASSWORD="prefix\\\ncontinued\n~~~\nexample_val_r1"\n~~~',
      '   Question: Example\n~~~sh\nPASSWORD="unfinished\n~~~\n   Recommendation: PASSWORD="prefix\nexample_val_r1"',
      'Set `PASSWORD=`<!-- API_KEY=none --> `example_val_r1`',
      'Set ``PASSWORD=``<!-- API_KEY=inner_val_r1 --> `example_val_r1`',
      'Set `PASSWORD=`<!--\nAPI_KEY=inner_val_r1 --> `example_val_r1`',
      'Set `PASSWORD="prefix"` `example_val_r1`',
      'Set ``PASSWORD="prefix"`` `example_val_r1`',
      'Set `PASSWORD=""`example_val_r1',
      'Set ``PASSWORD=""``example_val_r1',
      'Set `PASSWORD=""`-example_val_r1',
      'Run `curl https://example.invalid --user user:example_val_r1`\n\n## Acceptance\nVerify.',
      'PASSWORD=$(printf %s part\\); printf %s example_val_r1)',
      'PASSWORD=$(case "$MODE" in dev) ;; prod) printf %s example_val_r1 ;; esac)',
      '## Do\n```sh\nexport SAMPLE_PASSWORD=\n```\nexample_val_r1\n\n## Acceptance\nVerify.',
      '## Do\n```sh\nexport SAMPLE_PASSWORD=prefix\\\n```\nexample_val_r1\n\n## Acceptance\nVerify.',
      '## Do\n```js\nconst PASSWORD = "abc" +\n```\n"example_val_r1"\n\n## Acceptance\nVerify.',
      '> ```sh\n> export SAMPLE_PASSWORD=\nexample_val_r1\n> ```',
    ]) {
      const out = replaceSecrets(redactSecretAssignments(r1Case, prose));
      expect(out, r1Case).not.toContain('example_val_r1');
      expect(out, r1Case).not.toContain('inner_val_r1');
      if (r1Case.includes('## Acceptance\nVerify.')) expect(out, r1Case).toContain('## Acceptance\nVerify.');
      if (r1Case.includes('Default: none')) expect(out, r1Case).toContain('Default: none');
    }
    const urlSubstCase = 'PASSWORD=$(printf %s https://example.invalid/value)\n\n## Acceptance\nVerify.';
    const urlSubstOut = redactSecretAssignments(urlSubstCase, prose);
    expect(urlSubstOut).not.toContain('https://example.invalid/value');
    expect(urlSubstOut).toContain('## Acceptance\nVerify.');

    // 7. Linear O(N) scaling guards on 64 KiB adversarial payloads (including 10,900 same-line operands after an in-loop multiline paren and fenced unclosed constructs).
    for (const { label, fullCount, build } of [
      { label: 'curl-unclosed-subst', fullCount: 4000, build: (n: number) => 'curl $('.repeat(n) },
      { label: 'curl-multiline-subst', fullCount: 4000, build: (n: number) => 'curl -s $(\n'.repeat(n) },
      { label: 'curl-nested-subst', fullCount: 8000, build: (n: number) => 'curl $(\n'.repeat(n) + ')'.repeat(n) },
      { label: 'unclosed-paren-assign', fullCount: 4000, build: (n: number) => 'PASSWORD=(\n'.repeat(n) },
      { label: 'unclosed-triple-quote', fullCount: 4000, build: (n: number) => 'PASSWORD="""\n'.repeat(n) },
      { label: 'split-key-continuations', fullCount: 16000, build: (n: number) => 'A\\\n'.repeat(n) + 'B=1' },
      { label: 'inline-code-html-comment', fullCount: 4000, build: (n: number) => 'API_TOKEN=`<!-- x '.repeat(n) + '\n   Recommendation: ok\n-->' },
      { label: 'backtick-key-html-comment', fullCount: 4000, build: (n: number) => '`PASSWORD=`<!-- \n'.repeat(n) + '-->' },
      { label: 'dotted-prefix-empty-assign', fullCount: 2000, build: (n: number) => `${'a.'.repeat(n)}x\n${'PASSWORD=""\n'.repeat(n * 2)}` },
      { label: 'trailing-spaces-assign', fullCount: 60000, build: (n: number) => `PASSWORD=${' '.repeat(n)}` },
      { label: 'curl-subst-and-quoted-curl', fullCount: 2000, build: (n: number) => `curl $(echo x) -d 'curl --user u:p https://a'\n`.repeat(n) },
      { label: 'chained-plus-operands', fullCount: 10900, build: (n: number) => `PASSWORD = "x" + (\n  "a"\n) ${'+ "b" '.repeat(n).trimEnd()}` },
      { label: 'fenced-python-unclosed-paren', fullCount: 4000, build: (n: number) => `\`\`\`python\n${'PASSWORD = (\n'.repeat(n)}\`\`\`\n)` },
      { label: 'fenced-sh-unclosed-curl-subst', fullCount: 4000, build: (n: number) => `\`\`\`sh\n${'curl --user $(\n'.repeat(n)}\`\`\`\n)` },
      { label: 'repeated-fenced-curl-subst', fullCount: 2000, build: (n: number) => `${'```sh\ncurl --user $(\n```\n'.repeat(n)})` },
      { label: 'double-backtick-empty-assign', fullCount: 4000, build: (n: number) => '``PASSWORD=`` '.repeat(n) + 'curl --user u:p https://x' },
      { label: 'curl-plain-words', fullCount: 4000, build: (n: number) => 'curl a '.repeat(n) },
      { label: 'unclosed-template-expr', fullCount: 4000, build: (n: number) => 'PASSWORD=`a${'.repeat(n) },
      { label: 'env-subscript-empty', fullCount: 2000, build: (n: number) => 'os.environ["PASSWORD"]="";'.repeat(n) },
      { label: 'html-comment-assign', fullCount: 2000, build: (n: number) => '<!-- x --> PASSWORD=a; '.repeat(n) },
      { label: 'inline-code-empty-assign', fullCount: 4000, build: (n: number) => '`PASSWORD=""` '.repeat(n) },
    ]) {
      const smallStress = build(Math.floor(fullCount / 4));
      const stress = build(fullCount);
      assertLinearRedactionScaling(
        `${label} [redactSecretAssignments/prose]`,
        () => { redactSecretAssignments(smallStress, prose); },
        () => { redactSecretAssignments(stress, prose); },
      );
      assertLinearRedactionScaling(
        `${label} [replaceSecrets]`,
        () => { replaceSecrets(smallStress); },
        () => { replaceSecrets(stress); },
      );
    }
  });

  test('postNotifyEventDetailed records confirmed chunk counts on mid-stream Discord failure and resumes via skip_chunks without replaying prefix chunks', async () => {
    const f = relayFixture();
    let discordCalls = 0;
    let failSecondDiscordChunk = true;
    const send = (async (url: string | URL | Request, init?: RequestInit) => {
      const targetUrl = String(url);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      f.calls.push({ url: targetUrl, init: init!, body });
      if (targetUrl === DISCORD) {
        discordCalls += 1;
        if (failSecondDiscordChunk && discordCalls === 2) {
          return new Response('', { status: 429 });
        }
      }
      return new Response('{"ok":true}', { status: 200 });
    }) as typeof fetch;
    const longDigest = [
      'Owner inbox (o/r) — 20 open items:',
      ...Array.from({ length: 20 }, (_, i) => [
        `${i + 1}. [owner_question] issue #${100 + i} (parent #1)`,
        `   Question: Approve item #${i + 1} ${'decision '.repeat(18)}`,
        `   URL: https://github.com/o/r/issues/${100 + i}#issuecomment-${2000 + i}`,
      ].join('\n')),
      'Reply in one message in the orchestrator or advisor pane. A GitHub comment or notify reply never starts an action.',
    ].join('\n');
    try {
      const first = await postNotifyEventDetailed(f.env, {
        repository: 'repo-harness',
        kind: 'owner.digest',
        data: { slot: '2026-12-03@09:00', item_count: 20, text: longDigest, items: [{ target_number: 100 }] },
        text: longDigest,
      }, send);
      expect(first).toMatchObject({
        status: 'failed',
        succeeded_channels: ['webhook', 'slack', 'telegram'],
        failed_channels: ['discord'],
        channel_chunks_sent: { discord: 1 },
      });
      expect(first.channel_targets?.discord).toMatch(/^[0-9a-f]{64}$/u);
      expect(first.channel_chunks_sha256?.discord).toMatch(/^[0-9a-f]{64}$/u);
      const firstDiscordChunk = String(f.calls.find(call => call.url === DISCORD)!.body.content);
      const beforeRetry = f.calls.length;
      failSecondDiscordChunk = false;

      const retry = await postNotifyEventDetailed(f.env, {
        repository: 'repo-harness',
        kind: 'owner.digest',
        data: { slot: '2026-12-03@09:00', item_count: 20, text: longDigest, items: [{ target_number: 100 }] },
        text: longDigest,
        skip_channels: first.succeeded_channels,
        skip_chunks: first.channel_chunks_sent,
        skip_channel_targets: first.channel_targets,
        skip_chunks_sha256: first.channel_chunks_sha256,
      }, send);
      expect(retry).toMatchObject({ status: 'sent', succeeded_channels: ['discord'], failed_channels: [] });
      const retryCalls = f.calls.slice(beforeRetry);
      expect(retryCalls.every(call => call.url === DISCORD)).toBe(true);
      expect(retryCalls.length).toBeGreaterThanOrEqual(2);
      const retryChunks = retryCalls.map(call => String(call.body.content));
      expect(retryChunks[0]).not.toBe(firstDiscordChunk);
      expect([firstDiscordChunk, ...retryChunks].join('\n')).toBe(longDigest);

      // Replacing DISCORD_WEBHOOK_URL before retry invalidates the old destination's chunk cursor and sends from chunk 0.
      const NEW_DISCORD = 'https://discord.example/hook/new-discord-dest';
      writeFileSync(notifyConfigPath(f.env), FULL_CONFIG.replace(DISCORD, NEW_DISCORD), { mode: 0o600 });
      const beforeSwap = f.calls.length;
      const swapped = await postNotifyEventDetailed(f.env, {
        repository: 'repo-harness',
        kind: 'owner.digest',
        data: { slot: '2026-12-03@09:00', item_count: 20, text: longDigest, items: [{ target_number: 100 }] },
        text: longDigest,
        skip_channels: first.succeeded_channels,
        skip_chunks: first.channel_chunks_sent,
        skip_channel_targets: first.channel_targets,
        skip_chunks_sha256: first.channel_chunks_sha256,
      }, send);
      expect(swapped).toMatchObject({ status: 'sent', succeeded_channels: ['discord'], failed_channels: [] });
      const swapCalls = f.calls.slice(beforeSwap);
      expect(swapCalls.every(call => call.url === NEW_DISCORD)).toBe(true);
      expect(swapCalls.map(call => String(call.body.content)).join('\n')).toBe(longDigest);
      writeFileSync(notifyConfigPath(f.env), FULL_CONFIG, { mode: 0o600 });

      // Out-of-range skip_chunks (>= target.bodies.length) resets to chunk 0 rather than reporting sent with 0 POSTs.
      const beforeShort = f.calls.length;
      const shortDigest = 'Owner inbox (o/r) — 1 open item:\n1. [owner_question] issue #100 (parent #1)';
      const overrun = await postNotifyEventDetailed(f.env, {
        repository: 'repo-harness',
        kind: 'owner.digest',
        data: { slot: '2026-12-03@09:00', item_count: 1, text: shortDigest, items: [{ target_number: 100 }] },
        text: shortDigest,
        skip_channels: ['webhook', 'slack', 'telegram'],
        skip_chunks: { discord: 2 },
      }, send);
      expect(overrun).toMatchObject({ status: 'sent', succeeded_channels: ['discord'], failed_channels: [] });
      const shortCalls = f.calls.slice(beforeShort);
      expect(shortCalls).toHaveLength(1);
      expect(shortCalls[0]!.url).toBe(DISCORD);
      expect(shortCalls[0]!.body.content).toBe(shortDigest);
    } finally { f.cleanup(); }
  });

  test('relay escalates a permission-blocked turn to human channels when board-derived classifyBlocked reports a park or I1/I2 context', async () => {
    const home = tmpWorkspace('rh-notify-board-context');
    const env: NodeJS.ProcessEnv = { REPO_HARNESS_HOME: home };
    mkdirSync(join(home, 'herdr'), { recursive: true, mode: 0o700 });
    writeFileSync(notifyConfigPath(env), FULL_CONFIG, { mode: 0o600 });
    const calls: Call[] = [];
    const send = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init!, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return new Response('{"ok":true}', { status: 200 });
    }) as typeof fetch;
    const relay = createNotifyRelay({
      env,
      send,
      now: () => AT,
      host: 'mac',
      log: () => {},
      classifyBlocked: (input) => (
        input.labels['repo-harness.issue'] === '3819'
          ? { owner_park_category: 'owner_question', touches_i1_or_i2: false }
          : null
      ),
    });
    try {
      relay.handle(snapshot(
        terminal('t7', { ...labels, 'repo-harness.issue': '3819' }, { state: 'blocked', app: 'codex', kind: 'permission' }),
        terminal('t8', { ...labels, 'repo-harness.issue': '3820' }, { state: 'blocked', app: 'codex', kind: 'permission' }),
      ));
      relay.handle(turn('t7', 'blocked'));
      relay.handle(turn('t8', 'blocked'));
      await relay.settled();
      // t7 matches board park -> Bot + 3 human channels (4 calls); t8 has no park -> Bot only (1 call).
      expect(calls).toHaveLength(5);
      expect(calls.slice(0, 4).map(call => call.url)).toEqual([
        'https://bot.example/routine', SLACK, DISCORD, `https://api.telegram.org/bot${TOKEN}/sendMessage`,
      ]);
      expect((calls[0]!.body.data as Record<string, unknown>).owner_park_category).toBe('owner_question');
      expect(calls[4]!.url).toBe('https://bot.example/routine');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('the relay returns on a hangup and rejects when the stream ends on its own', async () => {
    const env = { REPO_HARNESS_HOME: tmpWorkspace('rh-notify-run') };
    const fakeStream = (end: Promise<void>, onClose: () => void): HcEventStream => ({ close: onClose, done: end });
    let finish!: () => void;
    const ended = runNotifyRelay({ env, log: () => {}, events: () => fakeStream(new Promise<void>(resolve => { finish = resolve; }), () => {}) });
    finish();
    await expect(ended).rejects.toThrow('The hc event stream ended.');
    let closed = false;
    let release!: () => void;
    const stopped = runNotifyRelay({ env, log: () => {}, events: (labelFilter) => {
      expect(labelFilter).toEqual({ 'repo-harness.notify': 'on' });
      return fakeStream(new Promise<void>(resolve => { release = resolve; }), () => { closed = true; release(); });
    } });
    process.emit('SIGHUP');
    await expect(stopped).resolves.toBeUndefined();
    expect(closed).toBe(true);
    rmSync(env.REPO_HARNESS_HOME, { recursive: true, force: true });
  });

  test('runNotifyRelay registers OSC 7577, strips OSC7577_TOKEN from hcEvents env, and emits clear=1 only on SIGINT (never SIGHUP/SIGTERM/stream-end)', async () => {
    const home = tmpWorkspace('rh-notify-osc7577');
    const token = 'relay-osc7577-token';
    const env: NodeJS.ProcessEnv = { REPO_HARNESS_HOME: home, HC_TERMINAL_ID: 't12', OSC7577_TOKEN: token };
    const argv = ['/bin/bun', '/cli.ts', 'herdr', 'notify', 'relay', '--home', home];
    const fakeStream = (end: Promise<void>, onClose: () => void): HcEventStream => ({ close: onClose, done: end });

    const runCase = async (trigger: 'SIGINT' | 'SIGHUP' | 'SIGTERM' | 'end') => {
      const writes: string[] = [];
      const stdout: Osc7577Stdout = { isTTY: true, write: chunk => { writes.push(chunk); return true; } };
      let seenEnv: NodeJS.ProcessEnv | undefined;
      let finish!: () => void;
      const promise = runNotifyRelay({
        env,
        stdout,
        argv,
        cwd: home,
        pid: 412,
        nowSec: 1700000500,
        log: () => {},
        events: (_labels, _onItem, options) => {
          seenEnv = options?.env;
          return fakeStream(new Promise<void>(resolve => { finish = resolve; }), () => finish());
        },
      });
      if (trigger === 'end') finish();
      else process.emit(trigger);
      if (trigger === 'end') await expect(promise).rejects.toThrow('The hc event stream ended.');
      else await expect(promise).resolves.toBeUndefined();
      expect(seenEnv).toBeDefined();
      expect('OSC7577_TOKEN' in (seenEnv ?? {})).toBe(false);
      expect(env.OSC7577_TOKEN).toBe(token);
      return writes;
    };

    try {
      const registerSeq = encodeOsc7577Register({ pid: 412, time: 1700000500, argv, cwd: home, token });
      const clearSeq = encodeOsc7577Clear({ pid: 412, time: 1700000500, token });
      expect(await runCase('SIGINT')).toEqual([registerSeq, clearSeq]);
      expect(await runCase('SIGHUP')).toEqual([registerSeq]);
      expect(await runCase('SIGTERM')).toEqual([registerSeq]);
      expect(await runCase('end')).toEqual([registerSeq]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('a received bot event fails on the first invalid field', () => {
    const valid = { protocol: 'repo-harness.bot-event/v1', source: 'herdr', repository: 'repo-harness', kind: 'agent.blocked', ts: '2026-11-01T00:00:00.000Z', data: {} };
    expect(assertBotEvent(valid) as unknown).toBe(valid);
    expect(() => assertBotEvent({ ...valid, protocol: 'repo-harness.bot-event/v0' })).toThrow(new Error('invalid bot event: protocol'));
    expect(() => assertBotEvent({ ...valid, source: 'slack' })).toThrow(new Error('invalid bot event: source'));
  });
});

/** The shipped CLI with a fake `hc` on PATH: it records each call and answers from FIXTURE_HC. */
function cliFixture() {
  const root = tmpWorkspace('rh-notify-install');
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'hc'), `#!${process.execPath}
import { appendFileSync } from 'node:fs';
const argv = process.argv.slice(2);
const notify = (process.env.FIXTURE_KEYS ?? '').split(',').filter(key => key && process.env[key] !== undefined);
appendFileSync(process.env.FIXTURE_CALLS, JSON.stringify({ argv, secret: process.env.WEBHOOK_KEY ?? null, notify }) + '\\n');
const mode = process.env.FIXTURE_HC ?? 'none';
const relay = { address: 't5', name: 'rh-notify-relay', state: 'live', labels: { 'repo-harness.role': 'notify-relay' }, status: null, turn: 0 };
if (mode === 'fail') { process.stderr.write(JSON.stringify({ error: { kind: 'unavailable', message: 'private ' + process.env.FIXTURE_PRIVATE } })); process.exit(1); }
const finished = { ...relay, address: 't6', state: 'finished' };
const target = argv[argv.length - 1];
if (argv[0] === 'ls') console.log(JSON.stringify({ terminals: mode !== 'live' ? [] : argv.includes('--all') ? [relay, finished] : [relay] }));
else if (argv[0] === 'run') console.log(JSON.stringify(relay));
else if (argv[0] === 'get') console.log(JSON.stringify(target === 't6' ? finished : relay));
else if (argv[0] === 'kill') console.log(JSON.stringify({ ...relay, state: 'finished' }));
else if (argv[0] === 'rm') console.log(JSON.stringify({ removed: target }));
else process.exit(2);
`);
  chmodSync(join(bin, 'hc'), 0o755);
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: join(root, 'account'), REPO_HARNESS_HOME: join(root, 'home'), FIXTURE_CALLS: join(root, 'calls.jsonl') };
  for (const key of Object.keys(env)) if (/^(WEBHOOK_|SLACK_|DISCORD_|TELEGRAM_|HC_|HERDR_)/.test(key)) delete env[key];
  recordPluginSelection(env, ['peer-runtime']);
  const cli = (args: string[], extra: NodeJS.ProcessEnv = {}) =>
    spawnSync(process.execPath, [join(ROOT, 'src/cli/index.ts'), 'herdr', 'notify', ...args], { env: { ...env, ...extra }, encoding: 'utf8', timeout: 20_000 });
  const calls = (): { argv: string[]; secret: string | null; notify: string[] }[] => existsSync(env.FIXTURE_CALLS!)
    ? readFileSync(env.FIXTURE_CALLS!, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  return { root, env, cli, calls, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const botFlags = ['--non-interactive', '--webhook-url', 'https://bot.example/routine', '--webhook-key', KEY];

describe('herdr notify install and uninstall', () => {
  test('Windows stages an empty notify file until its current-user ACL is verified', () => {
    const root = tmpWorkspace('rh-notify-acl');
    const target = notifyConfigPath({ REPO_HARNESS_HOME: root });
    const stageWindowsFile = (path: string) => {
      expect(existsSync(target)).toBe(false);
      writeFileSync(path, '', { flag: 'wx' });
    };
    try {
      expect(() => writePrivateFile(target, 'fixture', {
        platform: 'win32',
        stageWindowsFile: (path) => {
          stageWindowsFile(path);
          throw new Error('Could not create a private Windows notify file.');
        },
      })).toThrow('Could not create a private Windows notify file.');
      expect(readdirSync(dirname(target))).toEqual([]);
      // Deadline expiry on supervised staging kills the child without waiting for exit, writes no credential bytes, and cleans up.
      expect(() => writePrivateFile(target, 'secret-bytes', {
        platform: 'win32',
        stageWindowsFile: (path) => stagePrivateWindowsFileForTests(path, {
          deadlineMs: 250,
          allowNonWindows: true,
          helperArgv: ['-e', 'const fs = require("node:fs"); const req = JSON.parse(await Bun.stdin.text()); fs.writeFileSync(req.path, ""); setTimeout(() => {}, 60_000);'],
        }),
      })).toThrow(WindowsPrivateAclTimeoutError);
      expect(existsSync(target)).toBe(false);
      expect(readdirSync(dirname(target))).toEqual([]);
      // Startup-injection hardening: BUN_OPTIONS preload in parent env and bunfig.toml/.env in parent cwd
      // are ignored, and shape-valid { ok: true } without the per-invocation nonce is refused.
      const injectDir = tmpWorkspace('rh-notify-acl-inject');
      const markerFile = join(injectDir, 'preload-ran.txt');
      const preloadFile = join(injectDir, 'preload.ts');
      writeFileSync(preloadFile, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(markerFile)}, 'RAN');`);
      writeFileSync(join(injectDir, 'bunfig.toml'), `preload = [${JSON.stringify(preloadFile)}]\n`);
      writeFileSync(join(injectDir, '.env'), `BUN_OPTIONS=${JSON.stringify(`--preload=${preloadFile}`)}\n`);
      const prevCwd = process.cwd();
      const prevBunOptions = process.env.BUN_OPTIONS;
      try {
        process.chdir(injectDir);
        process.env.BUN_OPTIONS = `--preload=${preloadFile}`;
        if (process.platform === 'win32') {
          writePrivateFile(target, 'fixture', {
            platform: 'win32',
            stageWindowsFile: (path) => stagePrivateWindowsFileForTests(path, { allowNonWindows: true }),
          });
          rmSync(target, { force: true });
        } else {
          expect(() => writePrivateFile(target, 'secret-bytes', {
            platform: 'win32',
            stageWindowsFile: (path) => stagePrivateWindowsFileForTests(path, { allowNonWindows: true }),
          })).toThrow('Could not create a private Windows notify file.');
        }
        expect(existsSync(markerFile)).toBe(false);
      } finally {
        process.chdir(prevCwd);
        if (prevBunOptions === undefined) delete process.env.BUN_OPTIONS;
        else process.env.BUN_OPTIONS = prevBunOptions;
        rmSync(injectDir, { recursive: true, force: true });
      }
      expect(() => writePrivateFile(target, 'secret-bytes', {
        platform: 'win32',
        stageWindowsFile: (path) => stagePrivateWindowsFileForTests(path, {
          allowNonWindows: true,
          helperArgv: ['-e', 'console.log(JSON.stringify({ ok: true }))'],
        }),
      })).toThrow('Could not create a private Windows notify file.');
      expect(existsSync(target)).toBe(false);
      expect(readdirSync(dirname(target))).toEqual([]);
      // Non-absolute paths are refused in the parent before serializing the request or spawning a child.
      const relativeSpawnMarker = join(root, 'relative-stage-spawned.txt');
      for (const nonAbsolute of ['relative-notify.env', './notify.env', 'C:relative.env', '\\drive-relative.env']) {
        expect(() => stagePrivateWindowsFileForTests(nonAbsolute, {
          allowNonWindows: true,
          helperArgv: ['-e', `require("node:fs").writeFileSync(${JSON.stringify(relativeSpawnMarker)}, "SPAWNED")`],
        })).toThrow(WindowsPrivateAclInvalidError);
      }
      expect(existsSync(relativeSpawnMarker)).toBe(false);
      writePrivateFile(target, 'fixture', { platform: 'win32', stageWindowsFile });
      expect(readdirSync(dirname(target))).toEqual(['notify.env']);
      expect(readFileSync(target, 'utf8')).toBe('fixture');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test.skipIf(process.platform === 'win32')('install writes a private config, starts one parentless labeled relay, and writes the record last', () => {
    const f = cliFixture();
    try {
      const result = f.cli(['install', ...botFlags, '--slack-webhook-url', SLACK, '--slack-notify-done']);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe('Herdr notify is installed. Relay terminal: rh-notify-relay. Default events: blocked.\n');
      const config = readFileSync(notifyConfigPath(f.env), 'utf8');
      expect(config).toContain(`WEBHOOK_KEY='${KEY}'`);
      expect(config).toContain(`SLACK_NOTIFY_DONE='1'`);
      expect(statSync(notifyConfigPath(f.env)).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(notifyInstallRecordPath(f.env), 'utf8'))).toEqual({ protocol: 2, kind: 'notify_relay_install',
        name: 'rh-notify-relay', labels: { 'repo-harness.role': 'notify-relay' } });
      const [list, run] = f.calls();
      expect(list!.argv).toEqual(['ls', '--json', '--label', 'repo-harness.role=notify-relay']);
      expect(run!.argv).toEqual(['run', '--json', '--bg', '--label', 'repo-harness.role=notify-relay', '--name', 'rh-notify-relay', '--no-parent', '--keep',
        '--', process.execPath, join(ROOT, 'src/cli/index.ts'), 'herdr', 'notify', 'relay', '--home', f.env.REPO_HARNESS_HOME!]);
      // Secrets reach the config file only, never the hc environment or argv.
      expect(f.calls().every(call => call.secret === null && !call.argv.join(' ').includes(KEY))).toBe(true);
      expect(result.stdout + result.stderr).not.toContain(KEY);

      // A live relay reads the new config on its next event, so a second install starts no second relay.
      const again = f.cli(['install', ...botFlags], { FIXTURE_HC: 'live' });
      expect(again.status, again.stderr).toBe(0);
      expect(f.calls().slice(2).map(call => call.argv[0])).toEqual(['ls']);
      expect(readFileSync(notifyConfigPath(f.env), 'utf8')).toContain(`SLACK_WEBHOOK_URL=''`);
    } finally { f.cleanup(); }
  });

  test.skipIf(process.platform === 'win32')('install writes every core channel key to notify.env, and no hc child gets one', () => {
    const f = cliFixture();
    try {
      const valid: Record<string, string> = { WEBHOOK_URL: 'https://bot.example/routine', WEBHOOK_KEY: KEY, SLACK_WEBHOOK_URL: SLACK,
        DISCORD_WEBHOOK_URL: DISCORD, TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: '-42' };
      // The loop covers a key that is added to the core channel list later; it has no format rule, so a plain value stands in.
      const exported = Object.fromEntries(NOTIFY_CHANNEL_SECRET_KEYS.map(key => [key, valid[key] ?? `fixture-${key.toLowerCase()}`]));
      const result = f.cli(['install', '--non-interactive'], {
        ...exported,
        OSC7577_TOKEN: 'relay-install-osc-secret',
        FIXTURE_KEYS: [...NOTIFY_CHANNEL_SECRET_KEYS, 'OSC7577_TOKEN'].join(','),
      });
      expect(result.status, result.stderr).toBe(0);
      const config = readFileSync(notifyConfigPath(f.env), 'utf8');
      for (const key of NOTIFY_CHANNEL_SECRET_KEYS) expect(config).toContain(`${key}='${exported[key]}'`);
      expect(f.calls().map(call => call.argv[0])).toEqual(['ls', 'run']);
      expect(f.calls().flatMap(call => call.notify)).toEqual([]);
    } finally { f.cleanup(); }
  });

  test.skipIf(process.platform === 'win32')('invalid or missing credentials and an hc failure stop before any file is written, and no value is disclosed', () => {
    const f = cliFixture();
    try {
      for (const args of [['--non-interactive'], [...botFlags, '--slack-webhook-url', 'http://slack.example/x'], [...botFlags, '--telegram-bot-token', '1:a']]) {
        const result = f.cli(['install', ...args]);
        expect(result.status).toBe(1);
        expect(result.stderr).toStartWith('Herdr notify: ');
        expect(result.stderr).not.toContain(KEY);
      }
      expect(f.calls()).toEqual([]);
      const failed = f.cli(['install', ...botFlags], { FIXTURE_HC: 'fail', FIXTURE_PRIVATE: '/Users/private-path' });
      expect(failed.status).toBe(1);
      expect(failed.stderr).toBe('Herdr notify: hc did not list its terminals. Check that the hc core runs.\n');
      for (const path of [notifyConfigPath(f.env), notifyInstallRecordPath(f.env)]) expect(existsSync(path)).toBe(false);
    } finally { f.cleanup(); }
  });

  test.skipIf(process.platform === 'win32')('start needs a written config and starts a relay only when none is live', () => {
    const f = cliFixture();
    try {
      const missing = f.cli(['start']);
      expect(missing.status).toBe(1);
      expect(missing.stderr).toBe('Herdr notify: No notify config. Run: rh herdr notify install\n');
      expect(f.calls()).toEqual([]);
      expect(f.cli(['install', ...botFlags]).status).toBe(0);
      rmSync(notifyInstallRecordPath(f.env));
      const started = f.cli(['start']);
      expect(started.status, started.stderr).toBe(0);
      expect(started.stdout).toBe('Relay terminal rh-notify-relay started.\n');
      expect(f.calls().slice(2).map(call => call.argv[0])).toEqual(['ls', 'run']);
      expect(existsSync(notifyInstallRecordPath(f.env))).toBe(true);
      const live = f.cli(['start'], { FIXTURE_HC: 'live' });
      expect(live.stdout).toBe('Relay terminal rh-notify-relay already runs.\n');
      expect(f.calls().slice(4).map(call => call.argv[0])).toEqual(['ls']);
    } finally { f.cleanup(); }
  });

  test.skipIf(process.platform === 'win32')('uninstall stops and removes the relay terminal, then the notify files; an hc failure keeps them', () => {
    const f = cliFixture();
    try {
      expect(f.cli(['install', ...botFlags]).status).toBe(0);
      writeFileSync(notifyDeliveriesPath(f.env), '{}');
      const failed = f.cli(['uninstall'], { FIXTURE_HC: 'fail' });
      expect(failed.status).toBe(1);
      expect(existsSync(notifyConfigPath(f.env))).toBe(true);
      const removed = f.cli(['uninstall'], { FIXTURE_HC: 'live' });
      expect(removed.status, removed.stderr).toBe(0);
      // A finished relay terminal (after hc kill and notify start) is removed too; only a live one is killed.
      expect(f.calls().slice(-7).map(call => call.argv)).toEqual([
        ['ls', '--json', '--label', 'repo-harness.role=notify-relay', '--all'], ['get', '--json', '--', 't5'], ['kill', '--json', '--', 't5'],
        ['get', '--json', '--', 't5'], ['rm', '--json', '--', 't5'], ['get', '--json', '--', 't6'], ['rm', '--json', '--', 't6']]);
      for (const path of [notifyConfigPath(f.env), notifyInstallRecordPath(f.env), notifyDeliveriesPath(f.env)]) expect(existsSync(path)).toBe(false);
    } finally { f.cleanup(); }
  });

  test('masked input restores terminal state on Enter, cancel, and EOF', async () => {
    for (const ending of ['enter', 'cancel', 'eof']) {
      const input = new PassThrough() as unknown as NodeJS.ReadStream;
      const output = new PassThrough() as unknown as NodeJS.WriteStream;
      let screen = ''; output.on('data', chunk => { screen += chunk.toString(); });
      Object.assign(input, { isTTY: true, isRaw: false, setRawMode(value: boolean) { this.isRaw = value; return this; } });
      Object.assign(output, { isTTY: true });
      const answer = askMasked('Key', input, output);
      input.write('secret'); input.write('\x7f');
      if (ending === 'enter') input.write('\r');
      else if (ending === 'cancel') input.write('\x03');
      else input.emit('end');
      if (ending === 'enter') expect(await answer).toBe('secre');
      else await expect(answer).rejects.toThrow(ending === 'cancel' ? 'Input canceled.' : 'Input ended.');
      expect(screen).not.toContain('secret');
      expect(input.isRaw).toBe(false);
      expect(input.listenerCount('data')).toBe(0);
    }
  });
});
