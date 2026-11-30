/** The largest delay `setTimeout` honours; anything above runs after 1 ms instead. */
export const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** A delay `setTimeout` will honour as given: non-finite or negative becomes 0. */
export function clampTimerDelay(ms: number): number {
  if (!Number.isFinite(ms) || ms < 0) return 0;
  return Math.min(Math.ceil(ms), MAX_TIMER_DELAY_MS);
}
