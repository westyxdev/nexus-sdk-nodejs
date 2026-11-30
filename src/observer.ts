import type { NexusLogger } from './logger';

/**
 * Structured callbacks that fire at well-defined moments during the SSE
 * lifecycle. The observer is opt-in - when `NexusConfig.streamObserver` is
 * unset the SDK uses `NOOP_STREAM_OBSERVER` at zero overhead.
 *
 * The observer is the canonical source of SSE state for ops dashboards,
 * custom telemetry, and load-test tooling. It is independent of the SDK's
 * logging - they're complementary signals.
 *
 * # Contract
 *
 * Every method is **optional** - the SDK calls only the ones you've set,
 * which means you can write `{ onEvent: (n) => count(n) }` and ignore the
 * rest. Method calls happen synchronously from the SDK's stream data callback;
 * they MUST return promptly. The SDK does not wrap calls in
 * `setImmediate` / `Promise.resolve()` - if your observer needs to do
 * anything substantial, dispatch the work yourself.
 *
 * A throw, by contrast, is contained: every call is made through
 * `ObserverDispatcher`, which catches, reports the hook name and the stack
 * through the SDK's logger, and carries on. This matters more than the
 * equivalent guard does in some other languages, because these calls happen
 * inside a Node `EventEmitter` data handler: with nothing on the stack to catch
 * it, a throw becomes an uncaught exception and terminates the whole process
 * rather than only degrading the stream. A throwing hook loses that one event;
 * the stream stays up.
 */
export interface StreamObserver {
  /** Fires once each time `GET /v1/stream` returns 200 OK and the SDK is ready to read events. */
  readonly onConnected?: () => void;

  /**
   * Fires when an active stream connection ends - a clean disconnect, a transport
   * error, or the server closing it. The argument is `null` for a clean end and the
   * underlying error for a transport failure.
   */
  readonly onDisconnected?: (cause: unknown) => void;

  /**
   * Fires for every recognised SSE event before the SDK runs the
   * event-triggered sync. `name` is the event-type token (e.g.
   * `"config.updated"`). Unknown event names are not surfaced.
   */
  readonly onEvent?: (name: string) => void;

  /**
   * Fires before the SDK sleeps on the backoff and retries after a transport
   * error. `attempt` is the 1-based consecutive failure counter.
   */
  readonly onReconnectAttempt?: (attempt: number) => void;

  /**
   * Fires when the stream moves to the cooldown schedule while TTL polling keeps the
   * cache fresh, or on a rate-limit episode the stream recovers from by itself.
   * `reason` is `'max-errors'`, `'rate-limited'`, `'environment-disabled'`, `'service-locked'`
   * or `'halted'`. Treat
   * the field as open-ended; new reasons may be added in a backwards-compatible way.
   */
  readonly onFallback?: (reason: string) => void;

  /**
   * Fires when the stream or sync endpoint returns `429 Too Many Requests`
   * with a quarantine body (`{"error":"quarantined",...}`). The service is
   * suspended until `expiresAt`; the stream will sleep and reconnect
   * automatically after that time. `reason` is a server-supplied string
   * (e.g. `"abuse"`).
   */
  readonly onQuarantined?: (reason: string, expiresAt: Date) => void;
}

/** Default observer used when `NexusConfig.streamObserver` is unset. */
export const NOOP_STREAM_OBSERVER: StreamObserver = {};

/** Reason values passed to `onFallback`. */
export const FALLBACK_REASON_MAX_ERRORS = 'max-errors';
export const FALLBACK_REASON_RATE_LIMITED = 'rate-limited';
/** The project switched the environment off; the stream retries on the cooldown schedule. */
export const FALLBACK_REASON_ENVIRONMENT_DISABLED = 'environment-disabled';
/** The service is under emergency lockdown; the stream stops reconnecting. */
export const FALLBACK_REASON_SERVICE_LOCKED = 'service-locked';
/** The stream stopped because a hold is in force (`NexusClient.haltReason`); it restarts when the hold lapses. */
export const FALLBACK_REASON_HALTED = 'halted';

/**
 * The single path through which the SDK invokes a consumer's observer.
 *
 * Nothing outside this file may touch an `on*` member of a `StreamObserver` - a
 * shape test walks the TypeScript AST and fails the build if any other file does,
 * because one unguarded call site is enough to reintroduce the process-terminating
 * failure this exists to prevent.
 *
 * Per the OpenTelemetry error-handling specification, a library must handle errors
 * from callbacks it accepts and should log an error it suppresses.
 */
export class ObserverDispatcher {
  constructor(
    private readonly observer: StreamObserver,
    private readonly logger: NexusLogger,
  ) {}

  connected(): void {
    this.guard('onConnected', () => this.observer.onConnected?.());
  }

  disconnected(cause: unknown): void {
    this.guard('onDisconnected', () => this.observer.onDisconnected?.(cause));
  }

  event(name: string): void {
    this.guard('onEvent', () => this.observer.onEvent?.(name));
  }

  reconnectAttempt(attempt: number): void {
    this.guard('onReconnectAttempt', () => this.observer.onReconnectAttempt?.(attempt));
  }

  fallback(reason: string): void {
    this.guard('onFallback', () => this.observer.onFallback?.(reason));
  }

  quarantined(reason: string, expiresAt: Date): void {
    this.guard('onQuarantined', () => this.observer.onQuarantined?.(reason, expiresAt));
  }

  private guard(hook: string, invoke: () => void): void {
    try {
      invoke();
    } catch (err) {
      this.logger.error('nexus: observer callback threw and was skipped', {
        hook,
        err,
        stack: err instanceof Error ? err.stack : undefined,
      });
    }
  }
}
