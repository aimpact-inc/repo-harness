import type { Command } from 'commander';
import type { BoardMergeDecisionV1 } from '../../../core/board/acceptance-gate/merge';
import type { BoardHostPortsV1 } from '../../../core/board/board-contract';
import { parseIssueRef } from '../../../core/board/github-repository';
import { DispatchError, type NextDispatchV1 } from '../../../core/board/seats-dispatch/dispatch';
import { readBoardMergeDecision } from '../../../effects/board/acceptance-gate/merge';
import { readNextDispatch } from '../../../effects/board/seats-dispatch/dispatch';
import { declareCommandEnvironment } from '../../installer/command-environment';
import { type BoardOptions, parentNumber } from './board-snapshot';

const LIMITS = { max_text_lines: 1, max_bytes: 2048 } as const;
export const BOARD_JUDGMENT_OUTPUT = {
  'board can-merge': { fields: ['pr', 'eligible', 'reason', 'detail', 'detail_truncated'], ...LIMITS },
  'board next': { fields: ['parent', 'unit', 'reason'], ...LIMITS },
} as const;

type Verdict = BoardMergeDecisionV1 & { readonly detail_truncated?: true };

function refuse(error: string, message: string): void {
  process.stderr.write(`${JSON.stringify({ ok: false, error, message })}\n`);
  process.exitCode = 1;
}

function judgmentText(result: Verdict | NextDispatchV1): string {
  if ('unit' in result) {
    return result.unit === null ? `Parent #${result.parent} no unit (${result.reason})`
      : `Parent #${result.parent} next #${result.unit.join(', #')}`;
  }
  if (result.eligible) return `PR #${result.pr} eligible`;
  return `PR #${result.pr} refused (${result.reason}) ${JSON.stringify(result.detail)}${result.detail_truncated ? '…' : ''}`;
}

function answer(result: Verdict | NextDispatchV1, json: boolean): void {
  const line = `${json ? JSON.stringify(result) : judgmentText(result)}\n`;
  if (Buffer.byteLength(line) > LIMITS.max_bytes) {
    if ('detail' in result) {
      // Size the encoded line, including JSON escapes. Keep the complete eligibility and refusal code.
      const end = Math.min(LIMITS.max_bytes, Math.floor(result.detail.length / 2));
      const detail = result.detail.slice(0, end).replace(/[\ud800-\udbff]$/u, '');
      return answer({ ...result, detail, detail_truncated: true }, json);
    }
    return refuse('unit_too_large', 'The complete plan unit exceeds the output limit.');
  }
  process.stdout.write(line);
  if ('eligible' in result ? !result.eligible : result.unit === null) process.exitCode = 4;
}

async function query(command: Command, host: BoardHostPortsV1): Promise<void> {
  const options = command.optsWithGlobals<BoardOptions & { pr?: string }>();
  let parent: number;
  try { parent = parentNumber(options); }
  catch { return refuse('invalid_parent', 'Pass --parent with one local issue number.'); }
  const input = { repo_root: process.cwd(), parent, host };
  const json = options.json === true;
  try {
    if (command.name() === 'next') return answer(await readNextDispatch(input), json);
    const pr = parseIssueRef(options.pr ?? '');
    if (!pr || pr.repository !== null) return refuse('invalid_pr', 'Pass --pr with one local pull request number.');
    const decision = readBoardMergeDecision(input, pr.number);
    if (!decision) return refuse('pr_not_found', 'This parent has no such open pull request.');
    answer(decision, json);
  } catch (error) {
    if (error instanceof DispatchError) return answer({ parent, unit: null, reason: 'plan_unavailable' }, json);
    refuse('board_read_failed', 'Could not read the required board evidence.');
  }
}

export function registerBoardJudgment(board: Command, host: BoardHostPortsV1): void {
  declareCommandEnvironment(board.command('can-merge'), 'both')
    .description('Read the current merge decision for one open pull request (takes --parent and --json). Exit 4 if refused.')
    .requiredOption('--pr <number>', 'The pull request to check')
    .exitOverride().configureOutput({ outputError: (_error, write) => write('Usage: rh board can-merge --parent <n> --pr <n> [--json]\n') })
    .action((_options, command: Command) => query(command, host));
  declareCommandEnvironment(board.command('next'), 'local')
    .description('Read the first dispatchable unit of the recorded plan (takes --parent and --json). Exit 4 if none.')
    .exitOverride().configureOutput({ outputError: (_error, write) => write('Usage: rh board next --parent <n> [--json]\n') })
    .action((_options, command: Command) => query(command, host));
}
