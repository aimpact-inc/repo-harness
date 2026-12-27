import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import nodeSchema from 'archctx-contracts/schemas/repo/architecture-node.schema.json';
import relationSchema from 'archctx-contracts/schemas/repo/architecture-relation.schema.json';
import flowSchema from 'archctx-contracts/schemas/repo/architecture-flow.schema.json';
import {
  ARCHITECTURE_DOCS_MAX_FILES,
  ARCHITECTURE_DOCS_MCP_SERVER,
  ARCHITECTURE_DOCS_PROTOCOL,
  ARCHITECTURE_DOCS_SUMMARY_MAX_CHARS,
  ARCHITECTURE_DOCS_SYSTEM_PROMPT,
  ARCHITECTURE_DOCS_TOOL,
  ARCHITECTURE_DOCS_VIEW_KIND,
  architectureDocsClaudeLaunchArgs,
  architectureDocsCommandRefusal,
  decodeArchitectureDocsView,
  renderArchitectureDocsPrompt,
  type ArchitectureDocsOutcome,
  type ArchitectureDocsStep,
  type ArchitectureDocsViewV1,
} from '../../core/operator/architecture-docs';
import { isRecord } from '../../core/evidence/is-record';
import { isPublicRepoPath, publicDevActivityText } from '../../core/public-projections/public-text';
import { managedWorktreeRoot } from '../git/managed-worktree';
import { GitExecError, gitExecFile, withoutRepositorySelectingGitEnv } from '../git/runner';
import type { ClaudeSession, ClaudeSessionOptions } from './restricted-claude-session';
import { OBJECT, serveHostTools, type HostTool } from './served-host-tools';

export type ArchitectureDocsHostFailure = 'run_active' | 'run_not_found' | 'runtime_unavailable';

export class ArchitectureDocsHostError extends Error {
  constructor(readonly code: ArchitectureDocsHostFailure) {
    super(code);
    this.name = 'ArchitectureDocsHostError';
  }
}

export interface ArchctxRunResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

export interface ArchitectureDocsHostOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly open: (options: ClaudeSessionOptions) => Promise<ClaudeSession>;
  /** Runs `rh arch <args>` in `cwd` with no shell. */
  readonly run_archctx: (args: readonly string[], options: { readonly cwd: string; readonly stdin?: string; readonly signal: AbortSignal }) => Promise<ArchctxRunResult>;
  readonly turn_timeout_ms?: number;
}

export interface ArchitectureDocsRunInput {
  readonly repository_id: string;
  readonly repository_path: string;
  /** The language of the model text, from `documentation.language` of the repository. */
  readonly language: 'en' | 'zh-Hans';
}

export interface ArchitectureDocsHost {
  readonly dispatch: (input: ArchitectureDocsRunInput) => { readonly run_id: string };
  readonly view: (runId: string) => ArchitectureDocsViewV1 | null;
  readonly close: () => Promise<void>;
}

/** The agent reads the whole source and proves each flow, which takes longer than one repair. */
export const ARCHITECTURE_DOCS_TURN_TIMEOUT_MS = 45 * 60_000;
const MAX_RETAINED_RUNS = 32;
const TOOL_TEXT_MAX_CHARS = 60_000;
const COMMIT_MESSAGE = 'docs(architecture): write the architecture model and documents with archctx';
const LANGUAGE_NAME = { en: 'English', 'zh-Hans': 'Simplified Chinese' } as const;
/** What archctx writes for a repository to keep. `.archcontext/generated` is a rebuildable copy. */
const OUTPUT_PATHS = [
  '.archcontext/manifest.yaml', '.archcontext/product.yaml', '.archcontext/model', '.archcontext/policies', '.archcontext/projections', 'docs/architecture',
] as const;
const PROJECTION_MANIFEST = 'docs/architecture/.projection-manifest.json';

/** The files that the projection declares, for example an `AGENTS.md` beside the source of a capability. */
function declaredOutputs(worktree: string): string[] {
  const path = join(worktree, PROJECTION_MANIFEST);
  if (!existsSync(path)) return [];
  const manifest: unknown = JSON.parse(readFileSync(path, 'utf8'));
  const targets = isRecord(manifest) && isRecord(manifest.targets) ? Object.values(manifest.targets) : [];
  return targets.flatMap(target => (isRecord(target) && typeof target.path === 'string' && isPublicRepoPath(target.path) ? [target.path] : []));
}

interface RunRecord {
  readonly run_id: string;
  readonly repository_id: string;
  readonly controller: AbortController;
  step: ArchitectureDocsStep;
  outcome: ArchitectureDocsOutcome | null;
  branch: string | null;
  files: readonly string[];
  summary: string;
}

class RunEnded extends Error {
  constructor(readonly outcome: ArchitectureDocsOutcome, readonly detail = '') { super(outcome); }
}

function publicSummary(raw: string): string {
  const text = publicDevActivityText(raw).replace(/\s+/gu, ' ').trim();
  return text.length <= ARCHITECTURE_DOCS_SUMMARY_MAX_CHARS ? text : `${text.slice(0, ARCHITECTURE_DOCS_SUMMARY_MAX_CHARS - 3)}...`;
}

/** One field of an archctx JSON answer; undefined for text that is not such an answer. */
function answerField(result: ArchctxRunResult, ...path: readonly string[]): unknown {
  try { return path.reduce<unknown>((value, key) => (value as Record<string, unknown>)[key], JSON.parse(result.stdout)); }
  catch { return undefined; }
}

function archctxTool(run: ArchitectureDocsHostOptions['run_archctx'], cwd: string): HostTool {
  return {
    name: ARCHITECTURE_DOCS_TOOL,
    description: 'Runs one allowed archctx command in the repository worktree and returns its exit result and output.',
    inputSchema: OBJECT({
      args: { type: 'array', items: { type: 'string' }, minItems: 1 },
      operations: { type: 'array', items: { type: 'object' }, description: 'The ChangeSet operations of `plan --operations-file -`.' },
    }, ['args']),
    handler: async (input, { signal }) => {
      const refusal = architectureDocsCommandRefusal(input.args);
      if (refusal !== null) return { content: [{ type: 'text', text: JSON.stringify({ refused: refusal }) }], isError: true };
      const result = await run(input.args as string[], {
        cwd, signal, ...(input.operations === undefined ? {} : { stdin: JSON.stringify(input.operations) }),
      });
      const text = [result.stdout, result.stderr].filter(part => part.trim() !== '').join('\n');
      return {
        content: [{ type: 'text', text: text.length <= TOOL_TEXT_MAX_CHARS ? text : `${text.slice(0, TOOL_TEXT_MAX_CHARS)}\n[output cut]` }],
        isError: !result.ok,
      };
    },
  };
}

export function createArchitectureDocsHost(options: ArchitectureDocsHostOptions): ArchitectureDocsHost {
  const env = withoutRepositorySelectingGitEnv({ ...process.env, ...options.env });
  const runs = new Map<string, RunRecord>();
  const active = new Map<string, Promise<void>>();
  let closed = false;

  const git = (cwd: string, args: readonly string[]) => gitExecFile(['-C', cwd, ...args], { env });

  /** Writes the model in the worktree. The summary is the last answer of the agent. */
  async function writeModel(record: RunRecord, input: ArchitectureDocsRunInput, worktree: string): Promise<void> {
    const { signal } = record.controller;
    const archctx = async (args: readonly string[]) => {
      const result = await options.run_archctx(args, { cwd: worktree, signal });
      if (!result.ok) throw new RunEnded('archctx_failed', result.stderr || result.stdout);
    };
    const nodes = join(worktree, '.archcontext', 'model', 'nodes');
    if (!existsSync(nodes)) {
      await archctx(['init', '--infer', '--model-only', '--name', basename(input.repository_path), '--json']);
      appendFileSync(join(worktree, '.archcontext', 'manifest.yaml'), `docs:\n  language: "${input.language}"\n`);
    }
    await archctx(['index', 'seed', '--json']);

    record.step = 'model';
    const served = await serveHostTools(ARCHITECTURE_DOCS_MCP_SERVER, [archctxTool(options.run_archctx, worktree)], ARCHITECTURE_DOCS_SYSTEM_PROMPT);
    let session: ClaudeSession | undefined;
    try {
      session = await options.open({
        cwd: worktree,
        launchArgs: architectureDocsClaudeLaunchArgs(),
        excludeUserSettings: false,
        appendSystemPrompt: ARCHITECTURE_DOCS_SYSTEM_PROMPT,
        mcpServer: served.server,
      });
      const turn = await session.prompt(renderArchitectureDocsPrompt({
        node_ids: existsSync(nodes) ? readdirSync(nodes).filter(file => file.endsWith('.yaml')).map(file => file.slice(0, -'.yaml'.length)).sort() : [],
        language: LANGUAGE_NAME[input.language],
        schemas: { node: nodeSchema, relation: relationSchema, flow: flowSchema },
      }), { inputId: record.run_id, signal, timeoutMs: options.turn_timeout_ms ?? ARCHITECTURE_DOCS_TURN_TIMEOUT_MS });
      record.summary = publicSummary(turn.text.at(-1) ?? '');
      if (turn.state !== 'completed') throw new RunEnded('agent_failed');
    } catch (error) {
      throw error instanceof RunEnded ? error : new RunEnded('agent_failed');
    } finally {
      await session?.dispose().catch(() => {});
      await served.close();
    }
  }

  /** The host decides the result: archctx validates and renders again after the agent has ended. */
  async function render(record: RunRecord, worktree: string): Promise<'documents' | 'model_only'> {
    const { signal } = record.controller;
    record.step = 'render';
    const archctx = async (...args: readonly string[]) => {
      const result = await options.run_archctx(args, { cwd: worktree, signal });
      if (signal.aborted) throw new RunEnded('agent_failed');
      return result;
    };
    const valid = await archctx('validate', '--json');
    if (!valid.ok || answerField(valid, 'data', 'valid') !== true) throw new RunEnded('model_invalid');
    await archctx('projection', 'apply', '--json');
    const check = await archctx('projection', 'check', '--json');
    return check.ok && answerField(check, 'status') === 'noop' ? 'documents' : 'model_only';
  }

  async function execute(record: RunRecord, input: ArchitectureDocsRunInput): Promise<void> {
    const suffix = record.run_id.slice(0, 8);
    const branch = `rh/architecture-docs-${suffix}`;
    // Outside the `<repo>-wt-*` names, so the managed worktree sweep never selects it.
    const directory = `architecture-docs.${basename(input.repository_path)}.${suffix}`;
    let worktree: string | null = null;
    let base: string | null = null;
    let kept = false;
    let outcome: ArchitectureDocsOutcome;
    try {
      worktree = join(managedWorktreeRoot(env), directory);
      base = (await git(input.repository_path, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
      await git(input.repository_path, ['worktree', 'add', '--quiet', '-b', branch, worktree, base]);
      await writeModel(record, input, worktree);
      outcome = await render(record, worktree);
      const root = worktree;
      // Only archctx writes in this worktree, so each change of a tracked file is its output. A new file must be a declared one.
      const present = [...OUTPUT_PATHS, ...declaredOutputs(root)].filter(path => existsSync(join(root, path)));
      await git(worktree, ['add', '--update']);
      await git(worktree, ['--literal-pathspecs', 'add', '--', ...present]);
      const files = (await git(worktree, ['diff', '--cached', '--name-only', '-z'])).split('\0').filter(Boolean);
      if (files.length === 0) {
        outcome = 'unchanged';
      } else {
        // A hook of the repository needs its installed dependencies, which a new worktree does not have.
        await git(worktree, ['-c', 'commit.gpgsign=false', 'commit', '--no-verify', '--quiet', '-m', COMMIT_MESSAGE]);
        kept = true;
        record.files = files.filter(isPublicRepoPath).slice(0, ARCHITECTURE_DOCS_MAX_FILES);
      }
    } catch (error) {
      outcome = error instanceof RunEnded ? error.outcome : 'git_failed';
      const detail = error instanceof RunEnded ? error.detail : error instanceof GitExecError ? error.stderr : '';
      if (detail !== '') record.summary = publicSummary(detail);
    }
    if (worktree !== null && base !== null) {
      await git(input.repository_path, ['worktree', 'remove', '--force', worktree]).catch(() => {});
      // The old value guards the branch: only the untouched branch of this run goes away.
      if (!kept) await git(input.repository_path, ['update-ref', '-d', `refs/heads/${branch}`, base]).catch(() => {});
    }
    record.branch = kept ? branch : null;
    record.outcome = outcome;
    record.step = 'ended';
  }

  return {
    dispatch(input) {
      if (closed) throw new ArchitectureDocsHostError('runtime_unavailable');
      if (active.has(input.repository_id)) throw new ArchitectureDocsHostError('run_active');
      const record: RunRecord = {
        run_id: randomUUID(), repository_id: input.repository_id, controller: new AbortController(),
        step: 'prepare', outcome: null, branch: null, files: [], summary: '',
      };
      runs.set(record.run_id, record);
      for (const id of runs.keys()) {
        if (runs.size <= MAX_RETAINED_RUNS) break;
        if (runs.get(id)!.step === 'ended') runs.delete(id);
      }
      active.set(input.repository_id, execute(record, input).finally(() => active.delete(input.repository_id)));
      return { run_id: record.run_id };
    },
    view(runId) {
      const record = runs.get(runId);
      if (record === undefined) return null;
      const { run_id, repository_id, step, outcome, branch, files, summary } = record;
      return decodeArchitectureDocsView({
        protocol: ARCHITECTURE_DOCS_PROTOCOL, kind: ARCHITECTURE_DOCS_VIEW_KIND, run_id, repository_id, step, outcome, branch, files, summary,
      });
    },
    async close() {
      closed = true;
      for (const record of runs.values()) record.controller.abort();
      await Promise.allSettled([...active.values()]);
    },
  };
}
