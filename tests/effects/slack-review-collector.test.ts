import { afterEach, describe, expect, test } from 'bun:test';
import { ptr, toArrayBuffer, type Pointer } from 'bun:ffi';
import { spawnSync, type spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { registerBot } from '../../src/effects/bot-registry';
import { formatWindowsSidBytes, readPrivateWindowsAcl, readPrivateWindowsAclAsyncForTests, WindowsPrivateAclInvalidError } from '../../src/effects/git/windows-private-acl';
import { readSlackReviewThreads, readWindowsAcl, SLACK_REPLY_LIMIT, startSlackReviewCollector } from '../../src/effects/operator/slack-review-collector';
import { startOperatorServer } from '../../src/effects/operator/server';
import { writePrivateFile } from '../../src/effects/terminal/herdr-notify-install';
import { decodeSlackReviews, parseReviewRequest, type SlackReviewThreadV1 } from '../../src/core/operator/slack-review';

const TOKEN = 'xoxb-1111-2222-fixturetokenvalue';
const CHANNEL = 'C0C6C6FHHHT';
const DOT_BOT = 'B0C6243T2KH';
const DOT_USER = 'U0C6B8KFLHH';
const OWNER = 'U0CDWB4NMJP';
const HEAD = '15dbb25919598d0bd16c63f932f2207be9c20e99';
const OTHER_HEAD = 'a'.repeat(40);
const NOW = new Date('2026-11-03T00:00:00.000Z');

// Request text as Slack delivers it: the mention may carry a label and the PR URL is link markup.
const request = (lines: readonly string[], user = DOT_USER) => [`<@${user}|aimpactagent-dot> repo-harness review request`, ...lines, '*Sent using* Claude'].join('\n');
const fields = (pr: number, head = HEAD) => ['repo: Ancienttwo/repo-harness', `pr: <https://github.com/Ancienttwo/repo-harness/pull/${pr}|github.com/Ancienttwo/repo-harness/pull/${pr}>`, `head: ${head}`];
const RESULT_1440 = `repo-harness review result PR #1440 @ ${HEAD}: 1 findings\n\nP3 docs/reference-configs/dot-review-protocol.md:15 — mention order\nFailure: example -&gt; no match\nadvisory: no merge authority`;

type Message = { ts: string; user: string; text: string; thread_ts?: string; reply_count?: number };
const TOKEN_REPO = 'owner/xoxb-111111111111-222222222222-fixturetokenvalue';
const RESULT_HEADER = `repo-harness review result PR #1450 @ ${HEAD}: 0 findings\n`;
// 8194 bytes: the safe `API_KEY: null` becomes the secret-shaped `API_KEY: nu` at the 8 KiB cut.
const RESULT_CUT = `${RESULT_HEADER}${'x'.repeat(8192 - RESULT_HEADER.length - '\nAPI_KEY: nu'.length)}\nAPI_KEY: null`;
type Reply = (url: URL, signal?: AbortSignal) => Response | Promise<Response>;

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function home(options: { readonly config?: unknown; readonly mode?: number; readonly bots?: readonly string[] } = {}): NodeJS.ProcessEnv {
  const root = mkdtempSync(join(tmpdir(), 'rh-slack-review-'));
  roots.push(root);
  const env = { ...process.env, REPO_HARNESS_HOME: root };
  if (options.config !== null) {
    const path = join(root, 'slack.local.json');
    const config = JSON.stringify(options.config ?? { protocol: 1, token: TOKEN, channel_id: CHANNEL });
    const mode = options.mode ?? 0o600;
    if (process.platform === 'win32' && mode === 0o600) {
      writePrivateFile(path, config);
    } else {
      writeFileSync(path, config);
      if (process.platform !== 'win32') chmodSync(path, mode);
    }
  }
  (options.bots ?? [DOT_BOT]).forEach((slackBotId, index) => registerBot({ bot_id: `bot-${index}`, name: `Bot ${index}`, host: 'chatgpt', slack_bot_id: slackBotId }, env));
  return env;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** A Slack Web API double: GET `https://slack.com/api/<method>?…` with a bearer token. */
function slack(history: readonly Message[], threads: Readonly<Record<string, readonly Message[]>>, override?: Reply) {
  const calls: { method: string; params: Record<string, string>; authorization: string | null }[] = [];
  const fetch = async (url: string, init: { readonly headers: Record<string, string>; readonly signal?: AbortSignal }) => {
    const parsed = new URL(url);
    calls.push({ method: parsed.pathname.replace('/api/', ''), params: Object.fromEntries(parsed.searchParams), authorization: init.headers.Authorization ?? null });
    if (override) return override(parsed, init.signal);
    switch (parsed.pathname) {
      case '/api/bots.info': return json({ ok: true, bot: { id: DOT_BOT, user_id: DOT_USER, name: 'aimpactagent-dot' } });
      case '/api/conversations.history': return json({ ok: true, messages: history, has_more: false });
      case '/api/conversations.replies': return json({ ok: true, messages: threads[parsed.searchParams.get('ts')!] ?? [] });
      default: return json({ ok: false, error: 'unknown_method' });
    }
  };
  return { fetch, calls };
}

async function reason(env: NodeJS.ProcessEnv, fetch: ReturnType<typeof slack>['fetch']): Promise<string> {
  const collector = startSlackReviewCollector({ env, fetch, now: () => NOW });
  await collector.settled();
  const snapshot = collector.read();
  await collector.close();
  return snapshot.reason ?? 'none';
}

describe('Dot review collector', () => {
  test('projects every thread state from the dot replies and lists only top-level dot requests', async () => {
    const thread = (ts: string, replies: readonly Message[]) => [{ ts, user: OWNER, text: 'request' }, ...replies.map(reply => ({ ...reply, thread_ts: ts }))];
    const history: Message[] = [
      { ts: '1793615218.236779', user: OWNER, text: request(fields(1440)), reply_count: 2 },
      { ts: '1793615100.000001', user: OWNER, text: request(fields(1441)) },
      { ts: '1793615100.000002', user: OWNER, text: request(fields(1442)), reply_count: 2 },
      { ts: '1793615100.000003', user: OWNER, text: request(fields(1443)), reply_count: 1 },
      { ts: '1793615100.000004', user: OWNER, text: request(fields(1444)), reply_count: 1 },
      { ts: '1793615100.000005', user: OWNER, text: request(fields(1445).slice(0, 2)), reply_count: 1 },
      { ts: '1793615100.000006', user: OWNER, text: request(fields(1446)), reply_count: 1 },
      // Not listed: a mention of another user, a message without the marker, a thread reply and its channel broadcast.
      { ts: '1793615100.000007', user: OWNER, text: request(fields(1447), 'U0C6B9Y1XR9') },
      { ts: '1793615100.000008', user: OWNER, text: `<@${DOT_USER}> please review\n${fields(1448).join('\n')}` },
      { ts: '1793615100.000009', user: OWNER, text: request(fields(1449)), thread_ts: '1793615100.000001' },
      { ts: '1793615100.000010', user: OWNER, text: request([`pr: https://github.com/${TOKEN_REPO}/pull/1`, `head: ${HEAD}`]) },
      { ts: '1793615100.000011', user: OWNER, text: request(fields(1450)), reply_count: 1 },
      { ts: '1793615100.000012', user: OWNER, text: request(fields(1451)), reply_count: 1 },
    ];
    const replies: Record<string, readonly Message[]> = {
      '1793615218.236779': thread('1793615218.236779', [
        { ts: '1793615675.340039', user: DOT_USER, text: `ack ${HEAD}` },
        { ts: '1793615818.279479', user: DOT_USER, text: RESULT_1440 },
      ]),
      '1793615100.000002': thread('1793615100.000002', [
        { ts: '1793615200.000001', user: DOT_USER, text: `ack ${HEAD}` },
        { ts: '1793615200.000002', user: OWNER, text: `repo-harness review result PR #1442 @ ${HEAD}: 0 findings` },
        // A result for another PR with the request head does not count.
        { ts: '1793615200.000007', user: DOT_USER, text: `repo-harness review result PR #999 @ ${HEAD}: 0 findings` },
      ]),
      '1793615100.000003': thread('1793615100.000003', [{ ts: '1793615200.000003', user: DOT_USER, text: 'repo-harness review rejected: the GitHub plugin cannot read the repository' }]),
      '1793615100.000004': thread('1793615100.000004', [{ ts: '1793615200.000004', user: DOT_USER, text: `repo-harness review result PR #1444 @ ${OTHER_HEAD}: 2 findings` }]),
      '1793615100.000005': thread('1793615100.000005', [{ ts: '1793615200.000005', user: DOT_USER, text: 'repo-harness review rejected: head is missing' }]),
      '1793615100.000012': thread('1793615100.000012', [{ ts: '1793615200.000012', user: DOT_USER, text: `repo-harness review result PR #1451 @ ${HEAD}: 1 findings\nP2 src/a.ts:1 — reads /Users/alice/private/customer/repo/src/a.ts:1, see <https://github.com/o/r/blob/x/src/a.ts#L1|L1>` }]),
      '1793615100.000011': thread('1793615100.000011', [{ ts: '1793615200.000011', user: DOT_USER, text: RESULT_CUT }]),
      '1793615100.000006': thread('1793615100.000006', [{ ts: '1793615200.000006', user: DOT_USER, text: `repo-harness review result PR #1446 @ ${HEAD}: 1 findings\nP1 a.ts:1 — token ${TOKEN} in a log` }]),
    };
    const { fetch, calls } = slack(history, replies);
    const { threads, truncated } = await readSlackReviewThreads({ env: home(), fetch, now: () => NOW });
    expect(truncated).toBe(false);

    const row = (pr: number | null, state: string) => threads.find(item => item.state === state && item.pr === pr);
    expect(threads.map(item => [item.pr, item.state, item.finding_count])).toEqual([
      [1440, 'result', 1],
      [1451, 'result', 1],
      [1450, 'result', 0],
      [null, 'request_invalid', null],
      [1446, 'result', 1],
      [1445, 'request_invalid', null],
      [1444, 'head_mismatch', 2],
      [1443, 'rejected', null],
      [1442, 'acknowledged', null],
      [1441, 'waiting', null],
    ]);
    expect(row(1440, 'result')).toEqual({
      thread_ts: '1793615218.236779', requested_at: '2026-11-02T10:26:58.236Z', repo: 'Ancienttwo/repo-harness', pr: 1440, head: HEAD,
      state: 'result', finding_count: 1, replied_at: '2026-11-02T10:36:58.279Z',
      text: { state: 'shown', value: RESULT_1440.replace('-&gt;', '->'), truncated: false },
    } satisfies SlackReviewThreadV1);
    expect(row(1446, 'result')!.text).toEqual({ state: 'text_withheld' });
    expect(row(1445, 'request_invalid')!.text).toEqual({ state: 'shown', value: 'repo-harness review rejected: head is missing', truncated: false });
    expect(row(1441, 'waiting')!.replied_at).toBeNull();
    expect(row(1450, 'result')!.text).toEqual({ state: 'text_withheld' });
    // Local paths and URL tails are masked; repository-relative paths stay.
    expect(row(1451, 'result')!.text).toEqual({ state: 'shown', truncated: false, value: `repo-harness review result PR #1451 @ ${HEAD}: 1 findings\nP2 src/a.ts:1 — reads [private path] see <https:[private path]>` });
    expect(row(null, 'request_invalid')).toMatchObject({ repo: null, pr: null, head: HEAD });
    expect(JSON.stringify(threads)).not.toContain('fixturetokenvalue');
    expect(JSON.stringify(threads)).not.toContain(TOKEN);
    expect(JSON.stringify(threads)).not.toContain(CHANNEL);

    // Only the three read methods, each with the bearer token; replies only for threads that have them.
    expect(new Set(calls.map(call => call.method))).toEqual(new Set(['bots.info', 'conversations.history', 'conversations.replies']));
    expect(calls.every(call => call.authorization === `Bearer ${TOKEN}`)).toBe(true);
    expect(calls.find(call => call.method === 'conversations.history')!.params).toEqual({ channel: CHANNEL, oldest: '1793059200.000000', limit: '200' });
    expect(calls.filter(call => call.method === 'conversations.replies').map(call => call.params.ts).sort()).toEqual(Object.keys(replies).sort());
  });

  test('Windows accepts a current-user ACL and refuses other readers before any Slack request', async () => {
    const env = home({ mode: 0o644 });
    const { fetch, calls } = slack([], {});
    const current = 'S-1-5-21-100-200-300-1001';
    const ownRule = { sid: current, allowed: true, inherited: false, readsData: true };
    const ownerOnly = { current, owner: current, rules: [ownRule] };
    const collect = (acl: unknown) => readSlackReviewThreads({
      env, fetch, platform: 'win32', readAcl: async (path) => {
        expect(path).toBe(join(env.REPO_HARNESS_HOME!, 'slack.local.json'));
        return JSON.stringify(acl);
      },
    });
    for (const acl of [
      ...['S-1-1-0', 'S-1-5-18', 'S-1-5-32-544'].map(sid => ({ ...ownerOnly, rules: [ownRule, { ...ownRule, sid }] })),
      { ...ownerOnly, owner: 'S-1-5-21-100-200-300-1002' },
      { ...ownerOnly, rules: [ownRule, { ...ownRule, inherited: true }] },
      { ...ownerOnly, rules: null },
      { ...ownerOnly, rules: [{ ...ownRule, readsData: false }] },
    ]) {
      await expect(collect(acl)).rejects.toThrow('slack_config_invalid');
      expect(calls).toHaveLength(0);
    }
    await expect(readSlackReviewThreads({
      env, fetch, platform: 'win32', readAcl: async () => { throw new Error('Windows ACL probe failed'); },
    })).rejects.toThrow('slack_unavailable');
    expect(calls).toHaveLength(0);
    await expect(readSlackReviewThreads({
      env, fetch, platform: 'win32', readAcl: async () => { throw new WindowsPrivateAclInvalidError('no DACL'); },
    })).rejects.toThrow('slack_config_invalid');
    expect(calls).toHaveLength(0);
    // Probe classification: CreateFileW ACCESS_DENIED and failed GetFileInformationByHandleEx are operational
    // (`slack_unavailable`), while an established reparse-point file-type violation is `slack_config_invalid`.
    const invalidJsonEnv = home({ config: { broken: true }, mode: 0o644 });
    const fakeUser = { bytes: Buffer.alloc(12), sid: current };
    let closedHandles = 0;
    await expect(readSlackReviewThreads({
      env: invalidJsonEnv, fetch, platform: 'win32',
      readAcl: async (path) => JSON.stringify(readPrivateWindowsAcl(path, {
        user: fakeUser,
        api: { CreateFileW: () => -1 as unknown as Pointer, GetLastError: () => 5 },
      })),
    })).rejects.toThrow('slack_unavailable');
    await expect(readSlackReviewThreads({
      env: invalidJsonEnv, fetch, platform: 'win32',
      readAcl: async (path) => JSON.stringify(readPrivateWindowsAcl(path, {
        user: fakeUser,
        api: {
          CreateFileW: () => 4 as unknown as Pointer,
          GetFileInformationByHandleEx: () => 0,
          GetLastError: () => 87,
          CloseHandle: () => { closedHandles += 1; return 1; },
        },
      })),
    })).rejects.toThrow('slack_unavailable');
    await expect(readSlackReviewThreads({
      env, fetch, platform: 'win32',
      readAcl: async (path) => JSON.stringify(readPrivateWindowsAcl(path, {
        user: fakeUser,
        api: {
          CreateFileW: () => 4 as unknown as Pointer,
          GetFileInformationByHandleEx: (_h, _cls, outPtr) => {
            new DataView(toArrayBuffer(outPtr as Pointer, 0, 8)).setUint32(0, 0x0400, true);
            return 1;
          },
          CloseHandle: () => { closedHandles += 1; return 1; },
        },
      })),
    })).rejects.toThrow('slack_config_invalid');
    expect(closedHandles).toBe(2);
    expect(calls).toHaveLength(0);
    // Deadline expiry on the supervised Slack probe: event loop stays responsive, reports slack_unavailable,
    // and never reads slack.local.json or calls Slack.
    let configReads = 0;
    let loopTicks = 0;
    const ticker = setInterval(() => { loopTicks += 1; }, 10);
    try {
      await expect(readSlackReviewThreads({
        env, fetch, platform: 'win32',
        readAcl: async (path) => JSON.stringify(await readPrivateWindowsAclAsyncForTests(path, {
          deadlineMs: 250, allowNonWindows: true, helperArgv: ['-e', 'setTimeout(() => {}, 60_000)'],
        })),
        readConfig: async () => { configReads += 1; return '{}'; },
      })).rejects.toThrow('slack_unavailable');
    } finally { clearInterval(ticker); }
    expect(loopTicks).toBeGreaterThan(0);
    expect(configReads).toBe(0);
    expect(calls).toHaveLength(0);
    // Child startup-injection hardening: BUN_OPTIONS preload in parent env and bunfig.toml/.env in parent cwd
    // are ignored, and shape-valid JSON without the per-invocation nonce is refused before any config read.
    const injectDir = mkdtempSync(join(tmpdir(), 'rh-acl-inject-'));
    roots.push(injectDir);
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
      await expect(readSlackReviewThreads({
        env, fetch, platform: 'win32',
        readAcl: async (path) => JSON.stringify(await readPrivateWindowsAclAsyncForTests(path, { allowNonWindows: true })),
        readConfig: async () => { configReads += 1; return '{}'; },
      })).rejects.toThrow(process.platform === 'win32' ? 'slack_config_invalid' : 'slack_unavailable');
      expect(existsSync(markerFile)).toBe(false);
    } finally {
      process.chdir(prevCwd);
      if (prevBunOptions === undefined) delete process.env.BUN_OPTIONS;
      else process.env.BUN_OPTIONS = prevBunOptions;
    }
    await expect(readSlackReviewThreads({
      env, fetch, platform: 'win32',
      readAcl: async (path) => JSON.stringify(await readPrivateWindowsAclAsyncForTests(path, {
        allowNonWindows: true,
        helperArgv: ['-e', `console.log(JSON.stringify({ ok: true, acl: ${JSON.stringify(ownerOnly)} }))`],
      })),
      readConfig: async () => { configReads += 1; return '{}'; },
    })).rejects.toThrow('slack_unavailable');
    // Non-absolute paths and extended \\?\ / \\?\UNC\ paths with dot segments are refused before resolve or spawn.
    const relativeReadMarker = join(injectDir, 'relative-read-spawned.txt');
    for (const nonAbsolute of [
      'relative/slack.local.json',
      './slack.local.json',
      'C:slack.local.json',
      '\\slack.local.json',
      '\\\\?\\C:\\a\\.\\slack.local.json',
      '\\\\?\\C:\\a\\..\\slack.local.json',
      '\\\\?\\UNC\\srv\\sh\\.\\slack.local.json',
      '\\\\?\\UNC\\srv\\sh\\..\\..\\other',
    ]) {
      await expect(readPrivateWindowsAclAsyncForTests(nonAbsolute, {
        allowNonWindows: true,
        helperArgv: ['-e', `require("node:fs").writeFileSync(${JSON.stringify(relativeReadMarker)}, "SPAWNED")`],
      })).rejects.toThrow(WindowsPrivateAclInvalidError);
      expect(() => readPrivateWindowsAcl(nonAbsolute, {
        user: fakeUser,
        api: { CreateFileW: () => { throw new Error('CreateFileW must not run'); } },
      })).toThrow(WindowsPrivateAclInvalidError);
    }
    expect(existsSync(relativeReadMarker)).toBe(false);
    // Stdout arriving after 'exit' (beyond the removed 50 ms grace) is still accepted on 'close';
    // a response truncated by 'close' fails closed.
    const slackConfigPath = join(env.REPO_HARNESS_HOME!, 'slack.local.json');
    expect(await readPrivateWindowsAclAsyncForTests(slackConfigPath, {
      deadlineMs: 5_000,
      allowNonWindows: true,
      spawnChild: (() => {
        const fakeChild = Object.assign(new EventEmitter(), {
          pid: 12345,
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          kill: () => true,
          unref: () => fakeChild,
        });
        const reqChunks: Buffer[] = [];
        fakeChild.stdin.on('data', (chunk: Buffer) => reqChunks.push(chunk));
        fakeChild.stdin.on('end', () => {
          const { nonce } = JSON.parse(Buffer.concat(reqChunks).toString('utf8')) as { nonce: string };
          fakeChild.emit('exit', 0, null);
          setTimeout(() => {
            fakeChild.stdout.write(`${JSON.stringify({ ok: true, nonce, acl: ownerOnly })}\n`);
            fakeChild.stdout.end();
            fakeChild.emit('close', 0, null);
          }, 80);
        });
        return fakeChild;
      }) as unknown as typeof spawn,
    })).toEqual(ownerOnly);
    await expect(readSlackReviewThreads({
      env, fetch, platform: 'win32',
      readAcl: async (path) => JSON.stringify(await readPrivateWindowsAclAsyncForTests(path, {
        allowNonWindows: true,
        helperArgv: ['-e', 'await Bun.stdin.text(); process.stdout.write(`{"ok":true,"nonce":`);'],
      })),
      readConfig: async () => { configReads += 1; return '{}'; },
    })).rejects.toThrow('slack_unavailable');
    // Abort firing in the window between the initial aborted check and listener registration still stops the probe.
    const abortWindowController = new AbortController();
    const abortWindowSignal = abortWindowController.signal;
    const origAddEventListener = abortWindowSignal.addEventListener.bind(abortWindowSignal);
    abortWindowSignal.addEventListener = ((...args: Parameters<AbortSignal['addEventListener']>) => {
      abortWindowController.abort();
      return origAddEventListener(...args);
    }) as AbortSignal['addEventListener'];
    const abortStartedAt = Date.now();
    await expect(readPrivateWindowsAclAsyncForTests(slackConfigPath, {
      deadlineMs: 10_000,
      signal: abortWindowSignal,
      allowNonWindows: true,
      helperArgv: ['-e', 'setTimeout(() => {}, 60_000)'],
    })).rejects.toThrow('Windows ACL probe aborted.');
    expect(Date.now() - abortStartedAt).toBeLessThan(3_000);
    expect(configReads).toBe(0);
    expect(calls).toHaveLength(0);
    // Binary SID formatting: decimal below 2^32 and for sub-authorities; 0x + 12 hex digits at/above 2^32 (MS-DTYP).
    const sid = (authority: number, subAuthorities: readonly number[]) => {
      const buf = Buffer.alloc(8 + subAuthorities.length * 4);
      buf[0] = 1;
      buf[1] = subAuthorities.length;
      buf.writeUIntBE(authority, 2, 6);
      subAuthorities.forEach((value, index) => buf.writeUInt32LE(value, 8 + index * 4));
      return buf;
    };
    // Reparse-tag filtering & SE_DACL_PROTECTED read enforcement: an allowed non-redirecting tag
    // (IO_REPARSE_TAG_CLOUD) proceeds to DACL inspection, while redirecting/unknown tags, directories,
    // and unprotected DACLs fail closed before any config read.
    const currentSidBytes = sid(5, [21, 100, 200, 300, 1001]);
    const fakeAcl = Buffer.alloc(8);
    fakeAcl.writeUInt16LE(1, 4);
    const fakeAce = Buffer.alloc(8 + currentSidBytes.length);
    fakeAce.writeUInt16LE(fakeAce.length, 2);
    fakeAce.writeUInt32LE(0x001f_01ff, 4);
    currentSidBytes.copy(fakeAce, 8);
    const fakeSd = Buffer.alloc(8);
    const probeWithFakeWin32 = (fileAttributes: number, reparseTag: number, controlFlags = 0x1004) => {
      let securityInfoCalls = 0;
      const run = () => readPrivateWindowsAcl(join(env.REPO_HARNESS_HOME!, 'slack.local.json'), {
        user: { bytes: currentSidBytes, sid: current },
        api: {
          CreateFileW: () => 4 as unknown as Pointer,
          GetFileInformationByHandleEx: (_h, _cls, outPtr) => {
            const view = new DataView(toArrayBuffer(outPtr as Pointer, 0, 8));
            view.setUint32(0, fileAttributes, true);
            view.setUint32(4, reparseTag, true);
            return 1;
          },
          GetSecurityInfo: (_h, _t, _i, ownerOut, _g, daclOut, _s, sdOut) => {
            securityInfoCalls += 1;
            new DataView(toArrayBuffer(ownerOut as Pointer, 0, 8)).setBigUint64(0, BigInt(ptr(currentSidBytes)), true);
            new DataView(toArrayBuffer(daclOut as Pointer, 0, 8)).setBigUint64(0, BigInt(ptr(fakeAcl)), true);
            new DataView(toArrayBuffer(sdOut as Pointer, 0, 8)).setBigUint64(0, BigInt(ptr(fakeSd)), true);
            return 0;
          },
          GetSecurityDescriptorControl: (_sd, ctrlOut) => {
            new DataView(toArrayBuffer(ctrlOut as Pointer, 0, 2)).setUint16(0, controlFlags, true);
            return 1;
          },
          IsValidSid: () => 1,
          IsValidAcl: () => 1,
          GetAce: (_dacl, _idx, aceOut) => {
            new DataView(toArrayBuffer(aceOut as Pointer, 0, 8)).setBigUint64(0, BigInt(ptr(fakeAce)), true);
            return 1;
          },
          LocalFree: () => 0 as unknown as Pointer,
          CloseHandle: () => { closedHandles += 1; return 1; },
        },
      });
      return { run, securityInfoCalls: () => securityInfoCalls };
    };
    const cloudProbe = probeWithFakeWin32(0x0400, 0x9000_001a);
    expect(cloudProbe.run()).toEqual(ownerOnly);
    expect(cloudProbe.securityInfoCalls()).toBe(1);
    for (const [attrs, tag] of [[0x0400, 0xa000_000c], [0x0400, 0x8000_ffff], [0x0410, 0x9000_001a]] as const) {
      const refused = probeWithFakeWin32(attrs, tag);
      await expect(readSlackReviewThreads({
        env, fetch, platform: 'win32',
        readAcl: async () => JSON.stringify(refused.run()),
        readConfig: async () => { configReads += 1; return '{}'; },
      })).rejects.toThrow('slack_config_invalid');
      expect(refused.securityInfoCalls()).toBe(0);
    }
    expect(() => probeWithFakeWin32(0x0080, 0, 0x0004).run()).toThrow(WindowsPrivateAclInvalidError);
    expect(configReads).toBe(0);
    expect(calls).toHaveLength(0);
    expect(formatWindowsSidBytes(sid(1, [0]))).toBe('S-1-1-0');
    expect(formatWindowsSidBytes(sid(0xffff_ffff, [1]))).toBe('S-1-4294967295-1');
    expect(formatWindowsSidBytes(sid(0x1_0000_0000, [1]))).toBe('S-1-0x000100000000-1');
    expect(formatWindowsSidBytes(sid(5, [21, 100, 200, 3_000_000_000, 1001]))).toBe('S-1-5-21-100-200-3000000000-1001');
    expect(() => formatWindowsSidBytes(new Uint8Array([1, 1, 0, 0, 0, 0, 0, 5]))).toThrow(WindowsPrivateAclInvalidError);
    expect(await collect(ownerOnly)).toEqual({ threads: [], truncated: false });
    expect(calls.map(call => call.method)).toEqual(['bots.info', 'conversations.history']);
  });

  test.skipIf(process.platform !== 'win32')('native Windows Slack accepts the private DACL after notify writer replacement', async () => {
    const env = home({ config: null });
    const path = join(env.REPO_HARNESS_HOME!, 'slack.local.json');
    writeFileSync(path, '');
    const grant = spawnSync(join(process.env.SystemRoot!, 'System32', 'icacls.exe'), [path, '/grant', '*S-1-1-0:(R)']);
    expect(grant.status).toBe(0);
    writePrivateFile(path, JSON.stringify({ protocol: 1, token: TOKEN, channel_id: CHANNEL }));

    const stdout = await readWindowsAcl(path);
    await expect(readWindowsAcl('\\slack.local.json')).rejects.toThrow(WindowsPrivateAclInvalidError);
    let acl: Record<string, unknown> | null;
    try { acl = JSON.parse(stdout); }
    catch { throw new Error(`Windows ACL PowerShell returned invalid JSON: ${JSON.stringify(stdout)}`); }
    expect(acl).toEqual({
      current: expect.stringMatching(/^S-1(?:-\d+)+$/u),
      owner: acl?.current,
      rules: [{ sid: acl?.current, allowed: true, inherited: false, readsData: true }],
    });

    const { fetch } = slack([], {});
    expect(await readSlackReviewThreads({ env, fetch })).toEqual({ threads: [], truncated: false });
  });

  test('names every unavailable reason and keeps the previous threads stale on a rate limit', async () => {
    const ok = slack([{ ts: '1793615100.000001', user: OWNER, text: request(fields(1441)) }], {});
    expect(await reason(home({ config: null }), ok.fetch)).toBe('slack_config_missing');
    expect(await reason(home({ mode: 0o644 }), ok.fetch)).toBe('slack_config_invalid');
    expect(await reason(home({ config: { protocol: 1, token: 'xoxp-1111-2222-usertoken', channel_id: CHANNEL } }), ok.fetch)).toBe('slack_config_invalid');
    expect(await reason(home({ bots: [] }), ok.fetch)).toBe('slack_bot_unregistered');
    expect(await reason(home({ bots: [DOT_BOT, 'B0C6C7MM78D'] }), ok.fetch)).toBe('slack_bot_invalid');
    expect(await reason(home(), slack([], {}, () => json({ ok: false, error: 'invalid_auth' })).fetch)).toBe('slack_auth_failed');
    expect(await reason(home(), slack([], {}, () => json({ ok: false, error: 'not_in_channel' })).fetch)).toBe('slack_auth_failed');
    expect(await reason(home(), slack([], {}, () => json({ ok: false, error: 'ratelimited' }, 500)).fetch)).toBe('slack_unavailable');
    expect(await reason(home(), slack([], {}, () => { throw new TypeError('fetch failed'); }).fetch)).toBe('slack_unavailable');
    expect(await reason(home(), slack([], {}, () => json({ ok: true }, 429)).fetch)).toBe('slack_rate_limited');
    expect(await reason(home(), ok.fetch)).toBe('none');

    // Later cycles answer 429: the first cycle's threads stay, marked stale.
    let cycle = 0;
    let secondCycle!: () => void;
    const secondStarted = new Promise<void>(resolve => { secondCycle = resolve; });
    const limited = slack([{ ts: '1793615100.000001', user: OWNER, text: request(fields(1441)) }], {}, (url) => {
      if (url.pathname === '/api/bots.info' && ++cycle >= 2) { secondCycle(); return json({}, 429); }
      return ok.fetch(url.toString(), { headers: {} });
    });
    const collector = startSlackReviewCollector({ env: home(), fetch: limited.fetch, now: () => NOW, interval_ms: 1 });
    expect(collector.read().reason).toBe('slack_pending');
    await secondStarted;
    await collector.settled();
    expect(collector.read()).toMatchObject({ reason: 'slack_rate_limited', stale: true, collected_at: NOW.toISOString(), threads: [{ pr: 1441, state: 'waiting' }] });

    // GET serves the cache through the strict decoder and accepts no query.
    const server = await startOperatorServer({ port: 0, read_bot_reviews: collector.read, env: home() });
    try {
      const response = await fetch(`${server.url}/api/v1/bot-reviews`);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ protocol: 1, kind: 'operator_bot_reviews', reason: 'slack_rate_limited', stale: true });
      expect((await fetch(`${server.url}/api/v1/bot-reviews?channel=${CHANNEL}`)).status).toBe(400);
    } finally {
      await collector.close();
      await server.close();
    }
  });

  test('reads every reply page, and marks the snapshot truncated for more history or a thread past the reply cap', async () => {
    const page = (messages: readonly Message[], cursor?: string) => json({ ok: true, messages, has_more: cursor !== undefined, ...(cursor ? { response_metadata: { next_cursor: cursor } } : {}) });
    const parent = (ts: string): Message => ({ ts, user: OWNER, text: 'request', thread_ts: ts });
    const reply = (thread: string, index: number, text: string): Message => ({ ts: `1793615300.${String(index).padStart(6, '0')}`, user: DOT_USER, text, thread_ts: thread });
    const acks = Array.from({ length: SLACK_REPLY_LIMIT }, (_, index) => reply('1793615100.000002', index + 1, `ack ${HEAD}`));
    const { fetch, calls } = slack([], {}, (url) => {
      const ts = url.searchParams.get('ts')!;
      const cursor = url.searchParams.get('cursor');
      if (url.pathname === '/api/bots.info') return json({ ok: true, bot: { id: DOT_BOT, user_id: DOT_USER } });
      if (url.pathname === '/api/conversations.history') {
        return json({ ok: true, has_more: true, messages: [
          { ts: '1793615100.000001', user: OWNER, text: request(fields(1441)), reply_count: 2 },
          { ts: '1793615100.000002', user: OWNER, text: request(fields(1442)), reply_count: SLACK_REPLY_LIMIT + 1 },
        ] });
      }
      // Slack returns replies oldest first; the result is on the second page.
      if (ts === '1793615100.000001') return cursor === null ? page([parent(ts), reply(ts, 900, `ack ${HEAD}`)], 'p2') : page([parent(ts), reply(ts, 901, RESULT_1440.replace('#1440', '#1441'))]);
      return cursor === null ? page([parent(ts), ...acks], 'p2') : page([parent(ts), reply(ts, 902, `ack ${HEAD}`)]);
    });
    const collection = await readSlackReviewThreads({ env: home(), fetch, now: () => NOW });
    expect(collection.truncated).toBe(true);
    expect(collection.threads.map(item => [item.pr, item.state, item.finding_count])).toEqual([[1441, 'result', 1]]);
    expect(calls.filter(call => call.method === 'conversations.replies').map(call => [call.params.ts, call.params.cursor ?? 'first'])).toEqual([
      ['1793615100.000001', 'first'], ['1793615100.000001', 'p2'], ['1793615100.000002', 'first'], ['1793615100.000002', 'p2'],
    ]);
  });

  test('request parsing and snapshot decoding share the owner/name slug boundary', () => {
    const long = `${'a'.repeat(39)}/${'r'.repeat(100)}`;
    const accepted = ['-owner/repo', 'Owner-1/re.po_x', long];
    const rejected = ['bad_owner/repo', 'owner/re$po', `${'a'.repeat(40)}/repo`, `owner/${'r'.repeat(101)}`];
    const parsed = (repo: string) => parseReviewRequest(request([`pr: https://github.com/${repo}/pull/7`, `head: ${HEAD}`]), DOT_USER)?.repo;
    const snapshot = (repo: string) => ({
      protocol: 1, kind: 'operator_bot_reviews', reason: null, stale: false, truncated: false, collected_at: '2026-11-03T00:00:00.000Z',
      threads: [{ thread_ts: '1793615100.000001', requested_at: '2026-11-03T00:00:00.000Z', repo, pr: 7, head: HEAD, state: 'waiting', finding_count: null, replied_at: null, text: { state: 'none' } }],
    });
    for (const repo of accepted) {
      expect(parsed(repo)).toBe(repo);
      expect(decodeSlackReviews(snapshot(repo)).threads[0]?.repo).toBe(repo);
    }
    for (const repo of rejected) {
      expect(parsed(repo)).toBeNull();
      expect(() => decodeSlackReviews(snapshot(repo))).toThrow('bot_reviews_invalid: repo');
    }
  });

  test('close aborts the request in flight and starts no further Slack request', async () => {
    let started!: () => void;
    const firstReplies = new Promise<void>(resolve => { started = resolve; });
    const ok = slack([
      { ts: '1793615100.000001', user: OWNER, text: request(fields(1441)), reply_count: 1 },
      { ts: '1793615100.000002', user: OWNER, text: request(fields(1442)), reply_count: 1 },
    ], {});
    const { fetch, calls } = slack([], {}, (url, signal) => {
      if (url.pathname !== '/api/conversations.replies') return ok.fetch(url.toString(), { headers: {} });
      started();
      return new Promise<Response>((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason), { once: true }));
    });
    const collector = startSlackReviewCollector({ env: home(), fetch, now: () => NOW });
    await firstReplies;
    await collector.close();
    expect(calls.map(call => call.method)).toEqual(['bots.info', 'conversations.history', 'conversations.replies']);
    expect(collector.read().reason).toBe('slack_pending');
  });
});
