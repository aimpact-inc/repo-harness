import { expect, test } from 'bun:test';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { AUTOPILOT_LOCAL_AUTHORITY, formatBoardWorkerCapacity } from '../../src/core/board/autopilot';
import type { BoardSeatTerminalReadV1 } from '../../src/core/board/board-snapshot/board';
import { startAutopilot } from '../../src/effects/board/seats-dispatch/autopilot-store';
import { runBoardCloseout } from '../../src/effects/board/closeout';
import { initGitRepo, run, tmpWorkspace } from '../helpers/repo-fixture';

test.each([4, 5])('closeout reports capacity with %i busy workers remaining', async (remaining) => {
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
      terminal('t30', 'done', { seat: 'worker' }),
      terminal('t31', 'working', { seat: 'gatekeeper' }),
    ];
    let terminals = [closedWorker, ...otherSeats];
    startAutopilot({ repo_root: repo, source: AUTOPILOT_LOCAL_AUTHORITY });
    const result = await runBoardCloseout({
      repo_root: repo, pr: 21, caller_terminal: null,
      host: {
        closeoutTerminals: () => ({ status: 'observed', terminals }),
        liveChildParents: () => ({ status: 'observed', parents: new Set() }),
        closeTerminal: address => {
          terminals = terminals.filter(row => row.address !== address);
          return { status: 'closed' };
        },
      },
      processes: () => [], summarizeHooks: () => null,
      gh_runner: args => ({ status: 0, stdout: JSON.stringify(args[0] === 'pr'
        ? { number: 21, state: 'MERGED', baseRefName: 'main', headRefName: 'feat/merged', headRefOid: oid, mergeCommit: { oid }, closingIssuesReferences: [], body: '' }
        : args[0] === 'repo' ? { id: 'R_capacity_fixture' } : { id: 987654321 }) }),
    });

    expect(result.panes).toEqual([{ address: 't10', seat: 'worker', outcome: 'closed', reason: null }]);
    if (remaining < 5) {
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
