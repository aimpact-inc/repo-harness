import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { acceptanceReceiptPath } from '../../src/effects/review/acceptance-receipt';
import {
  gatesDirectoryName,
  resolveRepositoryIdentity,
  resolveWorktreeId,
  taskSessionKey,
  taskWorkspaceKey,
  worktreeTrashPrefix,
} from '../../src/effects/git/repository-identity';
import { taskRepository } from '../../src/effects/git/task-repository';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function git(cwd: string, args: readonly string[]): void {
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, stdio: 'ignore' });
}

/** A clone with one commit and two linked worktrees beside its primary checkout. */
function clone(): { base: string; primary: string; linkedA: string; linkedB: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'repository-identity-')));
  roots.push(base);
  const primary = join(base, 'primary');
  mkdirSync(primary);
  git(primary, ['init', '-q', '-b', 'main']);
  writeFileSync(join(primary, 'README.md'), 'x\n');
  git(primary, ['add', 'README.md']);
  git(primary, ['commit', '-qm', 'seed']);
  const linkedA = join(base, 'linked-a');
  const linkedB = join(base, 'linked-b');
  git(primary, ['worktree', 'add', '-qb', 'a', linkedA]);
  git(primary, ['worktree', 'add', '-qb', 'b', linkedB]);
  return { base, primary, linkedA, linkedB };
}

describe('repository identity', () => {
  test('linked worktrees of one clone share the repository id and keep distinct worktree ids', () => {
    const { primary, linkedA, linkedB } = clone();

    const ids = [primary, linkedA, linkedB].map((root) => resolveRepositoryIdentity(root));

    expect(new Set(ids.map((id) => id.repositoryId))).toEqual(new Set([join(primary, '.git')]));
    expect(ids.map((id) => id.worktreeId)).toEqual([primary, linkedA, linkedB]);
    expect(new Set(ids.map((id) => gatesDirectoryName(id.worktreeId))).size).toBe(3);
    expect(new Set(ids.map((id) => worktreeTrashPrefix(id.repositoryId))).size).toBe(1);
  });

  test('a subdirectory or a symlinked path resolves to the canonical ids of its checkout', () => {
    const { base, linkedA } = clone();
    mkdirSync(join(linkedA, 'src/deep'), { recursive: true });
    symlinkSync(linkedA, join(base, 'alias'));

    expect(resolveRepositoryIdentity(join(linkedA, 'src/deep'))).toEqual(resolveRepositoryIdentity(linkedA));
    expect(resolveRepositoryIdentity(join(base, 'alias'))).toEqual(resolveRepositoryIdentity(linkedA));
  });

  test('the task repository record agrees with repository identity across primary, subdir, symlink and linked worktrees', () => {
    const { base, primary, linkedA } = clone();
    const primarySub = join(primary, 'src/deep');
    const linkedSub = join(linkedA, 'src/deep');
    mkdirSync(primarySub, { recursive: true });
    mkdirSync(linkedSub, { recursive: true });
    const primaryAlias = join(base, 'primary-alias');
    const primarySubAlias = join(base, 'primary-sub-alias');
    const linkedAlias = join(base, 'linked-alias');
    symlinkSync(primary, primaryAlias);
    symlinkSync(primarySub, primarySubAlias);
    symlinkSync(linkedA, linkedAlias);

    const primaryId = resolveRepositoryIdentity(primary);
    for (const candidate of [primary, primarySub, primaryAlias, primarySubAlias]) {
      expect(resolveRepositoryIdentity(candidate)).toEqual(primaryId);
      const repo = taskRepository(candidate);
      expect(repo).toEqual({ repository_id: primaryId.repositoryId, primary_root: primary, execution_root: primary });
      expect(repo.primary_root).toBe(repo.execution_root);
    }

    const linkedId = resolveRepositoryIdentity(linkedA);
    for (const candidate of [linkedA, linkedSub, linkedAlias]) {
      expect(resolveRepositoryIdentity(candidate)).toEqual(linkedId);
      expect(taskRepository(candidate)).toEqual({
        repository_id: linkedId.repositoryId,
        primary_root: primary,
        execution_root: linkedId.worktreeId,
      });
    }
  });

  test('rejects bare repositories and gitdir paths without a worktree', () => {
    const { base, primary } = clone();
    const bare = join(base, 'bare.git');
    git(base, ['init', '-q', '--bare', bare]);

    expect(() => resolveRepositoryIdentity(bare)).toThrow();
    expect(() => taskRepository(bare)).toThrow();
    expect(() => resolveRepositoryIdentity(join(primary, '.git'))).toThrow();
    expect(() => taskRepository(join(primary, '.git'))).toThrow();
  });

  test.skipIf(process.platform === 'win32')('deduplicates git spawns and fails closed on unavailable primary or malformed rev-parse output', () => {
    const { base, primary, linkedA } = clone();
    const writeGit = (name: string, body: string): string => {
      const bin = join(base, name);
      writeFileSync(bin, body, { mode: 0o755 });
      chmodSync(bin, 0o755);
      return bin;
    };

    const logPath = join(base, 'git-calls.log');
    const countingGit = writeGit('counting-git', `#!/bin/sh\nprintf '%s\\t%s\\n' "$PWD" "$*" >> ${JSON.stringify(logPath)}\nexec git "$@"\n`);
    const readCalls = (): string[] => {
      const lines = readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean);
      writeFileSync(logPath, '');
      return lines;
    };

    expect(resolveRepositoryIdentity(primary, countingGit)).toEqual({ repositoryId: join(primary, '.git'), worktreeId: primary });
    expect(readCalls()).toHaveLength(1);

    expect(taskRepository(primary, countingGit)).toEqual({ repository_id: join(primary, '.git'), primary_root: primary, execution_root: primary });
    expect(readCalls()).toHaveLength(1);

    expect(taskRepository(linkedA, countingGit)).toEqual({ repository_id: join(primary, '.git'), primary_root: primary, execution_root: linkedA });
    const linkedCalls = readCalls();
    // 1 combined rev-parse + 1 worktree list + 2 rev-parse --git-dir (primary and linkedB; execution_root linkedA is skipped)
    expect(linkedCalls).toHaveLength(4);
    expect(linkedCalls.filter((line) => line.endsWith('\trev-parse --git-dir') && line.startsWith(`${linkedA}\t`))).toHaveLength(0);

    const missingPrimary = join(base, 'deleted-primary');
    const unavailablePrimaryGit = writeGit(
      'unavailable-primary-git',
      `#!/bin/sh\nif [ "$1" = "worktree" ]; then\n  printf 'worktree %s\\nHEAD 0000000000000000000000000000000000000000\\n\\nworktree %s\\nHEAD 0000000000000000000000000000000000000000\\n' ${JSON.stringify(missingPrimary)} ${JSON.stringify(linkedA)}\n  exit 0\nfi\nexec git "$@"\n`,
    );
    expect(() => taskRepository(linkedA, unavailablePrimaryGit)).toThrow('task_agent_primary_root_unavailable');

    const truncatedGit = writeGit('truncated-git', '#!/bin/sh\nprintf ".git\\n"\n');
    expect(() => resolveRepositoryIdentity(primary, truncatedGit)).toThrow();
    expect(() => taskRepository(primary, truncatedGit)).toThrow();

    const blankLineGit = writeGit('blank-line-git', '#!/bin/sh\nprintf ".git\\n\\n"\n');
    expect(() => resolveRepositoryIdentity(primary, blankLineGit)).toThrow('Git worktree top level is empty');
  });

  test.skipIf(process.platform === 'win32')('handles checkout and linked worktree paths containing embedded newlines', () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'repository-identity-nl-')));
    roots.push(base);
    const primary = join(base, 'rh-review\ncheckout');
    const sub = join(primary, 'sub/deep');
    mkdirSync(sub, { recursive: true });
    git(primary, ['init', '-q', '-b', 'main']);
    writeFileSync(join(primary, 'README.md'), 'x\n');
    git(primary, ['add', 'README.md']);
    git(primary, ['commit', '-qm', 'seed']);

    const expectedIdentity = { repositoryId: join(primary, '.git'), worktreeId: primary };
    const expectedRepo = { repository_id: join(primary, '.git'), primary_root: primary, execution_root: primary };
    for (const candidate of [primary, sub]) {
      expect(resolveWorktreeId(candidate)).toBe(primary);
      expect(resolveRepositoryIdentity(candidate)).toEqual(expectedIdentity);
      expect(taskRepository(candidate)).toEqual(expectedRepo);
    }

    const plainPrimary = join(base, 'plain-primary');
    mkdirSync(plainPrimary);
    git(plainPrimary, ['init', '-q', '-b', 'main']);
    writeFileSync(join(plainPrimary, 'README.md'), 'x\n');
    git(plainPrimary, ['add', 'README.md']);
    git(plainPrimary, ['commit', '-qm', 'seed']);
    const newlineLinked = join(base, 'rh-review\nlinked');
    git(plainPrimary, ['worktree', 'add', '-qb', 'nl', newlineLinked]);

    expect(resolveRepositoryIdentity(newlineLinked)).toEqual({
      repositoryId: join(plainPrimary, '.git'),
      worktreeId: newlineLinked,
    });
    expect(taskRepository(newlineLinked)).toEqual({
      repository_id: join(plainPrimary, '.git'),
      primary_root: plainPrimary,
      execution_root: newlineLinked,
    });
  });

  test('preserves topology primary_root for separate-git-dir checkouts and absorbed submodules', () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'repository-identity-sep-')));
    roots.push(base);

    const metadata = join(base, 'metadata');
    mkdirSync(metadata);
    const sepGitDir = join(metadata, '.git');
    const checkout = join(base, 'checkout');
    mkdirSync(checkout);
    git(checkout, ['init', '-q', '-b', 'main', '--separate-git-dir', sepGitDir]);
    writeFileSync(join(checkout, 'README.md'), 'x\n');
    git(checkout, ['add', 'README.md']);
    git(checkout, ['commit', '-qm', 'seed']);

    expect(resolveRepositoryIdentity(checkout)).toEqual({ repositoryId: sepGitDir, worktreeId: checkout });
    expect(taskRepository(checkout)).toEqual({
      repository_id: sepGitDir,
      primary_root: metadata,
      execution_root: checkout,
    });

    const subOrigin = join(base, 'sub-origin');
    mkdirSync(subOrigin);
    git(subOrigin, ['init', '-q', '-b', 'main']);
    writeFileSync(join(subOrigin, 'README.md'), 'sub\n');
    git(subOrigin, ['add', 'README.md']);
    git(subOrigin, ['commit', '-qm', 'sub']);

    const parent = join(base, 'parent');
    mkdirSync(parent);
    git(parent, ['init', '-q', '-b', 'main']);
    git(parent, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', subOrigin, 'sub']);
    git(parent, ['commit', '-qm', 'add sub']);
    const submodule = join(parent, 'sub');
    const moduleGitDir = join(parent, '.git/modules/sub');

    expect(resolveRepositoryIdentity(submodule)).toEqual({ repositoryId: moduleGitDir, worktreeId: submodule });
    expect(taskRepository(submodule)).toEqual({
      repository_id: moduleGitDir,
      primary_root: moduleGitDir,
      execution_root: submodule,
    });
  });

  test('the gates directory of an acceptance receipt is the worktree projection', () => {
    const { base, linkedA } = clone();
    const home = join(base, 'home');
    mkdirSync(home);

    const path = acceptanceReceiptPath(linkedA, home);

    expect(dirname(path)).toBe(join(home, '.repo-harness/gates', gatesDirectoryName(resolveRepositoryIdentity(linkedA).worktreeId)));
  });

  test('projections keep the bytes of the stored identifiers they replace', () => {
    expect(worktreeTrashPrefix('/repo/.git')).toBe('.repo-harness-wt-trash-6b4ca2db35cfaf43d6963005a8445402-');
    expect(taskSessionKey('/repo/.git', 'T-1', 'reviewer')).toBe('9d65e02e90825e67315c1adbb934fb10208c96acc0b27f5261babe7ba305de9f');
    expect(taskWorkspaceKey('/repo/.git', '/repo-wt')).toBe('c3516ff4059043457685cc6a6b3e55e4c10d5266d870d6b68104a6c52c28cb83');
    expect(gatesDirectoryName('/repo-wt')).toBe('d63c3e1ee57cbf91184ddda1706f5b65f94d96f82c6c8f9dce01a2143a3fcd21');
  });
});
