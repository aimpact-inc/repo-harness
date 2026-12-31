import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js';

import {
  checkEnvironmentDocContent,
  ENVIRONMENT_DOC_CONTENT_MAX_BYTES,
  environmentRepairPlan,
  ENVIRONMENT_CHAT_MCP_SERVER,
  ENVIRONMENT_CHAT_WITHHELD,
  hasEnvironmentChatMask,
  mergeEnvironmentDocKeys,
  placeEnvironmentDoc,
  publicEnvironmentChatText,
  type EnvironmentChatToolCategory,
  type EnvironmentChatToolV1,
  type EnvironmentDocZone,
} from '../../core/operator/environment-chat';
import type { SeatPoolV1 } from '../../core/board/seats-dispatch/seat-pool';
import type { SetupSnapshotV2 } from '../../core/setup/types';
import type { SharedSettingsRefusal } from './global-cli';
import type { SecurityFinding, SecurityScanReport } from '../../core/security/scan-report';
import { publishFileByRename } from '../atomic-append';
import type { ClaudeMcpServer } from './restricted-claude-session';

/**
 * The served rh tools of one environment chat session (G40). They are the only
 * tools the runtime has: the setup check, the setup repair actions, the
 * read, write and key update of whitelisted config files, and the read,
 * preview and confirmed write of the worker seat tiers and of the reviewed
 * security findings. Credentials, login, permissions
 * and deletion are a hard boundary: a call that needs one gets the command for
 * the user, never an action. Each call lands in the ledger of the turn that
 * runs, so the view shows what the agent did without raw arguments.
 */

export type EnvironmentRhResult = { readonly ok: true; readonly stdout: string } | { readonly ok: false; readonly stderr: string };

export type EnvironmentSetupRead =
  | { readonly ok: true; readonly snapshot: SetupSnapshotV2 }
  | { readonly ok: false };

export interface EnvironmentChatToolPorts {
  /** A fresh setup check: the setup collector's child, never the cache. */
  readonly check: (signal: AbortSignal) => Promise<EnvironmentSetupRead>;
  /** Runs `rh <argv>` with no shell; `ok` when it exited 0. The directory is HOME, or the one that `check` reads. */
  readonly run_rh: (argv: readonly string[], signal: AbortSignal, directory?: 'home' | 'setup_check') => Promise<EnvironmentRhResult>;
  /** Why the settings that the global rh also reads may not change now; null when they may. */
  readonly shared_settings_refusal: () => Promise<SharedSettingsRefusal | null>;
  /** The roots of the registered repositories; a write under one is refused. */
  readonly code_roots: () => readonly string[];
}

/** The turn that a call belongs to; null between turns, when every acting tool refuses. */
export interface EnvironmentChatTurnLedger {
  readonly turn_id: string;
  /** The one repair action that the user sent with this turn; null for a typed turn. */
  readonly action_id: string | null;
  readonly record: (entry: EnvironmentChatToolV1) => void;
}

export interface EnvironmentChatToolContext {
  readonly home: string;
  /** The private directory that keeps a copy of each file before the agent overwrites it. */
  readonly backup_dir: string;
  /** The private directory of the previews that wait for confirmation. It outlives the tool server, because a closed session resumes. */
  readonly proposal_dir: string;
  readonly ports: EnvironmentChatToolPorts;
  readonly turn: () => EnvironmentChatTurnLedger | null;
}

interface HostTool extends Tool {
  readonly handler: (input: Readonly<Record<string, unknown>>, context: { readonly signal: AbortSignal }) =>
    string | CallToolResult | Promise<string | CallToolResult>;
}

const OBJECT = (properties: Record<string, object>, required: string[]): Tool['inputSchema'] =>
  Object.freeze({ type: 'object', properties, required, additionalProperties: false });

function reply(value: unknown): string {
  return JSON.stringify(value);
}

/** The git work tree test reads no process: a `.git` entry in the directory or any parent. */
export function insideGitWorkTree(directory: string): boolean {
  for (let current = resolve(directory); ; current = dirname(current)) {
    if (existsSync(join(current, '.git'))) return true;
    if (dirname(current) === current) return false;
  }
}

/** The real path of a requested file: the file itself when it exists, else its nearest existing parent plus the rest. */
function resolvedPath(absolute: string): string {
  const rest: string[] = [];
  let current = absolute;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) return absolute;
    rest.unshift(basename(current));
    current = parent;
  }
  return join(realpathSync(current), ...rest);
}

/** A native path in the `/` form that the whitelist rule reads: Windows `\\` separators become `/`. */
export function slashPath(path: string, separator: string = sep): string {
  return separator === '\\' ? path.replaceAll('\\', '/') : path;
}

function absoluteOf(home: string, requested: string): string {
  return requested.startsWith('~/') ? join(home, requested.slice(2)) : requested;
}

/** The place of a requested path; a refusal names its code. */
export function placeRequestedDoc(context: Pick<EnvironmentChatToolContext, 'home' | 'ports'>, requested: unknown) {
  if (typeof requested !== 'string') return { ok: false as const, code: 'path_invalid' as const };
  const absolute = absoluteOf(context.home, requested);
  if (!isAbsolute(absolute)) return { ok: false as const, code: 'path_invalid' as const };
  const resolved = resolvedPath(resolve(absolute));
  // The git test starts at the nearest existing directory of the target.
  let directory = dirname(resolved);
  while (!existsSync(directory) && dirname(directory) !== directory) directory = dirname(directory);
  return placeEnvironmentDoc({
    home: slashPath(realpathSync(context.home)),
    requested: requested.startsWith('~/') ? requested : slashPath(resolve(requested)),
    resolved: slashPath(resolved),
    code_roots: context.ports.code_roots().map(root => slashPath(root)),
    in_git_work_tree: insideGitWorkTree(directory),
  });
}

function readExisting(path: string): string | null {
  if (!existsSync(path)) return null;
  const stat = lstatSync(path);
  if (!stat.isFile()) throw new Error('not_a_file');
  return readFileSync(path, 'utf8');
}

type RecordTool = (category: EnvironmentChatToolCategory, name: string, state: EnvironmentChatToolV1['state'], file?: string | null, refusal?: string | null) => void;

const SEAT_TIERS_GUIDE = fileURLToPath(new URL('../../../assets/skills/repo-harness-setup/references/seat-tiers.md', import.meta.url));

/** The `{ error, message }` line that an rh command prints when it refuses. */
function rhRefusal(stderr: string): { readonly error: string; readonly message: string } | null {
  for (const line of stderr.trim().split('\n').reverse()) {
    try {
      const { error, message } = JSON.parse(line) as { error?: unknown; message?: unknown };
      if (typeof error === 'string' && typeof message === 'string') return { error, message };
    } catch { /* another line can hold the refusal */ }
  }
  return null;
}

/** A previewed write: the input file of the rh command and the configuration revision that the preview read. */
interface Proposal { readonly turn_id: string; readonly revision: string; readonly input: string }

/**
 * One rh command that writes only what the owner confirmed. `preview` keeps the
 * checked input in a private file. `apply` takes no input: it runs the last
 * preview, and only in a later typed turn, after the owner could read it.
 */
function confirmedCommand(context: EnvironmentChatToolContext, note: RecordTool, options: {
  readonly file: string;
  readonly preview: string;
  readonly apply: string;
  readonly run: (file: string, extra: readonly string[], signal: AbortSignal) => Promise<EnvironmentRhResult>;
}) {
  const path = join(context.proposal_dir, options.file);
  const clear = () => rmSync(path, { force: true });
  const refuse = (category: EnvironmentChatToolCategory, name: string, code: string, message: string): CallToolResult => {
    note(category, name, 'refused', null, code);
    return { content: [{ type: 'text', text: reply({ refused: code, message: publicEnvironmentChatText(message, context.home) }) }], isError: true };
  };
  const failed = (category: EnvironmentChatToolCategory, name: string, stderr: string): CallToolResult => {
    const refusal = rhRefusal(stderr);
    if (refusal !== null) return refuse(category, name, refusal.error, refusal.message);
    note(category, name, 'failed');
    return { content: [{ type: 'text', text: reply({ result: 'command_failed' }) }], isError: true };
  };
  const run = async (input: string, extra: readonly string[], signal: AbortSignal) => {
    const directory = mkdtempSync(join(tmpdir(), 'rh-environment-chat-'));
    try {
      const file = join(directory, options.file);
      writeFileSync(file, input, { mode: 0o600 });
      return await options.run(file, [...extra, '--json'], signal);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  };
  return {
    refuse,
    failed,
    clear,
    /** Checks the input with `--dry-run` and keeps it. Without a revision, the preview binds the one that the command read. */
    async preview(input: string, revision: string | null, signal: AbortSignal, answer: (result: Record<string, unknown>) => object): Promise<string | CallToolResult> {
      const turn = context.turn();
      clear();
      if (turn === null) return refuse('read', options.preview, 'no_active_turn', 'No turn is running.');
      const result = await run(input, [...(revision === null ? [] : ['--expected-revision', revision]), '--dry-run'], signal);
      if (!result.ok) return failed('read', options.preview, result.stderr);
      const output = JSON.parse(result.stdout) as Record<string, unknown>;
      const proposal: Proposal = { turn_id: turn.turn_id, revision: output.config_revision as string, input };
      publishFileByRename(path, Buffer.from(reply(proposal)), `${path}.tmp-${randomUUID()}`);
      note('read', options.preview, 'ok');
      return reply({ ...answer(output), next: `Ask the user to confirm this list. Then call ${options.apply} in the turn of the answer.` });
    },
    async apply(signal: AbortSignal, answer: (result: Record<string, unknown>) => object): Promise<string | CallToolResult> {
      const turn = context.turn();
      const proposal = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as Proposal : null;
      if (proposal === null) return refuse('repair', options.apply, 'preview_required', `Call ${options.preview} first.`);
      if (turn === null || turn.action_id !== null || turn.turn_id === proposal.turn_id) {
        return refuse('repair', options.apply, 'confirmation_required', 'The user must confirm the previewed list in a later message.');
      }
      const blocked = await context.ports.shared_settings_refusal();
      if (blocked !== null) return refuse('repair', options.apply, blocked.code, `${blocked.message} Give the user this command: ${blocked.next_action}`);
      clear();
      const result = await run(proposal.input, ['--expected-revision', proposal.revision], signal);
      if (!result.ok) return failed('repair', options.apply, result.stderr);
      note('repair', options.apply, 'ok');
      return reply({ result: 'written', ...answer(JSON.parse(result.stdout) as Record<string, unknown>) });
    },
  };
}

/** The worker seat tiers through `rh seats`. The owner decides the table. */
function seatTierTools(context: EnvironmentChatToolContext, note: RecordTool): readonly HostTool[] {
  const command = confirmedCommand(context, note, {
    file: 'seat-tiers.json', preview: 'preview_seat_tiers', apply: 'apply_seat_tiers',
    run: (file, extra, signal) => context.ports.run_rh(['seats', 'tiers', '--file', file, ...extra], signal),
  });

  const read: HostTool = {
    name: 'read_seat_tiers',
    description: 'Reads the worker seat tiers for the check doctor.seat-tiers: the present lists, their config_revision, the available models and the guide for the table. Follow the guide, but use preview_seat_tiers and apply_seat_tiers where it names `rh seats tiers --file`.',
    inputSchema: OBJECT({}, []),
    annotations: { readOnlyHint: true },
    handler: async (_input, { signal }) => {
      const pool = await context.ports.run_rh(['seats', 'pool', '--json'], signal);
      if (!pool.ok) return command.failed('read', 'read_seat_tiers', pool.stderr);
      const present = await context.ports.run_rh(['seats', 'tiers', '--json'], signal);
      if (!present.ok) return command.failed('read', 'read_seat_tiers', present.stderr);
      const { models } = JSON.parse(pool.stdout) as SeatPoolV1;
      const { config_revision, tiers } = JSON.parse(present.stdout) as { config_revision: string; tiers: unknown };
      const text = reply({
        config_revision, tiers,
        models: models.filter(model => model.status === 'available').map(({ runtime, model, efforts, account, known }) => ({ runtime, model, efforts, account, known })),
        guide: readFileSync(SEAT_TIERS_GUIDE, 'utf8'),
      });
      note('read', 'read_seat_tiers', 'ok');
      return text;
    },
  };

  const preview: HostTool = {
    name: 'preview_seat_tiers',
    description: 'Checks a whole seat tiers table and writes nothing. `tiers` states deep, normal, fast, frontend and unrouted; a worker seat that it leaves out is removed. Show the user the resulting table with each removed seat and ask for confirmation.',
    inputSchema: OBJECT({ tiers: { type: 'object' }, config_revision: { type: 'string' } }, ['tiers', 'config_revision']),
    annotations: { readOnlyHint: true },
    handler: (input, { signal }) => command.preview(reply(input.tiers ?? null), String(input.config_revision), signal,
      ({ after, added, removed, changed_keys }) => ({ after, added, removed, changed_keys })),
  };

  const apply: HostTool = {
    name: 'apply_seat_tiers',
    description: 'Writes the table of the last preview_seat_tiers call. Call it only when the user confirmed that table in a message after the preview.',
    inputSchema: OBJECT({}, []),
    handler: (_input, { signal }) => command.apply(signal, ({ added, removed, changed_keys }) => ({ added, removed, changed_keys })),
  };

  return [read, preview, apply];
}

interface ReviewableFinding {
  readonly id: string;
  /** The entry of `rh security review`; null when only the user can handle the finding. */
  readonly entry: { readonly filePath: string; readonly ruleId: string; readonly group?: string; readonly commandSha256: string } | null;
  readonly view: Readonly<Record<string, unknown>>;
}

/** One row for each exception that the owner can record: the same command in several events is one row. */
function reviewableFindings(findings: readonly SecurityFinding[], home: string): readonly ReviewableFinding[] {
  const rows = new Map<string, SecurityFinding[]>();
  for (const finding of findings) {
    const key = JSON.stringify([finding.filePath, finding.ruleId, finding.severity, finding.group ?? null, finding.commandSha256 ?? finding.summary]);
    rows.set(key, [...rows.get(key) ?? [], finding]);
  }
  return [...rows].map(([key, same]) => {
    const { filePath, ruleId, severity, group, command, commandSha256 } = same[0]!;
    const text = command === undefined ? null : publicEnvironmentChatText(command, home);
    const reviewable = severity === 'warn' && commandSha256 !== undefined && text !== ENVIRONMENT_CHAT_WITHHELD;
    const id = createHash('sha256').update(key).digest('hex').slice(0, 12);
    return {
      id,
      entry: reviewable ? { filePath, ruleId, ...(group === undefined ? {} : { group }), commandSha256 } : null,
      view: {
        id, file: publicEnvironmentChatText(filePath, home), rule: ruleId, severity,
        found: [...new Set(same.map(finding => publicEnvironmentChatText(finding.summary, home)))],
        command: text,
        command_shown: text === null ? 'none' : hasEnvironmentChatMask(text) ? 'masked' : 'full',
        reviewable,
      },
    };
  });
}

/**
 * The findings of doctor.security-config through `rh security`. The owner
 * decides which entries are reviewed. The scan and the check use one directory,
 * because the scan also reads the project files of its directory.
 */
function securityReviewTools(context: EnvironmentChatToolContext, note: RecordTool): readonly HostTool[] {
  const runSecurity = (argv: readonly string[], signal: AbortSignal) => context.ports.run_rh(['security', ...argv], signal, 'setup_check');
  const command = confirmedCommand(context, note, {
    file: 'security-review.json', preview: 'preview_security_review', apply: 'apply_security_review',
    run: (file, extra, signal) => runSecurity(['review', '--file', file, ...extra], signal),
  });
  const scan = async (name: string, signal: AbortSignal) => {
    const result = await runSecurity(['scan', '--json'], signal);
    if (!result.ok) return { ok: false as const, answer: command.failed('read', name, result.stderr) };
    const { status, findings } = JSON.parse(result.stdout) as SecurityScanReport;
    return { ok: true as const, status, rows: reviewableFindings(findings, context.home) };
  };

  const read: HostTool = {
    name: 'read_security_findings',
    description: 'Reads the active findings of the check doctor.security-config, one row for each command of a file. Secrets and private paths are masked: `command_shown` is `full`, `masked` or `none`. Only a `reviewable` row can be recorded; the user must correct each other row in the file.',
    inputSchema: OBJECT({}, []),
    annotations: { readOnlyHint: true },
    handler: async (_input, { signal }) => {
      const read = await scan('read_security_findings', signal);
      if (!read.ok) return read.answer;
      note('read', 'read_security_findings', 'ok');
      return reply({ status: read.status, findings: read.rows.map(row => row.view) });
    },
  };

  const preview: HostTool = {
    name: 'preview_security_review',
    description: 'Checks which findings to record as reviewed and writes nothing. Each entry has the `id` of a reviewable row of read_security_findings and a `reason`. Show the user every entry and ask for confirmation.',
    inputSchema: OBJECT({ entries: { type: 'array', items: OBJECT({ id: { type: 'string' }, reason: { type: 'string' } }, ['id', 'reason']) } }, ['entries']),
    annotations: { readOnlyHint: true },
    handler: async (input, { signal }) => {
      command.clear();
      const proposed = Array.isArray(input.entries) ? input.entries as readonly { readonly id?: unknown; readonly reason?: unknown }[] : [];
      const read = await scan('preview_security_review', signal);
      if (!read.ok) return read.answer;
      const chosen = proposed.map(({ id, reason }) => ({ row: read.rows.find(row => row.id === id && row.entry !== null), reason }));
      if (chosen.some(({ row }) => row === undefined)) {
        return command.refuse('read', 'preview_security_review', 'finding_not_reviewable', 'An id does not name a reviewable finding. Call read_security_findings again.');
      }
      return command.preview(reply(chosen.map(({ row, reason }) => ({ ...row!.entry, reason }))), null, signal,
        ({ remaining_findings }) => ({ entries: chosen.map(({ row, reason }) => ({ ...row!.view, reason })), remaining_findings }));
    },
  };

  const apply: HostTool = {
    name: 'apply_security_review',
    description: 'Records the entries of the last preview_security_review call as reviewed. Call it only when the user confirmed that list in a message after the preview.',
    inputSchema: OBJECT({}, []),
    handler: (_input, { signal }) => command.apply(signal, ({ recorded, remaining_findings }) => ({ recorded: (recorded as readonly unknown[]).length, remaining_findings })),
  };

  return [read, preview, apply];
}

export function environmentChatTools(context: EnvironmentChatToolContext): readonly HostTool[] {
  const note: RecordTool = (category, name, state, file = null, refusal = null) => {
    context.turn()?.record(Object.freeze({ name, category, state, file, refusal }));
  };

  const setupCheck: HostTool = {
    name: 'setup_check',
    description: 'Runs `rh setup check` and returns the checks that are not ok: id, status, title, detail and the suggested command.',
    inputSchema: OBJECT({}, []),
    annotations: { readOnlyHint: true },
    handler: async (_input, { signal }) => {
      const read = await context.ports.check(signal);
      if (!read.ok) { note('check', 'setup_check', 'failed'); return { content: [{ type: 'text', text: reply({ error: 'setup_check_unavailable' }) }], isError: true }; }
      note('check', 'setup_check', 'ok');
      return reply({
        status: read.snapshot.status,
        checks: read.snapshot.checks.map(check => ({
          id: check.id, status: check.status, title: check.title,
          detail: publicEnvironmentChatText(check.detail, context.home), command: check.command,
        })),
      });
    },
  };

  const runRepair: HostTool = {
    name: 'run_repair_action',
    description: 'Runs the suggested command of the setup check that the user asked you to fix in this turn. Commands that touch credentials, login, permissions, deletion or a repository come back as text for the user to run.',
    inputSchema: OBJECT({ action_id: { type: 'string' } }, ['action_id']),
    handler: async (input, { signal }) => {
      const refuse = (code: string, extra: Readonly<Record<string, unknown>> = {}) => {
        note('repair', 'run_repair_action', 'refused', null, code);
        return { content: [{ type: 'text' as const, text: reply({ refused: code, ...extra }) }], isError: true };
      };
      const turn = context.turn();
      // The user's Send of a repair prefill authorizes that one action, in that turn only.
      if (turn === null || turn.action_id === null || input.action_id !== turn.action_id) return refuse('action_not_authorized');
      const read = await context.ports.check(signal);
      if (!read.ok) return refuse('setup_check_unavailable');
      const check = read.snapshot.checks.find(candidate => candidate.id === turn.action_id);
      if (check === undefined) { note('repair', 'run_repair_action', 'ok'); return reply({ result: 'already_passing' }); }
      const plan = environmentRepairPlan(check.command);
      if (plan.kind === 'seat_tiers') return refuse('use_seat_tiers_tools');
      if (plan.kind === 'security_review') return refuse('use_security_review_tools');
      if (plan.kind === 'command_only') return refuse(plan.reason, { command_for_user: check.command });
      const blocked = await context.ports.shared_settings_refusal();
      if (blocked !== null) return refuse(blocked.code, { message: blocked.message, command_for_user: blocked.next_action });
      const { ok } = await context.ports.run_rh(plan.argv, signal);
      note('repair', 'run_repair_action', ok ? 'ok' : 'failed');
      return ok ? reply({ result: 'ran' }) : { content: [{ type: 'text', text: reply({ result: 'command_failed' }) }], isError: true };
    },
  };

  const readConfig: HostTool = {
    name: 'read_config_file',
    description: 'Reads one whitelisted config file under the home directory (`~/...`): rh install state and each runtime\'s hooks and skills. Secrets come back masked.',
    inputSchema: OBJECT({ path: { type: 'string' } }, ['path']),
    annotations: { readOnlyHint: true },
    handler: (input) => {
      const place = placeRequestedDoc(context, input.path);
      if (!place.ok) { note('read', 'read_config_file', 'refused', null, place.code); return { content: [{ type: 'text', text: reply({ refused: place.code }) }], isError: true }; }
      let text: string | null;
      try { text = readExisting(join(context.home, place.relative)); } catch { note('read', 'read_config_file', 'refused', place.display, 'not_a_file'); return { content: [{ type: 'text', text: reply({ refused: 'not_a_file' }) }], isError: true }; }
      note('read', 'read_config_file', 'ok', place.display);
      return reply({ path: place.display, exists: text !== null, content: text === null ? null : publicEnvironmentChatText(text, context.home) });
    },
  };

  /**
   * One write of a whitelisted file: the place rule, the content rule, a backup
   * of the old file, then an atomic rename. `contentOf` makes the new content
   * from the old file, or names the refusal.
   */
  const writeDoc = async (
    name: string,
    path: unknown,
    contentOf: (zone: EnvironmentDocZone, before: string | null) => { readonly ok: true; readonly content: string } | { readonly ok: false; readonly code: string },
  ) => {
    const refuse = (code: string, file: string | null = null, extra: Readonly<Record<string, unknown>> = {}) => {
      note('write', name, 'refused', file, code);
      return { content: [{ type: 'text' as const, text: reply({ refused: code, ...extra }) }], isError: true };
    };
    if (context.turn() === null) return refuse('no_active_turn');
    const place = placeRequestedDoc(context, path);
    if (!place.ok) return refuse(place.code);
    if (place.zone.id === 'repo_harness_config') {
      const blocked = await context.ports.shared_settings_refusal();
      if (blocked !== null) return refuse(blocked.code, place.display, { message: blocked.message, command_for_user: blocked.next_action });
    }
    const target = join(realpathSync(context.home), place.relative);
    let before: string | null;
    try { before = readExisting(target); } catch { return refuse('not_a_file', place.display); }
    const next = contentOf(place.zone, before);
    if (!next.ok) return refuse(next.code, place.display);
    if (before !== null) {
      // The old file stays restorable: a copy goes to the session's private backup directory first.
      mkdirSync(context.backup_dir, { recursive: true, mode: 0o700 });
      publishFileByRename(join(context.backup_dir, `${randomUUID()}.bak`), Buffer.from(before), join(context.backup_dir, `.${randomUUID()}.tmp`));
    }
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    publishFileByRename(target, Buffer.from(next.content), join(dirname(target), `.rh-environment-${randomUUID()}.tmp`));
    note('write', name, 'ok', place.display);
    return reply({ path: place.display, written: true });
  };

  const writeConfig: HostTool = {
    name: 'write_config_file',
    description: 'Writes the whole content of one whitelisted config file under the home directory (`~/...`). It never deletes a file, never writes in a code repository and never writes a secret or a read mask such as `[private path]`. For `~/.claude/settings.json` use update_config_keys.',
    inputSchema: OBJECT({ path: { type: 'string' }, content: { type: 'string' } }, ['path', 'content']),
    handler: (input) => writeDoc('write_config_file', input.path, (zone, before) => {
      if (typeof input.content !== 'string') return { ok: false, code: 'content_invalid' };
      if (Buffer.byteLength(input.content) > ENVIRONMENT_DOC_CONTENT_MAX_BYTES) return { ok: false, code: 'content_too_large' };
      const refusal = checkEnvironmentDocContent(zone, before, input.content);
      return refusal === null ? { ok: true, content: input.content } : { ok: false, code: refusal };
    }),
  };

  const updateConfigKeys: HostTool = {
    name: 'update_config_keys',
    description: 'Replaces only the named top-level keys of one whitelisted JSON config file under the home directory (`~/...`) and keeps every other key as it is on disk. In `~/.claude/settings.json` only `hooks` may change. Send the whole new value of each key, without read masks such as `[private path]`.',
    inputSchema: OBJECT({ path: { type: 'string' }, values: { type: 'object' } }, ['path', 'values']),
    handler: (input) => writeDoc('update_config_keys', input.path, (zone, before) => mergeEnvironmentDocKeys(zone, before, input.values)),
  };

  return Object.freeze([setupCheck, runRepair, readConfig, writeConfig, updateConfigKeys, ...seatTierTools(context, note), ...securityReviewTools(context, note)]);
}

/** This endpoint exists only while the chat session owns the tools. */
export async function serveEnvironmentChatTools(
  context: EnvironmentChatToolContext,
  instructions: string,
): Promise<{ readonly server: ClaudeMcpServer; readonly close: () => Promise<void> }> {
  const name = ENVIRONMENT_CHAT_MCP_SERVER;
  const tools = environmentChatTools(context);
  const mcp = new Server({ name, version: '1' }, { capabilities: { tools: {} }, instructions });
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, enableJsonResponse: true });
  const closing = new AbortController();
  const authorization = `Bearer ${randomBytes(32).toString('base64url')}`;
  const expected = Buffer.from(authorization);
  mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map(({ handler: _handler, ...definition }) => definition),
  }));
  mcp.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    const tool = tools.find(candidate => candidate.name === params.name);
    if (tool === undefined) return { content: [{ type: 'text', text: 'Unknown environment chat tool' }], isError: true };
    const answer = await tool.handler(params.arguments ?? {}, { signal: AbortSignal.any([signal, closing.signal]) });
    return typeof answer === 'string' ? { content: [{ type: 'text', text: answer }] } : answer;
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
      server: { name, type: 'http', url: new URL('/mcp', http.url).href, headers: { Authorization: authorization } },
      async close() {
        closing.abort();
        try {
          await mcp.close();
        } finally {
          await http.stop(true);
        }
      },
    };
  } catch (error) {
    await mcp.close();
    throw error;
  }
}
