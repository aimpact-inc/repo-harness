import type { Command } from 'commander';
import type { BoardMergeDecisionV1 } from '../../../core/board/acceptance-gate/merge';
import type { BoardHostPortsV1 } from '../../../core/board/board-contract';
import { parseIssueRef } from '../../../core/board/github-repository';
import { DispatchError, type NextDispatchV1 } from '../../../core/board/seats-dispatch/dispatch';
import { readBoardMergeDecision } from '../../../effects/board/acceptance-gate/merge';
import { readNextDispatch } from '../../../effects/board/seats-dispatch/dispatch';
import { declareCommandEnvironment } from '../../installer/command-environment';
import { type BoardOptions, parentNumber } from './board-snapshot';
import { registerCommandOutput } from './command-output';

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

/** Include the final LF in the budget. A plan unit must fit in full. */
export function renderBoardJudgment(result: BoardMergeDecisionV1 | NextDispatchV1, json: boolean): string | null {
  const line = (value: Verdict | NextDispatchV1) => `${json ? JSON.stringify(value) : judgmentText(value)}\n`;
  const full = line(result);
  if (Buffer.byteLength(full) <= LIMITS.max_bytes) return full;
  if (!('detail' in result)) return null;

  // Find the longest whole-code-point prefix that fits after escaping and marking the cut.
  const points = Array.from(result.detail.slice(0, LIMITS.max_bytes));
  const prefix = (count: number) => line({ ...result, detail: points.slice(0, count).join(''), detail_truncated: true });
  let low = 0;
  let high = points.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(prefix(mid)) <= LIMITS.max_bytes) low = mid;
    else high = mid - 1;
  }
  return prefix(low);
}

function answer(result: BoardMergeDecisionV1 | NextDispatchV1, json: boolean): void {
  const line = renderBoardJudgment(result, json);
  if (line === null) return refuse('unit_too_large', 'The complete plan unit exceeds the output limit.');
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
    const decision = await readBoardMergeDecision(input, pr.number);
    if (!decision) return refuse('pr_not_found', 'This parent has no such open pull request.');
    answer(decision, json);
  } catch (error) {
    if (command.name() === 'next' && error instanceof DispatchError) return answer({ parent, unit: null, reason: 'plan_unavailable' }, json);
    refuse('board_read_failed', 'Could not read the required board evidence.');
  }
}

export function registerBoardJudgment(board: Command, host: BoardHostPortsV1): void {
  const canMerge = registerCommandOutput(board.command('can-merge'), BOARD_JUDGMENT_OUTPUT['board can-merge']);
  declareCommandEnvironment(canMerge, 'both')
    .description('Read the current merge decision for one open pull request (takes --parent and --json). Exit 4 if refused.')
    .requiredOption('--pr <number>', 'The pull request to check')
    .exitOverride().configureOutput({ outputError: (_error, write) => write('Usage: rh board can-merge --parent <n> --pr <n> [--json]\n') })
    .action((_options, command: Command) => query(command, host));
  const next = registerCommandOutput(board.command('next'), BOARD_JUDGMENT_OUTPUT['board next']);
  declareCommandEnvironment(next, 'local')
    .description('Read the first dispatchable unit of the recorded plan (takes --parent and --json). Exit 4 if none.')
    .exitOverride().configureOutput({ outputError: (_error, write) => write('Usage: rh board next --parent <n> [--json]\n') })
    .action((_options, command: Command) => query(command, host));
}
