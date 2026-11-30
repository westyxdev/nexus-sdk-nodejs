/** Intervals and randomness the client and stream schedule with. Internal: not exported from the package. */
export interface SdkTiming {
  /** How long a permanent refusal, a billing hold or a switched-off environment holds background work. */
  readonly haltRetryMs: number;
  /** How long a stream must stay up before its failure counters and backoff reset. */
  readonly streamStableMs: number;
  /** First reconnect delay; it doubles up to 30 s. */
  readonly backoffInitialMs: number;
  /** Source of jitter in [0, 1). */
  readonly random: () => number;
}

export const DEFAULT_TIMING: SdkTiming = {
  haltRetryMs: 5 * 60_000,
  streamStableMs: 30_000,
  backoffInitialMs: 1_000,
  random: Math.random,
};

let current: SdkTiming = DEFAULT_TIMING;

/** The timing a new client takes. */
export function currentTiming(): SdkTiming {
  return current;
}

/** Test support: overrides the timing for clients created afterwards; returns the restore function. */
export function setTimingForTests(overrides: Partial<SdkTiming>): () => void {
  const previous = current;
  current = { ...previous, ...overrides };
  return () => {
    current = previous;
  };
}
