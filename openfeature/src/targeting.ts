import { createHash } from 'node:crypto';

/** The backend's documented cap for one `evaluate-ab` call. */
export const MAX_KEYS_PER_REQUEST = 200;

/** What one `evaluate-ab` round trip looks like to the memo. */
export type EvaluateFn = (
  keys: string[],
  userId: string,
  attributes: Record<string, string>,
) => Promise<Record<string, boolean>>;

interface Entry {
  readonly values: Map<string, boolean>;
  readonly expires: number;
}

type Hold = 'addon' | 'environment' | 'locked' | 'quarantined' | 'billing';

/**
 * The memo key: the targeting key plus a digest of the sorted attributes. Keyed by
 * the targeting key alone, two requests for one user with different attributes -
 * another plan, another tenant - would share a cohort they do not belong to.
 */
export function memoKey(targetingKey: string, attributes: Record<string, string>): string {
  const entries = Object.keys(attributes)
    .sort(byCodeUnit)
    .map((key) => [key, attributes[key]]);
  return `${targetingKey}\u0000${createHash('sha256').update(JSON.stringify(entries)).digest('hex')}`;
}

/**
 * Code-unit order, not locale order: the memo key must be identical on every host.
 * Two branches suffice because object keys are never equal.
 */
function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : 1;
}

/**
 * Remembers targeted results per user and attribute set, and the holds a refusal
 * starts. Eviction relies on a `Map`'s insertion order - every store re-inserts -
 * so the oldest entry is the first key and evicting it is O(1); a scan per new key
 * would stall the event loop under high-cardinality traffic.
 */
export class TargetingMemo {
  private readonly entries = new Map<string, Entry>();
  private readonly inFlight = new Map<string, Promise<Map<string, boolean>>>();
  private readonly holds = new Map<Hold, number>();
  /** Bumped by `clear()`: a request started under an older snapshot must not store its answer. */
  private generation = 0;

  constructor(
    private readonly ttlMs: number,
    private readonly maxKeys: number,
    private readonly addonSuppressionMs: number,
  ) {}

  /** The memoised result for one flag, or `undefined` when there is none or it expired. */
  lookup(key: string, flagKey: string): boolean | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    if (Date.now() > entry.expires) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.values.get(flagKey);
  }

  /** Drops every memoised result and every request in flight - the snapshot they were evaluated against changed. */
  clear(): void {
    this.generation++;
    this.entries.clear();
    this.inFlight.clear();
  }

  private held(hold: Hold): boolean {
    const until = this.holds.get(hold);
    if (until === undefined) return false;
    if (Date.now() < until) return true;
    this.holds.delete(hold);
    return false;
  }

  /** Starts a hold; `true` when none was in force, so the caller warns once per episode. */
  private hold(hold: Hold, until: number): boolean {
    const first = !this.held(hold);
    this.holds.set(hold, until);
    return first;
  }

  get addonSuppressed(): boolean {
    return this.held('addon');
  }

  suppressAddon(): void {
    this.hold('addon', Date.now() + this.addonSuppressionMs);
  }

  get environmentHeld(): boolean {
    return this.held('environment');
  }

  holdEnvironment(): boolean {
    return this.hold('environment', Date.now() + this.addonSuppressionMs);
  }

  get serviceLockedHeld(): boolean {
    return this.held('locked');
  }

  holdServiceLocked(): boolean {
    return this.hold('locked', Date.now() + this.addonSuppressionMs);
  }

  get quarantineHeld(): boolean {
    return this.held('quarantined');
  }

  /** Holds until the quarantine's expiry, never longer than a day. */
  holdQuarantine(expiresAt: Date): boolean {
    const now = Date.now();
    const expires = expiresAt.getTime();
    const until = Number.isFinite(expires) ? Math.min(Math.max(expires, now), now + MAX_QUARANTINE_HOLD_MS) : now + this.addonSuppressionMs;
    return this.hold('quarantined', until);
  }

  get billingHeld(): boolean {
    return this.held('billing');
  }

  holdBilling(): boolean {
    return this.hold('billing', Date.now() + this.addonSuppressionMs);
  }

  /** A successful evaluation lifts every hold. */
  clearAddonSuppression(): void {
    this.holds.clear();
  }

  /** Replaces one key's entry; the oldest entry goes when the memo is full. */
  store(key: string, values: Map<string, boolean>): void {
    this.entries.delete(key);
    this.entries.set(key, { values, expires: Date.now() + this.ttlMs });
    if (this.entries.size > this.maxKeys) {
      const oldest = this.entries.keys().next();
      if (oldest.done !== true) this.entries.delete(oldest.value);
    }
  }

  /** Entry count, for tests asserting the memo stays bounded. */
  get size(): number {
    return this.entries.size;
  }

  /**
   * Evaluates every key for one user and attribute set, coalescing concurrent
   * callers with the same memo key into one request.
   */
  async fetchOnce(
    key: string,
    targetingKey: string,
    keys: string[],
    attributes: Record<string, string>,
    evaluate: EvaluateFn,
  ): Promise<Map<string, boolean>> {
    const existing = this.inFlight.get(key);
    if (existing !== undefined) return existing;

    // Nothing may be awaited between the lookup above and this insertion, or a second
    // caller could slip in and start its own request.
    const generation = this.generation;
    const pending = evaluateAll(keys, targetingKey, attributes, evaluate)
      .then((values) => {
        this.clearAddonSuppression();
        // The caller still gets its answer; only a snapshot change since the start keeps it out of the memo.
        if (generation === this.generation) this.store(key, values);
        return values;
      })
      .finally(() => {
        if (this.inFlight.get(key) === pending) this.inFlight.delete(key);
      });
    this.inFlight.set(key, pending);
    return pending;
  }
}

/** A quarantine hold never outlasts a day, whatever expiry the server sent. */
const MAX_QUARANTINE_HOLD_MS = 24 * 60 * 60_000;

/**
 * Evaluates every key for one user, splitting at the backend's per-call cap.
 *
 * A failure in any chunk fails the whole call. Merging a successful chunk with a missing
 * one would hand back a targeted answer for some flags and a stale one for others inside
 * a single evaluation, while the reason code claimed both were targeted.
 */
async function evaluateAll(
  keys: string[],
  targetingKey: string,
  attributes: Record<string, string>,
  evaluate: EvaluateFn,
): Promise<Map<string, boolean>> {
  // The endpoint's `keys` field is required and rejects an empty array, and there would
  // be nothing to evaluate anyway.
  if (keys.length === 0) return new Map();

  const chunks: string[][] = [];
  for (let start = 0; start < keys.length; start += MAX_KEYS_PER_REQUEST) {
    chunks.push(keys.slice(start, start + MAX_KEYS_PER_REQUEST));
  }
  // The chunks are independent requests for one user, so they run together.
  const responses = await Promise.all(
    chunks.map((chunk) => evaluate(chunk, targetingKey, attributes)),
  );
  const merged = new Map<string, boolean>();
  for (const results of responses) {
    for (const [key, value] of Object.entries(results)) merged.set(key, value);
  }
  return merged;
}
