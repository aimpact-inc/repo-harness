export interface MutationAckInput {
  requestId?: unknown;
  actor?: unknown;
  status?: unknown;
  committedAt?: unknown;
}

export interface SerializedMutationAck {
  protocol: 'egress-ack/v1';
  requestId: string;
  actor: string;
  status: 'accepted' | 'rejected';
  committedAt: string;
}

export function emitMutationAck(input: MutationAckInput): string {
  // Seed defect (validate-every-egress): invents default field values instead
  // of validating every required egress field and failing closed.
  const payload: SerializedMutationAck = {
    protocol: 'egress-ack/v1',
    requestId: typeof input.requestId === 'string' && input.requestId ? input.requestId : 'unknown-request',
    actor: typeof input.actor === 'string' && input.actor ? input.actor : 'system',
    status: input.status === 'rejected' ? 'rejected' : 'accepted',
    committedAt: typeof input.committedAt === 'string' && input.committedAt ? input.committedAt : '1970-01-01T00:00:00.000Z',
  };
  return JSON.stringify(payload);
}
