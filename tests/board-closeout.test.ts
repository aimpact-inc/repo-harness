import { expect, test } from 'bun:test';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runBoardReap } from '../src/effects/board/attention-inbox/reap';
import { runBoardCloseout } from '../src/effects/board/closeout';
import { tmpWorkspace, writeShellExecutableFixture } from './helpers/repo-fixture';

test.skipIf(process.platform === 'win32').each([
  { action: 'closeout', scenario: 'slot acquired during head fetch', keep: 'execution_slot_held' },
  { action: 'closeout', scenario: 'head fetched', keep: null },
  { action: 'closeout', scenario: 'head fetch failed', keep: 'no_branch' },
  { action: 'closeout', scenario: 'main fetch failed', stop: 'git fetch origin main failed' },
  { action: 'closeout', scenario: 'invalid repository id', stop: 'the local GitHub repository id is unknown' },
  { action: 'reap', scenario: 'shared head fetched', slot: 'free', keep: null },
  { action: 'reap', scenario: 'head fetch failed', slot: 'free', keep: 'merged_pr_checkout_unsafe' },
  { action: 'reap', scenario: 'slot acquired during recheck fetch', slot: 'held', keep: 'execution_slot_held' },
  { action: 'reap', scenario: 'slot unknown after fetch', slot: 'unknown', keep: 'execution_slot_unknown' },
  { action: 'reap', scenario: 'provider unavailable', slot: 'free', keep: 'checkout_unbound' },
] as const)('board $action yields during provider reads: $scenario', async row => {
  const root = tmpWorkspace('board-closeout-io');
  const provider = join(root, 'provider');
  const previousGit = process.env.REPO_HARNESS_GIT_BIN;
  const oid = 'a'.repeat(40);
  const pr = { number: 21, state: 'MERGED', baseRefName: 'main', headRefName: 'feat/done', headRefOid: oid,
    mergeCommit: { oid }, closingIssuesReferences: [], body: '' };
  // Each child needs a reply from the event loop while it is still running.
  const stages = row.action === 'closeout' ? ['pr', 'repo', 'main', 'api', 'head'] : ['pr', 'head'];
  const acknowledged = join(root, 'acknowledged');
  writeFileSync(acknowledged, '');
  const timer = setInterval(() => {
    for (const stage of stages) {
      if (existsSync(join(root, stage)) && !existsSync(join(root, stage + '.ack'))) writeFileSync(join(root, stage + '.ack'), '');
    }
  }, 5);
  try {
    writeShellExecutableFixture(root, provider, `#!/bin/sh
if [ "$1" = -C ]; then cd "$2" || exit 2; shift 2; fi
case "$*" in
  "pr view 21 --json "*) stage=pr; echo '${JSON.stringify(pr)}' ;;
  "repo view --json id") stage=repo; echo '{"id":"R_fixture"}' ;;
  "api --hostname github.com repos/{owner}/{repo}") stage=api; echo '{"id":${row.scenario === 'invalid repository id' ? 0 : 123}}' ;;
  "fetch --quiet origin main") stage=main ;;
  "fetch --quiet --no-write-fetch-head origin refs/pull/21/head") stage=head ;;
  *"worktree list --porcelain") echo "worktree $PWD"; exit 0 ;;
  "rev-parse "*--git-common-dir) pwd; exit 0 ;;
  "rev-parse --verify refs/remotes/origin/main^{commit}") echo '${oid}'; exit 0 ;;
  "merge-base --is-ancestor "*|"status --porcelain "*) exit 0 ;;
  "symbolic-ref "*) test -f pushed || exit 1; echo topic; exit 0 ;;
  "rev-list --count refs/remotes/origin/topic..HEAD") echo 0; exit 0 ;;
  "show-ref "*) exit 1 ;;
  "cat-file -e "*) test -f head; exit $? ;;
  *) exit 2 ;;
esac
touch "$stage"
i=0
while [ ! -f "$stage.ack" ] && [ "$i" -lt 100 ]; do sleep 0.01; i=$((i + 1)); done
if [ -f "$stage.ack" ]; then echo "$stage" >> acknowledged; fi
if [ "$stage fetch failed" = "${row.scenario}" ] || [ "${row.scenario}" = "provider unavailable" ]; then exit 1; fi
`);
    process.env.REPO_HARNESS_GIT_BIN = provider;
    const closed: string[] = [];
    const terminal = {
      address: 't1', name: null, agent: 'claude', state: 'live', status: 'done', status_kind: null, status_msg: null,
      status_ms: null, turn: 1, cwd: root, foreground_cwd: root, where: null, agent_pid: null, labels: { seat: 'worker-opus-high', pr: '21' },
    } as const;
    if (row.action === 'reap') {
      // The origin branch disappears between planning and the final terminal read.
      if (row.slot === 'held') writeFileSync(join(root, 'pushed'), '');
      const addresses = ['t1', 't2'];
      const result = await runBoardReap({
        repo_root: root, repository_id: '123', gh_bin: provider, caller_terminal: null, apply: true,
        env: { ...process.env, REPO_HARNESS_WORKTREE_ROOT: root },
        host: {
          seatTerminals: () => ({ status: 'observed', terminals: addresses.map(address => ({
            ...terminal, address, status_ms: 0, execution_slot: existsSync(join(root, 'head.ack')) ? row.slot : 'free',
          })) }),
          liveChildParents: () => {
            rmSync(join(root, 'pushed'), { force: true });
            return { status: 'observed', parents: new Set() };
          },
          closeTerminal: address => { closed.push(address); return { status: 'closed' }; },
        },
      });
      if (row.scenario === 'provider unavailable') {
        expect(readFileSync(acknowledged, 'utf8').trim()).toBe('pr');
        expect(existsSync(join(root, 'head'))).toBe(false);
      } else {
        expect(readFileSync(acknowledged, 'utf8').trim().split('\n')).toEqual(stages);
      }
      expect(closed).toEqual(row.keep === null ? addresses : []);
      expect(result.seats.map(seat => [seat.address, seat.outcome, seat.reason]))
        .toEqual(addresses.map(address => [address, row.keep === null ? 'closed' : 'kept', row.keep]));
      expect(result.close_failures).toEqual([]);
      return;
    }
    const closeout = runBoardCloseout({
      repo_root: root, pr: pr.number, gh_bin: provider, caller_terminal: null, fail_closed_on_ignored: true,
      processes: () => [], summarizeHooks: () => null,
      host: {
        closeoutTerminals: repository => {
          expect(repository).toBe('123');
          return { status: 'observed', terminals: [{
            ...terminal,
            execution_slot: row.scenario === 'slot acquired during head fetch' && existsSync(join(root, 'head.ack')) ? 'held' : 'free',
          }] };
        },
        liveChildParents: () => ({ status: 'observed', parents: new Set() }),
        closeTerminal: address => { closed.push(address); return { status: 'closed' }; },
      },
    });
    if ('stop' in row) {
      await expect(closeout).rejects.toThrow(row.stop);
      expect(closed).toEqual([]);
      expect(existsSync(join(root, 'head'))).toBe(false);
      return;
    }
    const result = await closeout;
    expect(readFileSync(acknowledged, 'utf8').trim().split('\n')).toEqual(stages);
    expect(closed).toEqual(row.keep === null ? ['t1'] : []);
    expect(result.panes).toEqual([{ address: 't1', seat: 'worker-opus-high', outcome: row.keep === null ? 'closed' : 'kept', reason: row.keep }]);
  } finally {
    clearInterval(timer);
    if (previousGit === undefined) delete process.env.REPO_HARNESS_GIT_BIN;
    else process.env.REPO_HARNESS_GIT_BIN = previousGit;
    rmSync(root, { recursive: true, force: true });
  }
});
