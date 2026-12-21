import { expect, test } from 'bun:test';
import type { BoardV1 } from '../../src/core/board/board-contract';
import { decodeEffectiveSeatsWithBase } from '../../src/core/board/seats-dispatch/seat-overrides';
import { emptySeatPoolProbe, type SeatPoolProbe } from '../../src/core/board/seats-dispatch/seat-pool';
import { effectiveGatekeeper, seatAccountQuotas, type SeatRouteV1 } from '../../src/core/board/seats-dispatch/seat-routing';
import { AGY_HELIUM_XHIGH_MODEL, ASTRA_MODEL, DEFAULT_SEATS_CONFIG as seats, PI_ASTRA_MODEL } from '../../src/core/board/seats-settings';
import { planCosignSeat, type CosignSeatInput } from '../../src/effects/board/acceptance-gate/cosign-route';
import { planReviewSeatPool } from '../../src/effects/board/acceptance-gate/review';

function native(id: 'codex' | 'claude' | 'agy', model: string, disabled = false): SeatPoolProbe {
  return { ...emptySeatPoolProbe(id, 'available'), sign_in: 'logged_in', models: 'ok', listed: [{ id: model, disabled }] };
}

const codex = native('codex', ASTRA_MODEL);
const claude = native('claude', 'opus');
const pi: SeatPoolProbe = { ...emptySeatPoolProbe('pi', 'available'), piProviders: { magpie: 'available' } };
const quota = seatAccountQuotas([], seats.routing);
const configuration = {
  revision: 'absent', seats, base_seats: seats, enabled_runtimes: ['claude', 'codex', 'pi'], overrides: {}, pool_overrides: {},
};
const input: CosignSeatInput = {
  configuration, probes: [codex, claude, pi], quota, review: { mode: 'standalone' },
  initiator: { session_id: 'orch', harness: 'claude', actual_model: 'claude-opus-4-6' },
};
const combined = { mode: 'combined', review_started: false, writer_model: 'gemini-4-neon' } as const;
const refused = { status: 'refused', reason: 'no_independent_cosign_seat' } as const;

test('prefers the effective gatekeeper and uses its fallback only on exhaustion', () => {
  const configured = { ...seats, 'gatekeeper-fallback': seats['gatekeeper-light'] };
  const snapshot = { ...configuration, seats: configured, base_seats: configured };
  const exhausted = { ...quota, chatgpt: { ...quota.chatgpt, state: 'exhausted' as const } };
  for (const current of [quota, exhausted]) {
    const route = effectiveGatekeeper(configured, current);
    if (route.id === null) throw new Error('Expected a configured gatekeeper');
    expect(planCosignSeat({ ...input, configuration: snapshot, quota: current })).toEqual({
      status: 'planned', seat: 'gatekeeper', route, review: input.review,
    });
  }
});

test('skips the same family on both Codex and Pi and follows the gatekeeper pool order', () => {
  const initiator = { ...input.initiator, harness: 'pi' as const, actual_model: PI_ASTRA_MODEL };
  const plan = planCosignSeat({ ...input, initiator, probes: [pi, claude, codex] });
  expect(plan).toMatchObject({
    status: 'planned', seat: 'gatekeeper', route: { id: 'gatekeeper', seat: { ...seats.reviewer, effort: null } }, review: input.review,
  });
  expect(planCosignSeat({ ...input, initiator, probes: [codex] })).toEqual(refused);
  expect(planCosignSeat({ ...input, initiator: { ...initiator, actual_model: 'other' } })).toEqual(refused);
});

test('honors active overrides and excludes unresolved default seats', () => {
  const unavailable_defaults = { gatekeeper: 'missing', reviewer: 'missing', 'gatekeeper-light': 'missing' };
  const snapshot = { ...configuration, unavailable_defaults };
  expect(planCosignSeat({ ...input, configuration: snapshot })).toEqual(refused);
  const gatekeeper = {
    runtime: 'pi', model: PI_ASTRA_MODEL, effort: 'medium', authorized_at: '2026-12-19T00:00:00Z', instruction: 'Use Pi.',
  };
  const resolved = decodeEffectiveSeatsWithBase({ seat_overrides: { gatekeeper } }, seats);
  expect(planCosignSeat({ ...input, configuration: { ...snapshot, ...resolved } })).toMatchObject({
    status: 'planned', route: { id: 'gatekeeper', seat: resolved.seats.gatekeeper },
  });
});

test('refuses disabled hosts or models, unverified Pi, reserved Claude and unsupported evidence hosts', () => {
  const initiator = { ...input.initiator, harness: 'pi' as const, actual_model: 'deepseek-v4.1-flash' };
  const probes = [native('codex', ASTRA_MODEL, true), { ...pi, piProviders: { magpie: 'unknown' as const } },
    native('agy', AGY_HELIUM_XHIGH_MODEL), claude];
  const enabled_runtimes = ['antigravity', 'codex', 'pi'];
  expect(planCosignSeat({ ...input, initiator, probes, configuration: { ...configuration, enabled_runtimes } })).toEqual(refused);
  expect(planCosignSeat({ ...input, initiator, probes, quota: {
    ...quota, claude: { ...quota.claude, mode: 'saving' },
  } })).toEqual(refused);
});

test('replaces an explicitly unavailable Pi provider through the same restricted pool', () => {
  const gatekeeper = { ...seats['gatekeeper-light'], tools: ['read'] as const };
  const configured = { ...seats, gatekeeper, routing: { ...seats.routing, unavailable_pi_providers: ['magpie'] } };
  const snapshot = { ...configuration, seats: configured, base_seats: configured };
  expect(planCosignSeat({ ...input, configuration: snapshot })).toMatchObject({
    status: 'planned', route: { id: 'gatekeeper', seat: { runtime: 'codex', model: ASTRA_MODEL, tools: ['read'], fleet: [] } },
  });
});

test('does not widen a Claude review seat to a runtime that cannot enforce its empty fleet', () => {
  const configured = { ...seats, gatekeeper: seats.reviewer };
  const snapshot = { ...configuration, seats: configured, base_seats: configured, enabled_runtimes: ['codex'] };
  expect(planCosignSeat({ ...input, configuration: snapshot, probes: [codex] })).toEqual(refused);
});

test('combines only with the selected unstarted row and leaves both High review rows intact', () => {
  const board = {
    default_branch: 'main', parent: { number: 1 }, items: [], plan: { status: 'observed', block: { holds: [] } },
    merge_hold: { status: 'none' }, pull_requests: [{
      number: 42, state: 'open', is_draft: false, head_sha: 'a'.repeat(40), head_ref: 'topic', files: [], closes: [2], refs: [],
      merge_hold: { status: 'none' }, acceptance: { status: 'not_accepted' }, required_check: { status: 'success' },
      tier: 'high', dual_review: true, second_review: 'pending', gatekeeper_review: 'none', review_fail: null,
      writer_models: [combined.writer_model], writer_family: 'google',
    }],
  } as unknown as BoardV1;
  const selected = planReviewSeatPool(board, new Map([[42, { comments: [], truncated: false }]]), configuration, input.probes, quota, false);
  const candidate = selected.routes.get(42)!.reviewer;
  if (candidate.id === null) throw new Error('Expected a selected reviewer');
  const before = structuredClone(selected.decisions);
  const initiator = { ...input.initiator, harness: 'pi' as const, actual_model: 'glm-5.4' };
  const plan = planCosignSeat({ ...input, initiator, review: combined, candidate });
  expect(plan).toEqual({ status: 'planned', seat: 'reviewer', route: candidate, review: combined });
  expect(selected.decisions).toEqual(before);
  expect(selected.decisions[0]).toMatchObject({ action: 'start', seats: [{ seat: 'gatekeeper' }, { seat: 'reviewer' }] });
});

test('a started review, absent route or family conflict yields a separate standalone choice', () => {
  const candidate = effectiveGatekeeper(seats, quota);
  for (const change of [
    { candidate, review: { ...combined, review_started: true } },
    { review: combined },
    { candidate, review: { ...combined, writer_model: PI_ASTRA_MODEL } },
    { candidate, review: { ...combined, writer_model: 'unknown' } },
    { candidate: { id: 'reviewer', seat: seats.reviewer, line: '' } as const, review: combined },
  ]) expect(planCosignSeat({ ...input, ...change })).toEqual(planCosignSeat(input));
});

test('a candidate cannot introduce a worker, arbitrary model, wider grants or a stale route', () => {
  const candidates: SeatRouteV1[] = [
    { id: 'worker', seat: seats.worker, line: '' },
    { id: 'gatekeeper', seat: { ...seats.gatekeeper, model: 'gpt-unlisted' }, line: '' },
    { id: 'gatekeeper', seat: { ...seats.gatekeeper, tools: ['edit', 'read'] }, line: '' },
    { id: 'gatekeeper', seat: { ...seats.gatekeeper, fleet: ['explorer'] }, line: '' },
    { id: 'gatekeeper', seat: { ...seats.gatekeeper, runtime: 'pi', model: PI_ASTRA_MODEL }, line: '' },
  ];
  for (const candidate of candidates) {
    expect(planCosignSeat({ ...input, probes: [codex], review: combined, candidate })).toEqual(planCosignSeat(input));
  }
});
