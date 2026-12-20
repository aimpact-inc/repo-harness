import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { AUTOPILOT_LOCAL_AUTHORITY, formatBoardWorkerCapacity } from '../../src/core/board/autopilot';
import type { BoardReapHostPortsV1, BoardSeatTerminalReadV1 } from '../../src/core/board/board-contract';
import { startAutopilot } from '../../src/effects/board/seats-dispatch/autopilot-store';
import { runBoardCloseout } from '../../src/effects/board/closeout';
import { withExecutionSlots } from '../../src/effects/board/execution-slots';
import { initGitRepo, run, tmpWorkspace } from '../helpers/repo-fixture';

test.each([
  { remaining: 4, held: null, busy: 4 },
  { remaining: 5, held: null, busy: 5 },
  { remaining: 3, held: 't30', busy: 4 },
  { remaining: 3, held: 't10', busy: 4 },
])('closeout reports capacity with $remaining working workers and the execution slot of $held', async ({ remaining, held, busy }) => {
  const root = tmpWorkspace('board-worker-capacity-');
  try {
    const repo = join(root, 'main');
    mkdirSync(repo);
    const git = (...args: string[]) => {
      const result = run('git', args, repo);
      expect(result.status, result.stderr).toBe(0);
      return result.stdout.trim();
    };
    initGitRepo(repo);
    const origin = join(root, 'origin.git');
    const worktree = join(root, 'main-wt-21-merged');
    git('commit', '--allow-empty', '-m', 'base');
    git('init', '--bare', '-b', 'main', origin);
    git('remote', 'add', 'origin', origin);
    git('worktree', 'add', '-b', 'feat/merged', worktree);
    git('push', 'origin', 'main', 'feat/merged');
    const oid = git('rev-parse', 'HEAD');
    const terminal = (address: string, status: string, labels: BoardSeatTerminalReadV1['labels']): BoardSeatTerminalReadV1 => ({
      address, name: null, agent: 'claude', state: 'live', status,
      status_kind: null, status_msg: null, status_ms: null, turn: 1,
      cwd: repo, foreground_cwd: repo, where: null, agent_pid: null, labels,
    });
    const closedWorker = { ...terminal('t10', 'done', { seat: 'worker', pr: '21' }), cwd: worktree, foreground_cwd: worktree };
    const otherSeats = [
      ...Array.from({ length: remaining }, (_, index) => terminal(`t2${index}`, 'working', { seat: 'worker' })),
      terminal('t30', 'idle', { seat: 'worker' }),
      terminal('t31', 'working', { seat: 'gatekeeper' }),
    ];
    let terminals = [closedWorker, ...otherSeats];
    startAutopilot({ repo_root: repo, source: AUTOPILOT_LOCAL_AUTHORITY });
    const result = await runBoardCloseout({
      repo_root: repo, pr: 21, caller_terminal: null,
      host: withExecutionSlots({
        closeoutTerminals: () => ({ status: 'observed', terminals }),
        liveChildParents: () => ({ status: 'observed', parents: new Set() }),
        closeTerminal: (address: string) => {
          terminals = terminals.filter(row => row.address !== address);
          return { status: 'closed' };
        },
      } as unknown as BoardReapHostPortsV1, repository_id => ({
        status: 'observed',
        slots: held === null ? [] : [{
          repository_id, thread_id: 'issue:20', role: 'worker', assignment_id: 'a', session_id: 's', wake_id: 'w', hc_address: held,
        }],
      })),
      processes: () => [], summarizeHooks: () => null,
      gh_runner: args => ({ status: 0, stdout: JSON.stringify(args[0] === 'pr'
        ? { number: 21, state: 'MERGED', baseRefName: 'main', headRefName: 'feat/merged', headRefOid: oid, mergeCommit: { oid }, closingIssuesReferences: [], body: '' }
        : args[0] === 'repo' ? { id: 'R_capacity_fixture' } : { id: 987654321 }) }),
    });

    expect(result.panes).toEqual([{
      address: 't10', seat: 'worker', outcome: held === 't10' ? 'kept' : 'closed', reason: held === 't10' ? 'execution_slot_held' : null,
    }]);
    expect(terminals.some(row => row.address === 't10')).toBe(held === 't10');
    expect(existsSync(worktree)).toBe(held === 't10');
    if (busy < 5) {
      expect(result.capacity).toEqual({ busy: 4, target: 5, free_slots: 1 });
      const formatted = formatBoardWorkerCapacity(result.capacity!);
      expect(formatted).toBe('Worker capacity 4/5 busy, 1 free.\n');
      expect(formatted).not.toContain('/tmp/repo-harness-advisor/plans/');
    } else {
      expect(result).not.toHaveProperty('capacity');
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
