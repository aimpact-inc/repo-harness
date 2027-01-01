/** Existing display loop only. Active requests and approvals stay responsive;
 * unchanged idle and unavailable views back off without retaining authority. */
export type PmDisplayPoll = { readonly mode: 'active' | 'quiet' | 'unavailable'; readonly delay: number };
export function nextPmDisplayPoll(previous: PmDisplayPoll | null, mode: PmDisplayPoll['mode'], changed: boolean): PmDisplayPoll {
  const base = mode === 'active' ? 5_000 : mode === 'quiet' ? 15_000 : 10_000;
  const delay = mode === 'active' || changed || previous?.mode !== mode
    ? base
    : Math.min(60_000, previous.delay * 2);
  return { mode, delay };
}
