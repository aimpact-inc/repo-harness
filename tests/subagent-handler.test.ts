import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { runReturnChannel } from '../src/cli/hook/return-channel';
import {
  appendStandingOrders,
  resolveStandingOrdersBlock,
  STANDING_ORDERS_MARKER,
  STANDING_ORDERS_MAX_BYTES,
} from '../src/cli/hook/standing-orders-context';
import {
  runSubagentContext,
} from '../src/cli/hook/subagent-context';
import { type HookPayload } from '../src/cli/hook/hook-input';
import { HOST_RENDERERS } from '../src/cli/hook/hook-protocol';
import type { HookHandlerResult } from '../src/cli/hook/handler-contract';
import type { RouteHost, RouteId } from '../src/cli/hook/route-registry';
import { runHook } from '../src/cli/hook/runtime';

type SubagentEvent = 'PreToolUse' | 'SubagentStart';

const SUBAGENT_ROUTE: Readonly<Record<SubagentEvent, RouteId>> = {
  PreToolUse: 'subagent',
  SubagentStart: 'context',
};

/**
 * Runs the route's typed handler with the identity the runtime derives (host
 * from HOOK_HOST, ids from the payload) and renders it through the host table.
 * The default env is a Claude host, as the runtime sees it without Codex.
 */
function invokeSubagent(opts: {
  readonly event: SubagentEvent;
  readonly repoRoot: string;
  readonly payload: HookPayload;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => Date;
}) {
  const env = opts.env ?? { ...process.env, HOOK_HOST: 'claude' };
  const host = env.HOOK_HOST;
  if (host !== 'claude' && host !== 'codex') throw new Error(`invokeSubagent needs HOOK_HOST, got ${String(host)}`);
  const result: HookHandlerResult = opts.event === 'PreToolUse'
    ? runReturnChannel({ repoRoot: opts.repoRoot, payload: opts.payload })
    : runSubagentContext({ repoRoot: opts.repoRoot });
  const rendered = HOST_RENDERERS[host]({
    event: opts.event,
    routeId: SUBAGENT_ROUTE[opts.event],
    repoRoot: opts.repoRoot,
    exitCode: result.exitCode,
    reason: result.reason ?? 'ok',
    permission: result.permission,
    additionalContext: result.additionalContext ?? null,
    diagnostics: result.diagnostics ?? '',
  });
  return { ...result, stdout: rendered.stdout, stderr: rendered.stderr };
}

/** A real git repository, so Effective State resolves exactly as it does under the runtime. */
function tempRepo(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'repo-harness-subagent-handler-')));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  return root;
}

/** A plain directory outside any repository. */
function tempDir(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), 'repo-harness-subagent-outside-')));
}

function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

function codexEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { ...process.env, HOOK_HOST: 'codex', ...overrides };
}

function jsonResult(stdout: string): Record<string, unknown> {
  return JSON.parse(stdout) as Record<string, unknown>;
}

function startSubagent(
  repoRoot: string,
  payload: Record<string, unknown>,
  env: NodeJS.ProcessEnv = codexEnv(),
) {
  return invokeSubagent({
    event: 'SubagentStart',
    repoRoot,
    env,
    payload: { hook_event_name: 'SubagentStart', ...payload },
  });
}

function additionalContext(stdout: string): string {
  return ((jsonResult(stdout).hookSpecificOutput as Record<string, unknown>).additionalContext as string);
}

describe('standing-orders register', () => {
  function writeOrders(root: string, content: string): void {
    mkdirSync(join(root, '.ai/harness'), { recursive: true });
    writeFileSync(join(root, '.ai/harness/standing-orders.md'), content);
  }

  test('preserves valid text, spaces, CRLF and a final newline verbatim', () => {
    const root = tempDir();
    try {
      const content = Array.from({ length: 12 }, (_, index) => `${index + 1}. Keep constraint ${index + 1}.  `).join('\r\n') + '\r\n';
      writeOrders(root, content);
      expect(resolveStandingOrdersBlock(root)).toBe(`${STANDING_ORDERS_MARKER}\n${content}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.each([
    '', ' \r\n', '# Standing orders\n1. Keep scope.', '0. Keep scope.',
    '2. Keep scope.', '01. Keep scope.', '1. ', '1.\tKeep scope.',
    '1. Keep scope.\n3. Run checks.', '1. Keep scope.\n1. Run checks.',
    '1. Keep scope.\n\n2. Run checks.', '1. Keep scope.\n2. Run checks.\n1. Stop.',
    '1. Keep scope.\n\n',
    `1. ${'x'.repeat(2000)}\n3. Invalid beyond the cap.`,
  ])('omits empty or invalid input', (content) => {
    const root = tempDir();
    try {
      writeOrders(root, content);
      expect(resolveStandingOrdersBlock(root)).toBeNull();
      expect(appendStandingOrders(root, 'child context')).toBe('child context');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('missing files and read errors add no block', () => {
    const root = tempDir();
    try {
      expect(resolveStandingOrdersBlock(root)).toBeNull();
      mkdirSync(join(root, '.ai/harness/standing-orders.md'), { recursive: true });
      expect(resolveStandingOrdersBlock(root)).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('caps the whole block, including its marker and truncation line', () => {
    const root = tempDir();
    try {
      const content = `1. ${'x'.repeat(1500 - Buffer.byteLength(`${STANDING_ORDERS_MARKER}\n1. `))}`;
      writeOrders(root, content);
      expect(resolveStandingOrdersBlock(root)).toBe(`${STANDING_ORDERS_MARKER}\n${content}`);
      writeOrders(root, content + 'x');
      const block = resolveStandingOrdersBlock(root)!;
      const suffix = '\n... (truncated; read .ai/harness/standing-orders.md)';
      expect(Buffer.byteLength(block)).toBe(1500);
      expect(STANDING_ORDERS_MAX_BYTES).toBe(1500);
      expect(block.endsWith(suffix)).toBe(true);
      expect(`${STANDING_ORDERS_MARKER}\n${content}x`.startsWith(block.slice(0, -suffix.length))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.each(['界', '🧭'])('truncates %s only at a complete UTF-8 character', (character) => {
    const root = tempDir();
    try {
      const suffix = '\n... (truncated; read .ai/harness/standing-orders.md)';
      for (let offset = 0; offset < Buffer.byteLength(character); offset += 1) {
        const content = `1. ${'x'.repeat(offset)}${character.repeat(800)}`;
        writeOrders(root, content);
        const block = resolveStandingOrdersBlock(root)!;
        expect(Buffer.byteLength(block)).toBeLessThanOrEqual(1500);
        expect(block.endsWith(suffix)).toBe(true);
        expect(block).not.toContain('\uFFFD');
        expect(`${STANDING_ORDERS_MARKER}\n${content}`.startsWith(block.slice(0, -suffix.length))).toBe(true);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('appends once and preserves a marker already in the target context', () => {
    const root = tempDir();
    try {
      writeOrders(root, '1. Keep scope.');
      const first = appendStandingOrders(root, 'child context');
      expect(first).toBe(`child context\n\n${STANDING_ORDERS_MARKER}\n1. Keep scope.`);
      expect(appendStandingOrders(root, first)).toBe(first);
      const inherited = `parent context\n${STANDING_ORDERS_MARKER}\n1. Keep inherited scope.`;
      expect(appendStandingOrders(root, inherited)).toBe(inherited);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.each([null, '', '2. Invalid first number.', '1. Keep scope.\n2. Run checks.\n'])('both host envelopes handle register %j without sprint state', (content) => {
    const root = tempRepo();
    try {
      if (content !== null) writeOrders(root, content);
      const claude = invokeSubagent({
        event: 'PreToolUse', repoRoot: root,
        payload: { tool_name: 'Agent', tool_input: { prompt: 'Inspect.', description: 'Scoped task' } },
      });
      const codex = startSubagent(root, { agent_type: 'default', model: 'gpt-x', agent_id: 'orders-child', turn_id: 'orders-turn' });
      const updated = jsonResult(claude.stdout).hookSpecificOutput as Record<string, unknown>;
      const prompt = String((updated.updatedInput as Record<string, unknown>).prompt);
      const context = additionalContext(codex.stdout);
      expect(claude.exitCode).toBe(0);
      expect(codex.exitCode).toBe(0);
      expect(claude.stderr).toBe('');
      expect(codex.stderr).toBe('');
      expect((updated.updatedInput as Record<string, unknown>).description).toBe('Scoped task');
      for (const text of [prompt, context]) {
        expect(occurrences(text, STANDING_ORDERS_MARKER)).toBe(content?.startsWith('1.') ? 1 : 0);
        if (content?.startsWith('1.')) expect(text).toContain(`${STANDING_ORDERS_MARKER}\n${content}`);
      }
      if (content?.startsWith('1.')) {
        const returnChannel = prompt.indexOf('[repo-harness:return-channel]');
        const standingOrders = prompt.indexOf(STANDING_ORDERS_MARKER);
        expect(returnChannel).toBeGreaterThanOrEqual(0);
        expect(standingOrders).toBeGreaterThanOrEqual(0);
        expect(returnChannel).toBeLessThan(standingOrders);
      }
      expect(invokeSubagent({
        event: 'PreToolUse', repoRoot: root,
        payload: { tool_name: 'Agent', tool_input: { prompt } },
      }).stdout).toBe('');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('typed subagent hook handlers', () => {
  test('the return channel stamps Agent prompts once and ignores SendUserMessage', () => {
    const repoRoot = tempRepo();
    try {
      const spawn = invokeSubagent({
        event: 'PreToolUse',
        repoRoot,
        payload: {
          hook_event_name: 'PreToolUse',
          tool_name: 'Agent',
          tool_input: { description: 'Explore repo', prompt: 'Write the report.' },
        },
      });
      expect(spawn.exitCode).toBe(0);
      const spawnOutput = jsonResult(spawn.stdout);
      const specific = spawnOutput.hookSpecificOutput as Record<string, unknown>;
      expect(specific.permissionDecision).toBe('allow');
      const updated = specific.updatedInput as Record<string, unknown>;
      expect(updated.description).toBe('Explore repo');
      expect(updated.prompt).toContain('[repo-harness:return-channel]');
      expect(updated.prompt).toContain('final text');

      const idempotent = invokeSubagent({
        event: 'PreToolUse',
        repoRoot,
        payload: { tool_name: 'Agent', tool_input: { prompt: updated.prompt } },
      });
      expect(idempotent.stdout).toBe('');
      expect(invokeSubagent({ event: 'PreToolUse', repoRoot, payload: { tool_name: 'Task', tool_input: { prompt: 'inspect' } } }).stdout).toBe('');

      // Every Agent prompt already carries the return contract, so the
      // SendUserMessage tool gets no second copy of it.
      const subagentMessage = invokeSubagent({
        event: 'PreToolUse',
        repoRoot,
        payload: { tool_name: 'SendUserMessage', agent_id: 'agent-a', tool_input: { message: 'report' } },
      });
      expect(subagentMessage).toMatchObject({ exitCode: 0, stdout: '' });
      expect(subagentMessage.additionalContext).toBeUndefined();

      const mainLoop = invokeSubagent({
        event: 'PreToolUse',
        repoRoot,
        payload: { tool_name: 'SendUserMessage', tool_input: { message: 'main loop' } },
      });
      expect(mainLoop.stdout).toBe('');
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  test('SubagentStart on Claude fails closed with unsupported-host-route', () => {
    const repoRoot = tempRepo();
    try {
      mkdirSync(join(repoRoot, '.ai/harness'), { recursive: true });
      writeFileSync(join(repoRoot, '.ai/harness/policy.json'), '{}\n');
      const result = runHook({
        event: 'SubagentStart',
        routeId: 'context',
        cwd: repoRoot,
        input: JSON.stringify({ hook_event_name: 'SubagentStart', agent_type: 'default', model: 'gpt-x' }),
        env: { ...process.env, HOOK_REPO_ROOT: repoRoot, HOOK_HOST: 'claude' },
      });
      expect(result).toMatchObject({ exitCode: 2, reason: 'unsupported-host-route' });
      expect(existsSync(join(repoRoot, '.ai/harness/delegation'))).toBe(false);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  test('native child context keeps the return contract without imposing or persisting a managed role', () => {
    const repoRoot = tempRepo();
    try {
      const inputs = [
        {},
        { agent_type: 'default', model: 'gpt-x' },
        { agent_type: 'custom-worker', model: 'native-model', agent_id: 'worker', turn_id: 'turn' },
      ];
      const contexts = inputs.map(payload => {
        const output = startSubagent(repoRoot, payload);
        expect(output.exitCode).toBe(0);
        const context = additionalContext(output.stdout);
        expect(context).toContain('Return complete findings');
        expect(context).not.toContain('[repo-harness:native-role-routing]');
        expect(context).not.toContain('[repo-harness:execution-boundary/v1]');
        expect(existsSync(join(repoRoot,'.ai/harness/delegation'))).toBe(false);
        return context;
      });
      expect(new Set(contexts).size).toBe(1);
    } finally { rmSync(repoRoot, { recursive: true, force: true }); }
  });
});
