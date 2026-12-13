import { accessSync, constants, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import {
  COUNCIL_CONSULT_KIND,
  COUNCIL_CONSULT_PROTOCOL,
  CouncilConsultError,
  councilProposalName,
  defaultCouncilDirectory,
  isCouncilMember,
  renderCouncilTask,
  validateCouncilOutPath,
  type CouncilMember,
  type CouncilPeerProposal,
} from '../../../core/board/seats-dispatch/planner-consult';
import { isPaneQualifier } from '../../../core/board/seats-dispatch/seat-pane-name';
import { parseJsonText } from '../../../core/evidence/file-syntax';
import { isRecord } from '../../../core/evidence/is-record';
import { sha256Hex } from '../../../core/evidence/sha256';
import type { SeatLaunchV1 } from '../../../core/board/seats-dispatch/seat-launch';
import type { SeatLaunchOverrideV1 } from '../../../core/board/seats-dispatch/seat-overrides';
import { githubRemoteRepository } from '../../../core/board/source';
import { resolveGitCommonDirectory } from '../../git/common-directory';
import { gitExecFileSync, gitSpawnSync, withoutRepositorySelectingGitEnv } from '../../git/runner';
import { parseWorktreeTopology } from '../../git/worktree-topology';
import { readGhJsonAsync, type GhAsyncRunner } from '../collect-gh';
import { readLocalRepositoryIdAsync } from '../github-reads';

export interface CouncilConsultInput {
  readonly cwd: string;
  readonly issue: number;
  readonly members: readonly CouncilMember[];
  readonly parent?: number;
  readonly qualifier?: string;
  readonly repositoryId?: string;
  readonly outDir?: string;
  readonly out?: string;
  readonly question?: string;
  readonly dry_run: boolean;
}

export interface CouncilConsultPorts {
  readonly gh_runner?: GhAsyncRunner;
  readonly launch: (
    member: CouncilMember,
    labels: { repositoryId: string; issue: string; parent?: string; qualifier?: string },
    cwd: string,
    dryRun: boolean,
  ) => Promise<{
    launch: Pick<SeatLaunchV1, 'argv' | 'runtime'> & {
      name: string | null;
      tab: string | null;
      readonly ownerOverride?: SeatLaunchOverrideV1;
    };
    model: string | null;
    shell: boolean;
  }>;
  readonly openTab: (args: { name: string; folder: string; argv: readonly string[]; task?: string }, options?: { readonly privateTask?: boolean }) => void;
}

function validateNativeCouncilPath(outPath: string, gitRoots: readonly string[]): void {
  const key = (path: string) => sep === '\\' ? path.replaceAll(sep, '/').toLowerCase() : path;
  validateCouncilOutPath(key(outPath), gitRoots.map(key));
}

/** Resolve from the nearest existing ancestor so new directories cannot hide a symlink. */
function resolveCouncilPath(path: string): { path: string; ancestor: string; exists: boolean } {
  const suffix: string[] = [];
  let ancestor = path;
  while (lstatSync(ancestor, { throwIfNoEntry: false }) === undefined) {
    const parent = dirname(ancestor);
    if (ancestor === parent) throw new CouncilConsultError('council_path_unavailable', `No parent directory exists for the council path ${path}.`);
    suffix.push(basename(ancestor));
    ancestor = parent;
  }
  try {
    const canonical = realpathSync.native(ancestor);
    return { path: join(canonical, ...suffix.reverse()), ancestor: canonical, exists: suffix.length === 0 };
  } catch {
    throw new CouncilConsultError('council_path_unavailable', `Cannot resolve the council path ${path}. Check the destination and its links.`);
  }
}

/** Git discovery also finds unrelated checkouts and bare repositories. */
function checkOutsideGit(cwd: string, path: string, env: NodeJS.ProcessEnv): void {
  const probe = gitSpawnSync(['rev-parse', '--absolute-git-dir'], { cwd, encoding: 'utf8', env });
  if (probe.status === 0) {
    throw new CouncilConsultError('council_path_inside_repo', `The council output path ${path} is inside a Git repository. Choose a path outside Git.`);
  }
  if (probe.status !== 128 || !probe.stderr.startsWith('fatal: not a git repository')) {
    throw new CouncilConsultError('council_path_unavailable', `Git could not check the council path ${path}. Check the destination and its permissions.`);
  }
}

async function resolveCouncilRepositoryId(repoRoot: string, env: NodeJS.ProcessEnv): Promise<string> {
  const id = await readLocalRepositoryIdAsync({ repo_root: repoRoot, env, signal: new AbortController().signal }, url => githubRemoteRepository(url) !== null)
    .catch(() => null);
  if (id === null) {
    throw new CouncilConsultError('repository_id_required', 'The GitHub repository ID of this checkout is unknown. Pass --repository-id <id>.');
  }
  return String(id);
}

async function issueDigest(repoRoot: string, issue: number, env: NodeJS.ProcessEnv, runner?: GhAsyncRunner): Promise<string> {
  const { GH_REPO: _repo, ...local } = env;
  let result: unknown;
  try {
    result = await readGhJsonAsync({ repo_root: repoRoot, env: local, gh_runner: runner }, ['issue', 'view', String(issue), '--json', 'title,body']);
  } catch {
    throw new CouncilConsultError('council_round_invalid', `Could not read the title and body of issue #${issue} for this consultation.`);
  }
  if (!isRecord(result) || typeof result.title !== 'string' || typeof result.body !== 'string') {
    throw new CouncilConsultError('council_round_invalid', `Missing title or body for issue #${issue}.`);
  }
  return sha256Hex(JSON.stringify([result.title, result.body]));
}

function roundFile(path: string): string {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile()) throw new CouncilConsultError('council_round_invalid', `Expected a regular Round-1 file at ${path}.`);
  const text = readFileSync(path, 'utf8');
  if (!text.trim()) throw new CouncilConsultError('council_round_invalid', `Empty Round-1 file at ${path}.`);
  return text;
}

/** Only the host derives filenames. The marker stores no prompt text or arbitrary input paths. */
function roundOneInputs(dir: string, subject: string, issue: number, members: readonly CouncilMember[]): CouncilPeerProposal[] {
  const path = join(dir, 'round-1.json');
  const text = roundFile(path);
  let marker: unknown;
  try { marker = parseJsonText(text, path); }
  catch { throw new CouncilConsultError('council_round_invalid', `Invalid Round-1 marker at ${path}.`); }
  if (!isRecord(marker) || marker.subject !== subject ||
      (marker.qualifier !== null && (typeof marker.qualifier !== 'string' || !isPaneQualifier(marker.qualifier) || marker.qualifier === 'critique'))) {
    throw new CouncilConsultError('council_round_invalid', 'Round 1 does not match this repository, HEAD, issue text, parent, question or member set. Start a fresh consultation.');
  }
  const qualifier = marker.qualifier ?? undefined;
  return members.map(member => {
    const proposal = join(dir, councilProposalName(issue, member, qualifier));
    roundFile(proposal);
    return { member, path: proposal };
  });
}

export async function runCouncilConsult(input: CouncilConsultInput, ports: CouncilConsultPorts) {
  if (input.members.length === 0 || input.members.length > 3 || new Set(input.members).size !== input.members.length || input.members.some(member => !isCouncilMember(member))) {
    throw new CouncilConsultError('council_member_invalid', 'Select 1 to 3 distinct council members from: fable, carbon, astra.');
  }
  if (input.out !== undefined && input.members.length > 1) {
    throw new CouncilConsultError('council_launch_invalid', 'Use --out-dir instead of --out when launching multiple council members.');
  }

  const critique = input.qualifier === 'critique';
  if (critique && input.members.length < 2) {
    throw new CouncilConsultError('council_member_invalid', 'Critique requires at least two Round-1 members.');
  }
  if (input.qualifier !== undefined && !isPaneQualifier(input.qualifier)) {
    throw new CouncilConsultError('council_launch_invalid', 'A council qualifier must be a lowercase word with optional digits.');
  }

  const env = { ...withoutRepositorySelectingGitEnv(), LC_ALL: 'C', GIT_CEILING_DIRECTORIES: undefined, GIT_DISCOVERY_ACROSS_FILESYSTEM: '1' };
  const gitOptions = { env, encoding: 'utf8' as const, stdio: 'pipe' as const };
  const repoRoot = realpathSync(gitExecFileSync(['rev-parse', '--show-toplevel'], { ...gitOptions, cwd: input.cwd }).trim());
  const gitCommonDir = resolveGitCommonDirectory(repoRoot, undefined, undefined, env);
  const { worktrees } = parseWorktreeTopology(gitExecFileSync(['worktree', 'list', '--porcelain'], { ...gitOptions, cwd: repoRoot }));
  const repoSlug = basename(worktrees[0]!.path);
  const gitRoots = [repoRoot, gitCommonDir, ...worktrees.map(worktree => worktree.path)];
  const canonicalGitRoots = gitRoots.map(root => resolveCouncilPath(root).path);

  const repositoryId = input.repositoryId ?? await resolveCouncilRepositoryId(repoRoot, env);
  const head = gitExecFileSync(['rev-parse', '--verify', 'HEAD'], { ...gitOptions, cwd: repoRoot }).trim();
  const scope = sha256Hex(JSON.stringify({
    repositoryId, head, issue: input.issue, parent: input.parent, question: input.question, members: [...input.members].sort(),
  }));
  const directory = input.outDir ?? defaultCouncilDirectory(tmpdir(), repoSlug, scope, critique ? undefined : input.qualifier);
  const plannedPaths = input.members.map(member => {
    const requested = input.out !== undefined
      ? resolve(input.cwd, input.out)
      : resolve(input.cwd, directory, councilProposalName(input.issue, member, input.qualifier));
    validateNativeCouncilPath(requested, gitRoots);
    const { path: outPath, ancestor, exists } = resolveCouncilPath(requested);
    validateNativeCouncilPath(outPath, canonicalGitRoots);
    checkOutsideGit(exists ? dirname(ancestor) : ancestor, outPath, env);
    if (exists) {
      throw new CouncilConsultError('council_path_exists', `The council path ${outPath} already exists. Use --qualifier or --out-dir to choose a new path.`);
    }
    return { member, outPath };
  });

  const dir = dirname(plannedPaths[0]!.outPath);
  const recordRoundOne = !critique && input.members.length > 1;
  if (recordRoundOne && lstatSync(dir, { throwIfNoEntry: false }) && readdirSync(dir).length) {
    throw new CouncilConsultError('council_path_exists', 'Round 1 needs an empty proposal directory. Choose a new --out-dir.');
  }
  let peerProposals: readonly CouncilPeerProposal[] = [];
  let marker: string | undefined;
  if (critique || (recordRoundOne && !input.dry_run)) {
    const issueHash = await issueDigest(repoRoot, input.issue, env, ports.gh_runner);
    const subject = sha256Hex(scope + issueHash);
    if (critique) peerProposals = roundOneInputs(dir, subject, input.issue, input.members);
    else marker = JSON.stringify({ subject, qualifier: input.qualifier ?? null });
  }

  const prepared: Array<{
    member: CouncilMember;
    outPath: string;
    launch: Pick<SeatLaunchV1, 'argv' | 'runtime'> & {
      name: string | null;
      tab: string | null;
      readonly ownerOverride?: SeatLaunchOverrideV1;
    };
    model: string | null;
  }> = [];

  for (const { member, outPath } of plannedPaths) {
    const qualifier = input.qualifier === undefined ? member : `${member}${input.qualifier}`;
    const { launch, model, shell } = await ports.launch(member, {
      repositoryId,
      issue: String(input.issue),
      ...(input.parent === undefined ? {} : { parent: String(input.parent) }),
      qualifier,
    }, repoRoot, input.dry_run);
    if (launch.runtime !== 'codex' && launch.runtime !== 'agy' && !shell) {
      throw new CouncilConsultError('council_runtime_unsupported', `Council member ${member} needs the shell tool to write ${outPath} outside the checkout.`);
    }
    if (launch.name === null || launch.tab === null) {
      throw new CouncilConsultError('council_launch_invalid', `Council member ${member} needs a labeled pane and a tab name.`);
    }
    prepared.push({ member, outPath, launch, model });
  }

  if (!input.dry_run) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    accessSync(dir, constants.W_OK);
    if (marker !== undefined) writeFileSync(join(dir, 'round-1.json'), marker, { flag: 'wx', mode: 0o600 });
    for (const item of prepared) {
      const task = renderCouncilTask({
        issue: input.issue,
        parent: input.parent,
        member: item.member,
        outPath: item.outPath,
        question: input.question,
        runtime: item.launch.runtime,
        head,
        peerProposals,
      });
      if (item.launch.runtime === 'codex') {
        ports.openTab({ name: item.launch.tab!, folder: repoRoot, argv: [...item.launch.argv, 'exec', '-o', item.outPath, task] });
      } else if (item.launch.runtime === 'agy') {
        ports.openTab({ name: item.launch.tab!, folder: repoRoot, argv: [...item.launch.argv, '-i', task] }, { privateTask: true });
      } else {
        ports.openTab({ name: item.launch.tab!, folder: repoRoot, argv: item.launch.argv, task });
      }
    }
  }

  return {
    protocol: COUNCIL_CONSULT_PROTOCOL,
    kind: COUNCIL_CONSULT_KIND,
    dry_run: input.dry_run,
    head_sha: head,
    round: critique ? 2 : 1,
    out_dir: dir,
    round_one_inputs: peerProposals,
    seat: 'council' as const,
    issue: input.issue,
    parent: input.parent ?? null,
    members: prepared.map(item => ({
      member: item.member,
      runtime: item.launch.runtime,
      model: item.model,
      ...(item.launch.ownerOverride === undefined ? {} : { ownerOverride: item.launch.ownerOverride }),
      pane_name: item.launch.name!,
      tab: item.launch.tab!,
      out_path: item.outPath,
    })),
  };
}
