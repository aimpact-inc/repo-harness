import { DEFAULT_SEATS_CONFIG, type SeatsConfigV1 } from '../../src/core/board/seats-settings';

const { custom: _custom, ...builtin } = DEFAULT_SEATS_CONFIG;

/** A fixed seats section for tests of the routing rules, so a change of the shipped worker tiers does not move these cases. */
export const FIXED_SEATS: SeatsConfigV1 = Object.freeze({
  ...builtin,
  'worker-deep': null,
  'worker-opus': { ...builtin['worker-opus'], effort: 'high' },
  routing: {
    ...builtin.routing,
    important_deep: ['worker-opus', 'worker-neon-deep'],
    important_fast: ['worker', 'worker-neon', 'worker-opus'],
    simple_deep: ['worker-neon-deep', 'worker-opus'],
    simple_fast: ['worker-light', 'worker'],
    frontend: ['worker-opus', 'worker-neon'],
  },
} as const);
