import { isDeepStrictEqual } from 'node:util';
import type { ReviewSeatStartV1 } from '../../../core/board/acceptance-gate/review';
import {
  availableSeatPoolEntries, seatPoolRoutes, unavailableDefaultSeatReason, type SeatPoolProbe,
} from '../../../core/board/seats-dispatch/seat-pool';
import {
  effectiveGatekeeper, reviewSeatRoute, seatSubstitution, type SeatAccountQuotas, type SeatRouteV1,
} from '../../../core/board/seats-dispatch/seat-routing';
import { isReviewSeat, ROLE_SEAT_IDS, seatHostId, unavailablePiSeat, type SeatConfigV1 } from '../../../core/board/seats-settings';
import { cosignFamilyBlock, type CosignActorV1 } from '../../../core/review/cosign';
import type { CosignReviewV1 } from '../../../core/review/cosign-mode';
import { isReviewRuntimeId } from '../../../core/review/review-runtimes';
import type { SeatsConfiguration } from '../seats-dispatch/seats-configuration';

export interface CosignSeatInput {
  readonly configuration: SeatsConfiguration;
  readonly probes: readonly SeatPoolProbe[];
  readonly quota: SeatAccountQuotas;
  readonly initiator: CosignActorV1;
  readonly review: CosignReviewV1;
  /** The caller holds the review lock and supplies the exact route of a selected start row. */
  readonly candidate?: SeatRouteV1;
}

type Route = Exclude<SeatRouteV1, { id: null }>;
export type CosignSeatPlan =
  | { readonly status: 'planned'; readonly seat: ReviewSeatStartV1['seat']; readonly route: Route; readonly review: CosignReviewV1 }
  | { readonly status: 'refused'; readonly reason: 'no_independent_cosign_seat' };

function* reviewRoutes({ configuration, probes, quota }: CosignSeatInput): Generator<Route> {
  const { seats, overrides, enabled_runtimes, unavailable_defaults } = configuration;
  const gatekeeper = effectiveGatekeeper(seats, quota, overrides);
  for (const id of ROLE_SEAT_IDS.filter(isReviewSeat)) {
    const primary = id === 'gatekeeper' || id === 'gatekeeper-fallback';
    if (primary && id !== (gatekeeper.id ?? 'gatekeeper')) continue;
    if (unavailableDefaultSeatReason(id, unavailable_defaults, overrides) !== null) continue;
    const route = primary ? gatekeeper : reviewSeatRoute(id, seats, quota, overrides, enabled_runtimes);
    const configured = route.id === null ? seats[id] : route.seat;
    // As in review planning, a blocked Pi provider can still have a pool replacement.
    if (configured === null || (route.id === null && unavailablePiSeat(configured, seats.routing) === null)) continue;

    // Ordinary launch also admits free-form model IDs and unverified Pi providers.
    // A cosign needs a verified entry in this review seat's pool.
    const pool = availableSeatPoolEntries(id, seats, probes);
    const supported = (seat: SeatConfigV1) => isReviewRuntimeId(seat.runtime)
      && enabled_runtimes.includes(seatHostId(seat.runtime))
      && pool.some(entry => entry.runtime === seat.runtime && entry.model === seat.model);
    if (route.id !== null && supported(route.seat)) yield route;
    for (const seat of seatPoolRoutes(id, configured, configuration, probes, quota)) {
      if (supported(seat)) yield {
        id, seat, line: `${id}: ${id}`,
        substitution: seatSubstitution(id, configured, seat, 'seat_provider_unavailable'),
      };
    }
  }
}

function planned(route: Route, review: CosignReviewV1): CosignSeatPlan {
  return { status: 'planned', seat: route.id === 'reviewer' ? 'reviewer' : 'gatekeeper', route, review };
}

export function planCosignSeat(input: CosignSeatInput): CosignSeatPlan {
  const { initiator, review } = input;
  const candidate = review.mode === 'combined' && review.review_started === false ? input.candidate : undefined;
  const standalone = { mode: 'standalone' } as const;
  let first: Route | undefined;
  for (const route of reviewRoutes(input)) {
    if (cosignFamilyBlock(initiator, route.seat.model, standalone) !== null) continue;
    if (candidate === undefined || candidate.id === null) return planned(route, standalone);
    if (candidate.id === route.id && isDeepStrictEqual(candidate.seat, route.seat)
      && cosignFamilyBlock(initiator, route.seat.model, review) === null) return planned(candidate, review);
    first ??= route;
  }
  return first === undefined ? { status: 'refused', reason: 'no_independent_cosign_seat' } : planned(first, standalone);
}
