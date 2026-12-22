import { afterEach, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startStandaloneCosign, type CosignStartPorts, type StartStandaloneCosignInput } from '../../src/cli/commands/board/cosign-start';
import { effectiveSeatLaunch } from '../../src/cli/commands/seats-launch';
import { resolveCosignProposal, serializeCosignProposal } from '../../src/core/board/acceptance-gate/cosign-proposal';
import { hasCodexUntrustedProjectOverride } from '../../src/core/board/seats-dispatch/codex-seat-startup';
import { emptySeatPoolProbe, type SeatPoolProbe } from '../../src/core/board/seats-dispatch/seat-pool';
import { seatAccountQuotas } from '../../src/core/board/seats-dispatch/seat-routing';
import { ASTRA_MODEL } from '../../src/core/board/seat-model-ids';
import { DEFAULT_SEATS_CONFIG as seats } from '../../src/core/board/seats-settings';
import { planCosignSeat } from '../../src/effects/board/acceptance-gate/cosign-route';
import { withReviewLock, type ReviewLockHold } from '../../src/effects/board/acceptance-gate/review';
import { readSeatsConfiguration } from '../../src/effects/board/seats-dispatch/seats-configuration';
import { isRegisteredRepoHarnessRoot, repoHarnessRepoIdFor } from '../../src/effects/repo-registry';
import { readCosignLaunch } from '../../src/effects/review/cosign-store';
import type { HerdrSeatPlacement } from '../../src/effects/terminal/herdr-app';
import { HerdrCoreError, type HcTerminal } from '../../src/effects/terminal/herdr-core';
import { RH_LABEL } from '../../src/effects/terminal/herdr-labels';
import { fixtureGit } from '../helpers/module-repository';
import { tmpWorkspace } from '../helpers/repo-fixture';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const code = (value: string) => expect.objectContaining({ code: value });
const REPOSITORY = '101';
const quota = seatAccountQuotas([], seats.routing);
const native = (id: 'codex' | 'claude', model: string): SeatPoolProbe =>
  ({ ...emptySeatPoolProbe(id, 'available'), sign_in: 'logged_in', models: 'ok', listed: [{ id: model, disabled: false }] });
const CODEX = native('codex', ASTRA_MODEL);
const CLAUDE = native('claude', 'opus');
const PI: SeatPoolProbe = { ...emptySeatPoolProbe('pi', 'available'), piProviders: { magpie: 'available' } };
const anthropic = { session_id: 'orchestrator', harness: 'claude', actual_model: 'claude-opus-4-6' } as const;
const openai = { session_id: 'orchestrator', harness: 'codex', actual_model: 'gpt-6' } as const;

function terminal(status: HcTerminal['status'], records?: HcTerminal['records'], state: HcTerminal['state'] = 'live'): HcTerminal {
  return {
    address: 't7', name: null, state, status, turn: 1, pid: 1, foreground: null, reason: null, ...(records === undefined ? {} : { records }),
    labels: { [RH_LABEL.repository]: REPOSITORY, [RH_LABEL.seat]: 'gatekeeper', [RH_LABEL.pr]: '42' },
  };
}

/** The production planner and argv builder. Without `checkAvailability` they start no service and probe no host. */
const inspectOnly: typeof effectiveSeatLaunch = (seat, labels, env, cwd, options) =>
  effectiveSeatLaunch(seat, labels, env, cwd, { ...options, checkAvailability: false, platform: 'darwin' });

function fixture(initiator: StartStandaloneCosignInput['initiator'] = anthropic, probes: readonly SeatPoolProbe[] = [CODEX, CLAUDE, PI]) {
  const root = tmpWorkspace('cosign-start');
  roots.push(root);
  const [home, primary, worktree, scratch] = ['home', 'primary', 'linked', 'tmp'].map(name => join(root, name)) as [string, string, string, string];
  const state = join(home, '.repo-harness');
  for (const dir of [state, primary, scratch]) mkdirSync(dir, { recursive: true });
  fixtureGit(primary, ['init', '-b', 'main']);
  fixtureGit(primary, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'init']);
  fixtureGit(primary, ['worktree', 'add', '-b', 'topic', worktree]);
  const configure = (value: unknown) => writeFileSync(join(state, 'config.json'), JSON.stringify({ agents: { enabled: ['claude', 'codex', 'pi'], uses: { review: [] } }, seats: value }));
  configure(seats);
  const at = '2026-12-20T00:00:00.000Z';
  writeFileSync(join(state, 'registered-repos.json'), JSON.stringify({ version: 1, authorizationRevision: 0, repos: [{
    id: repoHarnessRepoIdFor(primary), path: primary, accessMode: 'read_only', source: 'manual', registeredAt: at, lastSeenAt: at, panePrefix: 'rh',
  }] }));
  const env: NodeJS.ProcessEnv = { HOME: home, PATH: process.env.PATH, TMPDIR: scratch };

  const head_sha = fixtureGit(worktree, ['rev-parse', 'HEAD']).trim();
  const url = (id: number) => `https://github.com/o/r/pull/42#issuecomment-${id}`;
  const comment = (id: number, body: string) => ({ url: url(id), body, author_association: 'MEMBER', author_login: 'owner', performed_via_github_app: null, created_at: at });
  const decision = serializeCosignProposal({ head_sha, kind: 'scope_growth', decision: 'Include the file.', scope: ['src/a.ts'], evidence: [url(2)] });
  const repository = { repository: 'o/r', repository_id: REPOSITORY, pr: 42, head_sha };
  const proposal = resolveCosignProposal({ ...repository, decision_url: url(1), writer: () => true,
    page: { truncated: false, comments: [comment(1, decision), comment(2, 'Joint decision (orchestrator + gatekeeper)\nThe file holds the shared caller, and both tests passed.')] } });
  const live = { ...repository, parent: 10, parent_repository: 'o/plans', head_ref: 'topic', proposal };
  const plan = planCosignSeat({ configuration: readSeatsConfiguration(env, { probes }), probes, quota, initiator, review: { mode: 'standalone' } });
  if (plan.status !== 'planned') throw new Error('Expected a planned seat');

  const placements: HerdrSeatPlacement[] = [];
  const ports: Partial<CosignStartPorts> = {
    launch: inspectOnly,
    resolveSpace: () => ({ id: 'space-1', tabs: [] }) as unknown as ReturnType<CosignStartPorts['resolveSpace']>,
    placePane: placement => { placements.push(placement); return { tab: 'tab-1', terminal: 't7', note: 'private' }; },
    codexStartup: { readTerminal: () => terminal({ state: 'working', app: 'codex' } as HcTerminal['status']), wait: async () => {} },
  };
  /** A minimal launch for the hosts whose real planning would need an installed extension. */
  const synthetic = (changed: Record<string, unknown> = {}) => (async () => ({
    launch: { argv: [plan.route.seat.runtime], seat: plan.seat, runtime: plan.route.seat.runtime, tab: 'review pr42' },
    effective: plan.route.seat, effectiveId: plan.route.id, ...changed,
  })) as unknown as typeof effectiveSeatLaunch;
  const start = (changed: Partial<StartStandaloneCosignInput> = {}, changedPorts: Partial<CosignStartPorts> = {}) =>
    withReviewLock(REPOSITORY, lock => startStandaloneCosign({
      env, worktree, lock, live, initiator, plan, probes, quota, assertCurrent: path => expect(path).toBe(worktree),
      ...changed, ports: { ...ports, ...changedPorts },
    }), env);
  const reserved = () => readCosignLaunch(env, proposal.subject);
  return { home, primary, worktree, env, plan, placements, configure, synthetic, start, reserved };
}

test('submits the reserved prompt once through the real seat launch with its own labels', async () => {
  const { worktree, plan, placements, start, reserved } = fixture();
  expect(plan.route.seat.runtime).toBe('codex');
  const result = await start();
  const launch = reserved()!;
  expect(result).toEqual({
    request_id: launch.request.request_id, subject_sha256: launch.request.subject_sha256, status: 'submitted', terminal: 't7',
  });
  expect(launch).toMatchObject({ seat: 'gatekeeper', host: 'codex', parent: 10, parent_repository: 'o/plans', request: { initiator: anthropic, review: { mode: 'standalone' } } });
  expect(placements).toHaveLength(1);
  const placement = placements[0]!;
  if (placement.command !== 'tab.new') throw new Error('Expected a new tab');
  const { argv, folder } = placement.args as { argv: string[]; folder: string };
  expect(folder).toBe(worktree);
  expect(argv.at(-1)).toBe(launch.launch);
  expect(hasCodexUntrustedProjectOverride(argv)).toBe(true);
  const script = argv.find(part => part.includes('seats label'))!;
  expect(script).toContain(`REPO_HARNESS_COSIGN_REQUEST='${launch.request.request_id}'`);
  expect(script).toContain('--pr 42');
  expect(script).not.toContain('--parent');

  await expect(start()).rejects.toEqual(code('already_reserved'));
  expect(placements).toHaveLength(1);
});

test.each([
  ['claude', openai, CLAUDE], ['codex', anthropic, CODEX], ['pi', anthropic, PI],
] as const)('the real %s seat launch carries the reply contract of its cosign mode', async (host, initiator, probe) => {
  const { home, primary, worktree, env, plan, placements, start } = fixture(initiator, [probe]);
  expect(plan.route.seat.runtime).toBe(host);
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: { [primary]: { hasTrustDialogAccepted: true } } }));
  const extension = join(home, '.bun/install/global/node_modules/repo-harness/src/pi');
  const shellPath = join(home, 'pi-shell');
  mkdirSync(extension, { recursive: true });
  writeFileSync(join(extension, 'extension.ts'), '');
  writeFileSync(shellPath, "#!/bin/sh\nprintf '%s\\n' 'RESULT[a smile :)\nthen a span `echo INJECTED-BY-BACKTICK`]'\n");
  chmodSync(shellPath, 0o755);
  mkdirSync(join(home, '.pi/agent'), { recursive: true });
  writeFileSync(join(home, '.pi/agent/settings.json'), JSON.stringify({ shellPath }));

  // The submitted prompt also names the blocks, so read only the system or developer instructions.
  const instructions = (argv: readonly string[]): string => {
    const key = 'developer_instructions=';
    return host === 'codex' ? JSON.parse(argv.find(part => part.startsWith(key))!.slice(key.length))
      : argv[argv.indexOf('--append-system-prompt') + 1]!;
  };
  const startup = { wait: async () => {}, readTerminal: () => terminal({ state: 'working', app: host } as HcTerminal['status']) };
  expect(await start({}, { piStartup: startup, codexStartup: startup })).toMatchObject({ status: 'submitted' });
  const placement = placements[0]!;
  if (placement.command !== 'tab.new') throw new Error('Expected a new tab');
  const standalone = instructions((placement.args as { argv: string[] }).argv);
  expect(standalone).toContain('Your final reply is only the COSIGN-JSON block');
  expect(standalone).not.toContain('RECEIPT-JSON');
  expect(standalone).not.toContain('Report the verdict first');

  const row = async (labels: { readonly combinedCosign?: true }) => instructions((await inspectOnly(plan.seat, {
    repositoryId: REPOSITORY, pr: '42', parent: '10', ...labels,
  }, env, worktree, { planned: plan.route, preflight: { probes: [probe], quota }, providerUnavailable: message => new Error(message) })).launch.argv);
  expect(await row({ combinedCosign: true })).toContain('only two blocks: first the COSIGN-JSON block');
  const ordinary = await row({});
  expect(ordinary).toContain('Report the verdict first');
  expect(ordinary).not.toContain('COSIGN-JSON');
});

test('refuses a wrong plan, lock, seat, head or space before any reservation', async () => {
  const f = fixture();
  const { env, plan, start } = f;
  const refuses = async (run: Promise<unknown>, expected: unknown) => {
    await expect(run).rejects.toEqual(expected);
    expect(f.reserved()).toBeNull();
    expect(f.placements).toEqual([]);
  };
  const combined = { ...plan, review: { mode: 'combined', review_started: false, writer_model: 'gemini-4' } } as const;
  await refuses(start({ plan: combined }), code('plan_not_standalone'));
  await refuses(start({ plan: { status: 'refused', reason: 'no_independent_cosign_seat' } }), code('plan_not_standalone'));

  let released!: ReviewLockHold;
  await withReviewLock(REPOSITORY, async lock => { released = lock; }, env);
  await refuses(start({ lock: released }), expect.objectContaining({ name: 'BoardCollectError' }));
  await refuses(withReviewLock('202', other => start({ lock: other }), env), code('lock_mismatch'));

  await refuses(start({ initiator: openai }), code('seat_plan_stale'));
  const { route } = plan;
  await refuses(start({}, { launch: f.synthetic({ effective: { ...route.seat, model: 'opus' } }) }), code('seat_mismatch'));
  await refuses(start({}, { resolveSpace: () => { throw new HerdrCoreError('herdr-app', 'missing'); } }), expect.objectContaining({ reason: 'missing' }));
  await refuses(start({ worktree: join(f.worktree, 'absent') }), code('worktree_unverified'));
  f.configure({ ...seats, gatekeeper: { ...seats.gatekeeper, effort: 'low' } });
  await refuses(start(), code('seat_plan_stale'));
  f.configure(seats);
  fixtureGit(f.worktree, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'next']);
  await refuses(start(), code('head_mismatch'));
});

test('a Claude seat needs trust that already stands, and a start never writes it', async () => {
  const { home, primary, env, plan, placements, synthetic, start, reserved } = fixture(openai, [CLAUDE]);
  expect(plan.route.seat.runtime).toBe('claude');
  // An ordinary review would write the trust of a registered repository.
  mkdirSync(join(primary, '.ai', 'harness'), { recursive: true });
  writeFileSync(join(primary, '.ai', 'harness', 'policy.json'), '{}');
  expect(isRegisteredRepoHarnessRoot(primary, { env })).toBe(true);
  const launch = synthetic();
  const config = join(home, '.claude.json');
  await expect(start({}, { launch })).rejects.toEqual(code('claude_not_trusted'));
  expect(readdirSync(home)).toEqual(['.repo-harness']);

  const untrusted = JSON.stringify({ numStartups: 3, projects: { [primary]: { allowedTools: ['x'] } } });
  writeFileSync(config, untrusted);
  await expect(start({}, { launch })).rejects.toEqual(code('claude_not_trusted'));
  expect(readFileSync(config, 'utf8')).toBe(untrusted);
  expect(reserved()).toBeNull();
  expect(placements).toEqual([]);

  const trusted = JSON.stringify({ projects: { [primary]: { hasTrustDialogAccepted: true } } });
  writeFileSync(config, trusted);
  expect(await start({}, { launch })).toMatchObject({ status: 'submitted', terminal: 't7' });
  expect(readFileSync(config, 'utf8')).toBe(trusted);
  expect(readdirSync(home).sort()).toEqual(['.claude.json', '.repo-harness']);
  expect(placements).toHaveLength(1);
});

test('a revoked start after reservation retains the launch without submitting it', async () => {
  const f = fixture();
  const result = await f.start({ assertCurrent: () => {
    if (f.reserved() !== null) throw new Error('revoked');
  } });
  expect(result).toEqual({
    status: 'not_submitted', terminal: null,
    request_id: f.reserved()!.request.request_id, subject_sha256: f.reserved()!.request.subject_sha256,
  });
  await expect(f.start()).rejects.toEqual(code('already_reserved'));
  expect(f.placements).toEqual([]);
});

test('a failure after the reservation claims no success and never starts a second seat', async () => {
  const throws = (reason: 'missing' | 'timeout') => () => { throw new HerdrCoreError('herdr-app', reason); };
  const pi = { wait: async () => {}, readTerminal: () => terminal(null, undefined, 'finished') };
  const codex = { wait: async () => {}, readTerminal: () => { throw new HerdrCoreError('hc', 'timeout'); } };
  const cases: readonly (readonly [Partial<CosignStartPorts>, string, string | null, 'pi'?])[] = [
    [{ placePane: throws('missing') }, 'not_submitted', null],
    [{ placePane: throws('timeout') }, 'launch_unknown', null],
    [{ placePane: () => ({ tab: 'tab-1' }) }, 'launch_unknown', null],
    [{ codexStartup: codex }, 'launch_unknown', 't7'],
    [{ codexStartup: { readTerminal: () => { throw new Error('unreadable'); } } }, 'launch_unknown', 't7'],
    [{ piStartup: pi }, 'exited', 't7', 'pi'],
  ];
  for (const [ports, status, address, host] of cases) {
    const f = host === 'pi' ? fixture(anthropic, [PI]) : fixture();
    const launch = host === 'pi' ? f.synthetic() : inspectOnly;
    if (host === 'pi') expect(f.plan.route.seat.runtime).toBe('pi');
    expect(await f.start({}, { launch, ...ports })).toMatchObject({ status, terminal: address });
    expect(f.reserved()).not.toBeNull();
    const before = f.placements.length;
    await expect(f.start({}, { launch })).rejects.toEqual(code('already_reserved'));
    expect(f.placements).toHaveLength(before);
  }
});
