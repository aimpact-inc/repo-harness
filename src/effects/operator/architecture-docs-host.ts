import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';

import flowSchema from 'archctx-contracts/schemas/repo/architecture-flow.schema.json';
import nodeSchema from 'archctx-contracts/schemas/repo/architecture-node.schema.json';
import relationSchema from 'archctx-contracts/schemas/repo/architecture-relation.schema.json';
import {
  ARCHITECTURE_DOCS_BRANCH_PREFIX,
  ARCHITECTURE_DOCS_MCP_SERVER,
  ARCHITECTURE_DOCS_PROTOCOL,
  ARCHITECTURE_DOCS_STATUS_KIND,
  ARCHITECTURE_DOCS_RUN_VIEW_KIND,
  architectureDocsClaudeLaunchArgs,
  architectureDocsCommandRefusal,
  architectureDocsModeForAction,
  decodeArchitectureDocsRunView,
  decodeArchitectureDocsStatus,
  isArchitectureDocsRunId,
  recommendArchitectureDocsAction,
  renderArchitectureDocsAgentPrompt,
  sanitizeArchitectureDocsSummary,
  type ArchitectureDocsActionKind,
  type ArchitectureDocsDelivery,
  type ArchitectureDocsRunMode,
  type ArchitectureDocsRunState,
  type ArchitectureDocsRunViewV1,
  type ArchitectureDocsRuntimeId,
  type ArchitectureDocsStatusV1,
} from '../../core/operator/architecture-docs-action';
import { readCommittedNativeContext } from '../architecture/model-reader';
import { gitExecFile, gitExecFileSync, gitSpawnSync } from '../git/runner';
import { executionChildEnvironment } from '../git/execution-child-environment';
import { runSetupProcess, type SetupProcessRunner } from '../setup/collector';
import { openRestrictedClaudeSession, type ClaudeMcpServer, type ClaudeSession, type ClaudeSessionOptions } from './restricted-claude-session';

const RH_CLI_ENTRY = fileURLToPath(new URL('../../cli/index.ts', import.meta.url));
const ARCHIMAP_MEASURE_ENTRY = fileURLToPath(new URL('../../../assets/skills/repo-harness-archimap/scripts/measure.ts', import.meta.url));
const STATUS_COMMAND_TIMEOUT_MS = 30_000;
const RUN_COMMAND_TIMEOUT_MS = 5 * 60_000;
const DISPOSE_TIMEOUT_MS = 10_000;
/** Desktop waits 30 seconds for the answer to a start. */
const DEFAULT_BRANCH_TIMEOUT_MS = 20_000;
export const ARCHITECTURE_DOCS_TURN_TIMEOUT_MS = 15 * 60_000;
const MAX_RETAINED_RUNS = 32;

const SYSTEM_PROMPT = [
  'repo-harness Architecture Docs Steward opened this session in an isolated git worktree.',
  'Use only run_rh_arch and run_archimap_measure to run CLI tools; use Read/Glob/Grep inside this worktree, and Edit/Write only under docs/architecture/ and docs/adr/.',
  'Never invent or create new ADR files from code. Only normalize and bind existing docs/adr/ADR-*.md files.',
  'Never edit generated regions by hand; update them via run_rh_arch projection commands.',
].join(' ');

export type ArchitectureDocsHostFailure =
  | 'run_not_found'
  | 'docs_run_active'
  | 'status_unavailable'
  | 'default_branch_unreachable'
  | 'runtime_unavailable'
  | 'runtime_not_supported';

export class ArchitectureDocsHostError extends Error {
  constructor(readonly code: ArchitectureDocsHostFailure) {
    super(code);
    this.name = 'ArchitectureDocsHostError';
  }
}

export interface ArchitectureDocsRuntimePort {
  readonly open: (runtime: ArchitectureDocsRuntimeId, options: ClaudeSessionOptions) => Promise<ClaudeSession>;
}

export const claudeArchitectureDocsRuntime: ArchitectureDocsRuntimePort = {
  async open(runtime, options) {
    if (runtime !== 'claude') throw new ArchitectureDocsHostError('runtime_not_supported');
    return openRestrictedClaudeSession(options);
  },
};

export interface ArchitectureDocsTarget {
  readonly repository_id: string;
  readonly repository_path: string;
}

export interface ArchitectureDocsCliResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

export interface ArchitectureDocsHostOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly runtime: ArchitectureDocsRuntimePort;
  readonly read_status?: (target: ArchitectureDocsTarget) => Promise<ArchitectureDocsStatusV1> | ArchitectureDocsStatusV1;
  readonly run_cli?: (cwd: string, argv: readonly string[], signal: AbortSignal, stdin?: string) => Promise<ArchitectureDocsCliResult>;
  readonly turn_timeout_ms?: number;
}

export interface ArchitectureDocsRunDispatchInput {
  readonly repository_id: string;
  readonly repository_path: string;
  readonly action: ArchitectureDocsActionKind;
  readonly runtime: ArchitectureDocsRuntimeId;
}

interface DocsRunRecord {
  readonly run_id: string;
  readonly repository_id: string;
  readonly action: ArchitectureDocsActionKind;
  readonly mode: ArchitectureDocsRunMode;
  state: ArchitectureDocsRunState;
  delivery: ArchitectureDocsDelivery;
  pr_url: string | null;
  branch: string | null;
  commit_sha: string | null;
  summary: string;
}

export interface ArchitectureDocsHost {
  readonly activeRunId: (repositoryId: string) => string | null;
  readonly dispatch: (input: ArchitectureDocsRunDispatchInput) => Promise<{ readonly run_id: string; readonly mode: ArchitectureDocsRunMode }>;
  readonly view: (runId: string) => ArchitectureDocsRunViewV1 | null;
  readonly close: () => Promise<void>;
}

function readHeadSha(repoPath: string): string | null {
  const result = gitSpawnSync(['-C', repoPath, 'rev-parse', '--verify', 'HEAD^{commit}'], { encoding: 'utf8' });
  const sha = result.status === 0 ? result.stdout.trim() : '';
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(sha) ? sha : null;
}

/** Whether the repository has the remote `origin`: a run then starts from its default branch and opens a pull request. */
function hasOrigin(repoPath: string): boolean {
  return gitExecFileSync(['-C', repoPath, 'remote'], { encoding: 'utf8' }).split(/\r?\n/u).includes('origin');
}

/** The commit that the default branch of `origin` has now. The local refs can be older, so none is read. */
async function readOriginDefaultSha(repoPath: string, env: NodeJS.ProcessEnv | undefined, signal: AbortSignal): Promise<string> {
  const refs = await gitExecFile(['-C', repoPath, 'ls-remote', 'origin', 'HEAD'], {
    env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: '0' }, timeout: DEFAULT_BRANCH_TIMEOUT_MS, signal,
  });
  const sha = /^([0-9a-f]{40}|[0-9a-f]{64})\tHEAD$/mu.exec(refs)?.[1];
  if (sha === undefined) throw new Error('origin names no default branch');
  return sha;
}

function listExistingAdrPaths(repoPath: string): string[] {
  const dir = join(repoPath, 'docs', 'adr');
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir)
      .filter(name => /^ADR-\d{4}-.+\.md$/u.test(name))
      .sort()
      .map(name => `docs/adr/${name}`);
  } catch {
    return [];
  }
}

function parseEnvelopeJson(stdout: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(stdout);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

export function createDefaultCliRunner(env?: NodeJS.ProcessEnv, runProcess: SetupProcessRunner = runSetupProcess) {
  const childEnv = executionChildEnvironment({ ...process.env, ...env });
  return async (cwd: string, argv: readonly string[], signal: AbortSignal, stdin?: string): Promise<ArchitectureDocsCliResult> => {
    const result = await runProcess([RH_CLI_ENTRY, ...argv], {
      cwd,
      env: childEnv,
      service: 'architecture-docs-host',
      timeout_ms: RUN_COMMAND_TIMEOUT_MS,
      signal,
      capture_stderr: true,
      ...(stdin === undefined ? {} : { stdin }),
    });
    return {
      ok: result.ok,
      // archctx reports its errors as JSON on stdout.
      stdout: result.stdout ?? '',
      stderr: result.ok ? '' : (result.stderr ?? ''),
    };
  };
}

/** Reads the repository's architecture docs posture using bounded read-only CLI checks. */
export async function readArchitectureDocsStatus(
  target: ArchitectureDocsTarget,
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly activeRunId?: string | null;
    readonly run_cli?: ArchitectureDocsHostOptions['run_cli'];
    readonly signal?: AbortSignal;
  } = {},
): Promise<ArchitectureDocsStatusV1> {
  const root = target.repository_path;
  const headSha = readHeadSha(root);
  const delivery = hasOrigin(root) ? 'pull_request' as const : 'local_branch' as const;
  const adopted = existsSync(join(root, '.archcontext', 'manifest.yaml')) && existsSync(join(root, '.archcontext', 'product.yaml'));
  const archimapPresent = existsSync(join(root, 'docs', 'architecture', 'archimap.html'));
  let projectionFresh: boolean | null = null;
  let staleAnchors: number | null = null;
  let unappliedAdrs: number | null = null;

  if (adopted) {
    const runCli = options.run_cli ?? createDefaultCliRunner(options.env);
    const timeoutSignal = AbortSignal.timeout(STATUS_COMMAND_TIMEOUT_MS);
    const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
    try {
      const freshness = await runCli(root, ['arch', 'projection', 'freshness', '--json'], signal);
      const parsed = parseEnvelopeJson(freshness.stdout);
      const data = parsed?.data as Record<string, unknown> | undefined;
      const evaluation = data?.freshness as Record<string, unknown> | undefined;
      if (freshness.ok && typeof evaluation?.ok === 'boolean') projectionFresh = evaluation.ok;
    } catch {
      projectionFresh = null;
    }
    try {
      const anchors = await runCli(root, ['arch', 'docs', 'anchors', '--json'], signal);
      const parsed = parseEnvelopeJson(anchors.stdout);
      const data = parsed?.data as Record<string, unknown> | undefined;
      const summary = data?.summary as Record<string, unknown> | undefined;
      if (anchors.ok && summary && typeof summary.findings === 'number' && Number.isSafeInteger(summary.findings) && summary.findings >= 0) {
        staleAnchors = summary.findings;
      }
    } catch {
      staleAnchors = null;
    }
    try {
      const { context } = readCommittedNativeContext(root);
      unappliedAdrs = context.decisions.filter(decision => decision.appliesTo.length === 0).length;
    } catch {
      unappliedAdrs = null;
    }
  }

  const facts = {
    adopted,
    projection_fresh: projectionFresh,
    archimap_present: archimapPresent,
    stale_anchors: staleAnchors,
    unapplied_adrs: unappliedAdrs,
  };
  return decodeArchitectureDocsStatus({
    protocol: ARCHITECTURE_DOCS_PROTOCOL,
    kind: ARCHITECTURE_DOCS_STATUS_KIND,
    repository_id: target.repository_id,
    head_sha: headSha,
    ...facts,
    delivery,
    recommended_action: recommendArchitectureDocsAction(facts),
    active_run_id: options.activeRunId ?? null,
  });
}

async function disposeBounded(session: ClaudeSession): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    session.dispose().catch(() => {}),
    new Promise<void>(resolve => { timer = setTimeout(resolve, DISPOSE_TIMEOUT_MS); }),
  ]);
  clearTimeout(timer);
}

const OBJECT = (properties: Record<string, object>, required: string[]): Tool['inputSchema'] =>
  Object.freeze({ type: 'object', properties, required, additionalProperties: false });

async function serveArchitectureDocsTools(input: {
  readonly worktreePath: string;
  /** Outside the worktree, so the grouping of a first draw is not part of the result. */
  readonly modulesPath: string;
  readonly runCli: NonNullable<ArchitectureDocsHostOptions['run_cli']>;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<{ readonly server: ClaudeMcpServer; readonly close: () => Promise<void> }> {
  const tools = [
    {
      name: 'run_rh_arch',
      description: 'Runs an allowlisted `rh <argv>` command in this isolated worktree with no shell.',
      inputSchema: OBJECT({
        argv: { type: 'array', items: { type: 'string' } },
        operations: { type: 'array', items: { type: 'object' }, description: 'The ChangeSet operations of `arch plan --operations-file -`.' },
      }, ['argv']),
      handler: async (args: Readonly<Record<string, unknown>>, signal: AbortSignal) => {
        const refused = architectureDocsCommandRefusal(args.argv);
        if (refused !== null) {
          return { content: [{ type: 'text' as const, text: JSON.stringify({ refused }) }], isError: true };
        }
        const stdin = args.operations === undefined ? undefined : JSON.stringify(args.operations);
        const result = await input.runCli(input.worktreePath, args.argv as string[], signal, stdin);
        return {
          content: [{ type: 'text' as const, text: JSON.stringify({ ok: result.ok, stdout: result.stdout.slice(0, 16_000), stderr: result.stderr.slice(0, 4_000) }) }],
          isError: !result.ok,
        };
      },
    },
    {
      name: 'run_archimap_measure',
      description: 'Runs the repo-harness-archimap measure.ts script in this isolated worktree.',
      inputSchema: OBJECT({
        modules: {
          type: 'array', items: { type: 'object' },
          description: 'The map modules ({ id, include, exclude?, nodes? }) for a first draw. Without it, the grouping comes from docs/architecture/archimap.html.',
        },
      }, []),
      handler: async (args: Readonly<Record<string, unknown>>, signal: AbortSignal) => {
        let targetFlag = ['--map', 'docs/architecture/archimap.html'];
        if (args.modules !== undefined) {
          writeFileSync(input.modulesPath, JSON.stringify({ modules: args.modules }));
          targetFlag = ['--modules', input.modulesPath];
        }
        const result = await runSetupProcess([ARCHIMAP_MEASURE_ENTRY, ...targetFlag, '--model', '.archcontext/model/nodes'], {
          cwd: input.worktreePath,
          env: executionChildEnvironment({ ...process.env, ...input.env }),
          service: 'architecture-docs-measure',
          timeout_ms: RUN_COMMAND_TIMEOUT_MS,
          signal,
          capture_stderr: true,
        });
        return {
          content: [{ type: 'text' as const, text: JSON.stringify({ ok: result.ok, stdout: result.ok ? result.stdout.slice(0, 16_000) : '', stderr: result.ok ? '' : (result.stderr ?? '').slice(0, 4_000) }) }],
          isError: !result.ok,
        };
      },
    },
  ];
  const mcp = new Server({ name: ARCHITECTURE_DOCS_MCP_SERVER, version: '1' }, { capabilities: { tools: {} }, instructions: SYSTEM_PROMPT });
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, enableJsonResponse: true });
  const closing = new AbortController();
  const authorization = `Bearer ${randomBytes(32).toString('base64url')}`;
  const expected = Buffer.from(authorization);
  mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map(({ handler: _handler, ...definition }) => definition),
  }));
  mcp.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    const tool = tools.find(candidate => candidate.name === params.name);
    if (tool === undefined) return { content: [{ type: 'text', text: 'Unknown architecture docs tool' }], isError: true };
    return tool.handler(params.arguments ?? {}, AbortSignal.any([signal, closing.signal]));
  });
  await mcp.connect(transport);
  try {
    const http = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      idleTimeout: 0,
      maxRequestBodySize: 1024 * 1024,
      async fetch(request, listener) {
        if (new URL(request.url).pathname !== '/mcp') return new Response(null, { status: 404 });
        const origin = request.headers.get('origin');
        if (request.headers.get('host') !== listener.url.host || (origin !== null && origin !== listener.url.origin)) {
          return new Response(null, { status: 403 });
        }
        const received = Buffer.from(request.headers.get('authorization') ?? '');
        if (received.length !== expected.length || !timingSafeEqual(received, expected)) return new Response(null, { status: 401 });
        return transport.handleRequest(request);
      },
    });
    return {
      server: { name: ARCHITECTURE_DOCS_MCP_SERVER, type: 'http', url: new URL('/mcp', http.url).href, headers: { Authorization: authorization } },
      async close() {
        closing.abort();
        try { await mcp.close(); } finally { await http.stop(true); }
      },
    };
  } catch (error) {
    await mcp.close();
    throw error;
  }
}

function createIsolatedWorktree(repoPath: string, baseSha: string, runId: string): { readonly parentDir: string; readonly worktreePath: string } {
  const parentDir = mkdtempSync(join(tmpdir(), `${basename(repoPath).replace(/[^A-Za-z0-9._-]/gu, '_')}-wt-arch-docs-`));
  const worktreePath = join(parentDir, runId.slice(0, 8));
  mkdirSync(parentDir, { recursive: true });
  gitExecFileSync(['-C', repoPath, 'worktree', 'add', '--detach', worktreePath, baseSha], { stdio: 'ignore' });
  return { parentDir, worktreePath };
}

function removeIsolatedWorktree(repoPath: string, parentDir: string, worktreePath: string): void {
  gitSpawnSync(['-C', repoPath, 'worktree', 'remove', '--force', worktreePath], { encoding: 'utf8' });
  rmSync(parentDir, { recursive: true, force: true });
}

/** The URL of the new pull request; null when gh is missing or fails. */
async function openPullRequest(cwd: string, env: NodeJS.ProcessEnv, head: string, title: string, body: string): Promise<string | null> {
  try {
    const gh = Bun.spawn(['gh', 'pr', 'create', '--head', head, '--title', title, '--body', body], {
      cwd, env, stdin: 'ignore', stdout: 'pipe', stderr: 'ignore',
    });
    const url = (await new Response(gh.stdout).text()).trim();
    return await gh.exited === 0 && /^https:\/\//u.test(url) ? url : null;
  } catch {
    return null;
  }
}

interface DocsDeliveryResult {
  readonly ok: boolean;
  readonly delivery: ArchitectureDocsDelivery;
  readonly prUrl: string | null;
  readonly branch: string | null;
  readonly commitSha: string | null;
  readonly note: string;
}

/**
 * Commits the result to the branch of this run and never touches the checkout. With `origin`, the run started from its
 * default branch, so the branch goes there as a pull request and publishes no commit that the user did not push. The
 * local branch stays until a pull request holds the commit.
 */
async function deliverWorktreeChanges(input: {
  readonly repoPath: string;
  readonly worktreePath: string;
  readonly toOrigin: boolean;
  readonly runId: string;
  readonly action: ArchitectureDocsActionKind;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<DocsDeliveryResult> {
  const env = { ...process.env, ...input.env, GIT_TERMINAL_PROMPT: '0' };
  const git = (cwd: string, ...args: string[]) => gitExecFile(['-C', cwd, ...args], { env });
  if (await git(input.worktreePath, 'status', '--porcelain=v1', '-z', '--untracked-files=all') === '') {
    return { ok: true, delivery: 'up_to_date', prUrl: null, branch: null, commitSha: null, note: 'Architecture docs and model are already up to date.' };
  }
  const branch = `${ARCHITECTURE_DOCS_BRANCH_PREFIX}${input.runId.slice(0, 8)}`;
  const ref = `refs/heads/${branch}`;
  const message = `chore(architecture): ${input.action.replaceAll('_', ' ')}`;
  await git(input.worktreePath, 'add', '-A');
  const author = ['-c', 'user.name=repo-harness', '-c', 'user.email=repo-harness@local.invalid'];
  try {
    await git(input.worktreePath, ...author, 'commit', '--quiet', '-m', message);
  } catch {
    // A commit hook of the repository can fail in this bare worktree. Keep the result locally and publish nothing.
    const tree = (await git(input.worktreePath, 'write-tree')).trim();
    const saved = (await git(input.worktreePath, ...author, 'commit-tree', tree, '-p', 'HEAD', '-m', message)).trim();
    await git(input.worktreePath, 'update-ref', ref, saved, '');
    return { ok: false, delivery: 'local_branch', prUrl: null, branch, commitSha: saved, note: `The commit hook refused the result. It is on the local branch ${branch}, without the hook checks.` };
  }
  const commitSha = (await git(input.worktreePath, 'rev-parse', '--verify', 'HEAD^{commit}')).trim();
  await git(input.worktreePath, 'update-ref', ref, commitSha, '');
  const local = { delivery: 'local_branch', prUrl: null, branch, commitSha } as const;

  if (!input.toOrigin) return { ...local, ok: true, note: `Saved on the local branch ${branch}.` };
  try {
    await git(input.worktreePath, 'push', '--quiet', 'origin', `${commitSha}:${ref}`);
  } catch {
    return { ...local, ok: false, note: `Could not push. The result is on the local branch ${branch}.` };
  }
  const prUrl = await openPullRequest(input.repoPath, env, branch, message, `Automated architecture docs update (${input.action}).`);
  if (prUrl === null) return { ...local, ok: false, note: `Pushed ${branch}, but could not open a pull request.` };
  await git(input.repoPath, 'update-ref', '-d', ref, commitSha);
  return { ok: true, delivery: 'pull_request', prUrl, branch, commitSha, note: `Opened a pull request from ${branch}.` };
}

export function createArchitectureDocsHost(options: ArchitectureDocsHostOptions): ArchitectureDocsHost {
  const runs = new Map<string, DocsRunRecord>();
  const activeByRepo = new Map<string, { readonly run_id: string; readonly controller: AbortController }>();
  const liveSessions = new Set<ClaudeSession>();
  const pendingWork = new Set<Promise<void>>();
  const runCli = options.run_cli ?? createDefaultCliRunner(options.env);
  let closed = false;

  const trimHistory = () => {
    while (runs.size > MAX_RETAINED_RUNS) {
      const oldest = runs.keys().next().value;
      if (oldest === undefined) break;
      runs.delete(oldest);
    }
  };
  const track = (work: Promise<unknown>) => {
    const tracked: Promise<void> = work.then(() => {}, () => {}).finally(() => pendingWork.delete(tracked));
    pendingWork.add(tracked);
  };

  return {
    activeRunId(repositoryId) {
      return activeByRepo.get(repositoryId)?.run_id ?? null;
    },
    async dispatch(input) {
      if (closed) throw new ArchitectureDocsHostError('runtime_unavailable');
      if (activeByRepo.has(input.repository_id)) throw new ArchitectureDocsHostError('docs_run_active');
      const runId = randomUUID();
      const mode = architectureDocsModeForAction(input.action);
      const claim = { run_id: runId, controller: new AbortController() };
      activeByRepo.set(input.repository_id, claim);
      const release = () => {
        if (activeByRepo.get(input.repository_id) === claim) activeByRepo.delete(input.repository_id);
      };

      let toOrigin: boolean;
      let baseSha: string;
      try {
        const head = readHeadSha(input.repository_path);
        if (head === null) throw new ArchitectureDocsHostError('status_unavailable');
        toOrigin = hasOrigin(input.repository_path);
        baseSha = toOrigin
          ? await readOriginDefaultSha(input.repository_path, options.env, claim.controller.signal)
              .catch(() => { throw new ArchitectureDocsHostError(closed ? 'runtime_unavailable' : 'default_branch_unreachable'); })
          : head;
        if (closed) throw new ArchitectureDocsHostError('runtime_unavailable');
      } catch (error) {
        release();
        throw error instanceof ArchitectureDocsHostError ? error : new ArchitectureDocsHostError('status_unavailable');
      }

      const record: DocsRunRecord = {
        run_id: runId,
        repository_id: input.repository_id,
        action: input.action,
        mode,
        state: 'running',
        delivery: 'none',
        pr_url: null,
        branch: null,
        commit_sha: null,
        summary: mode === 'cli' ? 'Syncing projected architecture documents…' : 'Running architecture docs agent in isolated worktree…',
      };
      runs.set(runId, record);
      trimHistory();

      const job = (async () => {
        let worktree: { readonly parentDir: string; readonly worktreePath: string } | null = null;
        let mcp: { readonly server: ClaudeMcpServer; readonly close: () => Promise<void> } | null = null;
        let session: ClaudeSession | null = null;
        try {
          if (toOrigin) {
            // Gets the commit when the checkout is behind. It moves no ref of the user.
            await gitExecFile(['-C', input.repository_path, 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', 'origin', 'HEAD'], {
              env: { ...process.env, ...options.env, GIT_TERMINAL_PROMPT: '0' }, timeout: RUN_COMMAND_TIMEOUT_MS, signal: claim.controller.signal,
            });
          }
          worktree = createIsolatedWorktree(input.repository_path, baseSha, runId);
          if (mode === 'cli') {
            await runCli(worktree.worktreePath, ['arch', 'index', 'seed', '--json'], claim.controller.signal);
            const sync = await runCli(worktree.worktreePath, ['arch', 'projection', 'apply', '--json'], claim.controller.signal);
            if (!sync.ok) {
              record.state = 'failed';
              record.summary = sanitizeArchitectureDocsSummary(sync.stderr || sync.stdout || 'CLI projection sync failed.');
              return;
            }
            const delivered = await deliverWorktreeChanges({
              repoPath: input.repository_path,
              worktreePath: worktree.worktreePath,
              toOrigin,
              runId,
              action: input.action,
              env: options.env,
            });
            record.state = delivered.ok ? 'completed' : 'failed';
            record.delivery = delivered.delivery;
            record.pr_url = delivered.prUrl;
            record.branch = delivered.branch;
            record.commit_sha = delivered.commitSha;
            record.summary = sanitizeArchitectureDocsSummary(delivered.note);
            return;
          }

          // The facts of the prompt are those of the commit that the agent works on, not of the checkout.
          const target = { repository_id: input.repository_id, repository_path: worktree.worktreePath };
          const status = options.read_status
            ? await options.read_status(target)
            : await readArchitectureDocsStatus(target, { env: options.env, activeRunId: runId, run_cli: runCli });
          mcp = await serveArchitectureDocsTools({
            worktreePath: worktree.worktreePath, modulesPath: join(worktree.parentDir, 'modules.json'), runCli, env: options.env });
          session = await options.runtime.open(input.runtime, {
            cwd: worktree.worktreePath,
            launchArgs: architectureDocsClaudeLaunchArgs(),
            excludeUserSettings: false,
            appendSystemPrompt: SYSTEM_PROMPT,
            mcpServer: mcp.server,
          });
          if (closed) {
            await disposeBounded(session);
            record.state = 'failed';
            record.summary = 'Operator server closed before docs run started.';
            return;
          }
          liveSessions.add(session);
          const prompt = renderArchitectureDocsAgentPrompt({
            repositoryId: input.repository_id,
            action: input.action as Exclude<ArchitectureDocsActionKind, 'sync_projection'>,
            staleAnchors: status.stale_anchors,
            unappliedAdrs: status.unapplied_adrs,
            archimapPresent: status.archimap_present,
            existingAdrPaths: listExistingAdrPaths(worktree.worktreePath),
            schemas: { node: nodeSchema, relation: relationSchema, flow: flowSchema },
          });
          const outcome = await session.prompt(prompt, {
            inputId: runId,
            signal: claim.controller.signal,
            timeoutMs: options.turn_timeout_ms ?? ARCHITECTURE_DOCS_TURN_TIMEOUT_MS,
          });
          if (outcome.state !== 'completed') {
            record.state = 'failed';
            record.summary = sanitizeArchitectureDocsSummary(outcome.text.join(' ') || 'Architecture docs agent did not complete.');
            return;
          }
          const delivered = await deliverWorktreeChanges({
            repoPath: input.repository_path,
            worktreePath: worktree.worktreePath,
            toOrigin,
            runId,
            action: input.action,
            env: options.env,
          });
          record.state = delivered.ok ? 'completed' : 'failed';
          record.delivery = delivered.delivery;
          record.pr_url = delivered.prUrl;
          record.branch = delivered.branch;
          record.commit_sha = delivered.commitSha;
          record.summary = sanitizeArchitectureDocsSummary(
            delivered.ok ? (outcome.text.join(' ').trim() || delivered.note) : delivered.note,
          );
        } catch (error) {
          record.state = 'failed';
          record.summary = sanitizeArchitectureDocsSummary(error instanceof Error ? error.message : 'Architecture docs run failed.');
        } finally {
          try {
            if (session !== null) {
              liveSessions.delete(session);
              await disposeBounded(session);
            }
            if (mcp !== null) await mcp.close().catch(() => {});
            if (worktree !== null) removeIsolatedWorktree(input.repository_path, worktree.parentDir, worktree.worktreePath);
          } finally {
            release();
          }
        }
      })();
      track(job);
      return { run_id: runId, mode };
    },
    view(runId) {
      if (!isArchitectureDocsRunId(runId)) return null;
      const record = runs.get(runId);
      if (!record) return null;
      return decodeArchitectureDocsRunView({
        protocol: ARCHITECTURE_DOCS_PROTOCOL,
        kind: ARCHITECTURE_DOCS_RUN_VIEW_KIND,
        run_id: record.run_id,
        repository_id: record.repository_id,
        action: record.action,
        mode: record.mode,
        state: record.state,
        delivery: record.delivery,
        pr_url: record.pr_url,
        branch: record.branch,
        commit_sha: record.commit_sha,
        summary: record.summary,
      });
    },
    async close() {
      closed = true;
      for (const active of activeByRepo.values()) active.controller.abort();
      await Promise.allSettled([...pendingWork]);
      activeByRepo.clear();
      await Promise.allSettled([...liveSessions].map(disposeBounded));
      liveSessions.clear();
    },
  };
}
