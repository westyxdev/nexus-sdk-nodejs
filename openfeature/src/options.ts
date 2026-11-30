/**
 * Options for `NexusProvider`. Every value has a working default; pass an object only
 * to change something.
 */
export interface NexusProviderOptions {
  /**
   * How long a targeted evaluation is reused for the same user and flag before the
   * provider asks again, in milliseconds. Default 30 000 (30 seconds).
   *
   * A longer window costs fewer requests and delays how quickly a cohort or rollout
   * change becomes visible; a shorter one does the opposite. Zero or negative is
   * rejected rather than read as "no caching", since that would turn every
   * evaluation into a network call.
   */
  readonly targetingTtlMs?: number;

  /**
   * How many users' targeted results are held at once. Default 10 000. Reaching the
   * bound evicts expired entries first, then the earliest-expiring entry.
   *
   * A provider is an application-lifetime singleton, so without a bound it would
   * accumulate an entry per targeting key for the life of the process.
   */
  readonly maxTargetingKeys?: number;

  /**
   * How long the provider stops calling `evaluate-ab` after the backend reports the AB
   * Testing add-on is not active, in milliseconds. Default 300 000 (5 minutes).
   *
   * A throttle, not a latch: a project that buys the add-on starts getting targeted
   * results within this window with nothing to restart, and any success clears it
   * immediately.
   */
  readonly addonSuppressionMs?: number;
}

/** Every option with its default applied. */
export interface ResolvedOptions {
  readonly targetingTtlMs: number;
  readonly maxTargetingKeys: number;
  readonly addonSuppressionMs: number;
}

const DEFAULTS: ResolvedOptions = {
  targetingTtlMs: 30_000,
  maxTargetingKeys: 10_000,
  addonSuppressionMs: 300_000,
};

/**
 * Applies the defaults and rejects a value that cannot work, naming the option and the
 * value.
 *
 * Validation happens once, at construction, next to the client the provider wraps - not
 * at every evaluation, where a bad value would resurface days later as unexplained load
 * with nothing pointing at the cause.
 */
export function resolveOptions(options: NexusProviderOptions = {}): ResolvedOptions {
  const targetingTtlMs = options.targetingTtlMs ?? DEFAULTS.targetingTtlMs;
  const maxTargetingKeys = options.maxTargetingKeys ?? DEFAULTS.maxTargetingKeys;
  const addonSuppressionMs = options.addonSuppressionMs ?? DEFAULTS.addonSuppressionMs;

  requireFinite('targetingTtlMs', targetingTtlMs);
  if (targetingTtlMs <= 0) {
    throw new RangeError(
      `nexus-openfeature: option "targetingTtlMs" must be positive (got ${targetingTtlMs}); ` +
        'a zero or negative window would make every evaluation a network call.',
    );
  }

  requireFinite('maxTargetingKeys', maxTargetingKeys);
  if (!Number.isInteger(maxTargetingKeys) || maxTargetingKeys <= 0) {
    throw new RangeError(
      `nexus-openfeature: option "maxTargetingKeys" must be a positive integer (got ${maxTargetingKeys}).`,
    );
  }

  requireFinite('addonSuppressionMs', addonSuppressionMs);
  if (addonSuppressionMs < 0) {
    throw new RangeError(
      `nexus-openfeature: option "addonSuppressionMs" cannot be negative (got ${addonSuppressionMs}).`,
    );
  }

  requireAtMost('targetingTtlMs', targetingTtlMs, MAX_TARGETING_TTL_MS);
  requireAtMost('maxTargetingKeys', maxTargetingKeys, MAX_TARGETING_KEYS);
  requireAtMost('addonSuppressionMs', addonSuppressionMs, MAX_SUPPRESSION_MS);

  return { targetingTtlMs, maxTargetingKeys, addonSuppressionMs };
}

/**
 * Rejects `NaN` and the infinities up front.
 *
 * `NaN` deserves its own check because it fails every comparison silently: `NaN <= 0`
 * is false, so a `NaN` TTL would pass a range test and then make every expiry
 * comparison false, which reads as "never expires" rather than as a bad option.
 */
function requireFinite(option: string, value: number): void {
  if (!Number.isFinite(value)) {
    throw new RangeError(
      `nexus-openfeature: option "${option}" must be a finite number (got ${value}).`,
    );
  }
}

/** An hour: a targeted result older than that is not worth serving. */
const MAX_TARGETING_TTL_MS = 3_600_000;
/** Bounds the memo's memory. */
const MAX_TARGETING_KEYS = 1_000_000;
/** A day: also keeps `Date.now() + value` far from overflow. */
const MAX_SUPPRESSION_MS = 86_400_000;

function requireAtMost(option: string, value: number, max: number): void {
  if (value > max) {
    throw new RangeError(`nexus-openfeature: option "${option}" must be at most ${String(max)} (got ${String(value)}).`);
  }
}
