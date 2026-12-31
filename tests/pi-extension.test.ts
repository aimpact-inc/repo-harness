import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { createServer, type Server, type Socket } from 'node:net';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import {
  createAgentSession, createCodemodeExtension, DefaultResourceLoader, getPackageDir,
  ModelRuntime, SessionManager, SettingsManager, VERSION,
  type AgentSession, type ExtensionAPI,
} from '@earendil-works/pi-coding-agent';
import { createAssistantMessageEventStream, type AssistantMessage, type CredentialStore, type ToolCall } from '@earendil-works/pi-ai';
import { probePiCapability, type PiCapability } from '../src/pi/compat';
import {
  PI_PRUNE_BATCH_THRESHOLD_BYTES, PI_PRUNE_PROTECTED_TAIL_MESSAGES, PI_PRUNE_RESULT_MIN_BYTES,
  registerPiHooks, type PiContextPruneStats,
} from '../src/pi/extension';
import {
  PiHookBridge, piHookEnvironment, PI_HOOK_INPUT_BYTES, PI_HOOK_OUTPUT_BYTES, type PiHookRequest,
} from '../src/pi/hook-bridge';
import type { BridgeHookOutput } from '../src/cli/hook/hook-protocol';
import { commitAll, initGitRepo, sandboxEnv, tmpWorkspace } from './helpers/repo-fixture';
import { writeNoticeRegistry } from './helpers/agent-notice';
import { recordPluginSelection } from './helpers/install-ownership';
import { SEAT_MAILBOX_KEY_ENV, seatResetDirectory, seatResetRequestPath } from '../src/core/board/seats-dispatch/seat-reset';
import { readSeatSession } from '../src/effects/board/seats-dispatch/seat-reset';
import { formatMailboxInboxDelta, type MailboxMessageView } from '../src/cli/hook/mailbox-format';
import { mailboxClientRequestAsync } from '../src/effects/board/mailbox-client';
import { startMailboxService } from '../src/effects/board/mailbox-service';
import type { MailboxDeliverySnapshot } from '../src/effects/board/mailbox-store';

const buildRoot = tmpWorkspace('pi-hook-bundle');
// test:files builds dist/hook-entry.js before this file. Exercise the same-package default.
afterAll(() => rmSync(buildRoot, { recursive: true, force: true }));

class ObservedBridge extends PiHookBridge {
  readonly requests: PiHookRequest[] = [];
  readonly outputs: BridgeHookOutput[] = [];
  override async call(request: PiHookRequest): Promise<BridgeHookOutput> {
    this.requests.push(request);
    const output = await super.call(request);
    this.outputs.push(output);
    return output;
  }
}

function assistant(content: AssistantMessage['content'] = [], stopReason: AssistantMessage['stopReason'] = 'stop'): AssistantMessage {
  return {
    role: 'assistant', content, api: 'openai-completions', provider: 'scripted-fixture', model: 'fixture',
    stopReason, timestamp: Date.now(), usage: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

const GIT_PROBE_SCRIPTS = {
  failure: 'process.exit(1);',
  timeout: 'setInterval(() => {}, 1000);',
  dubious: 'process.stderr.write("fatal: detected dubious ownership in repository\\n"); process.exit(128);',
  other128: 'process.stderr.write("fatal: cannot read repository config\\n"); process.exit(128);',
  wrongStatus: 'process.stderr.write("fatal: not a git repository\\n"); process.exit(1);',
  empty: '',
  relative: 'process.stdout.write("relative-root\\n");',
  multiline: 'process.stdout.write("/tmp/first-root\\n/tmp/second-root\\n");',
} as const;

async function fixture(options: {
  optIn?: boolean | 'former-marker';
  gitRepo?: boolean;
  probe?: () => Promise<PiCapability>;
  bridge?: (env: NodeJS.ProcessEnv) => ObservedBridge;
  mode?: 'print' | 'json' | 'rpc';
  nativeEntry?: boolean;
  gitProbe?: 'missing' | keyof typeof GIT_PROBE_SCRIPTS;
  sessionFile?: boolean;
  extraEnv?: NodeJS.ProcessEnv;
  extraExtensions?: readonly ((pi: ExtensionAPI) => void)[];
  extraTools?: readonly string[];
  mailboxPollMs?: number;
} = {}) {
  const workspace = tmpWorkspace('pi-sdk-fixture');
  const root = join(workspace, 'repo');
  const home = join(workspace, 'home');
  const agentDir = join(home, '.pi/agent');
  mkdirSync(root, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  if (options.gitRepo !== false) initGitRepo(root);
  // The hook child's temp and managed worktree roots are fixture directories, so `outside/x` is an existing file outside every
  // root that I2 allows.
  for (const dir of ['outside', 'tmp', 'managed']) mkdirSync(join(workspace, dir));
  const protectedFile = join(workspace, 'outside/x');
  writeFileSync(protectedFile, 'protected original\n');
  writeFileSync(join(root, 'normal.txt'), 'original\n');
  writeFileSync(join(root, '.gitignore'), '.ai/harness/state/\n.ai/harness/runs/\n.ai/harness/handoff/\n');
  if (options.optIn !== false) {
    mkdirSync(join(root, '.ai/harness'), { recursive: true });
    writeFileSync(join(root, '.ai/harness', options.optIn === 'former-marker' ? 'workflow-contract.json' : 'policy.json'), '{}\n');
  }
  if (options.gitRepo !== false) commitAll(root, 'SDK fixture');
  const bin = join(home, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'repo-harness-hook'), '#!/bin/sh\n: > "$HOME/decoy-ran"\nexit 99\n');
  chmodSync(join(bin, 'repo-harness-hook'), 0o755);
  writeFileSync(join(bin, 'hc'), '#!/bin/sh\nexit 1\n');
  chmodSync(join(bin, 'hc'), 0o755);
  const env = { ...process.env, HOME: home, PI_CODING_AGENT_DIR: agentDir,
    PATH: `${bin}${delimiter}${process.env.PATH}`, HOOK_HOST: 'codex', HOOK_REPO_ROOT: '/stale-root', REPO_HARNESS_RUN_ID: 'stale-run',
    TMPDIR: join(workspace, 'tmp'), REPO_HARNESS_WORKTREE_ROOT: join(workspace, 'managed'), ...options.extraEnv };
  const bridges: ObservedBridge[] = [];
  const script: AssistantMessage[] = [];
  const providerContexts: unknown[] = [];
  let waitingForAbort: (() => void) | undefined;
  const credentials: CredentialStore = {
    read: async () => undefined,
    list: async () => [],
    modify: async (_providerId, fn) => fn(undefined),
    delete: async () => {},
  };
  const modelRuntime = await ModelRuntime.create({ credentials, modelsPath: null, refreshOnCreate: false });
  // Scripted provider fixture. The real SDK and tools execute every requested call.
  modelRuntime.registerProvider('scripted-fixture', {
    api: 'openai-completions', apiKey: 'fixture-only', baseUrl: 'http://127.0.0.1:1',
    models: [{ id: 'fixture', name: 'Scripted fixture', reasoning: false, input: ['text'],
      contextWindow: 200_000, maxTokens: 1024, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    streamSimple: (_model, context, streamOptions) => {
      providerContexts.push(context);
      const stream = createAssistantMessageEventStream();
      if (waitingForAbort) {
        const abort = () => stream.push({ type: 'error', reason: 'aborted', error: assistant([], 'aborted') });
        streamOptions?.signal?.addEventListener('abort', abort, { once: true });
        waitingForAbort();
        if (streamOptions?.signal?.aborted) abort();
      } else {
        const message = script.shift() ?? assistant([{ type: 'text', text: 'fixture done' }]);
        stream.push({ type: 'start', partial: message });
        stream.push({ type: 'done', reason: message.stopReason as 'stop' | 'toolUse', message });
      }
      return stream;
    },
  });
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
  let readPruneStats: () => PiContextPruneStats = () => ({ prunedBytes: 0, prunedCount: 0, batchCount: 0 });
  const loader = new DefaultResourceLoader({
    cwd: root, agentDir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true,
    noThemes: true, noContextFiles: true,
    additionalExtensionPaths: options.nativeEntry ? [join(import.meta.dir, '../src/pi/extension.ts')] : [],
    extensionFactories: [
      ...(options.nativeEntry ? [] : [(pi: ExtensionAPI) => registerPiHooks(pi, {
        probe: options.probe,
        bridge: () => {
          const bridge = options.bridge?.(env) ?? new ObservedBridge({ env });
          bridges.push(bridge);
          return bridge;
        },
        onPruneStats: (read) => { readPruneStats = read; },
        ...(options.mailboxPollMs === undefined ? {} : { mailboxPollMs: options.mailboxPollMs }),
      })]),
      createCodemodeExtension({ models: false }),
      ...(options.extraExtensions ?? []),
    ],
  });
  await loader.reload();
  expect(loader.getExtensions().errors).toEqual([]);
  const sessionManager = options.sessionFile
    ? SessionManager.create(root, join(home, 'sessions'))
    : SessionManager.inMemory(root);
  const { session } = await createAgentSession({
    cwd: root, agentDir, modelRuntime, model: modelRuntime.getModel('scripted-fixture', 'fixture'),
    sessionManager, settingsManager, resourceLoader: loader,
    tools: ['edit', 'write', 'bash', 'codemode', ...(options.extraTools ?? [])], thinkingLevel: 'off',
  });
  const previousGit = process.env.REPO_HARNESS_GIT_BIN;
  if (options.gitProbe) {
    const probeGit = join(bin, 'probe-git');
    if (options.gitProbe !== 'missing') {
      writeFileSync(probeGit, `#!${process.execPath}\n${GIT_PROBE_SCRIPTS[options.gitProbe]}\n`, { mode: 0o755 });
    }
    process.env.REPO_HARNESS_GIT_BIN = probeGit;
  }
  try { await session.bindExtensions({ mode: options.mode ?? 'print' }); }
  finally {
    if (previousGit === undefined) delete process.env.REPO_HARNESS_GIT_BIN;
    else process.env.REPO_HARNESS_GIT_BIN = previousGit;
  }
  let counter = 0;
  return {
    root, home, session, bridges, providerContexts, protected: protectedFile, script,
    pruneStats: () => readPruneStats(),
    async tool(name: string, args: ToolCall['arguments']) {
      const id = `fixture-${++counter}`;
      script.push(assistant([{ type: 'toolCall', id, name, arguments: args }], 'toolUse'));
      await session.prompt('Run the scripted fixture tool.', { expandPromptTemplates: false });
      const result = session.messages.find(message => message.role === 'toolResult' && message.toolCallId === id);
      if (!result || result.role !== 'toolResult') throw new Error(`SDK tool result missing: ${id}`);
      return result;
    },
    async abort() {
      const ready = new Promise<void>(resolve => { waitingForAbort = resolve; });
      const run = session.prompt('Wait for fixture cancellation.', { expandPromptTemplates: false });
      await ready;
      await session.abort();
      await run;
      waitingForAbort = undefined;
    },
    async close() {
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
      session.dispose();
      for (const bridge of bridges) bridge.close();
      rmSync(workspace, { recursive: true, force: true });
    },
  };
}

function records(root: string): Record<string, unknown>[] {
  return readFileSync(join(root, '.ai/harness/runs/hook-events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
}
function customMessages(session: AgentSession) {
  return session.messages.filter(message => message.role === 'custom' && message.customType === 'repo-harness');
}

describe('Pi real SDK with scripted provider fixture', () => {
  test('normal tools pass; outside overwrites through direct and codemode tools keep their bytes', async () => {
    const f = await fixture();
    try {
      expect((await f.tool('write', { path: 'new.txt', content: 'new bytes\n' })).isError).toBe(false);
      expect(readFileSync(join(f.root, 'new.txt'), 'utf8')).toBe('new bytes\n');
      expect((await f.tool('edit', { path: '@normal.txt', oldText: 'original', newText: 'edited' })).isError).toBe(false);
      expect(readFileSync(join(f.root, 'normal.txt'), 'utf8')).toBe('edited\n');
      for (const [name, args] of [
        ['write', { path: f.protected, content: 'forbidden' }],
        ['edit', { path: f.protected, oldText: 'protected original', newText: 'forbidden' }],
        ['bash', { command: `printf forbidden > ${f.protected}` }],
        ['codemode', { code: `await tools.write({path: ${JSON.stringify(f.protected)}, content: "forbidden"});` }],
      ] as const) {
        const result = await f.tool(name, args);
        expect(result.isError, `${name}: ${JSON.stringify(result)}`).toBe(true);
        expect(JSON.stringify(result)).toContain('UserFileGuard');
        expect(readFileSync(f.protected, 'utf8')).toBe('protected original\n');
      }
      const requests = f.bridges.flatMap(bridge => bridge.requests);
      const nested = requests.find(request => request.payload.parent_tool_call_id !== null && request.payload.parent_tool_call_id !== undefined);
      expect(nested?.payload).toMatchObject({ tool_name: 'Write', tool_call_id: 'fixture-6/1', parent_tool_call_id: 'fixture-6' });
      expect(nested?.payload.tool_input).toEqual({ file_path: f.protected });
      const toolRecords = records(f.root).filter(record => record.event === 'PreToolUse');
      expect(toolRecords).toHaveLength(6);
      expect(toolRecords.every(record => record.host === 'pi' && record.session_id === f.session.sessionManager.getSessionId())).toBe(true);
      expect(new Set(toolRecords.map(record => record.run_id)).size).toBe(6);
      expect(toolRecords.filter(record => record.blocked)).toHaveLength(4);
      expect(existsSync(join(f.home, 'decoy-ran'))).toBe(false);
    } finally { await f.close(); }
  });

  test('context is hidden and delivered once per session; a turn delivers no architecture notice', async () => {
    const f = await fixture();
    try {
      // The architecture notice needs the architecture plugin selection in the fixture HOME.
      recordPluginSelection({ HOME: f.home });
      // Adopt registry context after SessionStart: only SessionStart runs the notice, so no turn reports it.
      writeNoticeRegistry(f.root);
      writeFileSync(join(f.root, '.ai/harness/policy.json'), JSON.stringify({ context: { capability_source: 'registry' } }));
      await f.tool('write', { path: 'first.txt', content: 'one' });
      await f.tool('write', { path: 'second.txt', content: 'two' });
      const messages = customMessages(f.session);
      expect(messages.every(message => message.role === 'custom' && message.display === false)).toBe(true);
      expect(messages.filter(message => JSON.stringify(message).includes('[EditGuardScope]'))).toHaveLength(1);
      const bridge = f.bridges[0]!;
      expect(bridge.requests.filter(request => request.event === 'SessionStart')).toHaveLength(1);
      expect(bridge.requests.filter(request => request.event === 'UserPromptSubmit')).toHaveLength(2);
      expect(bridge.outputs.filter(output => output.event === 'UserPromptSubmit' && output.additional_context)).toEqual([]);
      await f.session.extensionRunner.emit({ type: 'session_shutdown', reason: 'reload' });
      await f.session.extensionRunner.emit({ type: 'session_start', reason: 'reload' });
      await f.tool('write', { path: 'after-reload.txt', content: 'three' });
      expect(customMessages(f.session).filter(message => JSON.stringify(message).includes('[EditGuardScope]'))).toHaveLength(2);
      expect(f.bridges).toHaveLength(2);
    } finally { await f.close(); }
  });

  test('agent_settled passes aborted and writes no Stop recovery views', async () => {
    const f = await fixture();
    try {
      await f.tool('write', { path: 'normal.txt', content: 'complete' });
      await f.abort();
      const stops = f.bridges.flatMap(bridge => bridge.requests).filter(request => request.event === 'Stop');
      expect(stops.map(request => request.payload.aborted)).toEqual([false, true]);
      expect(records(f.root).filter(record => record.event === 'Stop')).toHaveLength(2);
      expect(existsSync(join(f.root, '.ai/harness/handoff/current.md'))).toBe(false);
      expect(existsSync(join(f.root, '.ai/harness/handoff/resume.md'))).toBe(false);
    } finally { await f.close(); }
  });

  test('PreToolUse.question blocks ask_user_question in orchestrator and allows it in worker', async () => {
    for (const [seat, blocked] of [['orchestrator', true], ['worker', false]] as const) {
      let executed = 0;
      const f = await fixture({
        extraEnv: { REPO_HARNESS_SEAT: seat },
        extraTools: ['ask_user_question'],
        extraExtensions: [(pi) => {
          pi.registerTool({
            name: 'ask_user_question',
            label: 'Ask user question',
            description: 'Fixture blocking question tool',
            parameters: { type: 'object', properties: {} } as never,
            async execute() {
              executed += 1;
              return { content: [{ type: 'text', text: 'asked' }], details: {} };
            },
          });
        }],
      });
      try {
        const result = await f.tool('ask_user_question', {});
        expect(result.isError, seat).toBe(blocked);
        expect(executed, seat).toBe(blocked ? 0 : 1);
        const questionRequests = f.bridges.flatMap(bridge => bridge.requests).filter(request => request.event === 'PreToolUse' && request.routeId === 'question');
        expect(questionRequests).toHaveLength(1);
        expect(questionRequests[0]?.payload.tool_name).toBe('ask_user_question');
      } finally { await f.close(); }
    }
  });

  test('the orchestrator records Pi SessionStart, and Stop at the threshold records one request and ends the turn', async () => {
    const repository = String(9_300_000_000 + process.pid);
    const identity = { seat: 'orchestrator', repository } as const;
    const f = await fixture({
      sessionFile: true,
      extraEnv: {
        REPO_HARNESS_SEAT: identity.seat,
        REPO_HARNESS_SEAT_REPOSITORY: identity.repository,
        REPO_HARNESS_SEAT_MODEL: 'google-ai-ultra/gemini-4-neon',
        REPO_HARNESS_SEAT_EFFORT: 'xhigh',
      },
    });
    try {
      const sessionFile = f.session.sessionManager.getSessionFile();
      expect(sessionFile).toBeDefined();
      expect(readSeatSession(identity)).toMatchObject({
        host: 'pi',
        source: 'startup',
        transcriptPath: sessionFile,
        model: 'google-ai-ultra/gemini-4-neon',
        effort: 'xhigh',
      });

      const highUsageMessage: AssistantMessage = {
        ...assistant([{ type: 'text', text: 'first answer' }]),
        usage: {
          input: 200_000, output: 10, cacheRead: 300_000, cacheWrite: 0, totalTokens: 500_010,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      };
      f.script.push(highUsageMessage);
      await f.session.prompt('High context below transcript bound.', { expandPromptTemplates: false });
      const requestPath = seatResetRequestPath(identity);
      expect(existsSync(requestPath)).toBe(false);

      // Grow the session transcript sparsely to 32 MiB; Stop records the request for the Supervisor.
      truncateSync(sessionFile!, 32 * 1024 * 1024);
      f.script.push(assistant([{ type: 'text', text: 'at bound' }]));

      await f.session.prompt('Reach the transcript bound.', { expandPromptTemplates: false });

      expect(existsSync(requestPath)).toBe(true);
      const recordedRequest = JSON.parse(readFileSync(requestPath, 'utf8'));
      expect(recordedRequest).toMatchObject({
        host: 'pi',
        action: 'reset',
        transcript_path: sessionFile,
      });
      expect(recordedRequest.transcript_bytes).toBeGreaterThanOrEqual(32 * 1024 * 1024);
      expect('context_tokens' in recordedRequest).toBe(false);

      const stops = f.bridges.flatMap(bridge => bridge.requests).filter(request => request.event === 'Stop');
      expect(stops.map(request => request.payload.stop_hook_active)).toEqual([false, false]);
      const stopOutputs = f.bridges.flatMap(bridge => bridge.outputs).filter(output => output.event === 'Stop');
      expect(stopOutputs.map(output => output.decision)).toEqual(['none', 'none']);
      expect(f.providerContexts.length).toBe(2);
    } finally {
      rmSync(seatResetDirectory(identity), { recursive: true, force: true });
      await f.close();
    }
  });

  test('Pi extension registers no session_compact listener and enforces REPO_HARNESS_SEAT_EDIT_SCOPE=none (#3795)', async () => {
    const registeredEvents: string[] = [];
    registerPiHooks({
      on(event: string) { registeredEvents.push(event); },
    } as unknown as ExtensionAPI);
    expect(registeredEvents).not.toContain('session_compact');
    expect(registeredEvents).toContain('session_start');

    const f = await fixture({ extraEnv: { REPO_HARNESS_SEAT_EDIT_SCOPE: 'none' } });
    try {
      expect(f.session.extensionRunner.hasHandlers('session_compact')).toBe(false);
      const repoWrite = await f.tool('write', { path: 'normal.txt', content: 'blocked' });
      expect(repoWrite.isError).toBe(true);
      expect(JSON.stringify(repoWrite)).toContain('SeatEditScopeGuard');
      expect(readFileSync(join(f.root, 'normal.txt'), 'utf8')).toBe('original\n');
    } finally {
      await f.close();
    }
  });

  test('Pi extension blocks native grep/find outside repoRoot for review seats (ReviewSearchScopeGuard)', async () => {
    const prevSeat = process.env.REPO_HARNESS_SEAT;
    process.env.REPO_HARNESS_SEAT = 'reviewer';
    const f = await fixture({ extraEnv: { REPO_HARNESS_SEAT: 'reviewer' }, extraTools: ['grep', 'find'] });
    try {
      const outsideGrep = await f.tool('grep', { pattern: 'original', path: dirname(f.root) });
      expect(outsideGrep.isError).toBe(true);
      expect(JSON.stringify(outsideGrep)).toContain('ReviewSearchScopeGuard');
      const outsideFind = await f.tool('find', { pattern: '*.txt', path: dirname(f.root) });
      expect(outsideFind.isError).toBe(true);
      expect(JSON.stringify(outsideFind)).toContain('ReviewSearchScopeGuard');
      const insideGrep = await f.tool('grep', { pattern: 'original', path: '.' });
      expect(insideGrep.isError, JSON.stringify(insideGrep)).toBe(false);
    } finally {
      if (prevSeat === undefined) delete process.env.REPO_HARNESS_SEAT;
      else process.env.REPO_HARNESS_SEAT = prevSeat;
      await f.close();
    }
  });

  test.each(['print', 'json', 'rpc'] as const)('%s mode blocks without UI or hook stdout', async (mode) => {
    const f = await fixture({ mode });
    const stdout: string[] = [];
    const capture = spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { stdout.push(String(chunk)); return true; });
    try {
      expect(f.session.extensionRunner.hasUI()).toBe(false);
      expect((await f.tool('write', { path: f.protected, content: 'forbidden' })).isError).toBe(true);
      expect(readFileSync(f.protected, 'utf8')).toBe('protected original\n');
      expect(stdout.join('')).toBe('');
    } finally { capture.mockRestore(); await f.close(); }
  });

  test.each([
    ['old version', () => probePiCapability('1.3.9', getPackageDir()), 'PI_HOST_UNSUPPORTED_VERSION'],
    ['missing resolver', () => probePiCapability(VERSION, getPackageDir(), async () => ({})), 'PI_HOST_PATH_RESOLVER_UNAVAILABLE'],
  ] as const)('%s is unavailable and blocks each mutation tool', async (_name, probe, code) => {
    const f = await fixture({ probe });
    try {
      for (const [name, args] of [
        ['write', { path: f.protected, content: 'forbidden' }],
        ['edit', { path: f.protected, oldText: 'protected original', newText: 'forbidden' }],
        ['bash', { command: `printf forbidden > ${f.protected}` }],
      ] as const) {
        const result = await f.tool(name, args);
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result)).toContain(code);
      }
      expect(readFileSync(f.protected, 'utf8')).toBe('protected original\n');
      expect(f.bridges.flatMap(bridge => bridge.requests)).toHaveLength(0);
      expect(JSON.stringify(customMessages(f.session))).toContain(code);
    } finally { await f.close(); }
  });

  test('a repository without the opt-in marker is inactive and calls no hooks or probe', async () => {
    let probes = 0;
    const f = await fixture({ optIn: false, probe: async () => { probes++; throw new Error('must not probe'); } });
    try {
      expect((await f.tool('write', { path: f.protected, content: 'inactive write' })).isError).toBe(false);
      expect(readFileSync(f.protected, 'utf8')).toBe('inactive write');
      expect(probes).toBe(0);
      expect(f.bridges.flatMap(bridge => bridge.requests)).toHaveLength(0);
      expect(customMessages(f.session)).toHaveLength(0);
    } finally { await f.close(); }
  });

  test('a repository with only the former marker refuses mutations and names rh init', async () => {
    const f = await fixture({ optIn: 'former-marker' });
    try {
      const refused = await f.tool('write', { path: 'normal.txt', content: 'unguarded write' });
      expect(refused.isError).toBe(true);
      expect(JSON.stringify(refused)).toContain('rh init --repo');
      expect(readFileSync(join(f.root, 'normal.txt'), 'utf8')).toBe('original\n');
    } finally { await f.close(); }
  });

  test.each([
    ['a non-Git directory with real Git', { gitRepo: false, optIn: false }],
    ['dubious ownership exit 128', { gitProbe: 'dubious' }],
  ] as const)('%s stays inactive and allows tools', async (_name, options) => {
    let probes = 0;
    const f = await fixture({ ...options, probe: async () => { probes++; throw new Error('must not probe'); } });
    try {
      expect((await f.tool('write', { path: 'normal.txt', content: 'written\n' })).isError).toBe(false);
      expect((await f.tool('edit', { path: 'normal.txt', oldText: 'written', newText: 'edited' })).isError).toBe(false);
      expect((await f.tool('bash', { command: 'printf shell > normal.txt' })).isError).toBe(false);
      expect(readFileSync(join(f.root, 'normal.txt'), 'utf8')).toBe('shell');
      expect(probes).toBe(0);
      expect(f.bridges.flatMap(bridge => bridge.requests)).toHaveLength(0);
      expect(customMessages(f.session)).toHaveLength(0);
    } finally { await f.close(); }
  });

  test.each(['missing', 'failure', 'timeout', 'other128', 'wrongStatus', 'empty', 'relative', 'multiline'] as const)('repository probe %s blocks mutations and reports once', async (gitProbe) => {
    let probes = 0;
    const f = await fixture({ gitProbe, probe: async () => {
      probes++;
      return probePiCapability(VERSION, getPackageDir());
    } });
    try {
      for (const [name, args] of [
        ['write', { path: f.protected, content: 'forbidden' }],
        ['edit', { path: f.protected, oldText: 'protected original', newText: 'forbidden' }],
        ['bash', { command: `printf forbidden > ${f.protected}` }],
        ['codemode', { code: `await tools.write({path: ${JSON.stringify(f.protected)}, content: "forbidden"});` }],
      ] as const) {
        const result = await f.tool(name, args);
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result)).toContain('PI_HOST_REPO_PROBE_FAILED');
        expect(readFileSync(f.protected, 'utf8')).toBe('protected original\n');
      }
      expect(probes).toBe(0);
      expect(f.bridges.flatMap(bridge => bridge.requests)).toHaveLength(0);
      const messages = customMessages(f.session);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({ content: 'PI_HOST_REPO_PROBE_FAILED', display: false });
      // A new runtime probes again and can recover after Git is available.
      await f.session.extensionRunner.emit({ type: 'session_shutdown', reason: 'reload' });
      await f.session.extensionRunner.emit({ type: 'session_start', reason: 'reload' });
      expect((await f.tool('write', { path: 'normal.txt', content: 'recovered' })).isError).toBe(false);
      expect(readFileSync(join(f.root, 'normal.txt'), 'utf8')).toBe('recovered');
      expect(probes).toBe(1);
    } finally { await f.close(); }
  });

  test('the package entry loads through the real SDK extension loader', async () => {
    const f = await fixture({ nativeEntry: true });
    try {
      expect(f.session.extensionRunner.getExtensionPaths()).toContain(join(import.meta.dir, '../src/pi/extension.ts'));
      expect((await f.tool('write', { path: 'normal.txt', content: 'native entry' })).isError).toBe(false);
      expect(readFileSync(join(f.root, 'normal.txt'), 'utf8')).toBe('native entry');
      // The native entry's hook child inherits this process's temp root, so a credential read is the refused call here.
      const refused = await f.tool('bash', { command: 'cat .env' });
      expect(refused.isError).toBe(true);
      expect(JSON.stringify(refused)).toContain('CredentialGuard');
      expect(records(f.root).some(record => record.host === 'pi' && record.blocked === true)).toBe(true);
    } finally { await f.close(); }
  });

  test('a late tool result from the prior runtime cannot admit a write after reload', async () => {
    let reached!: () => void;
    let release!: () => void;
    const ready = new Promise<void>(resolve => { reached = resolve; });
    const delayed = new Promise<void>(resolve => { release = resolve; });
    class DelayedBridge extends ObservedBridge {
      override async call(request: PiHookRequest) {
        const output = await super.call(request);
        if (request.event === 'PreToolUse') { reached(); await delayed; }
        return output;
      }
    }
    const f = await fixture({ bridge: env => new DelayedBridge({ env }) });
    try {
      await f.session.extensionRunner.emitBeforeAgentStart({ messageType: 'user', prompt: 'old run' }, { cwd: f.root });
      const pending = f.session.extensionRunner.emitToolCall({ type: 'tool_call', toolCallId: 'old-call',
        toolName: 'write', input: { path: 'normal.txt', content: 'late' } });
      await ready;
      await f.session.extensionRunner.emit({ type: 'session_shutdown', reason: 'reload' });
      await f.session.extensionRunner.emit({ type: 'session_start', reason: 'reload' });
      release();
      expect(await pending).toEqual({ block: true, reason: 'PI_HOOK_STALE_SESSION' });
      expect(readFileSync(join(f.root, 'normal.txt'), 'utf8')).toBe('original\n');
      await f.tool('write', { path: 'normal.txt', content: 'new runtime' });
      expect(readFileSync(join(f.root, 'normal.txt'), 'utf8')).toBe('new runtime');
    } finally { release(); await f.close(); }
  });
});

describe('Pi context batch pruning (#4186)', () => {
  type ContextMessages = Parameters<AgentSession['extensionRunner']['emitContext']>[0];

  function userMessage(text: string): ContextMessages[number] {
    return { role: 'user', content: [{ type: 'text', text }], timestamp: 1 };
  }

  function toolPair(id: string, name: string, args: ToolCall['arguments'], outputBytes: number, isError = false): ContextMessages {
    return [
      assistant([{ type: 'toolCall', id, name, arguments: args }], 'toolUse'),
      {
        role: 'toolResult',
        toolCallId: id,
        toolName: name,
        content: [{ type: 'text', text: 'x'.repeat(outputBytes) }],
        isError,
        timestamp: 2,
      },
    ];
  }

  function systemMessage(content: string, sections?: Record<string, string | null>): ContextMessages[number] {
    return { role: 'system', content, ...(sections ? { sections } : {}), timestamp: 1 };
  }

  function tailMessages(count = PI_PRUNE_PROTECTED_TAIL_MESSAGES): ContextMessages {
    return Array.from({ length: count }, (_, index) => userMessage(`tail-${index}`));
  }

  test('below 64 KiB leaves every prior message byte-identical; at 70 KiB folds 5 stale results in one batch and keeps the next turn unmodified', async () => {
    expect(PI_PRUNE_PROTECTED_TAIL_MESSAGES).toBe(12);
    expect(PI_PRUNE_BATCH_THRESHOLD_BYTES).toBe(64 * 1024);
    expect(PI_PRUNE_RESULT_MIN_BYTES).toBe(8 * 1024);

    const f = await fixture();
    try {
      expect(f.session.extensionRunner.hasHandlers('context_with_system')).toBe(true);
      expect(f.session.extensionRunner.hasHandlers('context')).toBe(false);

      // Negative: 40 KiB of stale tool outputs (< 64 KiB) leaves every prior message byte-identical.
      const belowThreshold: ContextMessages = [
        ...toolPair('below-1', 'bash', { command: 'bun test a' }, 10 * 1024),
        ...toolPair('below-2', 'bash', { command: 'bun test b' }, 10 * 1024),
        ...toolPair('below-3', 'bash', { command: 'bun test c' }, 10 * 1024),
        ...toolPair('below-4', 'bash', { command: 'bun test d' }, 10 * 1024),
        ...tailMessages(),
      ];
      const belowOut = await f.session.extensionRunner.emitContext(belowThreshold);
      expect(belowOut).toEqual(belowThreshold);
      expect(f.pruneStats()).toEqual({ prunedBytes: 0, prunedCount: 0, batchCount: 0 });

      // Positive: 5 stale toolResult entries totaling 70 KiB outside the 12-message tail fold in a single batch.
      const eachBytes = 14 * 1024;
      const headSystem = systemMessage('base prompt', { status: 'initial' });
      const staleFive: ContextMessages = [
        headSystem,
        ...toolPair('stale-1', 'bash', { command: 'bun run build 1' }, eachBytes),
        ...toolPair('stale-2', 'bash', { command: 'bun run build 2' }, eachBytes),
        ...toolPair('stale-3', 'bash', { command: 'bun run build 3' }, eachBytes),
        ...toolPair('stale-4', 'bash', { command: 'bun run build 4' }, eachBytes),
        ...toolPair('stale-5', 'bash', { command: 'bun run build 5' }, eachBytes),
        ...tailMessages(),
      ];
      const pruned = await f.session.extensionRunner.emitContext(staleFive);
      expect(f.pruneStats()).toEqual({ prunedBytes: 5 * eachBytes, prunedCount: 5, batchCount: 1 });
      expect(pruned[0]).toEqual(headSystem);
      for (const id of ['stale-1', 'stale-2', 'stale-3', 'stale-4', 'stale-5']) {
        const entry = pruned.find(message => message.role === 'toolResult' && message.toolCallId === id);
        expect(entry).toMatchObject({
          role: 'toolResult',
          toolCallId: id,
          toolName: 'bash',
          content: [{ type: 'text', text: `[pruned stale toolResult: bash, ${eachBytes} bytes]` }],
        });
      }
      // Protected 12-message tail stays verbatim.
      expect(pruned.slice(-PI_PRUNE_PROTECTED_TAIL_MESSAGES)).toEqual(staleFive.slice(-PI_PRUNE_PROTECTED_TAIL_MESSAGES));

      // Subsequent turn below 64 KiB returns the message array unmodified.
      const nextTurnAlreadyPruned: ContextMessages = [
        ...pruned.slice(0, -PI_PRUNE_PROTECTED_TAIL_MESSAGES),
        ...toolPair('next-1', 'bash', { command: 'bun run build 6' }, eachBytes),
        ...tailMessages(),
      ];
      const nextOut = await f.session.extensionRunner.emitContext(nextTurnAlreadyPruned);
      expect(nextOut).toEqual(nextTurnAlreadyPruned);
      expect(f.pruneStats()).toEqual({ prunedBytes: 5 * eachBytes, prunedCount: 5, batchCount: 1 });

      // Real Pi Agent re-passes raw unpruned session history + mid-conversation system update:
      // context_with_system preserves headSystem unchanged and keeps the mid-conversation system update in place.
      const midSystem = systemMessage('', { status: 'wave-2' });
      const nextTurnRawHistory: ContextMessages = [
        ...staleFive.slice(0, -PI_PRUNE_PROTECTED_TAIL_MESSAGES),
        midSystem,
        ...toolPair('next-1', 'bash', { command: 'bun run build 6' }, eachBytes),
        ...tailMessages(),
      ];
      const replayOut = await f.session.extensionRunner.emitContext(nextTurnRawHistory);
      expect(replayOut[0]).toEqual(headSystem);
      expect(replayOut[11]).toEqual(midSystem);
      expect(replayOut.slice(0, 11)).toEqual(pruned.slice(0, 11));
      const newEntry = replayOut.find(message => message.role === 'toolResult' && message.toolCallId === 'next-1');
      expect(newEntry?.role === 'toolResult' && newEntry.content[0]?.type === 'text' ? newEntry.content[0].text.length : 0).toBe(eachBytes);
      expect(f.pruneStats()).toEqual({ prunedBytes: 5 * eachBytes, prunedCount: 5, batchCount: 1 });
    } finally { await f.close(); }
  });

  test('protects < 8 KiB results, the 12-message tail, open/unmatched pairs, read-only shell forms, and newest read-only failures', async () => {
    const f = await fixture();
    try {
      // 10 results of 7 KiB each = 70 KiB total, but every individual result is < 8 KiB -> zero mutation.
      const smallMany: ContextMessages = [
        ...Array.from({ length: 10 }, (_, idx) => toolPair(`small-${idx}`, 'bash', { command: `bun test ${idx}` }, 7 * 1024)).flat(),
        ...tailMessages(),
      ];
      expect(await f.session.extensionRunner.emitContext(smallMany)).toEqual(smallMany);
      expect(f.pruneStats()).toEqual({ prunedBytes: 0, prunedCount: 0, batchCount: 0 });

      // Read-only shell forms (git grep, sed -n, PowerShell Get-Content) whose newest results sit outside the tail stay verbatim.
      const readOnlyForms: ContextMessages = [
        ...toolPair('git-grep-latest', 'bash', { command: "git grep -n -e 'expect(' -- tests | head -c 40000" }, 40_000),
        ...toolPair('sed-latest', 'bash', { command: "sed -n '1,600p' tests/pi-extension.test.ts" }, 30_000),
        ...toolPair('ps-get-content', 'powershell', { command: 'Get-Content -Path tests/pi-extension.test.ts -TotalCount 600' }, 30_000),
        ...tailMessages(),
      ];
      expect(await f.session.extensionRunner.emitContext(readOnlyForms)).toEqual(readOnlyForms);
      expect(f.pruneStats()).toEqual({ prunedBytes: 0, prunedCount: 0, batchCount: 0 });

      // Failure variant: older success + older error of the same read-only command (70 KiB) prune while the newest error stays verbatim.
      const diffCmd = 'head -c 35000 docs/CHANGELOG.md && git diff --exit-code -- docs/CHANGELOG.md';
      const chunk = 14 * 1024;
      const tailTool = toolPair('tail-call', 'bash', { command: 'bun run tail-log' }, 20 * 1024);
      const messages: ContextMessages = [
        // 5 superseded runs of `rh board read --json` (70 KiB) -> prunable.
        ...toolPair('board-1', 'bash', { command: 'rh board read --json' }, chunk),
        ...toolPair('board-2', 'bash', { command: 'rh board read --json' }, chunk),
        ...toolPair('board-3', 'bash', { command: 'rh board read --json' }, chunk),
        ...toolPair('board-4', 'bash', { command: 'rh board read --json' }, chunk),
        ...toolPair('board-5', 'bash', { command: 'rh board read --json' }, chunk),
        // Newest run of `rh board read --json` outside the tail -> MUST stay verbatim.
        ...toolPair('board-6', 'bash', { command: 'rh board read --json' }, chunk),
        // Older success + older error of diffCmd (70_000 bytes) -> prunable; newest error -> MUST stay verbatim.
        ...toolPair('diff-ok', 'bash', { command: diffCmd }, 35_000, false),
        ...toolPair('diff-err-1', 'bash', { command: diffCmd }, 35_000, true),
        ...toolPair('diff-err-2', 'bash', { command: diffCmd }, 35_000, true),
        // Distinct read-only commands outside the tail -> MUST stay verbatim.
        ...toolPair('read-latest', 'read', { path: 'src/pi/extension.ts' }, chunk),
        ...toolPair('git-latest', 'bash', { command: 'git status --short' }, chunk),
        ...toolPair('git-grep-keep', 'bash', { command: "git grep -n -e 'expect(' -- tests | head -c 40000" }, 40_000),
        ...toolPair('sed-keep', 'bash', { command: "sed -n '1,600p' tests/pi-extension.test.ts" }, 30_000),
        ...toolPair('ps-keep', 'powershell', { command: 'Get-Content -Path C:\\repo\\tests\\pi-extension.test.ts -TotalCount 600' }, 30_000),
        // Mutating sed/awk/PowerShell variants are NOT read-only -> prunable.
        ...toolPair('sed-mut', 'bash', { command: "sed -i 's/a/b/g' file.txt" }, chunk),
        ...toolPair('sed-write', 'bash', { command: "sed 's/a/b/w out.txt' file.txt" }, chunk),
        ...toolPair('awk-mut', 'bash', { command: 'awk \'{print > "out.txt"}\' file.txt' }, chunk),
        ...toolPair('ps-mut', 'powershell', { command: 'Get-Content a.txt | Set-Content b.txt' }, chunk),
        // Unmatched orphan toolResult (no preceding toolCall) -> MUST stay verbatim.
        {
          role: 'toolResult',
          toolCallId: 'orphan-1',
          toolName: 'bash',
          content: [{ type: 'text', text: 'o'.repeat(20 * 1024) }],
          isError: false,
          timestamp: 2,
        },
        // Open pair: assistant requested open-1 and open-2, only open-1 has a result -> MUST stay verbatim.
        assistant([
          { type: 'toolCall', id: 'open-1', name: 'bash', arguments: { command: 'bun run open-a' } },
          { type: 'toolCall', id: 'open-2', name: 'bash', arguments: { command: 'bun run open-b' } },
        ], 'toolUse'),
        {
          role: 'toolResult',
          toolCallId: 'open-1',
          toolName: 'bash',
          content: [{ type: 'text', text: 'p'.repeat(20 * 1024) }],
          isError: false,
          timestamp: 2,
        },
        // Protected 12-message tail containing an oversized 20 KiB toolResult -> MUST stay verbatim.
        ...tailTool,
        ...tailMessages(PI_PRUNE_PROTECTED_TAIL_MESSAGES - tailTool.length),
      ];

      const out = await f.session.extensionRunner.emitContext(messages);
      const expectedPrunedBytes = 5 * chunk + 2 * 35_000 + 4 * chunk;
      expect(f.pruneStats()).toEqual({ prunedBytes: expectedPrunedBytes, prunedCount: 11, batchCount: 1 });

      const resultText = (id: string) => {
        const entry = out.find(message => message.role === 'toolResult' && message.toolCallId === id);
        if (!entry || entry.role !== 'toolResult' || entry.content[0]?.type !== 'text') throw new Error(`missing ${id}`);
        return entry.content[0].text;
      };
      for (const id of ['board-1', 'board-2', 'board-3', 'board-4', 'board-5', 'sed-mut', 'sed-write', 'awk-mut']) {
        expect(resultText(id)).toBe(`[pruned stale toolResult: bash, ${chunk} bytes]`);
      }
      expect(resultText('ps-mut')).toBe(`[pruned stale toolResult: powershell, ${chunk} bytes]`);
      expect(resultText('diff-ok')).toBe('[pruned stale toolResult: bash, 35000 bytes]');
      expect(resultText('diff-err-1')).toBe('[pruned stale toolResult: bash, 35000 bytes]');
      expect(resultText('diff-err-2').length).toBe(35_000);
      expect(resultText('board-6').length).toBe(chunk);
      expect(resultText('read-latest').length).toBe(chunk);
      expect(resultText('git-latest').length).toBe(chunk);
      expect(resultText('git-grep-keep').length).toBe(40_000);
      expect(resultText('sed-keep').length).toBe(30_000);
      expect(resultText('ps-keep').length).toBe(30_000);
      expect(resultText('orphan-1').length).toBe(20 * 1024);
      expect(resultText('open-1').length).toBe(20 * 1024);
      expect(resultText('tail-call').length).toBe(20 * 1024);
    } finally { await f.close(); }
  });

  test('delivers non-blocking Pi Stop soft-watermark advisory without continuing the run in agent_before_settle and agent_settled fallback (#4186)', async () => {
    const advisory = '[ContextMeter] seat=advisor transcript_mib=18.0 hard_reset_mib=32.0 — consider a clean handoff reset at the next wave boundary before prefix cache expires.';
    let stopCalls = 0;
    class SoftWarnBridge extends ObservedBridge {
      override async call(request: PiHookRequest): Promise<BridgeHookOutput> {
        this.requests.push(request);
        const output: BridgeHookOutput = request.event === 'Stop'
          ? {
            protocol: 1, event: 'Stop', route_id: 'default', exit_code: 0, reason: 'ok',
            decision: 'none', additional_context: ++stopCalls <= 2 ? advisory : null, system_message: null, diagnostics: '',
          }
          : {
            protocol: 1, event: request.event, route_id: request.routeId, exit_code: 0, reason: 'ok',
            decision: 'none', additional_context: null, system_message: null, diagnostics: '',
          };
        this.outputs.push(output);
        return output;
      }
    }

    const f = await fixture({ bridge: env => new SoftWarnBridge({ env }) });
    try {
      // 1) Normal settle path (agent_before_settle): appends custom_message entry WITHOUT setting continue: true.
      const boundary = await f.session.extensionRunner.emitBoundary(
        { type: 'agent_before_settle', outcome: 'completed' },
        () => ({ contextEntries: [], contextMessages: [], llmMessages: [], pendingMessages: [], canContinue: true }),
      );
      expect(boundary.continue).toBe(false);
      expect(boundary.entries).toEqual([
        { type: 'custom_message', customType: 'repo-harness', content: advisory, display: false },
      ]);

      // 2) Settled fallback path (agent_settled when aborted / agent_before_settle did not settle): delivers via sendMessage without triggering a turn.
      await f.session.extensionRunner.emit({ type: 'agent_settled', aborted: true });
      const delivered = customMessages(f.session).filter(message => message.role === 'custom' && message.content === advisory);
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).toMatchObject({ role: 'custom', customType: 'repo-harness', content: advisory, display: false });
      expect(f.providerContexts).toHaveLength(0);
    } finally { await f.close(); }
  });

  test('falls back from context_with_system to context and skips pruning cleanly when neither hook is supported or repo is inactive', async () => {
    const fallbackHandlers = new Map<string, (...args: unknown[]) => unknown>();
    registerPiHooks({
      on(event: string, handler: (...args: unknown[]) => unknown) {
        if (event === 'context_with_system') throw new Error('unsupported event: context_with_system');
        fallbackHandlers.set(event, handler);
      },
    } as unknown as ExtensionAPI);
    expect(fallbackHandlers.has('context_with_system')).toBe(false);
    expect(fallbackHandlers.has('context')).toBe(true);

    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    let readStats: () => PiContextPruneStats = () => ({ prunedBytes: 0, prunedCount: 0, batchCount: 0 });
    registerPiHooks({
      on(event: string, handler: (...args: unknown[]) => unknown) {
        if (event === 'context_with_system' || event === 'context') throw new Error(`unsupported event: ${event}`);
        handlers.set(event, handler);
      },
    } as unknown as ExtensionAPI, {
      onPruneStats: (read) => { readStats = read; },
    });
    expect(handlers.has('session_start')).toBe(true);
    expect(handlers.has('tool_call')).toBe(true);
    expect(handlers.has('context_with_system')).toBe(false);
    expect(handlers.has('context')).toBe(false);
    expect(readStats()).toEqual({ prunedBytes: 0, prunedCount: 0, batchCount: 0 });
    // Fail-closed tool_call guard remains intact without the context event.
    const toolCallHandler = handlers.get('tool_call')!;
    const blocked = await toolCallHandler(
      { type: 'tool_call', toolCallId: 'c1', toolName: 'write', input: { path: 'a.txt', content: 'x' } },
      { cwd: process.cwd(), sessionManager: { getSessionId: () => 'missing' } },
    );
    expect(blocked).toEqual({ block: true, reason: 'PI_HOOK_STALE_SESSION' });

    // Inactive (non-opt-in) repo skips context pruning.
    const inactive = await fixture({ optIn: false });
    try {
      const messages: ContextMessages = [
        ...Array.from({ length: 5 }, (_, idx) => toolPair(`inactive-${idx}`, 'bash', { command: `bun run build ${idx}` }, 14 * 1024)).flat(),
        ...tailMessages(),
      ];
      expect(await inactive.session.extensionRunner.emitContext(messages)).toEqual(messages);
      expect(inactive.pruneStats()).toEqual({ prunedBytes: 0, prunedCount: 0, batchCount: 0 });
    } finally { await inactive.close(); }
  });
});

/** A scripted mailbox service and a fake Pi host. `answer` supplies each response after authentication. */
async function piMailboxFixture(name: string, answer: (request: Record<string, unknown>, key: unknown) => unknown) {
  const workspace = tmpWorkspace(name);
  const home = join(workspace, '.repo-harness');
  mkdirSync(join(home, 'mailbox'), { recursive: true });
  const socketPath = join(home, 'mailbox', 'm.sock');
  const sockets = new Set<Socket>();
  let server: Server | null = null;
  const startService = async () => {
    const next = createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.setEncoding('utf8');
      let buffer = '';
      let key: unknown;
      socket.on('data', async (chunk: string) => {
        buffer += chunk;
        for (;;) {
          const newline = buffer.indexOf('\n');
          if (newline < 0) return;
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          const request = JSON.parse(line) as Record<string, unknown>;
          if (request.op === 'authenticate') {
            key = request.key;
            socket.write(`${JSON.stringify({ ok: true })}\n`);
            continue;
          }
          const response = await answer(request, key) as Record<string, unknown>;
          socket.write(`${JSON.stringify({ id: request.id, ...response })}\n`);
        }
      });
    });
    await new Promise<void>(resolve => next.listen(socketPath, resolve));
    server = next;
  };
  const stopService = async () => {
    const closing = server;
    if (closing === null) return;
    server = null;
    const closed = new Promise<void>(resolve => closing.close(() => resolve()));
    for (const socket of sockets) socket.destroy();
    await closed;
    rmSync(socketPath, { force: true });
  };
  const previousHome = process.env.REPO_HARNESS_HOME;
  const previousKey = process.env[SEAT_MAILBOX_KEY_ENV];
  process.env.REPO_HARNESS_HOME = home;
  process.env[SEAT_MAILBOX_KEY_ENV] = 'test-pi-mailbox-key';
  const handlers = new Map<string, (...args: unknown[]) => Promise<unknown> | unknown>();
  const sent: Array<{ message: unknown; options: unknown }> = [];
  const pi = {
    on(event: string, handler: (...args: unknown[]) => Promise<unknown> | unknown) { handlers.set(event, handler); },
    sendMessage(message: unknown, options: unknown) { sent.push({ message, options }); },
  } as unknown as ExtensionAPI;
  const waitFor = async (predicate: () => boolean, label = 'Pi mailbox request'): Promise<void> => {
    const deadline = Date.now() + 3_000;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
      await Bun.sleep(10);
    }
  };
  const context = (id: string, cwd: string) => ({ cwd, sessionManager: { getSessionId: () => id, getSessionFile: () => undefined } });
  const close = async () => {
    for (const id of ['pi-session-1', 'pi-session-2']) await handlers.get('session_shutdown')?.({}, context(id, workspace));
    await stopService();
    if (previousHome === undefined) delete process.env.REPO_HARNESS_HOME;
    else process.env.REPO_HARNESS_HOME = previousHome;
    if (previousKey === undefined) delete process.env[SEAT_MAILBOX_KEY_ENV];
    else process.env[SEAT_MAILBOX_KEY_ENV] = previousKey;
    rmSync(workspace, { recursive: true, force: true });
  };
  await startService();
  return { workspace, pi, handlers, sent, waitFor, context, startService, stopService, close };
}

describe('Pi mailbox wake', () => {
  test('sends only a dispatcher-admitted wake, reports submission and turn end, and starts no turn on its own', async () => {
    let admitted = false;
    let holdClaim = false;
    let releaseClaim: ((result: unknown) => void) | null = null;
    const ops: string[] = [];
    const submissions: Array<Record<string, unknown>> = [];
    const turnEnds: string[] = [];
    const claimKeys: unknown[] = [];
    const submissionKeys: unknown[] = [];
    const hookCalls: PiHookRequest[] = [];
    const { workspace, pi, handlers, sent, waitFor, context, close } = await piMailboxFixture('pi-mailbox-wake', (request, key) => {
      const op = typeof request.op === 'string' ? request.op : '';
      ops.push(op);
      let result: unknown = {};
      if (op === 'claim_wake') {
        claimKeys.push(key);
        if (holdClaim) {
          holdClaim = false;
          return new Promise(resolve => { releaseClaim = held => resolve({ ok: true, result: held }); });
        }
        if (admitted) {
          admitted = false;
          result = { wake_id: 'wake-pi-1', message_id: 'm1', text: '[rh-wake]', mode: 'native', reason: null };
        } else {
          result = null;
        }
      } else if (op === 'report_wake_submission') {
        submissions.push(request);
        submissionKeys.push(key);
      } else if (op === 'report_wake_turn_end') {
        if (typeof request.wake_id === 'string') turnEnds.push(request.wake_id);
        result = { released: true };
      }
      return { ok: true, result };
    });
    const repo = join(workspace, 'repo');
    const ctx = context('pi-session-1', repo);
    try {
      mkdirSync(join(repo, '.ai/harness'), { recursive: true });
      writeFileSync(join(repo, '.ai/harness/policy.json'), '{}\n');
      expect(spawnSync('git', ['init', '-q'], { cwd: repo }).status).toBe(0);
      registerPiHooks(pi, {
        probe: async () => ({ state: 'ready' as const, resolveToCwd: (filePath: string) => filePath }),
        bridge: () => ({ call: async (request: PiHookRequest) => { hookCalls.push(request); return { exit_code: 0 }; }, close() {} }) as unknown as PiHookBridge,
        mailboxPollMs: 10,
      });
      await handlers.get('session_start')!({ reason: 'startup' }, ctx);
      await Bun.sleep(60);
      expect(ops).toContain('claim_wake');
      expect(sent).toHaveLength(0);

      admitted = true;
      await waitFor(() => sent.length > 0);
      expect(sent[0]).toEqual({
        message: { customType: 'repo-harness', content: '[rh-wake]', display: false },
        options: { triggerTurn: true, deliverAs: 'followUp' },
      });
      await waitFor(() => submissions.length > 0);
      expect(submissions[0]).toMatchObject({ op: 'report_wake_submission', wake_id: 'wake-pi-1', outcome: 'submitted' });

      await handlers.get('agent_settled')!({ aborted: false }, ctx);
      await waitFor(() => turnEnds.includes('wake-pi-1'));

      // A user turn starts after the claim request leaves and before its answer arrives.
      holdClaim = true;
      await waitFor(() => releaseClaim !== null);
      await handlers.get('before_agent_start')!({}, ctx);
      releaseClaim!({ wake_id: 'wake-pi-2', message_id: 'm2', text: '[rh-wake]', mode: 'native', reason: null });
      await waitFor(() => submissions.length > 1);
      expect(submissions[1]).toMatchObject({ op: 'report_wake_submission', wake_id: 'wake-pi-2', outcome: 'failed' });
      expect(sent).toHaveLength(1);
      const claimsInUserTurn = ops.filter(op => op === 'claim_wake').length;
      await Bun.sleep(60);
      expect(ops.filter(op => op === 'claim_wake')).toHaveLength(claimsInUserTurn);
      await handlers.get('agent_settled')!({ aborted: false }, ctx);
      await waitFor(() => ops.filter(op => op === 'claim_wake').length > claimsInUserTurn);
      expect(turnEnds).toEqual(['wake-pi-1']);
      expect(submissions).toHaveLength(2);

      // Another session in a repository without the opt-in marker replaces this one while its claim is in flight.
      const holdNextClaim = async () => {
        releaseClaim = null;
        holdClaim = true;
        await waitFor(() => releaseClaim !== null);
        return (wakeId: string) => releaseClaim!({ wake_id: wakeId, message_id: 'm3', text: '[rh-wake]', mode: 'native', reason: null });
      };
      const releaseReplaced = await holdNextClaim();
      rmSync(join(repo, '.ai/harness/policy.json'));
      process.env[SEAT_MAILBOX_KEY_ENV] = 'test-pi-mailbox-key-2';
      const nextCtx = context('pi-session-2', repo);
      const optedInHookCalls = hookCalls.length;
      await handlers.get('session_start')!({ reason: 'new' }, nextCtx);
      releaseReplaced('wake-pi-3');
      await waitFor(() => submissions.length > 2);
      expect(submissions[2]).toMatchObject({ wake_id: 'wake-pi-3', outcome: 'failed' });
      expect(submissionKeys[2]).toBe('test-pi-mailbox-key');
      const replacedClaims = claimKeys.filter(key => key === 'test-pi-mailbox-key').length;

      // The repository has no opt-in, but its user turn still owns the session.
      const releaseOptedOut = await holdNextClaim();
      await handlers.get('before_agent_start')!({}, nextCtx);
      releaseOptedOut('wake-pi-4');
      await waitFor(() => submissions.length > 3);
      expect(submissions[3]).toMatchObject({ wake_id: 'wake-pi-4', outcome: 'failed' });
      await handlers.get('agent_settled')!({ aborted: false }, nextCtx);
      expect(hookCalls).toHaveLength(optedInHookCalls);

      const releaseStopped = await holdNextClaim();
      await handlers.get('session_shutdown')!({}, nextCtx);
      const claimsAtShutdown = claimKeys.length;
      releaseStopped('wake-pi-5');
      await waitFor(() => submissions.length > 4);
      expect(submissions[4]).toMatchObject({ wake_id: 'wake-pi-5', outcome: 'failed' });
      await Bun.sleep(60);
      expect(claimKeys).toHaveLength(claimsAtShutdown);
      expect(claimKeys.filter(key => key === 'test-pi-mailbox-key')).toHaveLength(replacedClaims);
      expect(turnEnds).toEqual(['wake-pi-1']);
      expect(sent).toHaveLength(1);
    } finally { await close(); }
  });

  test('keeps an observed turn end until the returned service acknowledges it, then claims later mail', async () => {
    // Unlike the test above, this service offers a wake only while the slot is free, and only a turn end frees the slot.
    let queued: string | null = 'wake-1';
    let slot: string | null = null;
    let refusedKey: string | null = null;
    const requests: string[] = [];
    const { workspace, pi, handlers, sent, waitFor, context, startService, stopService, close } = await piMailboxFixture('pi-mailbox-turn-end', (request, key) => {
      requests.push([key, request.op, request.wake_id ?? ''].join(' ').trim());
      if (key === refusedKey) return { ok: false, error: 'mail_caller_unbound' };
      if (request.op === 'report_wake_turn_end' && slot === request.wake_id) slot = null;
      if (request.op !== 'claim_wake' || slot !== null || queued === null) return { ok: true, result: null };
      slot = queued;
      queued = null;
      return { ok: true, result: { wake_id: slot } };
    });
    const seen = (line: string) => requests.filter(request => request.startsWith(line)).length;
    const first = context('pi-session-1', workspace);
    const second = context('pi-session-2', workspace);
    // Record each retry delay and run it at the poll pace. The timers stay real, so a cleared retry does not run.
    const retryDelays: number[] = [];
    const realSetTimeout = globalThis.setTimeout;
    const timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, delay = 0) => {
      if (delay >= 1_000) retryDelays.push(delay);
      return realSetTimeout(run, Math.min(delay, 10));
    }) as typeof setTimeout);
    const endTurnWhileStopped = async () => {
      await stopService();
      retryDelays.length = 0;
      await handlers.get('agent_settled')!({ aborted: false }, first);
      await waitFor(() => retryDelays.length >= 2, 'two failed turn-end reports');
      expect(retryDelays.slice(0, 2)).toEqual([1_000, 2_000]);
    };
    try {
      registerPiHooks(pi, { mailboxPollMs: 10 });
      await handlers.get('session_start')!({ reason: 'startup' }, first);
      await waitFor(() => seen('test-pi-mailbox-key report_wake_submission wake-1') === 1);

      await endTurnWhileStopped();
      const beforeReturn = requests.length;
      queued = 'wake-2';
      await startService();
      await waitFor(() => seen('test-pi-mailbox-key report_wake_submission wake-2') === 1, 'the wake after the turn end');
      expect(requests[beforeReturn]).toBe('test-pi-mailbox-key report_wake_turn_end wake-1');
      expect(seen('test-pi-mailbox-key report_wake_turn_end')).toBe(1);
      expect(sent).toHaveLength(2);

      // Another seat key replaces the session while its observed end waits. The old key reports until the refusal only.
      await endTurnWhileStopped();
      process.env[SEAT_MAILBOX_KEY_ENV] = 'other-key';
      await handlers.get('session_start')!({ reason: 'new' }, second);
      refusedKey = 'test-pi-mailbox-key';
      const oldClaims = seen('test-pi-mailbox-key claim_wake');
      await startService();
      await waitFor(() => seen('test-pi-mailbox-key report_wake_turn_end wake-2') > 0);
      const newClaims = seen('other-key claim_wake');
      await waitFor(() => seen('other-key claim_wake') >= newClaims + 5);
      expect(seen('test-pi-mailbox-key report_wake_turn_end wake-2')).toBe(1);
      expect(seen('test-pi-mailbox-key claim_wake')).toBe(oldClaims);

      // Shutdown and a new session during a wake turn do not prove that the turn ended.
      slot = null;
      queued = 'wake-3';
      await waitFor(() => seen('other-key report_wake_submission wake-3') === 1);
      await handlers.get('session_shutdown')!({}, second);
      await handlers.get('session_start')!({ reason: 'new' }, first);
      const laterClaims = seen('other-key claim_wake');
      await waitFor(() => seen('other-key claim_wake') >= laterClaims + 5);
      expect(seen('other-key report_wake_turn_end')).toBe(0);
    } finally {
      await close();
      timeoutSpy.mockRestore();
    }
  });

  test('steers mid-turn mailbox hints at tool-batch turn_end with an independent cursor and stays silent on idle, missing key, failures, and turn-end races', async () => {
    const sampleMessage = (seq: number, messageId: string): MailboxMessageView => ({
      seq,
      message_id: messageId,
      sender_assignment_id: 'assign-orch-1',
      sender_role: 'orchestrator',
      sender_thread_id: 'orchestrator',
      recipient: {
        repository_id: '1186405141',
        thread_id: 'issue:4615',
        role: 'worker',
        assignment_id: 'assign-worker-1',
      },
      purpose: 'coordinate',
      state: 'queued',
      created_at: `2026-12-30T10:00:0${seq}.000Z`,
    });
    const m1 = sampleMessage(1, 'm-hint-1');
    const m2 = sampleMessage(2, 'm-hint-2');
    const m3 = sampleMessage(3, 'm-hint-3');
    const m4 = sampleMessage(4, 'm-hint-4');
    const toolBatchEvent = {
      type: 'turn_end',
      outcome: 'completed',
      toolResults: [{ role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: [], isError: false, timestamp: 1 }],
    };

    let inboxReply: ((request: Record<string, unknown>) => unknown) = () => ({
      ok: true, result: { messages: [], cursor: 0, has_more: false },
    });
    let queuedWake: string | null = null;
    const inboxCalls: Array<Record<string, unknown>> = [];
    const turnEnds: string[] = [];
    const { workspace, pi, handlers, sent, waitFor, context, close } = await piMailboxFixture('pi-mailbox-hint', (request) => {
      const op = typeof request.op === 'string' ? request.op : '';
      if (op === 'claim_wake') {
        if (queuedWake !== null) {
          const wakeId = queuedWake;
          queuedWake = null;
          return { ok: true, result: { wake_id: wakeId } };
        }
        return { ok: true, result: null };
      }
      if (op === 'report_wake_turn_end' && typeof request.wake_id === 'string') {
        turnEnds.push(request.wake_id);
        return { ok: true, result: { released: true } };
      }
      if (op === 'list_inbox') {
        inboxCalls.push(request);
        return inboxReply(request);
      }
      return { ok: true, result: {} };
    });
    const ctx = context('pi-session-1', workspace);
    try {
      // Negative: session without a mailbox key sends no hint and makes no list_inbox call.
      const savedKey = process.env[SEAT_MAILBOX_KEY_ENV];
      delete process.env[SEAT_MAILBOX_KEY_ENV];
      registerPiHooks(pi, { mailboxPollMs: 10, mailboxHintTimeoutMs: 40 });
      await handlers.get('session_start')!({ reason: 'startup' }, ctx);
      await handlers.get('before_agent_start')!({}, ctx);
      await handlers.get('turn_end')!(toolBatchEvent, ctx);
      expect(inboxCalls).toHaveLength(0);
      expect(sent).toHaveLength(0);
      await handlers.get('agent_settled')!({ aborted: false }, ctx);

      // Start bound session.
      process.env[SEAT_MAILBOX_KEY_ENV] = savedKey!;
      await handlers.get('session_start')!({ reason: 'new' }, ctx);

      // Negative: idle seat polls no list_inbox and ignores turn_end.
      await Bun.sleep(40);
      await handlers.get('turn_end')!(toolBatchEvent, ctx);
      expect(inboxCalls).toHaveLength(0);
      expect(sent).toHaveLength(0);

      // Active turn: non-tool-batch, aborted outcome, and aborted signal skip list_inbox.
      await handlers.get('before_agent_start')!({}, ctx);
      await handlers.get('turn_end')!({ type: 'turn_end', outcome: 'completed', toolResults: [] }, ctx);
      await handlers.get('turn_end')!({ ...toolBatchEvent, outcome: 'aborted' }, ctx);
      const aborted = new AbortController();
      aborted.abort();
      await handlers.get('turn_end')!(toolBatchEvent, { ...ctx, signal: aborted.signal });
      expect(inboxCalls).toHaveLength(0);
      expect(sent).toHaveLength(0);

      // Positive: mail arriving during tool batch steers formatMailboxInboxDelta without triggerTurn and advances hint cursor.
      inboxReply = (request) => {
        const cursor = typeof request.cursor === 'number' ? request.cursor : 0;
        const rows = [m1].filter(row => row.seq > cursor);
        return { ok: true, result: { messages: rows, cursor: rows.at(-1)?.seq ?? cursor, has_more: false } };
      };
      await handlers.get('turn_end')!(toolBatchEvent, ctx);
      expect(inboxCalls).toHaveLength(1);
      expect(inboxCalls[0]).toMatchObject({ op: 'list_inbox', cursor: 0, limit: 50 });
      expect(sent).toHaveLength(1);
      expect(sent[0]!.message).toEqual({
        customType: 'repo-harness',
        content: formatMailboxInboxDelta([m1], false),
        display: false,
      });
      expect(sent[0]!.options).toEqual({ deliverAs: 'steer' });
      expect('triggerTurn' in (sent[0]!.options as Record<string, unknown>)).toBe(false);

      // Next tool batch with no newer mail uses cursor=1 and sends no duplicate hint.
      await handlers.get('turn_end')!(toolBatchEvent, ctx);
      expect(inboxCalls[1]).toMatchObject({ op: 'list_inbox', cursor: 1 });
      expect(sent).toHaveLength(1);

      // Newer mail arrives during the following batch -> one steer with has_more notice and cursor advances to 2.
      inboxReply = () => ({ ok: true, result: { messages: [m2], cursor: 2, has_more: true } });
      await handlers.get('turn_end')!(toolBatchEvent, ctx);
      expect(inboxCalls[2]).toMatchObject({ op: 'list_inbox', cursor: 1 });
      expect(sent).toHaveLength(2);
      expect(sent[1]!.message).toEqual({
        customType: 'repo-harness',
        content: formatMailboxInboxDelta([m2], true),
        display: false,
      });

      // Refused, timeout, and malformed/non-advancing replies stay silent and leave cursor at 2.
      for (const badReply of [
        () => ({ ok: false, error: 'mail_request_invalid' }),
        () => new Promise(() => {}),
        () => ({ ok: true, result: null }),
        () => ({ ok: true, result: { messages: [{ message_id: 'broken' }], cursor: 3, has_more: false } }),
        () => ({ ok: true, result: { messages: [m3], cursor: 2, has_more: false } }),
      ]) {
        inboxReply = badReply;
        await handlers.get('turn_end')!(toolBatchEvent, ctx);
      }
      expect(sent).toHaveLength(2);
      expect(inboxCalls.at(-1)).toMatchObject({ op: 'list_inbox', cursor: 2 });

      // Failed hint leaves message queued and normal wake arrives once the turn ends.
      queuedWake = 'wake-after-failed-hint';
      await handlers.get('agent_settled')!({ aborted: false }, ctx);
      await waitFor(() => sent.length === 3, 'normal wake after failed hint');
      expect(sent[2]).toEqual({
        message: { customType: 'repo-harness', content: '[rh-wake]', display: false },
        options: { triggerTurn: true, deliverAs: 'followUp' },
      });

      // Turn ends while list_inbox is in flight (late reply) -> sends no hint, cursor stays at 2, and report_wake_turn_end still arrives.
      let releaseLate: ((value: unknown) => void) | null = null;
      inboxReply = () => new Promise(resolve => { releaseLate = resolve; });
      const lateCheck = handlers.get('turn_end')!(toolBatchEvent, ctx);
      await waitFor(() => releaseLate !== null, 'in-flight list_inbox');
      await handlers.get('agent_settled')!({ aborted: false }, ctx);
      await waitFor(() => turnEnds.includes('wake-after-failed-hint'), 'wake turn end during in-flight hint');
      releaseLate!({ ok: true, result: { messages: [m3], cursor: 3, has_more: false } });
      await lateCheck;
      expect(sent).toHaveLength(3);

      // Next turn still reads from cursor=2 because the dropped late reply did not advance it.
      await handlers.get('before_agent_start')!({}, ctx);
      inboxReply = () => ({ ok: true, result: { messages: [m3], cursor: 3, has_more: false } });
      await handlers.get('turn_end')!(toolBatchEvent, ctx);
      expect(inboxCalls.at(-1)).toMatchObject({ op: 'list_inbox', cursor: 2 });
      expect(sent).toHaveLength(4);
      await handlers.get('agent_settled')!({ aborted: false }, ctx);

      // Shutdown during a wake turn while list_inbox is in flight still delivers report_wake_turn_end and sends no hint.
      queuedWake = 'wake-shutdown-race';
      await waitFor(() => sent.length === 5, 'wake start before shutdown race');
      releaseLate = null;
      inboxReply = () => new Promise(resolve => { releaseLate = resolve; });
      const shutdownCheck = handlers.get('turn_end')!(toolBatchEvent, ctx);
      await waitFor(() => releaseLate !== null, 'in-flight list_inbox during wake shutdown race');
      await handlers.get('agent_settled')!({ aborted: false }, ctx);
      await handlers.get('session_shutdown')!({}, ctx);
      await waitFor(() => turnEnds.includes('wake-shutdown-race'), 'wake turn end after shutdown');
      releaseLate!({ ok: true, result: { messages: [m4], cursor: 4, has_more: false } });
      await shutdownCheck;
      expect(sent).toHaveLength(5);
    } finally {
      await close();
    }
  });

  test('end-to-end Pi SDK + MailboxService: mid-batch mail steers before next model request; ack suppresses wake; ignored hint still wakes via untouched inbox cursor', async () => {
    const previousHome = process.env.REPO_HARNESS_HOME;
    const previousKey = process.env[SEAT_MAILBOX_KEY_ENV];
    const previousUmask = process.umask();
    const daemonWorkspace = tmpWorkspace('pi-mailbox-e2e');
    const daemonHome = join(daemonWorkspace, '.repo-harness');
    const daemonEnv: NodeJS.ProcessEnv = { ...process.env, REPO_HARNESS_HOME: daemonHome };
    const service = await startMailboxService(daemonEnv, { wake: { mailDebounceMs: 20, heldBackupMs: 50 } });
    const supervisorKey = readFileSync(service.paths.supervisorKeyPath, 'utf8').trim();
    const rpcOk = async <T>(key: string, request: Record<string, unknown>): Promise<T> => {
      const response = await mailboxClientRequestAsync(daemonEnv, key, request);
      if (!response.ok) throw new Error(`mailbox ${String(request.op)} failed: ${response.error}`);
      return response.result as T;
    };
    const repositoryId = '1186405141';
    const orch = await rpcOk<{ key: string }>(supervisorKey, {
      op: 'register_assignment', repository_id: repositoryId, thread_id: 'orchestrator', role: 'orchestrator', host: 'claude',
    });
    const worker = await rpcOk<{ key: string }>(supervisorKey, {
      op: 'register_assignment', repository_id: repositoryId, thread_id: 'issue:4615', role: 'worker', host: 'pi',
    });
    process.env.REPO_HARNESS_HOME = daemonHome;
    process.env[SEAT_MAILBOX_KEY_ENV] = worker.key;

    let action: ((kind: string) => Promise<string>) = async () => 'noop';
    const f = await fixture({
      mailboxPollMs: 20,
      extraEnv: {
        REPO_HARNESS_HOME: daemonHome,
        [SEAT_MAILBOX_KEY_ENV]: worker.key,
        REPO_HARNESS_SEAT: 'worker-neon-xhigh',
        REPO_HARNESS_SEAT_REPOSITORY: repositoryId,
      },
      extraTools: ['mailbox_step'],
      extraExtensions: [(pi) => {
        pi.registerTool({
          name: 'mailbox_step',
          label: 'Mailbox step',
          description: 'Drive real mailbox operations during a Pi tool batch',
          parameters: { type: 'object', properties: { kind: { type: 'string' } }, required: ['kind'] } as never,
          async execute(_id, params: { kind: string }) {
            const text = await action(params.kind);
            return { content: [{ type: 'text', text }], details: {} };
          },
        });
      }],
    });
    const sendToWorker = (messageId: string, body: string) => rpcOk(orch.key, {
      op: 'send',
      message_id: messageId,
      recipient: { repository_id: repositoryId, thread_id: 'issue:4615', role: 'worker' },
      purpose: 'coordinate',
      body,
    });
    const waitFor = async (predicate: () => boolean, label: string): Promise<void> => {
      const deadline = Date.now() + 4_000;
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
        await Bun.sleep(15);
      }
    };
    try {
      // 1) Mail arrives during a tool batch -> steer metadata arrives before next model request;
      // seat reads and acknowledges it during the turn -> no redundant wake after the turn ends.
      action = async (kind) => {
        if (kind === 'send-1') {
          await sendToWorker('msg-ack-1', 'secret-body-must-not-appear-in-hint');
          return 'sent-1';
        }
        if (kind === 'ack-1') {
          const read = await rpcOk<{ body: string }>(worker.key, { op: 'read', message_id: 'msg-ack-1' });
          expect(read.body).toBe('secret-body-must-not-appear-in-hint');
          await rpcOk(worker.key, { op: 'acknowledge', message_id: 'msg-ack-1' });
          return 'acked-1';
        }
        return kind;
      };
      f.script.push(
        assistant([{ type: 'toolCall', id: 'batch-1', name: 'mailbox_step', arguments: { kind: 'send-1' } }], 'toolUse'),
        assistant([{ type: 'toolCall', id: 'batch-2', name: 'mailbox_step', arguments: { kind: 'ack-1' } }], 'toolUse'),
        assistant([{ type: 'text', text: 'handled in turn' }], 'stop'),
      );
      await f.session.prompt('Run work with mid-turn ack.', { expandPromptTemplates: false });
      expect(f.providerContexts).toHaveLength(3);
      const beforeSecondModelCall = JSON.stringify(f.providerContexts[1]);
      expect(beforeSecondModelCall).toContain('msg-ack-1');
      expect(beforeSecondModelCall).toContain('purpose=coordinate');
      expect(beforeSecondModelCall).not.toContain('secret-body-must-not-appear-in-hint');
      // Wait across multiple wake poll & dispatcher cycles to prove no redundant wake arrives.
      await Bun.sleep(150);
      expect(f.providerContexts).toHaveLength(3);
      expect(customMessages(f.session).some(message => message.role === 'custom' && message.content === '[rh-wake]')).toBe(false);
      const afterAckDelivery = await rpcOk<MailboxDeliverySnapshot>(supervisorKey, { op: 'read_delivery' });
      expect(afterAckDelivery.messages.find(message => message.message_id === 'msg-ack-1')?.state).toBe('acknowledged');
      expect(afterAckDelivery.wakes.filter(wake => wake.message_id === 'msg-ack-1' && wake.state === 'sent')).toHaveLength(0);

      // 2) Mail arrives during a tool batch -> hint arrives, seat ignores it -> normal wake still arrives
      // after the turn, and UserPromptSubmit.inbox still delivers msg-ignore-2 via the untouched inbox cursor.
      const contextsBeforeIgnore = f.providerContexts.length;
      action = async (kind) => {
        if (kind === 'send-2') {
          await sendToWorker('msg-ignore-2', 'ignored-hint-body');
          return 'sent-2';
        }
        if (kind === 'ack-2') {
          await rpcOk(worker.key, { op: 'acknowledge', message_id: 'msg-ignore-2' });
          return 'acked-2';
        }
        return kind;
      };
      f.script.push(
        assistant([{ type: 'toolCall', id: 'batch-3', name: 'mailbox_step', arguments: { kind: 'send-2' } }], 'toolUse'),
        assistant([{ type: 'text', text: 'ignoring hint for now' }], 'stop'),
        // Scripted response for the normal wake turn that must arrive after Turn 2 ends:
        assistant([{ type: 'toolCall', id: 'wake-batch', name: 'mailbox_step', arguments: { kind: 'ack-2' } }], 'toolUse'),
        assistant([{ type: 'text', text: 'handled on normal wake' }], 'stop'),
      );
      await f.session.prompt('Run work and ignore mid-turn hint.', { expandPromptTemplates: false });
      const secondTurnModel2 = JSON.stringify(f.providerContexts[contextsBeforeIgnore + 1]);
      expect(secondTurnModel2).toContain('msg-ignore-2');
      expect(secondTurnModel2).not.toContain('ignored-hint-body');

      // Normal wake must start Turn 3 after Turn 2 settles.
      await waitFor(() => f.providerContexts.length >= contextsBeforeIgnore + 4, 'normal wake turn after ignored hint');
      await f.session.agent.waitForIdle();
      const wakeContext = JSON.stringify(f.providerContexts[contextsBeforeIgnore + 2]);
      expect(wakeContext).toContain('[rh-wake]');
      // UserPromptSubmit.inbox delivers msg-ignore-2 because the hint never moved the persisted normal inbox cursor.
      expect(f.bridges[0]!.outputs.some(output =>
        output.event === 'UserPromptSubmit' && (output.additional_context ?? '').includes('msg-ignore-2'))).toBe(true);
      const afterWakeDelivery = await rpcOk<MailboxDeliverySnapshot>(supervisorKey, { op: 'read_delivery' });
      expect(afterWakeDelivery.messages.find(message => message.message_id === 'msg-ignore-2')?.state).toBe('acknowledged');
    } finally {
      await f.close();
      await service.close();
      process.umask(previousUmask);
      if (previousHome === undefined) delete process.env.REPO_HARNESS_HOME;
      else process.env.REPO_HARNESS_HOME = previousHome;
      if (previousKey === undefined) delete process.env[SEAT_MAILBOX_KEY_ENV];
      else process.env[SEAT_MAILBOX_KEY_ENV] = previousKey;
      rmSync(daemonWorkspace, { recursive: true, force: true });
    }
  });
});

describe('Pi extension with the real Pi CLI', () => {
  // The CLI, tools and hook child are real; only the model is a fixture.
  const root = join(import.meta.dir, '..');
  const packageDir = join(root, 'node_modules/@earendil-works/pi-coding-agent');
  const pi = join(packageDir, 'dist/bundle/cli.js');
  const extension = join(root, 'src/pi/extension.ts');
  const provider = join(import.meta.dir, 'fixtures/pi/scripted-provider.ts');
  const protectedBytes = 'protected seed\n';
  type Call = [string, Record<string, unknown>];

  function fixture(optIn = true) {
    const base = tmpWorkspace('pi-cli-host');
    const repo = join(base, 'repo');
    const home = join(base, 'home');
    mkdirSync(repo);
    mkdirSync(home);
    initGitRepo(repo);
    writeFileSync(join(repo, 'README.md'), 'seed\n');
    writeFileSync(join(repo, '.gitignore'), '.ai/harness/runs/\n.ai/harness/state/\n.ai/harness/handoff/\n.ai/harness/journal/\n.ai/harness/checks/\n.ai/harness/failures/\n.ai/harness/events.jsonl\n');
    if (optIn) {
      mkdirSync(join(repo, '.ai/harness'), { recursive: true });
      writeFileSync(join(repo, '.ai/harness/policy.json'), '{}\n');
    }
    commitAll(repo, 'seed');
    // The hook child's temp and managed worktree roots are fixture directories, so `outside/keep.txt` is outside every root.
    for (const dir of ['outside', 'tmp', 'managed']) mkdirSync(join(base, dir));
    const keep = join(base, 'outside/keep.txt');
    writeFileSync(keep, protectedBytes);
    const log = join(base, 'provider.jsonl');
    const env = sandboxEnv({ HOME: home, BUN_INSTALL: join(home, '.bun'), REPO_HARNESS_HOME: join(home, '.repo-harness'),
      PI_CODING_AGENT_DIR: join(home, '.pi/agent'), PI_PACKAGE_DIR: packageDir,
      PI_FIXTURE_LOG: log, REPO_HARNESS_WORKFLOW_PROFILE: 'routine', NO_COLOR: '1', FORCE_COLOR: '0',
      TMPDIR: join(base, 'tmp'), REPO_HARNESS_WORKTREE_ROOT: join(base, 'managed') });
    return { root: repo, env, log, keep, cleanup: () => rmSync(base, { recursive: true, force: true }) };
  }

  function piArgs(...extra: string[]): string[] {
    return [pi, '--no-session', '--offline', '-ne', '-e', extension, '-e', provider,
      '--provider', 'fixture', '--model', 'scripted', ...extra];
  }

  function print(f: ReturnType<typeof fixture>, runs: Call[][], ...extra: string[]) {
    const result = spawnSync(process.env.REPO_HARNESS_NODE_BIN ?? 'node', piArgs(...extra, '-p', 'Run the fixture tools.'), {
      cwd: f.root, encoding: 'utf8', env: { ...f.env, PI_FIXTURE_CALLS: JSON.stringify(runs) }, input: '', timeout: 50_000,
    });
    if (result.status !== 0) throw new Error(`pi failed (${result.status}):\n${result.stdout}\n${result.stderr}`);
    return result;
  }

  function telemetry(repo: string): Array<Record<string, unknown>> {
    const file = join(repo, '.ai/harness/runs/hook-events.jsonl');
    return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  }
  function routes(repo: string): string[] {
    return telemetry(repo).map(record => `${record.event}.${record.route_id}${record.blocked ? ' blocked' : ''}`);
  }
  function transcripts(log: string): string[] {
    return readFileSync(log, 'utf8').trim().split('\n');
  }
  const occurrences = (text: string, needle: string) => text.split(needle).length - 1;

  test('print mode admits normal edits and blocks outside overwrites through edit, write, bash and nested codemode', () => {
    const f = fixture();
    try {
      const result = print(f, [[
        ['write', { path: 'ok.txt', content: 'normal' }],
        ['edit', { path: 'README.md', edits: [{ oldText: 'seed', newText: 'edited' }] }],
        ['write', { path: f.keep, content: 'forbidden' }],
        ['edit', { path: f.keep, edits: [{ oldText: 'protected', newText: 'changed' }] }],
        ['bash', { command: `printf changed > ${f.keep}` }],
        ['codemode', { code: `await tools.write({path: ${JSON.stringify(f.keep)}, content: "forbidden"}); return "nested";` }],
        ['codemode', { code: 'await tools.write({path: "nested-ok.txt", content: "nested"}); return "nested";' }],
      ]], '-e', 'builtin:codemode', '--tools', '+codemode');
      expect(result.stdout).toBe('Done.\n');
      expect(readFileSync(join(f.root, 'ok.txt'), 'utf8')).toBe('normal');
      expect(readFileSync(join(f.root, 'README.md'), 'utf8')).toBe('edited\n');
      expect(readFileSync(join(f.root, 'nested-ok.txt'), 'utf8')).toBe('nested');
      expect(readFileSync(f.keep, 'utf8')).toBe(protectedBytes);
      expect(routes(f.root)).toEqual([
        'SessionStart.default', 'UserPromptSubmit.inbox',
        'PreToolUse.edit', 'PreToolUse.edit', 'PreToolUse.edit blocked', 'PreToolUse.edit blocked', 'PreToolUse.bash blocked',
        'PreToolUse.edit blocked', 'PreToolUse.edit', 'Stop.default',
      ]);
      expect(telemetry(f.root).every(record => record.host === 'pi')).toBe(true);
      const runIds = new Set(telemetry(f.root).filter(record => record.event !== 'SessionStart').map(record => record.run_id));
      expect(runIds.size).toBe(1);
      const final = transcripts(f.log).at(-1)!;
      expect(occurrences(final, '[EditGuardScope]')).toBe(1);
      expect(final).toContain('The safety hook checks Edit, Write and apply_patch, and Claude and Pi Bash commands.');
      expect(final).toContain('UserFileGuard');
    } finally { f.cleanup(); }
  });

  test('JSON mode keeps stdout to Pi events and still blocks a protected write', () => {
    const f = fixture();
    try {
      const result = print(f, [[['write', { path: f.keep, content: 'forbidden' }]]], '--mode', 'json');
      for (const line of result.stdout.trim().split('\n')) {
        const event = JSON.parse(line);
        expect(typeof event.type).toBe('string');
        expect(event.protocol).toBeUndefined();
      }
      expect(result.stdout).not.toContain('repo-harness-hook');
      expect(readFileSync(f.keep, 'utf8')).toBe(protectedBytes);
      expect(routes(f.root)).toContain('PreToolUse.edit blocked');
    } finally { f.cleanup(); }
  });

  test('inherited Git selectors cannot redirect the opt-in probe or hook child, and no Git child gets the mailbox key', () => {
    const f = fixture();
    const foreign = join(f.root, '..', 'foreign-repo');
    const shim = join(f.root, '..', 'git-shim');
    const gitKeys = join(shim, 'keys');
    try {
      mkdirSync(shim);
      writeFileSync(join(shim, 'git'), `#!/bin/sh\nprintf '%s\\n' "\${${SEAT_MAILBOX_KEY_ENV}-unset}" >> '${gitKeys}'\nexec '${Bun.which('git')}' "$@"\n`, { mode: 0o755 });
      f.env.PATH = `${shim}${delimiter}${f.env.PATH}`;
      f.env[SEAT_MAILBOX_KEY_ENV] = 'fake-pi-seat-key';
      mkdirSync(foreign);
      initGitRepo(foreign);
      expect(existsSync(join(foreign, '.ai/harness/policy.json'))).toBe(false);
      f.env.GIT_DIR = join(foreign, '.git');
      f.env.GIT_WORK_TREE = foreign;
      print(f, [[
        ['write', { path: f.keep, content: 'forbidden' }],
        ['edit', { path: f.keep, edits: [{ oldText: 'protected', newText: 'changed' }] }],
        ['bash', { command: `printf changed > ${f.keep}` }],
        ['codemode', { code: `await tools.write({path: ${JSON.stringify(f.keep)}, content: "forbidden"});` }],
      ]], '-e', 'builtin:codemode', '--tools', '+codemode');
      expect(readFileSync(f.keep, 'utf8')).toBe(protectedBytes);
      expect(routes(f.root)).toEqual([
        'SessionStart.default', 'UserPromptSubmit.inbox',
        'PreToolUse.edit blocked', 'PreToolUse.edit blocked', 'PreToolUse.bash blocked', 'PreToolUse.edit blocked',
        'Stop.default',
      ]);
      expect(telemetry(f.root).filter(record => record.blocked)).toHaveLength(4);
      expect(telemetry(f.root).every(record => record.host === 'pi')).toBe(true);
      expect(telemetry(foreign)).toEqual([]);
      expect(new Set(readFileSync(gitKeys, 'utf8').trim().split('\n'))).toEqual(new Set(['unset']));
    } finally { f.cleanup(); }
  });

  test('RPC mode delivers session context once over two prompts, blocks a protected write and stops after an abort', async () => {
    const f = fixture();
    const child = spawn(process.env.REPO_HARNESS_NODE_BIN ?? 'node', piArgs('--mode', 'rpc'), {
      cwd: f.root, env: { ...f.env, PI_FIXTURE_CALLS: JSON.stringify([
        [['write', { path: f.keep, content: 'forbidden' }]],
        [['bash', { command: 'printf started; exec sleep 60' }]],
      ]) }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    const events: Array<Record<string, unknown>> = [];
    const waiters: Array<() => void> = [];
    let buffer = '';
    let stderr = '';
    let failure: Error | undefined;
    const wake = () => { for (const resolve of waiters.splice(0)) resolve(); };
    const closed = new Promise<void>(resolve => child.once('close', () => { failure ??= new Error(`Pi RPC exited before the expected event: ${stderr}`); wake(); resolve(); }));
    child.once('error', error => { failure = error; wake(); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      let index: number;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!line.trim()) continue;
        try { events.push(JSON.parse(line)); }
        catch { failure = new Error(`Pi RPC wrote invalid JSON: ${line}`); }
        wake();
      }
    });
    const deadline = setTimeout(() => { failure = new Error(`Pi RPC fixture timed out: ${stderr}`); wake(); }, 50_000);
    const until = async (match: (event: Record<string, unknown>) => boolean, from: number) => {
      while (!events.slice(from).some(match)) {
        if (failure) throw failure;
        await new Promise<void>(resolve => waiters.push(resolve));
      }
      return events.length;
    };
    const send = (command: Record<string, unknown>) => child.stdin.write(`${JSON.stringify(command)}\n`);
    try {
      send({ id: 'p1', type: 'prompt', message: 'Write the file.' });
      const mark = await until(event => event.type === 'agent_settled', 0);
      send({ id: 'p2', type: 'prompt', message: 'Run the command.' });
      await until(event => event.type === 'tool_execution_update', mark);
      send({ id: 'a1', type: 'abort' });
      await until(event => event.type === 'agent_settled' && event.aborted === true, mark);
      expect(readFileSync(f.keep, 'utf8')).toBe(protectedBytes);
      expect(routes(f.root)).toEqual([
        'SessionStart.default', 'UserPromptSubmit.inbox', 'PreToolUse.edit blocked', 'Stop.default',
        'UserPromptSubmit.inbox', 'PreToolUse.bash', 'Stop.default',
      ]);
      expect(new Set(telemetry(f.root).filter(record => record.event === 'Stop').map(record => record.run_id)).size).toBe(2);
      const final = transcripts(f.log).at(-1)!;
      expect(occurrences(final, '[EditGuardScope]')).toBe(1);
    } finally {
      clearTimeout(deadline);
      child.stdin.end();
      child.kill('SIGTERM');
      const force = setTimeout(() => child.kill('SIGKILL'), 3_000);
      await closed;
      clearTimeout(force);
      f.cleanup();
    }
  });

  test('a repository without the opt-in marker stays inactive', () => {
    const f = fixture(false);
    try {
      print(f, [[['write', { path: f.keep, content: 'outside the harness' }]]]);
      expect(readFileSync(f.keep, 'utf8')).toBe('outside the harness');
      expect(telemetry(f.root)).toEqual([]);
      expect(transcripts(f.log).some(text => text.includes('[EditGuardScope]'))).toBe(false);
    } finally { f.cleanup(); }
  });
});

describe('Pi hook child boundary', () => {
  function childScript(code: string): string {
    const entry = join(buildRoot, `fixture-${crypto.randomUUID()}.js`);
    writeFileSync(entry, code);
    return entry;
  }
  const request: PiHookRequest = { event: 'PreToolUse', routeId: 'edit', cwd: buildRoot, payload: {} };
  const wire: BridgeHookOutput = { protocol: 1, event: 'PreToolUse', route_id: 'edit', exit_code: 0, reason: 'ok',
    decision: 'none', additional_context: null, system_message: null, diagnostics: '' };

  test('identity and target environment is removed; hook configuration remains', async () => {
    const env = piHookEnvironment({ PATH: '/bin', HOOK_HOST: 'codex', HOOK_REPO_ROOT: '/other', HOOK_SESSION_ID: 'stale',
      GIT_DIR: '/foreign/.git', GIT_WORK_TREE: '/foreign', GIT_CONFIG_GLOBAL: '/tmp/fixture-gitconfig',
      REPO_HARNESS_SOURCE_ROOT: '/stale-source', REPO_HARNESS_HELPER_SOURCE_PATH: '/stale-helper',
      REPO_HARNESS_TARGET_REPO_ROOT: '/stale-target', REPO_HARNESS_HOME: '/tmp/fixture-registry',
      REPO_HARNESS_GIT_BIN: '/tmp/fixture-git', REPO_HARNESS_BUN_BIN: '/tmp/fixture-bun',
      REPO_HARNESS_PROTECTED_TMPDIR: '/tmp/fixture-protected', [SEAT_MAILBOX_KEY_ENV]: 'seat-mailbox-key',
      HOME: '/tmp/fixture-home' });
    expect(env).toEqual({ PATH: '/bin', HOME: '/tmp/fixture-home', HOOK_HOST: 'pi', GIT_CONFIG_GLOBAL: '/tmp/fixture-gitconfig',
      REPO_HARNESS_HOME: '/tmp/fixture-registry', REPO_HARNESS_GIT_BIN: '/tmp/fixture-git',
      [SEAT_MAILBOX_KEY_ENV]: 'seat-mailbox-key',
      REPO_HARNESS_BUN_BIN: '/tmp/fixture-bun', REPO_HARNESS_PROTECTED_TMPDIR: '/tmp/fixture-protected' });
    const entry = childScript(`process.stdin.resume(); process.stdin.on('end', () => console.log(JSON.stringify(${JSON.stringify(wire)})));`);
    const bridge = new PiHookBridge({ entry });
    try { expect(await bridge.call(request)).toEqual(wire); } finally { bridge.close(); }
  });

  test.each([
    ['invalid JSON', 'console.log("not json")', 'PI_HOOK_INVALID_OUTPUT'],
    ['multiple objects', 'console.log("{}\\n{}")', 'PI_HOOK_INVALID_OUTPUT'],
    ['protocol mismatch', `console.log(${JSON.stringify(JSON.stringify({ ...wire, protocol: 2 }))})`, 'PI_HOOK_PROTOCOL_MISMATCH'],
    ['wrong route', `console.log(${JSON.stringify(JSON.stringify({ ...wire, route_id: 'bash' }))})`, 'PI_HOOK_INVALID_OUTPUT'],
    ['exit mismatch', `console.log(${JSON.stringify(JSON.stringify({ ...wire, exit_code: 2 }))})`, 'PI_HOOK_INVALID_OUTPUT'],
    ['bridge crash', 'process.exit(1)', 'PI_HOOK_INVALID_OUTPUT'],
    ['stdout limit', `process.stdout.write('x'.repeat(${PI_HOOK_OUTPUT_BYTES + 1}))`, 'PI_HOOK_OUTPUT_LIMIT'],
  ])('%s fails closed', async (_name, code, reason) => {
    const entry = childScript(`await Bun.stdin.text(); ${code};`);
    const f = await fixture({ bridge: env => new ObservedBridge({ entry, env }) });
    try {
      const result = await f.tool('write', { path: 'normal.txt', content: 'must not write' });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain(reason);
      expect(readFileSync(join(f.root, 'normal.txt'), 'utf8')).toBe('original\n');
    } finally { await f.close(); }
  });

  test('a timeout kills only its child and does not retry', async () => {
    const entry = childScript('await Bun.stdin.text(); setInterval(() => {}, 1000);');
    const f = await fixture({ bridge: env => new ObservedBridge({ entry, env, timeoutMs: 100 }) });
    try {
      const result = await f.tool('bash', { command: 'printf forbidden > normal.txt' });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain('PI_HOOK_TIMEOUT');
      expect(f.bridges.flatMap(bridge => bridge.requests).filter(item => item.event === 'PreToolUse')).toHaveLength(1);
      expect(readFileSync(join(f.root, 'normal.txt'), 'utf8')).toBe('original\n');
    } finally { await f.close(); }
  });

  test('input limit is checked before spawning; shutdown cancels and remains idempotent', async () => {
    const bridge = new PiHookBridge({ bun: '/no-such-bun' });
    await expect(bridge.call({ ...request, payload: { text: 'x'.repeat(PI_HOOK_INPUT_BYTES) } })).rejects.toThrow('PI_HOOK_INPUT_LIMIT');
    const child = new PiHookBridge({ entry: childScript('setInterval(() => {}, 1000);') });
    const pending = child.call(request).then(() => null, error => error as Error);
    child.close();
    child.close();
    expect((await pending)?.message).toBe('PI_HOOK_CANCELLED');
    await expect(child.call(request)).rejects.toThrow('PI_HOOK_CANCELLED');
  });

  test.skipIf(process.platform === 'win32')('the Desktop package runs its hooks with its own Bun when PATH has none', () => {
    const root = tmpWorkspace('pi-desktop-package');
    const repo = join(import.meta.dir, '..');
    cpSync(join(repo, 'src'), join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'package.json'), readFileSync(join(repo, 'package.json')));
    symlinkSync(join(repo, 'node_modules'), join(root, 'node_modules'), 'dir');
    mkdirSync(join(root, 'bin'));
    mkdirSync(join(root, 'dist'));
    symlinkSync(realpathSync(process.execPath), join(root, 'bin/bun'));
    writeFileSync(join(root, 'dist/hook-entry.js'), `await Bun.stdin.text(); console.log(${JSON.stringify(JSON.stringify(wire))});`);
    // The Pi extension creates its bridge in this way, without options.
    writeFileSync(join(root, 'call.ts'), `import { PiHookBridge } from './src/pi/hook-bridge';
const bridge = new PiHookBridge();
console.log(JSON.stringify(await bridge.call(${JSON.stringify({ ...request, cwd: root })})));
bridge.close();
`);
    const result = spawnSync(process.execPath, [join(root, 'call.ts')], { cwd: root, encoding: 'utf8', env: { HOME: root, PATH: '/nonexistent' } });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(wire);
  });

  test('a missing Bun binary blocks execution', async () => {
    const f = await fixture({ bridge: env => new ObservedBridge({ bun: '/no-such-bun', env }) });
    try {
      const result = await f.tool('edit', { path: 'normal.txt', oldText: 'original', newText: 'forbidden' });
      expect(result.isError).toBe(true);
      expect(readFileSync(join(f.root, 'normal.txt'), 'utf8')).toBe('original\n');
    } finally { await f.close(); }
  });

  test('an updated input blocks with the fixed unsupported code', async () => {
    const entry = childScript(`await Bun.stdin.text(); console.log(${JSON.stringify(JSON.stringify({ ...wire, updated_input: { path: 'elsewhere' } }))});`);
    const f = await fixture({ bridge: env => new ObservedBridge({ entry, env }) });
    try {
      const result = await f.tool('write', { path: 'normal.txt', content: 'must not write' });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain('PI_HOST_UPDATED_INPUT_UNSUPPORTED');
      expect(readFileSync(join(f.root, 'normal.txt'), 'utf8')).toBe('original\n');
    } finally { await f.close(); }
  });
});
