import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ArchitectureDocsViewV1 } from '../../src/core/operator/architecture-docs';
import type { ArchctxRunResult } from '../../src/effects/operator/architecture-docs-host';
import type { ClaudeSession, ClaudeSessionOptions } from '../../src/effects/operator/restricted-claude-session';
import { startOperatorServer } from '../../src/effects/operator/server';
import { gitExecFileSync } from '../../src/effects/git/runner';
import { registerRepoHarnessRepo, repoHarnessRepoIdFor } from '../../src/effects/repo-registry';

type CallTool = (input: Record<string, unknown>) => Promise<{ readonly text: string; readonly isError: boolean }>;

/** What the test decides: the turn of the agent, and what archctx answers for the model that the turn left. */
interface Scenario {
  readonly turn: (call: CallTool, options: ClaudeSessionOptions, signal: AbortSignal | undefined) => Promise<void>;
  readonly valid?: boolean;
  readonly projection?: 'noop' | 'human-action-required';
  /** Files that the projection writes outside `docs/architecture`, as its manifest declares them. */
  readonly contexts?: readonly string[];
}

interface Harness {
  readonly repo: string;
  readonly worktrees: string;
  readonly opened: ClaudeSessionOptions[];
  readonly commands: string[];
  readonly git: (...args: string[]) => string;
  readonly start: () => Promise<Response>;
  readonly view: (runId: string) => Promise<ArchitectureDocsViewV1>;
  readonly ended: (runId: string) => Promise<ArchitectureDocsViewV1>;
  readonly close: () => Promise<void>;
}

/** Calls the served tool the way claude does: MCP over HTTP with the bearer token of the session. */
async function toolCaller(options: ClaudeSessionOptions): Promise<CallTool> {
  const { url, headers } = options.mcpServer!;
  const base = { ...headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
  const initialized = await fetch(url, {
    method: 'POST', headers: base, body: JSON.stringify({
      jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    }),
  });
  const session = { ...base, 'mcp-session-id': initialized.headers.get('mcp-session-id')! };
  await initialized.json();
  await fetch(url, { method: 'POST', headers: session, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
  return async input => {
    const response = await fetch(url, {
      method: 'POST', headers: session, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'archctx', arguments: input } }),
    });
    const { result } = await response.json() as { result: { content: { text: string }[]; isError?: boolean } };
    return { text: result.content[0]!.text, isError: result.isError === true };
  };
}

function put(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

async function withDocs(scenario: Scenario, run: (harness: Harness) => Promise<void>): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rh-arch-docs-')));
  const home = join(root, 'home');
  const repo = join(root, 'demo');
  const worktrees = join(root, 'worktrees');
  mkdirSync(worktrees);
  put(home, '.repo-harness/config.json', JSON.stringify({ agents: { enabled: ['claude'], uses: { review: [] } } }));
  put(repo, '.ai/harness/policy.json', '{}');
  put(repo, 'src/main.ts', 'export {};\n');
  const git = (...args: string[]) => gitExecFileSync(['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('init', '--quiet', '--initial-branch=main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  git('add', '-A');
  git('commit', '--quiet', '-m', 'init');
  const env = {
    ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, '.claude'),
    REPO_HARNESS_HOME: join(home, '.repo-harness'), REPO_HARNESS_WORKTREE_ROOT: worktrees,
  };
  const repositoryId = repoHarnessRepoIdFor(registerRepoHarnessRepo(repo, 'manual', { env, requireAdopted: false }).path);
  const opened: ClaudeSessionOptions[] = [];
  const commands: string[] = [];

  // The answers of archctx 0.21: `init` writes the manifest and a first node, `apply` renders the documents.
  const archctx = (args: readonly string[], cwd: string, stdin?: string): ArchctxRunResult => {
    const command = args.join(' ');
    commands.push(command);
    const answer = (value: unknown, ok = true) => ({ ok, stdout: JSON.stringify(value), stderr: '' });
    if (command.startsWith('init ')) {
      put(cwd, '.archcontext/manifest.yaml', 'schemaVersion: "archcontext.manifest/v1"\n');
      put(cwd, '.archcontext/generated/ARCHITECTURE.md', 'copy\n');
      put(cwd, '.archcontext/model/nodes/capability.demo.yaml', 'id: capability.demo\n');
    }
    if (command.startsWith('plan ')) put(cwd, '.archcontext/model/nodes/process.demo.yaml', stdin ?? '');
    if (command.startsWith('validate')) return answer({ data: { valid: scenario.valid ?? true } });
    if (command.startsWith('projection')) {
      const status = scenario.projection ?? 'noop';
      if (status === 'noop') {
        put(cwd, 'docs/architecture/history.md', '# History\n');
        const contexts = scenario.contexts ?? [];
        for (const path of contexts) put(cwd, path, '# Context\n');
        put(cwd, 'docs/architecture/.projection-manifest.json', JSON.stringify({
          targets: Object.fromEntries(['docs/architecture/history.md', ...contexts].map(path => [`projection_target.${path}`, { path }])),
        }));
      }
      return answer({ status }, status === 'noop');
    }
    return answer({ ok: true });
  };

  const server = await startOperatorServer({
    host: '127.0.0.1', port: 0, env,
    architecture_docs: {
      run_archctx: async (args, { cwd, stdin }) => archctx(args, cwd, stdin),
      open: async options => {
        opened.push(options);
        return {
          prompt: async (_text: string, { signal }: { signal?: AbortSignal }) => {
            await scenario.turn(await toolCaller(options), options, signal);
            return { state: signal?.aborted ? 'aborted' : 'completed', text: ['The model covers demo.'] };
          },
          dispose: async () => {},
        } as unknown as ClaudeSession;
      },
    },
  });
  const headers = { Host: `127.0.0.1:${server.port}` };
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await server.close(); } };
  const view = async (runId: string) => {
    const response = await fetch(`${server.url}/api/v1/architecture/docs-runs/${runId}`, { headers });
    expect(response.status).toBe(200);
    return await response.json() as ArchitectureDocsViewV1;
  };
  try {
    await run({
      repo, worktrees, opened, commands, git, view, close,
      start: () => fetch(`${server.url}/api/v1/architecture/docs-runs`, {
        method: 'POST',
        headers: {
          ...headers, Origin: server.url, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json', 'X-Repo-Harness-Write-Token': server.write_token,
        },
        body: JSON.stringify({ request_id: crypto.randomUUID(), repository_id: repositoryId }),
      }),
      ended: async runId => {
        for (let attempt = 0; attempt < 400; attempt += 1) {
          const current = await view(runId);
          if (current.step === 'ended') return current;
          await Bun.sleep(25);
        }
        throw new Error('the run did not end');
      },
    });
  } finally {
    await close();
    rmSync(root, { recursive: true, force: true });
  }
}

const runId = async (response: Response) => {
  expect(response.status).toBe(202);
  return (await response.json() as { run_id: string }).run_id;
};

describe('architecture documents run', () => {
  test('commits the model and the documents to a new branch and leaves the checkout alone', async () => {
    await withDocs({
      turn: async call => { await call({ args: ['plan', '--id', 'changeset.demo', '--operations-file', '-', '--json'], operations: [{ op: 'create_entity' }] }); },
    }, async ({ repo, worktrees, opened, git, start, ended }) => {
      writeFileSync(join(repo, 'src/main.ts'), 'export const edited = true;\n');
      writeFileSync(join(repo, '.env'), 'TOKEN=x\n');
      const before = [git('rev-parse', 'HEAD'), git('status', '--porcelain')];

      const view = await ended(await runId(await start()));

      expect(view.outcome).toBe('documents');
      expect(view.summary).toBe('The model covers demo.');
      expect(view.branch).toBe(`rh/architecture-docs-${view.run_id.slice(0, 8)}`);
      expect(view.files).toEqual([
        '.archcontext/manifest.yaml',
        '.archcontext/model/nodes/capability.demo.yaml',
        '.archcontext/model/nodes/process.demo.yaml',
        'docs/architecture/.projection-manifest.json',
        'docs/architecture/history.md',
      ]);
      expect(git('rev-parse', `${view.branch}^`)).toBe(before[0]!);
      expect(git('diff', '--name-only', 'main', view.branch!).split('\n')).toEqual([...view.files]);
      expect([git('rev-parse', 'HEAD'), git('status', '--porcelain')]).toEqual(before);
      expect(readFileSync(join(repo, 'src/main.ts'), 'utf8')).toBe('export const edited = true;\n');
      expect(readdirSync(worktrees)).toEqual([]);
      expect(git('worktree', 'list').split('\n')).toHaveLength(1);

      // The session has no shell, no network and no file write, and only the served tool runs without a question.
      expect(opened).toHaveLength(1);
      expect(dirname(opened[0]!.cwd)).toBe(worktrees);
      expect(opened[0]!.launchArgs).toEqual([
        '--setting-sources', '',
        '--tools', 'Read,Grep,Glob',
        '--permission-mode', 'dontAsk',
        '--allowed-tools', 'mcp__rh_architecture__archctx',
        '--disallowed-tools', [
          'Read(./**/.env)', 'Read(./**/.env.*)', 'Read(./**/.env_*)', 'Read(./**/.env-*)', 'Read(./**/.envrc)',
          'Read(./**/auth.json)', 'Read(./**/*credentials*.json)', 'Read(./**/secrets.json)', 'Read(./**/token.json)',
        ].join(','),
      ]);
    });
  });

  test('runs only the allowed archctx commands and never one that reads a named file', async () => {
    const answers: Record<string, string> = {};
    await withDocs({
      turn: async call => {
        for (const args of [
          ['resolve', '--paths-from', '.env'],
          ['hooks', 'install'],
          ['plan', '--id', 'changeset.a', '--body-file', '.env'],
          ['plan', '--id', 'changeset.a', '--body-file=.env'],
          ['plan', '--id', 'changeset.a', '--operations-file', '.env'],
          ['hash', '--path', '../secret.txt'],
          ['hash', '--path', '/etc/hosts'],
        ]) {
          const { text, isError } = await call({ args });
          expect(isError).toBe(true);
          answers[args.join(' ')] = (JSON.parse(text) as { refused: string }).refused;
        }
      },
    }, async ({ commands, start, ended }) => {
      await ended(await runId(await start()));
      expect(answers).toEqual({
        'resolve --paths-from .env': 'command_not_allowed',
        'hooks install': 'command_not_allowed',
        'plan --id changeset.a --body-file .env': 'flag_not_allowed',
        'plan --id changeset.a --body-file=.env': 'flag_not_allowed',
        'plan --id changeset.a --operations-file .env': 'flag_not_allowed',
        'hash --path ../secret.txt': 'path_outside_worktree',
        'hash --path /etc/hosts': 'path_outside_worktree',
      });
      expect(commands.filter(command => /^(?:resolve|hooks|plan|hash)/u.test(command))).toEqual([]);
    });
  });

  test('commits each output that the projection declares outside docs/architecture, and a deletion', async () => {
    await withDocs({
      contexts: ['src/AGENTS.md', 'src/CLAUDE.md'],
      turn: async (_call, { cwd }) => {
        rmSync(join(cwd!, 'docs/architecture/old.md'));
        put(cwd!, 'stray.txt', 'not an output\n');
      },
    }, async ({ repo, git, start, ended }) => {
      put(repo, 'src/AGENTS.md', '# Old\n');
      put(repo, 'docs/architecture/old.md', '# Old\n');
      git('add', '-A');
      git('commit', '--quiet', '-m', 'old documents');
      const view = await ended(await runId(await start()));
      expect(view.outcome).toBe('documents');
      const changed = git('diff', '--name-status', 'main', view.branch!).split('\n');
      expect(changed).toContain('M\tsrc/AGENTS.md');
      expect(changed).toContain('A\tsrc/CLAUDE.md');
      expect(changed).toContain('D\tdocs/architecture/old.md');
      expect(changed.filter(line => line.includes('stray') || line.includes('generated'))).toEqual([]);
    });
  });

  test('keeps a valid model that archctx did not render, and says so', async () => {
    await withDocs({ turn: async () => {}, projection: 'human-action-required' }, async ({ start, ended }) => {
      const view = await ended(await runId(await start()));
      expect(view.outcome).toBe('model_only');
      expect(view.files).toEqual(['.archcontext/manifest.yaml', '.archcontext/model/nodes/capability.demo.yaml']);
    });
  });

  test('keeps no branch and no worktree when the model is invalid', async () => {
    await withDocs({ turn: async () => {}, valid: false }, async ({ worktrees, git, start, ended }) => {
      const view = await ended(await runId(await start()));
      expect(view).toMatchObject({ outcome: 'model_invalid', branch: null, files: [] });
      expect(git('branch', '--format=%(refname:short)')).toBe('main');
      expect(readdirSync(worktrees)).toEqual([]);
    });
  });

  test('refuses a second run of the repository, and a server close ends the first one', async () => {
    let entered!: () => void;
    const inTurn = new Promise<void>(resolve => { entered = resolve; });
    await withDocs({
      turn: (_call, _options, signal) => new Promise<void>(resolve => {
        signal!.addEventListener('abort', () => resolve(), { once: true });
        entered();
      }),
    }, async ({ worktrees, git, start, close }) => {
      await runId(await start());
      await inTurn;
      const second = await start();
      expect(second.status).toBe(409);
      expect((await second.json() as { error: { code: string } }).error.code).toBe('run_active');
      expect(readdirSync(worktrees)).toHaveLength(1);
      await close();
      expect(readdirSync(worktrees)).toEqual([]);
      expect(git('branch', '--format=%(refname:short)')).toBe('main');
      expect(existsSync(worktrees)).toBe(true);
    });
  });
});
