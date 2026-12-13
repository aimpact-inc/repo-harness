import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseCouncilMembers } from '../src/core/board/seats-dispatch/planner-consult';
import { runCouncilConsult } from '../src/effects/board/seats-dispatch/planner-consult';
import { initGitRepo, run, tmpWorkspace } from './helpers/repo-fixture';

let scratch: string;
let repo: string;
let linked: string;
let commonDir: string;

function git(cwd: string, ...args: string[]): string {
  const result = run('git', args, cwd);
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
}

beforeEach(() => {
  scratch = tmpWorkspace('council-consult');
  repo = join(scratch, 'repo');
  linked = join(scratch, 'linked');
  commonDir = join(scratch, 'git-store');
  mkdirSync(repo);
  initGitRepo(repo);
  git(repo, 'init', '--separate-git-dir', commonDir);
  git(repo, 'commit', '--allow-empty', '-qm', 'initial commit');
  git(repo, 'worktree', 'add', '-q', linked);
});

afterEach(() => rmSync(scratch, { recursive: true, force: true }));

function councilPorts(
  runtimes: Partial<Record<'fable' | 'carbon' | 'astra', { runtime: 'pi' | 'claude' | 'codex' | 'agy'; model?: string; shell?: boolean }>> = {},
) {
  return {
    gh_runner: mock(async () => ({ status: 0, stdout: JSON.stringify({ title: 'Issue', body: 'Initial premise' }), stderr: '' })),
    launch: mock(async (member: 'fable' | 'carbon' | 'astra', labels: { qualifier?: string }) => {
      const cfg = runtimes[member] ?? { runtime: member === 'fable' ? 'claude' : member === 'carbon' ? 'agy' : 'codex', shell: true };
      return {
        launch: { runtime: cfg.runtime, name: `rh-cn-42-${labels.qualifier ?? member}`, tab: 'council', argv: [`${member}-argv`] },
        model: cfg.model ?? null,
        shell: cfg.shell ?? true,
      };
    }),
    openTab: mock(),
  };
}

test('opens council tabs for fable and carbon in canonical scratch directory and launches codex astra with exec -o', async () => {
  const outputAlias = join(scratch, 'alias');
  const outputDir = `${repo}-outside`;
  mkdirSync(outputDir);
  symlinkSync(outputDir, outputAlias, 'dir');
  const ports = councilPorts({ fable: { runtime: 'claude', model: 'fable' }, carbon: { runtime: 'pi', model: 'google-ai-ultra/gemini-4-carbon' } });
  const result = await runCouncilConsult({
    cwd: linked, repositoryId: '19', issue: 42, parent: 7, qualifier: 'api',
    members: ['fable', 'carbon'], outDir: join(outputAlias, 'nested'), question: 'Which boundaries change?', dry_run: false,
  }, ports);

  expect(ports.launch).toHaveBeenCalledTimes(2);
  expect(ports.launch).toHaveBeenNthCalledWith(1, 'fable', { repositoryId: '19', issue: '42', parent: '7', qualifier: 'fableapi' }, linked, false);
  expect(ports.launch).toHaveBeenNthCalledWith(2, 'carbon', { repositoryId: '19', issue: '42', parent: '7', qualifier: 'carbonapi' }, linked, false);
  expect(ports.openTab).toHaveBeenCalledTimes(2);
  const fablePath = join(outputDir, 'nested', 'issue-42-fable-api.md');
  const carbonPath = join(outputDir, 'nested', 'issue-42-carbon-api.md');
  const tab0 = ports.openTab.mock.calls[0]![0];
  expect(tab0).toMatchObject({ name: 'council', folder: linked, argv: ['fable-argv'] });
  for (const part of ['gh issue view 42 --json title,body', 'gh issue view 42 --comments', 'parent #7', fablePath, 'Which boundaries change?', 'Premise check', 'Cheapest alternative', 'Keep the checkout read-only']) {
    expect(tab0.task).toContain(part);
  }
  expect(ports.openTab.mock.calls[1]![0].task).toContain(carbonPath);
  expect(result).toMatchObject({
    dry_run: false, seat: 'council', parent: 7,
    members: [
      { member: 'fable', pane_name: 'rh-cn-42-fableapi', tab: 'council', out_path: fablePath },
      { member: 'carbon', pane_name: 'rh-cn-42-carbonapi', tab: 'council', out_path: carbonPath },
    ],
  });
  expect(existsSync(dirname(fablePath))).toBe(true);
  expect(existsSync(fablePath)).toBe(false);

  const astraOut = join(outputAlias, 'nested', 'astra.md');
  const astraReal = join(outputDir, 'nested', 'astra.md');
  const codexPorts = councilPorts({ astra: { runtime: 'codex', model: 'gpt-6.3-astra', shell: false } });
  await runCouncilConsult({ cwd: linked, repositoryId: '19', issue: 42, members: ['astra'], out: astraOut, dry_run: false }, codexPorts);
  const codexTab = codexPorts.openTab.mock.calls[0]![0];
  expect(codexTab.task).toBeUndefined();
  expect(codexTab.argv.slice(0, 3)).toEqual(['astra-argv', 'exec', '-o']);
  expect(codexTab.argv[3]).toBe(astraReal);
  expect(codexTab.argv[4]).toContain('Return the complete proposal as your final message');
  expect(result.out_dir).toBe(join(outputDir, 'nested'));
  expect(result.round_one_inputs).toEqual([]);
  expect(result.head_sha).toBe(git(linked, 'rev-parse', 'HEAD'));
  expect(git(repo, 'status', '--porcelain')).toBe('');
  expect(git(linked, 'status', '--porcelain')).toBe('');
});

test('passes -i <task> in argv and privateTask: true for native agy council members without duplicating task', async () => {
  const agyOut = join(scratch, 'agy-carbon.md');
  const agyPorts = councilPorts({ carbon: { runtime: 'agy', model: 'gemini-4-carbon-high', shell: true } });
  await runCouncilConsult({
    cwd: linked, repositoryId: '19', issue: 42, members: ['carbon'], out: agyOut, question: 'Private council question', dry_run: false,
  }, agyPorts);
  expect(agyPorts.openTab).toHaveBeenCalledTimes(1);
  const [tabArgs, tabOptions] = agyPorts.openTab.mock.calls[0]!;
  expect(tabArgs.task).toBeUndefined();
  expect(tabArgs.argv.slice(0, 2)).toEqual(['carbon-argv', '-i']);
  expect(tabArgs.argv[2]).toContain('Private council question');
  expect(tabArgs.argv[2]).toContain(agyOut);
  expect(tabOptions).toEqual({ privateTask: true });
});

test('refuses invalid or duplicate council members and protects Git roots and symlinks', async () => {
  for (const bad of ['', 'neon', 'opus', 'fable,fable', 'fable,carbon,astra,fable']) {
    expect(() => parseCouncilMembers(bad)).toThrow(expect.objectContaining({ code: 'council_member_invalid' }));
  }
  expect(parseCouncilMembers('fable, carbon')).toEqual(['fable', 'carbon']);
  const unrelated = join(scratch, 'unrelated');
  mkdirSync(unrelated);
  initGitRepo(unrelated);
  const alias = join(scratch, 'alias');
  symlinkSync(repo, alias, 'dir');
  const ports = councilPorts();
  for (const root of [repo, linked, commonDir, unrelated, alias]) {
    await expect(runCouncilConsult({ cwd: repo, repositoryId: '19', issue: 42, members: ['fable'], out: join(root, 'new', 'plan.md'), dry_run: false }, ports))
      .rejects.toMatchObject({ code: 'council_path_inside_repo' });
    expect(existsSync(join(root, 'new'))).toBe(false);
  }
  expect(ports.launch).not.toHaveBeenCalled();
  expect(ports.openTab).not.toHaveBeenCalled();
});

test('preserves existing council output, requires outDir for multi-member, and refuses unsupported shell-less writers', async () => {
  const existing = join(scratch, 'issue-42-fable.md');
  writeFileSync(existing, 'previous plan');
  const out = join(scratch, 'new', 'plan.md');
  const input = { cwd: repo, repositoryId: '19', issue: 42, dry_run: false };
  const ports = councilPorts();
  await expect(runCouncilConsult({ ...input, members: ['fable'], out: existing }, ports)).rejects.toMatchObject({ code: 'council_path_exists' });
  expect(readFileSync(existing, 'utf8')).toBe('previous plan');
  await expect(runCouncilConsult({ ...input, members: ['fable', 'carbon'], out }, ports)).rejects.toMatchObject({ code: 'council_launch_invalid' });
  expect(ports.openTab).not.toHaveBeenCalled();
  const blocked = councilPorts({ fable: { runtime: 'claude', shell: false } });
  await expect(runCouncilConsult({ ...input, members: ['fable'], out }, blocked)).rejects.toMatchObject({ code: 'council_runtime_unsupported' });
  expect(blocked.openTab).not.toHaveBeenCalled();
  expect(existsSync(dirname(out))).toBe(false);
});

test('critique previews and launches the same bound inputs including a qualified first round', async () => {
  const outDir = join(scratch, 'consultation');
  const input = { cwd: linked, repositoryId: '19', issue: 42, parent: 7, question: 'Which boundaries change?',
    members: ['fable', 'carbon', 'astra'] as const, outDir, dry_run: false };
  const first = await runCouncilConsult({ ...input, qualifier: 'api' }, councilPorts());
  const expected = first.members.map(({ member, out_path }) => {
    writeFileSync(out_path, 'RECOMMENDATION: independently check the implementation.');
    return { member, path: out_path };
  });
  const files = readdirSync(outDir);
  const ports = councilPorts();
  const request = { ...input, qualifier: 'critique' };
  const preview = await runCouncilConsult({ ...request, dry_run: true }, ports);
  expect(preview.round).toBe(2);
  expect(preview.round_one_inputs).toEqual(expected);
  expect(ports.openTab).not.toHaveBeenCalled();
  expect(readdirSync(outDir)).toEqual(files);
  const result = await runCouncilConsult(request, ports);
  expect(result.round_one_inputs).toEqual(preview.round_one_inputs);
  expect(result.members.map(m => m.out_path)).toEqual(preview.members.map(m => m.out_path));
  expect(ports.openTab).toHaveBeenCalledTimes(3);
  for (const [tab] of ports.openTab.mock.calls) {
    const task = tab.task ?? tab.argv.at(-1);
    expect(task).toContain('Round-2 cross-examination');
    for (const peer of expected) expect(task).toContain(peer.path);
  }
});

test('critique checks the whole cohort before preparing a seat and never imports an unselected file', async () => {
  const outDir = join(scratch, 'pair');
  const input = { cwd: repo, repositoryId: '19', issue: 42, members: ['fable', 'astra'] as const, outDir, dry_run: false };
  const ports = councilPorts();
  const critique = { ...input, qualifier: 'critique' };
  await expect(runCouncilConsult(critique, ports)).rejects.toMatchObject({ code: 'council_round_invalid' });
  expect(existsSync(outDir)).toBe(false);
  await expect(runCouncilConsult({ ...critique, members: ['fable'] }, ports)).rejects.toMatchObject({ code: 'council_member_invalid' });

  const first = await runCouncilConsult(input, councilPorts());
  const own = first.members[0]!.out_path;
  const peer = first.members[1]!.out_path;
  const leftover = join(outDir, 'issue-42-carbon.md');
  writeFileSync(own, 'Fable');
  writeFileSync(leftover, 'Unrelated Carbon output');
  await expect(runCouncilConsult(critique, ports)).rejects.toMatchObject({ code: 'council_round_invalid' });
  writeFileSync(peer, ' \n ');
  await expect(runCouncilConsult({ ...critique, dry_run: true }, ports)).rejects.toMatchObject({ code: 'council_round_invalid' });
  rmSync(peer);
  symlinkSync(own, peer);
  await expect(runCouncilConsult(critique, ports)).rejects.toMatchObject({ code: 'council_round_invalid' });
  expect(ports.launch).not.toHaveBeenCalled();
  expect(ports.openTab).not.toHaveBeenCalled();

  rmSync(peer);
  writeFileSync(peer, 'Astra');
  const result = await runCouncilConsult(critique, ports);
  expect(result.round_one_inputs.map(p => p.path)).toEqual([own, peer]);
  for (const [tab] of ports.openTab.mock.calls) expect(tab.task ?? tab.argv.at(-1)).not.toContain(leftover);
});

test('critique refuses changed inputs and a moved HEAD even with the same output directory', async () => {
  const input = { cwd: repo, repositoryId: '19', issue: 42, parent: 7, question: 'Review this premise',
    members: ['carbon', 'astra'] as const, outDir: join(scratch, 'bound'), dry_run: false };
  const first = await runCouncilConsult(input, councilPorts());
  for (const member of first.members) writeFileSync(member.out_path, member.member);
  expect(readFileSync(join(first.out_dir, 'round-1.json'), 'utf8')).not.toContain(input.question);
  const ports = councilPorts();
  const critique = { ...input, qualifier: 'critique', dry_run: true };
  for (const change of [{ repositoryId: '20' }, { issue: 43 }, { parent: 8 }, { question: 'Different' }, { members: ['fable', 'astra'] as const }]) {
    await expect(runCouncilConsult({ ...critique, ...change }, ports)).rejects.toMatchObject({ code: 'council_round_invalid' });
  }
  const missingIssue = councilPorts();
  missingIssue.gh_runner.mockResolvedValue({ status: 1, stdout: '', stderr: 'issue unavailable' });
  await expect(runCouncilConsult(critique, missingIssue)).rejects.toMatchObject({ code: 'council_round_invalid' });
  expect(missingIssue.launch).not.toHaveBeenCalled();
  const editedIssue = councilPorts();
  editedIssue.gh_runner.mockResolvedValue({ status: 0, stdout: JSON.stringify({ title: 'Issue', body: 'Changed premise' }), stderr: '' });
  await expect(runCouncilConsult(critique, editedIssue)).rejects.toMatchObject({ code: 'council_round_invalid' });
  expect(editedIssue.launch).not.toHaveBeenCalled();
  git(repo, 'commit', '--allow-empty', '-qm', 'moved');
  await expect(runCouncilConsult(critique, ports)).rejects.toMatchObject({ code: 'council_round_invalid' });
  expect(ports.launch).not.toHaveBeenCalled();
  expect(ports.openTab).not.toHaveBeenCalled();
});
