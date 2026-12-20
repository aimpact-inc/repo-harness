import { InvalidArgumentError, type Command } from 'commander';
import { BbsError, decodeBbsContext, decodeBbsMatch, formatBbsContext, type BbsMatchV1 } from '../../../core/board/bbs';
import { MAX_RECORDS, MAX_SUGGESTIONS, MAX_TAGS } from '../../../core/board/bbs/contract';
import { isMatchTag, MAX_TAG_LENGTH } from '../../../core/board/bbs/tags';
import { mailboxClientRequestAsync } from '../../../effects/board/mailbox-client';
import { seatMailboxKey } from '../../../effects/seat-mailbox-key';
import { declareCommandEnvironment } from '../../installer/command-environment';

export interface BbsCommandOutput {
  readonly fields: readonly string[];
  readonly max_text_lines: number;
  readonly items: { readonly field: string; readonly max_count: number; readonly fields?: readonly string[] };
}

const OUTPUTS = new WeakMap<Command, BbsCommandOutput>();
const GLOBALS: readonly string[] = ['json'];
const MAX_CURSOR_LENGTH = 128;

export function bbsCommandManifest(command: Command) {
  const output = OUTPUTS.get(command);
  return output && { output, globals: GLOBALS };
}

const BBS_PUBLIC_ERRORS: Readonly<Record<BbsError['code'], true>> = {
  bbs_invalid: true,
  bbs_cursor_invalid: true,
  bbs_cursor_expired: true,
  bbs_limit: true,
  bbs_not_ready: true,
};

const READ_ERRORS = new Set<string>([
  ...Object.keys(BBS_PUBLIC_ERRORS),
  'mail_caller_unbound', 'mail_scope_denied', 'mail_request_invalid', 'mail_assignment_not_current',
  'mailbox_daemon_unavailable', 'mailbox_client_timeout', 'mail_service_error',
]);

type Request = { op: 'bbs_context'; since?: string } | { op: 'bbs_match'; tags: string[] };

function fail(code: string): void {
  process.stderr.write(`${READ_ERRORS.has(code) ? code : 'mailbox_client_failed'}\n`);
  process.exitCode = 1;
}

async function read<T>(command: Command, request: Request, decode: (value: unknown) => T, format: (result: T) => string): Promise<void> {
  if (Object.keys(command.parent!.optsWithGlobals()).some(name => !GLOBALS.includes(name))) return fail('mail_scope_denied');
  const key = seatMailboxKey();
  if (key === null) return fail('mail_caller_unbound');
  try {
    const response = await mailboxClientRequestAsync(process.env, key, request);
    if (!response.ok) return fail(response.error);
    const result = decode(response.result);
    const { json } = command.optsWithGlobals<{ json?: boolean }>();
    process.stdout.write(`${json ? JSON.stringify(result) : format(result)}\n`);
  } catch (error) {
    fail(error instanceof BbsError ? error.code : 'mailbox_client_failed');
  }
}

function scopedRead(command: Command, output: BbsCommandOutput, diagnostic: string): Command {
  OUTPUTS.set(command, output);
  // Commander includes rejected arguments in diagnostics. Print only fixed text.
  return declareCommandEnvironment(command, 'local').exitOverride()
    .configureOutput({ outputError: (_error, write) => write(`${diagnostic}\n`) });
}

export function registerBoardContext(board: Command): void {
  scopedRead(board.command('context'), {
    fields: ['repository_id', 'freshness', 'cursor', 'more', 'records'],
    max_text_lines: MAX_RECORDS + 1, items: { field: 'records', max_count: MAX_RECORDS },
  }, 'Usage: rh board context [--since <opaque-cursor>] [--json]')
    .description('Read the current orchestrator’s repository snapshot or next page of changes (takes --json)')
    .option('--since <opaque-cursor>', `Resume from the cursor returned with the previous page (at most ${MAX_CURSOR_LENGTH} characters)`, (value: string, previous?: string) => {
      if (!value || value.length > MAX_CURSOR_LENGTH || previous !== undefined) throw new InvalidArgumentError('provide one cursor');
      return value;
    })
    .option('--json', 'Print the page as one JSON line')
    .action(({ since }: { since?: string }, command: Command) =>
      read(command, since === undefined ? { op: 'bbs_context' } : { op: 'bbs_context', since }, decodeBbsContext, formatBbsContext));
}

export function formatBbsMatch(result: BbsMatchV1): string {
  return [
    `repository_id=${result.repository_id} freshness=${result.freshness} judgment_required=${result.judgment_required}`,
    ...result.suggestions.map(({ parent, issue, matches }) => `parent=#${parent} issue=#${issue} matches=${matches}`),
  ].join('\n');
}

export function registerMailMatch(mail: Command): void {
  const tagHelp = `Repeat for up to ${MAX_TAGS} tags without whitespace. `
    + `Use 1–${MAX_TAG_LENGTH} Unicode code points after NFKC normalization and lowercasing. `
    + 'Start with a letter or number. Then use letters, numbers or . _ + -';
  scopedRead(mail.command('match'), {
    fields: ['repository_id', 'freshness', 'judgment_required', 'suggestions'],
    max_text_lines: MAX_SUGGESTIONS + 1,
    items: { field: 'suggestions', max_count: MAX_SUGGESTIONS, fields: ['parent', 'issue', 'matches'] },
  }, `mail_request_invalid\nUsage: rh mail match --tag <slug> [--tag <slug> ...] [--json]\n${tagHelp}`)
    .description('Suggest issues in the current orchestrator’s repository from explicit tags. Sends no mail.')
    .requiredOption('--tag <slug>', tagHelp,
      (value: string, previous: string[] = []) => {
        if (previous.length >= MAX_TAGS || !isMatchTag(value)) {
          throw new InvalidArgumentError('invalid tag list');
        }
        return [...previous, value];
      })
    .option('--json', 'Print suggestions as one JSON line')
    .action(({ tag }: { tag: string[] }, command: Command) =>
      read(command, { op: 'bbs_match', tags: tag }, decodeBbsMatch, formatBbsMatch));
}
