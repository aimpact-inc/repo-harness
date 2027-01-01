import { isRecord } from '../evidence/is-record';
import { publicDevActivityText } from '../public-projections/public-text';
import {
  WORKTREE_CLAUDE_CREDENTIAL_FILE_NAMES,
  WORKTREE_CLAUDE_DENIED_READ_RULES,
  WORKTREE_CLAUDE_FILE_TOOLS,
  restrictedClaudeLaunchArgs,
} from './restricted-claude-launch';

export const ARCHITECTURE_DOCS_PROTOCOL = 2 as const;
export const ARCHITECTURE_DOCS_STATUS_KIND = 'architecture_docs_status' as const;
export const ARCHITECTURE_DOCS_RUN_ACCEPTED_KIND = 'architecture_docs_run_accepted' as const;
export const ARCHITECTURE_DOCS_RUN_VIEW_KIND = 'architecture_docs_run_view' as const;
export const ARCHITECTURE_DOCS_MCP_SERVER = 'rh_arch_docs' as const;

export const ARCHITECTURE_DOCS_ACTION_KINDS = ['bootstrap_model', 'refresh_docs'] as const;
export type ArchitectureDocsActionKind = (typeof ARCHITECTURE_DOCS_ACTION_KINDS)[number];

export const ARCHITECTURE_DOCS_RECOMMENDED_ACTIONS = ['bootstrap_model', 'refresh_docs', 'up_to_date'] as const;
export type ArchitectureDocsRecommendedAction = (typeof ARCHITECTURE_DOCS_RECOMMENDED_ACTIONS)[number];

export const ARCHITECTURE_DOCS_RUN_MODES = ['agent'] as const;
export type ArchitectureDocsRunMode = (typeof ARCHITECTURE_DOCS_RUN_MODES)[number];

export const ARCHITECTURE_DOCS_RUN_STATES = ['running', 'completed', 'failed'] as const;
export type ArchitectureDocsRunState = (typeof ARCHITECTURE_DOCS_RUN_STATES)[number];

export const ARCHITECTURE_DOCS_DELIVERIES = ['none', 'pull_request', 'local_branch', 'up_to_date'] as const;
export type ArchitectureDocsDelivery = (typeof ARCHITECTURE_DOCS_DELIVERIES)[number];

/** Where a run that starts now puts its result: a pull request with the remote `origin`, else a local branch. */
export const ARCHITECTURE_DOCS_RUN_TARGETS = ['pull_request', 'local_branch'] as const satisfies readonly ArchitectureDocsDelivery[];
export type ArchitectureDocsRunTarget = (typeof ARCHITECTURE_DOCS_RUN_TARGETS)[number];

export const ARCHITECTURE_DOCS_RUNTIME_IDS = ['claude'] as const;
export type ArchitectureDocsRuntimeId = (typeof ARCHITECTURE_DOCS_RUNTIME_IDS)[number];

const REPOSITORY_ID_SOURCE = '([A-Za-z0-9][A-Za-z0-9._-]{0,127})';
const RUN_ID_SOURCE = '([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})';

export const OPERATOR_ARCHITECTURE_DOCS_STATUS_ROUTE = new RegExp(
  `^\\/api\\/v1\\/repositories\\/${REPOSITORY_ID_SOURCE}\\/architecture\\/docs-status$`,
  'u',
);
export const OPERATOR_ARCHITECTURE_DOCS_RUNS_ROUTE = /^\/api\/v1\/architecture\/docs-runs$/u;
export const OPERATOR_ARCHITECTURE_DOCS_RUN_VIEW_ROUTE = new RegExp(
  `^\\/api\\/v1\\/architecture\\/docs-runs\\/${RUN_ID_SOURCE}$`,
  'u',
);

const REPOSITORY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const RUN_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const COMMIT_SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
/** Each run has its own branch, so a run never replaces the commits of an earlier one. */
export const ARCHITECTURE_DOCS_BRANCH_PREFIX = 'archctx/docs-steward-' as const;
const DOCS_BRANCH_PATTERN = new RegExp(`^${ARCHITECTURE_DOCS_BRANCH_PREFIX}[0-9a-f]{8}$`, 'u');
const HTTPS_URL_PATTERN = /^https:\/\/[^\s<>"]{1,500}$/u;
const SUMMARY_MAX_CHARS = 600;

/** null: the check did not run or gave no answer. */
export interface ArchitectureDocsStatusFacts {
  readonly adopted: boolean;
  readonly model_valid: boolean | null;
  readonly unapplied_adrs: number | null;
}

export interface ArchitectureDocsStatusV2 extends ArchitectureDocsStatusFacts {
  readonly protocol: typeof ARCHITECTURE_DOCS_PROTOCOL;
  readonly kind: typeof ARCHITECTURE_DOCS_STATUS_KIND;
  readonly repository_id: string;
  readonly head_sha: string | null;
  readonly delivery: ArchitectureDocsRunTarget;
  readonly recommended_action: ArchitectureDocsRecommendedAction;
  readonly active_run_id: string | null;
}

export interface ArchitectureDocsRunDispatchRequestV2 {
  readonly repository_id: string;
  readonly action: ArchitectureDocsActionKind;
  readonly runtime: string | null;
}

export interface ArchitectureDocsRunAcceptedV2 {
  readonly protocol: typeof ARCHITECTURE_DOCS_PROTOCOL;
  readonly kind: typeof ARCHITECTURE_DOCS_RUN_ACCEPTED_KIND;
  readonly run_id: string;
  readonly repository_id: string;
  readonly action: ArchitectureDocsActionKind;
  readonly mode: ArchitectureDocsRunMode;
}

export interface ArchitectureDocsRunViewV2 {
  readonly protocol: typeof ARCHITECTURE_DOCS_PROTOCOL;
  readonly kind: typeof ARCHITECTURE_DOCS_RUN_VIEW_KIND;
  readonly run_id: string;
  readonly repository_id: string;
  readonly action: ArchitectureDocsActionKind;
  readonly mode: ArchitectureDocsRunMode;
  readonly state: ArchitectureDocsRunState;
  readonly delivery: ArchitectureDocsDelivery;
  readonly pr_url: string | null;
  /** The branch that holds the result: on GitHub with `pr_url`, else in the local repository. */
  readonly branch: string | null;
  readonly commit_sha: string | null;
  readonly summary: string;
}

export function isArchitectureDocsRuntimeId(value: unknown): value is ArchitectureDocsRuntimeId {
  return typeof value === 'string' && (ARCHITECTURE_DOCS_RUNTIME_IDS as readonly string[]).includes(value);
}

export function isArchitectureDocsRunId(value: unknown): value is string {
  return typeof value === 'string' && RUN_UUID_PATTERN.test(value);
}

export function recommendArchitectureDocsAction(facts: ArchitectureDocsStatusFacts): ArchitectureDocsRecommendedAction {
  if (!facts.adopted) return 'bootstrap_model';
  // A valid committed model and bound decisions are sufficient; old document output is not an authority.
  return facts.model_valid === true && facts.unapplied_adrs === 0 ? 'up_to_date' : 'refresh_docs';
}

function exactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(record);
  return actual.length === keys.length && keys.every(key => Object.hasOwn(record, key));
}

function nonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function oneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (values as readonly string[]).includes(value);
}

export function decodeArchitectureDocsStatus(value: unknown): ArchitectureDocsStatusV2 {
  if (
    !isRecord(value)
    || !exactKeys(value, [
      'protocol',
      'kind',
      'repository_id',
      'head_sha',
      'delivery',
      'adopted',
      'model_valid',
      'unapplied_adrs',
      'recommended_action',
      'active_run_id',
    ])
    || value.protocol !== ARCHITECTURE_DOCS_PROTOCOL
    || value.kind !== ARCHITECTURE_DOCS_STATUS_KIND
    || typeof value.repository_id !== 'string'
    || !REPOSITORY_ID_PATTERN.test(value.repository_id)
    || !(value.head_sha === null || (typeof value.head_sha === 'string' && COMMIT_SHA_PATTERN.test(value.head_sha)))
    || !oneOf(ARCHITECTURE_DOCS_RUN_TARGETS, value.delivery)
    || typeof value.adopted !== 'boolean'
    || !(value.model_valid === null || typeof value.model_valid === 'boolean')
    || !(value.unapplied_adrs === null || nonNegativeInt(value.unapplied_adrs))
    || !oneOf(ARCHITECTURE_DOCS_RECOMMENDED_ACTIONS, value.recommended_action)
    || !(value.active_run_id === null || isArchitectureDocsRunId(value.active_run_id))
  ) {
    throw new Error('architecture_docs_status_invalid');
  }
  return Object.freeze({
    protocol: ARCHITECTURE_DOCS_PROTOCOL,
    kind: ARCHITECTURE_DOCS_STATUS_KIND,
    repository_id: value.repository_id,
    head_sha: value.head_sha as string | null,
    delivery: value.delivery,
    adopted: value.adopted,
    model_valid: value.model_valid as boolean | null,
    unapplied_adrs: value.unapplied_adrs,
    recommended_action: value.recommended_action,
    active_run_id: value.active_run_id as string | null,
  });
}

export function decodeArchitectureDocsRunDispatchRequest(value: unknown): ArchitectureDocsRunDispatchRequestV2 {
  if (!isRecord(value)) throw new Error('architecture_docs_request_invalid');
  const keys = Object.keys(value);
  if (keys.some(key => !['repository_id', 'action', 'runtime'].includes(key))) {
    throw new Error('architecture_docs_request_invalid');
  }
  if (
    typeof value.repository_id !== 'string'
    || !REPOSITORY_ID_PATTERN.test(value.repository_id)
    || !oneOf(ARCHITECTURE_DOCS_ACTION_KINDS, value.action)
    || !(value.runtime === undefined || value.runtime === null || (typeof value.runtime === 'string' && value.runtime.length > 0 && value.runtime.length <= 64))
  ) {
    throw new Error('architecture_docs_request_invalid');
  }
  return Object.freeze({
    repository_id: value.repository_id,
    action: value.action,
    runtime: value.runtime === undefined ? null : (value.runtime as string | null),
  });
}

export function decodeArchitectureDocsRunAccepted(value: unknown): ArchitectureDocsRunAcceptedV2 {
  if (
    !isRecord(value)
    || !exactKeys(value, ['protocol', 'kind', 'run_id', 'repository_id', 'action', 'mode'])
    || value.protocol !== ARCHITECTURE_DOCS_PROTOCOL
    || value.kind !== ARCHITECTURE_DOCS_RUN_ACCEPTED_KIND
    || !isArchitectureDocsRunId(value.run_id)
    || typeof value.repository_id !== 'string'
    || !REPOSITORY_ID_PATTERN.test(value.repository_id)
    || !oneOf(ARCHITECTURE_DOCS_ACTION_KINDS, value.action)
    || !oneOf(ARCHITECTURE_DOCS_RUN_MODES, value.mode)
  ) {
    throw new Error('architecture_docs_run_accepted_invalid');
  }
  return Object.freeze({
    protocol: ARCHITECTURE_DOCS_PROTOCOL,
    kind: ARCHITECTURE_DOCS_RUN_ACCEPTED_KIND,
    run_id: value.run_id,
    repository_id: value.repository_id,
    action: value.action,
    mode: value.mode,
  });
}

export function decodeArchitectureDocsRunView(value: unknown): ArchitectureDocsRunViewV2 {
  if (
    !isRecord(value)
    || !exactKeys(value, [
      'protocol',
      'kind',
      'run_id',
      'repository_id',
      'action',
      'mode',
      'state',
      'delivery',
      'pr_url',
      'branch',
      'commit_sha',
      'summary',
    ])
    || value.protocol !== ARCHITECTURE_DOCS_PROTOCOL
    || value.kind !== ARCHITECTURE_DOCS_RUN_VIEW_KIND
    || !isArchitectureDocsRunId(value.run_id)
    || typeof value.repository_id !== 'string'
    || !REPOSITORY_ID_PATTERN.test(value.repository_id)
    || !oneOf(ARCHITECTURE_DOCS_ACTION_KINDS, value.action)
    || !oneOf(ARCHITECTURE_DOCS_RUN_MODES, value.mode)
    || !oneOf(ARCHITECTURE_DOCS_RUN_STATES, value.state)
    || !oneOf(ARCHITECTURE_DOCS_DELIVERIES, value.delivery)
    || !(value.pr_url === null || (typeof value.pr_url === 'string' && HTTPS_URL_PATTERN.test(value.pr_url)))
    || !(value.branch === null || (typeof value.branch === 'string' && DOCS_BRANCH_PATTERN.test(value.branch)))
    || !(value.commit_sha === null || (typeof value.commit_sha === 'string' && COMMIT_SHA_PATTERN.test(value.commit_sha)))
    || typeof value.summary !== 'string'
    || value.summary.length > SUMMARY_MAX_CHARS
  ) {
    throw new Error('architecture_docs_run_view_invalid');
  }
  return Object.freeze({
    protocol: ARCHITECTURE_DOCS_PROTOCOL,
    kind: ARCHITECTURE_DOCS_RUN_VIEW_KIND,
    run_id: value.run_id,
    repository_id: value.repository_id,
    action: value.action,
    mode: value.mode,
    state: value.state,
    delivery: value.delivery,
    pr_url: value.pr_url as string | null,
    branch: value.branch as string | null,
    commit_sha: value.commit_sha as string | null,
    summary: value.summary,
  });
}

export const ARCHITECTURE_DOCS_MCP_TOOLS = Object.freeze([
  `mcp__${ARCHITECTURE_DOCS_MCP_SERVER}__run_rh_arch`,
] as const);

/**
 * The only direct document writes are existing ADRs. Model changes go through validated ChangeSets.
 */
const ARCHITECTURE_DOCS_ALLOWED_RULES = Object.freeze([
  'Edit(./docs/adr/**)',
  ...ARCHITECTURE_DOCS_MCP_TOOLS,
] as const);

const ARCHITECTURE_DOCS_DENIED_RULES = Object.freeze([
  ...WORKTREE_CLAUDE_DENIED_READ_RULES,
  ...WORKTREE_CLAUDE_CREDENTIAL_FILE_NAMES.map(name => `Edit(./**/${name})`),
  'Read(./**/.git/config)',
  'Edit(./**/.git/config)',
] as const);

export function architectureDocsClaudeLaunchArgs(): readonly string[] {
  return restrictedClaudeLaunchArgs({
    settingSources: [],
    builtInTools: WORKTREE_CLAUDE_FILE_TOOLS,
    allowedTools: ARCHITECTURE_DOCS_ALLOWED_RULES,
    deniedTools: ARCHITECTURE_DOCS_DENIED_RULES,
  });
}

/** The archctx commands that the prompt names, each with its flags. Every other command and flag is refused. */
const RH_ARCH_COMMANDS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'index seed': ['--json'],
  init: ['--json', '--infer', '--name'],
  'manifest plan': ['--json', '--id', '--decisions'],
  plan: ['--json', '--id', '--operations-file'],
  apply: ['--json', '--id', '--approved', '--expected-worktree-digest'],
  hash: ['--json', '--path'],
  validate: ['--json'],
  'flows check': ['--json'],
});
const FLAGS_WITHOUT_VALUE: ReadonlySet<string> = new Set(['--json', '--infer', '--approved']);

export type ArchitectureDocsCommandRefusal = 'command_not_allowed' | 'argument_not_allowed' | 'path_outside_worktree';

/**
 * Why the MCP `run_rh_arch` tool refuses a call, or null.
 *
 * I1: some archctx flags read a file and print it (`resolve --paths-from`, `plan --body-file`), which passes the Read
 * rules of the session. So the ChangeSet operations arrive on stdin (`--operations-file -`) and no other file is read.
 */
export function architectureDocsCommandRefusal(argv: unknown): ArchitectureDocsCommandRefusal | null {
  if (!Array.isArray(argv) || !argv.every((arg): arg is string => typeof arg === 'string' && arg.length > 0 && !arg.includes('\0'))) {
    return 'argument_not_allowed';
  }
  const [group, first, second] = argv as readonly string[];
  if (group !== 'arch' || first === undefined) return 'command_not_allowed';
  const command = [`${first} ${second ?? ''}`, first].find(name => Object.hasOwn(RH_ARCH_COMMANDS, name));
  if (command === undefined) return 'command_not_allowed';
  const flags = RH_ARCH_COMMANDS[command]!;
  for (let index = 1 + command.split(' ').length; index < argv.length; index += 1) {
    const flag = argv[index]!;
    if (!flags.includes(flag)) return 'argument_not_allowed';
    if (FLAGS_WITHOUT_VALUE.has(flag)) continue;
    index += 1;
    const value = argv[index];
    if (value === undefined || (value === '-') !== (flag === '--operations-file')) return 'argument_not_allowed';
    if (/^(?:[/\\~]|[A-Za-z]:)/u.test(value) || value.split(/[/\\]/u).includes('..')) return 'path_outside_worktree';
  }
  return null;
}

export function sanitizeArchitectureDocsSummary(raw: string): string {
  const cleaned = publicDevActivityText(raw).replace(/\s+/gu, ' ').trim();
  return cleaned.length <= SUMMARY_MAX_CHARS ? cleaned : `${cleaned.slice(0, SUMMARY_MAX_CHARS - 3)}...`;
}

export interface ArchitectureDocsPromptInput {
  readonly repositoryId: string;
  readonly action: ArchitectureDocsActionKind;
  readonly modelValid: boolean | null;
  readonly unappliedAdrs: number | null;
  readonly existingAdrPaths: readonly string[];
  /** The JSON Schemas of a node, a relation and a flow, as archctx publishes them. */
  readonly schemas: Readonly<Record<'node' | 'relation' | 'flow', unknown>>;
}

export function renderArchitectureDocsAgentPrompt(input: ArchitectureDocsPromptInput): string {
  const adrList = input.existingAdrPaths.length > 0
    ? input.existingAdrPaths.slice(0, 32).map(path => JSON.stringify(path)).join(', ')
    : 'none';
  const lines = [
    `Maintain the canonical architecture model for repository ${input.repositoryId} in this isolated worktree.`,
    `Action: ${input.action}. Status facts: modelValid=${input.modelValid ?? 'unknown'}, unappliedAdrs=${input.unappliedAdrs ?? 'unknown'}.`,
    `Existing ADR files: ${adrList}.`,
    'HARD RULES:',
    '- Use only the served tool `run_rh_arch` for CLI commands (never run bare `archctx` and never call Bash).',
    '- NEVER invent or create new ADR files from source code. Only normalize frontmatter (`archcontext.adr/v1`) and populate accurate `appliesTo` node IDs on existing ADR files listed above.',
    '- Edit and Write work only under `docs/adr/`. Change every file under `.archcontext/` through a ChangeSet.',
    '- Do not generate or modify static architecture documents or maps. The App reads the canonical model.',
    'HOW TO CHANGE THE MODEL:',
    '- Plan one ChangeSet at a time: `["arch", "plan", "--id", "changeset.<name>", "--operations-file", "-", "--json"]`, with the operations in the `operations` argument of `run_rh_arch`. An operation is `{"op":"create_entity"|"update_entity_fields"|"delete_entity","path":".archcontext/model/nodes/<id>.yaml","expectedHash":"missing" or the hash,"body":"<the complete YAML document>"}`; a delete has no body. Relations are in `.archcontext/model/relations/`, flows in `.archcontext/model/flows/`.',
    '- Read the hash of an existing file with `["arch", "hash", "--path", "<file>"]`.',
    '- Then call `["arch", "apply", "--id", "<the same id>", "--approved", "--expected-worktree-digest", "<draft.base.worktreeDigest of the plan>", "--json"]`.',
    '- When apply answers `native-context-model-invalid`, call `["arch", "validate", "--json"]`: errors that were there before also block an apply. Put their repair in the same ChangeSet.',
    '- A capability needs `extensions.contractFiles.agents` and `extensions.contractFiles.claude` (the AGENTS.md and CLAUDE.md path of its main folder; the files need not exist), a `component.*` node with it as `parent`, a relation between two of its nodes, and one flow: `applicability: required` with steps that name real symbols, or `not-applicable` with a `rationale`.',
    ...(['node', 'relation', 'flow'] as const).map(name => `- Schema of a ${name}: ${JSON.stringify(input.schemas[name])}`),
    'STEPS:',
    '1. Call `run_rh_arch` with `["arch", "index", "seed", "--json"]`.',
    ...(input.action === 'bootstrap_model'
      ? [
          '2. If `.archcontext/manifest.yaml` is missing, call `run_rh_arch` with `["arch", "init", "--name", "' + input.repositoryId + '"]`.',
          ...(input.existingAdrPaths.length > 0
            ? ['   Bind `docs/adr` in `.archcontext/manifest.yaml` with `["arch", "manifest", "plan", "--id", "changeset.manifest.decisions", "--decisions", "docs/adr"]` and `apply`, then normalize existing ADR frontmatter and accurate `appliesTo` node IDs without creating any new ADR files.']
            : []),
          '   Author semantic capabilities, layers, components, relations, and P1/P2 flows with ChangeSets, backed by current source and contract evidence.',
        ]
      : [
          '2. Run model validation and `["arch", "flows", "check", "--json"]`. Trace source and contracts; repair the canonical graph and unapplied or dangling `appliesTo` references on existing `docs/adr/ADR-*.md` (never create new ADRs).',
        ]),
    '3. Verify with `["arch", "validate", "--json"]` and `["arch", "flows", "check", "--json"]`. Report a concise summary of what changed.',
  ];
  return lines.join('\n');
}
