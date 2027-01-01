/** Existing display loop only. Active requests and approvals stay responsive;
 * unchanged idle and unavailable views back off without retaining authority. */
export type PmDisplayPoll = { readonly mode: 'urgent' | 'active' | 'quiet' | 'unavailable'; readonly delay: number };
export function nextPmDisplayPoll(previous: PmDisplayPoll | null, mode: PmDisplayPoll['mode'], changed: boolean): PmDisplayPoll {
  // A failed read is not evidence that a previously pending approval is settled.
  if(previous?.mode==='urgent'&&mode==='unavailable')mode='urgent';
  const base = mode === 'active' || mode === 'urgent' ? 5_000 : mode === 'quiet' ? 15_000 : 10_000;
  const delay = mode === 'urgent' || changed || previous?.mode !== mode
    ? base
    : Math.min(mode==='active'?20_000:60_000, previous.delay * 2);
  return { mode, delay };
}
