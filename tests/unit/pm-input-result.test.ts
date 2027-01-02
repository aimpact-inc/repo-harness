import { expect, test } from 'bun:test';
import { decodePmInputSettlement, decodePmReceiptSettlement, decodePmMailboxRouteStatus } from '../../src/core/board/pm-input-result';

test('reclaimed Brain with pending extraction retains reply and operational evidence without marking no-change', () => {
  const ref = 'https://github.com/example/pm/issues/41#issuecomment-8';
  const result = decodePmInputSettlement({
    state: 'unknown', reason: 'distillation_pending', cleanup: 'confirmed',
    pending: { reply: 'API_KEY=synthetic-test-value', effects: { kind: 'resolved', references: [ref] }, distillation_refs: [] },
  });
  expect(result).toMatchObject({ state: 'unknown', reason: 'distillation_pending', cleanup: 'confirmed',
    pending: { effects: { kind: 'resolved', references: [ref] }, distillation_refs: [] } });
  expect(JSON.stringify(result)).not.toContain('synthetic-test-value');
  expect(JSON.stringify(result)).not.toContain('no_change');
  expect(decodePmInputSettlement({ state: 'unknown', reason: 'native_outcome_unknown', cleanup: 'unknown' })).not.toBeNull();
});

test('pending evidence requires independently confirmed cleanup and known resolved effects; private refs are refused', () => {
  const base = { state: 'unknown', reason: 'distillation_pending', cleanup: 'confirmed' };
  const pending = { reply: 'Reply', effects: { kind: 'none' }, distillation_refs: ['docs/adr/0001.md'] };
  expect(decodePmInputSettlement({ ...base, pending })).not.toBeNull();
  expect(decodePmInputSettlement({ ...base, cleanup: 'unknown', pending })).toBeNull();
  expect(decodePmInputSettlement({ ...base, pending: { ...pending, effects: { kind: 'resolved', references: [] } } })).toBeNull();
  expect(decodePmInputSettlement({ ...base, pending: { ...pending, distillation_refs: ['/home/example/private'] } })).toBeNull();
});

test('only known non-submission and confirmed cleanup can schedule deferral', () => {
  const value = { state: 'deferred', reason: 'brains_unavailable_before_submit', cleanup: 'confirmed', retry_at: '2027-01-01T00:01:00Z' } as const;
  expect(decodePmInputSettlement(value)).toEqual({ ...value, retry_at: '2027-01-01T00:01:00.000Z' });
  expect(decodePmInputSettlement({ ...value, cleanup: 'unknown' })).toBeNull();
  expect(decodePmInputSettlement({ ...value, retry_at: 'invalid' })).toBeNull();
  expect(decodePmInputSettlement({ ...value, pending: {} })).toBeNull();
});

test('current mailbox route projection accepts only current inbox identity state', () => {
  for(const state of ['logical_active','logical_not_activated','identity_mismatch'] as const)
    expect(decodePmMailboxRouteStatus({state})).toEqual({state});
  expect(decodePmMailboxRouteStatus({state:'legacy_reconciliation_pending'})).toBeNull();
  expect(decodePmMailboxRouteStatus({state:'logical_active',legacy_active:0})).toBeNull();
  expect(decodePmMailboxRouteStatus({})).toBeNull();
  expect(decodePmMailboxRouteStatus({state:'unknown'})).toBeNull();
});

test('actual fallback identities are strict operational evidence, temporary; no native session or permission metadata',()=>{
  const fallback={from:{harness:'claude',model:'haiku'},to:{harness:'pi',model:'fixture/model'},reason:'preferred_unavailable'};
  const completed={state:'completed',reply:'Done.',cleanup:'confirmed',effects:{kind:'none'},distillation:{kind:'no_change'},brain_fallback:fallback} as const;
  expect(decodePmInputSettlement(completed)).toEqual(completed);
  const unknown={state:'unknown',reason:'project_effect_unknown',cleanup:'confirmed',brain_fallback:fallback} as const;
  expect(decodePmInputSettlement(unknown)).toEqual(unknown);
  expect(decodePmInputSettlement({...unknown,cleanup:'unknown'})).toBeNull();
  expect(decodePmReceiptSettlement({...completed,reply:null,retired_at:'2027-04-02T00:00:00.000Z'})).toBeNull();
  const {brain_fallback:_,...retained}=completed;
  expect(decodePmReceiptSettlement({...retained,reply:null,retired_at:'2027-04-02T00:00:00.000Z'})).toMatchObject({reply:null});
  expect(decodePmInputSettlement({...completed,brain_fallback:{...fallback,to:fallback.from}})).toBeNull();
  expect(decodePmInputSettlement({...completed,brain_fallback:{...fallback,to:{...fallback.to,session_id:'native'}}})).toBeNull();
  expect(decodePmInputSettlement({...completed,brain_fallback:{...fallback,to:{harness:'pi',model:'ghp_FAKEFAKEFAKEFAKEFAKEFAKE0123'}}})).toBeNull();
  expect(decodePmInputSettlement({...completed,brain_fallback:{...fallback,reason:'a path /private'}})).toBeNull();
});

test('completed pending distillation is explicit, bounded and never accepted as a retired receipt', () => {
  const value={state:'completed',reply:'Reply',cleanup:'confirmed',effects:{kind:'none'},
    distillation:{kind:'pending',reason:'record_missing_or_mismatch',references:[]}} as const;
  expect(decodePmInputSettlement(value)).toEqual(value);
  expect(decodePmInputSettlement({...value,distillation:{...value.distillation,reason:'other'}})).toBeNull();
  expect(decodePmInputSettlement({...value,distillation:{...value.distillation,references:['/home/private/token']}})).toBeNull();
  expect(decodePmReceiptSettlement({...value,reply:null,retired_at:'2027-01-01T00:00:00.000Z'})).toBeNull();
});
