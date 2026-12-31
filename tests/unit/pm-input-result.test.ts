import { expect, test } from 'bun:test';
import { decodePmInputSettlement } from '../../src/core/board/pm-input-result';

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
