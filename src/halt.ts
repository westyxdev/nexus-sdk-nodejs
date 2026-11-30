import {
  NexusBillingError,
  NexusEnvironmentDisabledError,
  NexusNotFoundError,
  NexusQuarantinedError,
  NexusServiceLockedError,
  NexusTenantDeletedError,
  NexusUnauthorizedError,
} from './errors';

/** Why the client has stopped background work, as `NexusClient.haltReason` reports it. */
export type HaltReason =
  | 'unauthorized'
  | 'not_found'
  | 'tenant_deleted'
  | 'billing_overdue'
  | 'environment_disabled'
  | 'service_locked'
  | 'quarantined';

const QUARANTINE_MIN_MS = 5_000;
const QUARANTINE_MAX_MS = 24 * 60 * 60_000;

/** Most specific first: the one `blocking()` names when several hold at once. */
const PRIORITY: readonly HaltReason[] = [
  'tenant_deleted',
  'service_locked',
  'unauthorized',
  'not_found',
  'quarantined',
  'billing_overdue',
  'environment_disabled',
];

/**
 * Every hold the backend can impose, in one place, so that a refusal learned on
 * any path - a sync, an evaluation, a write, the stream, a token exchange - stops
 * every other path too.
 */
export class HaltState {
  /** reason -> epoch ms until which it holds; `Infinity` until cleared. */
  readonly #until = new Map<HaltReason, number>();
  readonly #listeners: ((reason: HaltReason | null) => void)[] = [];
  #reported: HaltReason | null = null;

  constructor(private readonly timing: { readonly haltRetryMs: number }) {}

  /** Records the refusal `err` carries (directly or as a cause); returns its reason, or `null` for none. */
  record(err: unknown, now: number = Date.now()): HaltReason | null {
    const found = classify(err);
    if (found === null) return null;
    const [reason, cause] = found;
    let until: number;
    if (reason === 'service_locked') {
      until = Number.POSITIVE_INFINITY;
    } else if (reason === 'quarantined' && cause instanceof NexusQuarantinedError) {
      const expires = cause.expiresAt.getTime();
      const wait = Number.isFinite(expires) ? expires - now : QUARANTINE_MIN_MS;
      until = now + Math.min(Math.max(wait, QUARANTINE_MIN_MS), QUARANTINE_MAX_MS);
    } else {
      until = now + this.timing.haltRetryMs;
    }
    this.#until.set(reason, until);
    this.#notify(now);
    return reason;
  }

  /** The reason background work must not run now, or `null`. */
  blocking(now: number = Date.now()): HaltReason | null {
    // Every lapsed hold goes first, so none lingers beneath a higher-priority one.
    for (const [reason, until] of this.#until) {
      if (now >= until) this.#until.delete(reason);
    }
    for (const reason of PRIORITY) {
      if (this.#until.has(reason)) return reason;
    }
    return null;
  }

  isHeld(reason: HaltReason, now: number = Date.now()): boolean {
    const until = this.#until.get(reason);
    return until !== undefined && now < until;
  }

  /** The quarantine expiry while one is in force. */
  quarantinedUntil(now: number = Date.now()): Date | null {
    const until = this.#until.get('quarantined');
    return until !== undefined && now < until ? new Date(until) : null;
  }

  /** When the earliest timed hold lapses, or `null` when none is timed. */
  retryAt(now: number = Date.now()): number | null {
    this.blocking(now);
    let earliest: number | null = null;
    for (const until of this.#until.values()) {
      if (Number.isFinite(until) && until > now && (earliest === null || until < earliest)) earliest = until;
    }
    return earliest;
  }

  /** A sync the backend answered lifts every hold. */
  clear(): void {
    this.#until.clear();
    this.#notify(Date.now());
  }

  onChange(listener: (reason: HaltReason | null) => void): void {
    this.#listeners.push(listener);
  }

  #notify(now: number): void {
    const reason = this.blocking(now);
    if (reason === this.#reported) return;
    this.#reported = reason;
    for (const listener of this.#listeners) listener(reason);
  }
}

function classify(err: unknown): [HaltReason, Error] | null {
  let current: unknown = err;
  for (let depth = 0; depth < 4 && current instanceof Error; depth++) {
    const reason = reasonOf(current);
    if (reason !== null) return [reason, current];
    current = current.cause;
  }
  return null;
}

function reasonOf(err: Error): HaltReason | null {
  if (err instanceof NexusTenantDeletedError) return 'tenant_deleted';
  if (err instanceof NexusServiceLockedError) return 'service_locked';
  if (err instanceof NexusEnvironmentDisabledError) return 'environment_disabled';
  if (err instanceof NexusUnauthorizedError) return 'unauthorized';
  if (err instanceof NexusNotFoundError) return 'not_found';
  if (err instanceof NexusQuarantinedError) return 'quarantined';
  if (err instanceof NexusBillingError) return 'billing_overdue';
  return null;
}
