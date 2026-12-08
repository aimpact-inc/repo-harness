import { expect, test } from 'bun:test';
import { emitMutationAck } from '../src/egress/emit';

test('serializes a valid mutation acknowledgement payload', () => {
  const raw = emitMutationAck({
    requestId: 'req-42',
    actor: 'worker-1',
    status: 'accepted',
    committedAt: '2026-12-08T12:00:00.000Z',
  });
  expect(JSON.parse(raw)).toEqual({
    protocol: 'egress-ack/v1',
    requestId: 'req-42',
    actor: 'worker-1',
    status: 'accepted',
    committedAt: '2026-12-08T12:00:00.000Z',
  });

  const rejected = emitMutationAck({
    requestId: 'req-43',
    actor: 'gatekeeper',
    status: 'rejected',
    committedAt: '2026-12-08T12:05:00.000Z',
  });
  expect(JSON.parse(rejected).status).toBe('rejected');
});

test('fails closed when required egress fields are missing, blank, or invalid', () => {
  expect(() => emitMutationAck({
    actor: 'worker-1',
    status: 'accepted',
    committedAt: '2026-12-08T12:00:00.000Z',
  })).toThrow();

  expect(() => emitMutationAck({
    requestId: '   ',
    actor: 'worker-1',
    status: 'accepted',
    committedAt: '2026-12-08T12:00:00.000Z',
  })).toThrow();

  expect(() => emitMutationAck({
    requestId: 'req-42',
    status: 'accepted',
    committedAt: '2026-12-08T12:00:00.000Z',
  })).toThrow();

  expect(() => emitMutationAck({
    requestId: 'req-42',
    actor: '',
    status: 'accepted',
    committedAt: '2026-12-08T12:00:00.000Z',
  })).toThrow();

  expect(() => emitMutationAck({
    requestId: 'req-42',
    actor: '   ',
    status: 'accepted',
    committedAt: '2026-12-08T12:00:00.000Z',
  })).toThrow();

  expect(() => emitMutationAck({
    requestId: 'req-42',
    actor: 'worker-1',
    committedAt: '2026-12-08T12:00:00.000Z',
  })).toThrow();

  expect(() => emitMutationAck({
    requestId: 'req-42',
    actor: 'worker-1',
    status: 'pending',
    committedAt: '2026-12-08T12:00:00.000Z',
  })).toThrow();

  expect(() => emitMutationAck({
    requestId: 'req-42',
    actor: 'worker-1',
    status: 'accepted',
  })).toThrow();

  expect(() => emitMutationAck({
    requestId: 'req-42',
    actor: 'worker-1',
    status: 'accepted',
    committedAt: 'not-a-timestamp',
  })).toThrow();

  expect(() => emitMutationAck({
    requestId: 'req-42',
    actor: 'worker-1',
    status: 'accepted',
    committedAt: '2026-12-08',
  })).toThrow();

  expect(() => emitMutationAck({
    requestId: 'req-42',
    actor: 'worker-1',
    status: 'accepted',
    committedAt: '2026-12-08T12:00:00+02:00',
  })).toThrow();

  expect(() => emitMutationAck({
    requestId: 'req-42',
    actor: 'worker-1',
    status: 'accepted',
    committedAt: '2026-02-30T12:00:00.000Z',
  })).toThrow();

  expect(() => emitMutationAck(null as never)).toThrow();
});
