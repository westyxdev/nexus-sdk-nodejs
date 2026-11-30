import * as http from 'node:http';
import * as https from 'node:https';
import {
  ENVIRONMENT_DISABLED_CODE,
  NexusEnvironmentDisabledError,
  NexusQuarantinedError,
  NexusServiceLockedError,
  SERVICE_LOCKED_CODE,
} from './errors';
import type { HaltState } from './halt';
import {
  agentFor,
  armConnectTimeout,
  ERROR_BODY_BYTES,
  mapErrorResponse,
  parseErrorCode,
  parseRetryAfterMs,
  RETRY_AFTER_MIN_MS,
} from './http';
import type { NexusLogger } from './logger';
import {
  FALLBACK_REASON_ENVIRONMENT_DISABLED,
  FALLBACK_REASON_HALTED,
  FALLBACK_REASON_MAX_ERRORS,
  FALLBACK_REASON_RATE_LIMITED,
  FALLBACK_REASON_SERVICE_LOCKED,
  ObserverDispatcher,
} from './observer';
import { tryParseQuarantine } from './quarantine';
import { clampTimerDelay } from './timers';
import { currentTiming, type SdkTiming } from './timing';
import type { StreamStatus } from './types';
import { SDK_HEADER, SDK_HEADER_VALUE } from './version';

export { parseRetryAfterMs } from './http';

const SSE_EVENTS = new Set([
  'resync',
  'config.created', 'config.updated', 'config.deleted',
  'flag.created',   'flag.updated',   'flag.toggled',   'flag.deleted',
  'secret.created', 'secret.updated', 'secret.deleted',
]);

const AUTH_EXPIRING_EVENT = 'auth_expiring';

const BACKOFF_MAX_MS = 30_000;
const MAX_FAILURES   = 3;

/** Ceiling on one SSE line and on an unterminated remainder - an event line is a few dozen bytes. */
const MAX_LINE_BUFFER = 65_536;

/** Statuses only a person can resolve: the stream records the hold and stops. */
const HALTING_STATUSES = new Set([401, 402, 404, 410]);

export interface StreamManagerOptions {
  /** Service base URL - `/v1/stream` is appended automatically. */
  readonly endpoint: string;
  /** Guarded observer dispatcher (see `ObserverDispatcher`). */
  readonly observer: ObserverDispatcher;
  /** Logger already bound to the stream component. */
  readonly logger: NexusLogger;
  /** Returns the authentication headers to send on the stream request. */
  readonly authHeaders: () => Promise<Record<string, string>>;
  /** Called for every recognised SSE event after the observer hook fires. */
  readonly onSync: () => void;
  /** Called when the SDK receives an `auth_expiring` SSE control event. */
  readonly onAuthExpiring: () => void;
  /**
   * WIF only: replaces the session after a 401 on the handshake; resolves `true`
   * when a new one was obtained, so the stream retries once instead of halting.
   */
  readonly onUnauthorized?: () => Promise<boolean>;
  /** Optional status-change callback used by NexusClient to bump poll TTL. */
  readonly onStatusChange?: (status: StreamStatus) => void;
  /** Connection pool owned by the client, dedicated to the stream. */
  readonly agents: { http: http.Agent; https: https.Agent };
  /** Validated reconnect cooldown schedule in milliseconds. */
  readonly pollingScheduleMs: readonly number[];
  /** Idle deadline: how long the stream may produce nothing before it is retried. */
  readonly idleTimeoutMs: number;
  /** Deadline for establishing the connection. */
  readonly connectTimeoutMs: number;
  /** The client's holds, shared so a refusal learned on any path stops every path. */
  readonly halt: HaltState;
  readonly timing?: SdkTiming;
}

/**
 * Long-lived HTTP/SSE consumer.
 *
 * Two deadlines, because a stream needs both and they are not the same thing.
 * Establishing the connection is bounded by `connectTimeoutMs`: without it a
 * connect to a black-holed address hangs for as long as the operating system
 * allows while `this.req` stays set, so `connect()` becomes a no-op and nothing
 * ever retries. Reading is bounded by `idleTimeoutMs` rather than by a fixed
 * deadline, since a healthy stream is quiet for long stretches - the deadline
 * resets on every line, keepalive comments included, so it fires only when the
 * connection has genuinely stopped delivering.
 *
 * A connection only counts as recovered once it has stayed up for
 * `streamStableMs`: a server or proxy that answers 200 and closes at once would
 * otherwise reset the backoff on every attempt and be reconnected to every second.
 */
export class StreamManager {
  private req: http.ClientRequest | null = null;
  private res: http.IncomingMessage | null = null;
  private opening = false;
  /** Bumped by `disconnect()`, so an open still awaiting its headers knows it was superseded. */
  private generation = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private stableTimer: ReturnType<typeof setTimeout> | null = null;
  private aborted = false;
  private failedAttempts = 0;
  private backoffMs: number;
  private _status: StreamStatus = 'disconnected';
  private pollingAttempts = 0;
  private pollingReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private unauthorizedRetried = false;
  private readonly opts: StreamManagerOptions;
  private readonly timing: SdkTiming;

  constructor(opts: StreamManagerOptions) {
    this.opts = opts;
    this.timing = opts.timing ?? currentTiming();
    this.backoffMs = this.timing.backoffInitialMs;
  }

  get status(): StreamStatus {
    return this._status;
  }

  get connected(): boolean {
    return this._status === 'connected';
  }

  connect(): void {
    const held = this.opts.halt.blocking();
    if (
      this.req !== null ||
      this.opening ||
      this._status === 'fallback' ||
      this.pollingReconnectTimer !== null ||
      held !== null
    ) {
      this.opts.logger.debug('nexus: stream connect ignored', {
        reason: this.req !== null || this.opening ? 'already-connected' : held ?? `status-${this._status}`,
      });
      return;
    }
    this.aborted = false;
    this.openSafely();
  }

  disconnect(): void {
    this.aborted = true;
    this.generation++;
    this.opening = false;
    this.clearReconnectTimer();
    this.clearPollingTimer();
    this.clearIdleTimer();
    this.clearStableTimer();
    this.pollingAttempts = 0;
    this.unauthorizedRetried = false;
    const wasConnected = this._status === 'connected';
    this.teardownRequest();
    this.setStatus('disconnected');
    if (wasConnected) this.opts.observer.disconnected(null);
  }

  /** Drops whatever state the stream is in and opens it again - after a hold lapses. */
  restart(): void {
    this.disconnect();
    this.connect();
  }

  /** Every open goes through here: `open()` is async, and nothing may escape it as a rejection. */
  private openSafely(): void {
    this.opening = true;
    const generation = this.generation;
    this.open(generation)
      .catch((err: unknown) => {
        this.opts.logger.error('nexus: opening the stream failed', { err });
        if (!this.aborted && generation === this.generation) this.handleError(err);
      })
      .finally(() => {
        if (generation === this.generation) this.opening = false;
      });
  }

  private async open(generation: number): Promise<void> {
    const url = new URL(this.opts.endpoint + '/v1/stream');
    const lib = url.protocol === 'https:' ? https : http;

    let authHeaders: Record<string, string>;
    try {
      authHeaders = await this.opts.authHeaders();
    } catch (err) {
      if (this.aborted || generation !== this.generation) return;
      // A refusal inside the token exchange (lockdown, deleted tenant) is a hold, not a transport failure.
      if (this.opts.halt.record(err) !== null) {
        this.stopForHold();
        return;
      }
      this.handleError(err);
      return;
    }
    // `disconnect()` - or a restart - may have run while the auth headers were being resolved.
    if (this.aborted || generation !== this.generation || this.opts.halt.blocking() !== null) return;

    // Synchronous throws (an invalid header character) reach openSafely's catch.
    const req = lib.request(
      url,
      {
        method: 'GET',
        headers: {
          ...authHeaders,
          'Accept': 'text/event-stream',
          'Cache-Control': 'no-cache',
          [SDK_HEADER]: SDK_HEADER_VALUE,
        },
        agent: agentFor(this.opts.agents, url),
      },
      (res) => {
        if (this.isStale(generation)) {
          res.destroy();
          return;
        }
        this.onResponse(res, generation);
      },
    );
    this.req = req;

    armConnectTimeout(req, url, this.opts.connectTimeoutMs, (err) => {
      req.destroy(err);
    });

    req.on('error', (err) => {
      if (this.isStale(generation)) return;
      this.req = null;
      this.handleError(err);
    });

    req.end();
  }

  /** A callback from a connection `disconnect()` or `restart()` has since replaced. */
  private isStale(generation: number): boolean {
    return this.aborted || generation !== this.generation;
  }

  private onResponse(res: http.IncomingMessage, generation: number): void {
    const status = res.statusCode ?? 0;
    if (status === 200) {
      this.res = res;
      this.markConnected();
      this.parseStream(res, generation);
      return;
    }
    this.req = null;
    if (status === 429) {
      this.handleRateLimited(res, generation);
      return;
    }
    if (status === 403) {
      this.handleForbidden(res, generation);
      return;
    }
    if (status === 423) {
      this.handleLocked(res, generation);
      return;
    }
    if (HALTING_STATUSES.has(status)) {
      this.handleHalting(res, status, generation);
      return;
    }
    if (status === 503) {
      this.handleUnavailable(res, generation);
      return;
    }
    res.resume(); // drain so the socket returns to the pool instead of being torn down
    this.handleError(new Error(`unexpected stream status ${String(status)}`));
  }

  /** 401, 402, 404, 410: retrying cannot help, so the hold is recorded and the stream stops. */
  private handleHalting(res: http.IncomingMessage, status: number, generation: number): void {
    const headers = res.headers;
    readBoundedBody(res, (body) => {
      if (this.isStale(generation)) return;
      const retryUnauthorized = this.opts.onUnauthorized;
      if (status === 401 && retryUnauthorized !== undefined && !this.unauthorizedRetried) {
        this.unauthorizedRetried = true;
        retryUnauthorized()
          .catch(() => false)
          .then((renewed) => {
            if (this.isStale(generation)) return;
            if (renewed) this.openSafely();
            else this.recordHalt(mapErrorResponse('stream', { statusCode: status, headers, body }));
          })
          .catch((err: unknown) => {
            this.opts.logger.error('nexus: renewing the stream session failed', { err });
          });
        return;
      }
      this.recordHalt(mapErrorResponse('stream', { statusCode: status, headers, body }));
    });
  }

  private recordHalt(err: Error): void {
    const reason = this.opts.halt.record(err);
    this.opts.logger.warn('nexus: the stream was refused, background work is on hold', {
      reason,
      ...((err as { status?: unknown }).status === undefined ? {} : { status: (err as { status?: unknown }).status }),
    });
    this.stopForHold();
  }

  /** Stops reconnecting while a hold is in force; the client restarts the stream when it lapses. */
  private stopForHold(): void {
    this.clearReconnectTimer();
    this.clearPollingTimer();
    this.setStatus('fallback');
    this.opts.observer.fallback(FALLBACK_REASON_HALTED);
  }

  /** A 503 (the backend shutting a replica down) is retried on its `Retry-After`, never faster than 5 s. */
  private handleUnavailable(res: http.IncomingMessage, generation: number): void {
    const retryAfterMs = parseRetryAfterMs(res.headers['retry-after']);
    readBoundedBody(res, () => {
      if (this.isStale(generation)) return;
      if (retryAfterMs === null) {
        this.handleError(new Error('unexpected stream status 503'));
        return;
      }
      this.scheduleRateLimitedReconnect(retryAfterMs);
    });
  }

  /**
   * A 429 is a cooperative throttle, not a transport failure, so it neither counts
   * towards the failure budget nor touches the exponential backoff.
   */
  private handleRateLimited(res: http.IncomingMessage, generation: number): void {
    const { headers } = res;
    const failed = (err: unknown): void => {
      if (this.isStale(generation)) return;
      this.opts.logger.debug('nexus: reading the 429 body failed', { err });
      this.opts.observer.fallback(FALLBACK_REASON_RATE_LIMITED);
      this.schedulePollingReconnect();
    };
    readBoundedBody(res, (body) => {
      if (this.isStale(generation)) return;
      const quarantine = tryParseQuarantine(body);
      if (quarantine !== null) {
        const err = new NexusQuarantinedError(quarantine.reason, quarantine.expiresAt);
        this.opts.logger.warn('nexus: service quarantined', {
          reason: err.reason,
          expiresAt: quarantine.expiresAt.toISOString(),
        });
        this.opts.observer.quarantined(err.reason, quarantine.expiresAt);
        this.opts.halt.record(err);
        const delay = Math.max(quarantine.expiresAt.getTime() - Date.now(), RETRY_AFTER_MIN_MS);
        this.scheduleRateLimitedReconnect(delay);
        return;
      }
      this.opts.observer.fallback(FALLBACK_REASON_RATE_LIMITED);
      const retryAfterMs = parseRetryAfterMs(headers['retry-after']);
      if (retryAfterMs === null) {
        // No reconnect schedule from the server - fall back to the configured
        // cooldown schedule.
        this.schedulePollingReconnect();
        return;
      }
      this.scheduleRateLimitedReconnect(retryAfterMs);
    }, failed);
  }

  /**
   * A switched-off environment cannot be fixed by retrying, so it moves straight to
   * the cooldown schedule without counting a transport failure. Any other 403 is
   * handled as one.
   */
  private handleForbidden(res: http.IncomingMessage, generation: number): void {
    readBoundedBody(res, (body) => {
      if (this.isStale(generation)) return;
      if (parseErrorCode(body) === ENVIRONMENT_DISABLED_CODE) {
        this.opts.logger.warn('nexus: the environment is switched off, the stream will retry later');
        this.opts.halt.record(new NexusEnvironmentDisabledError('stream'));
        this.opts.observer.fallback(FALLBACK_REASON_ENVIRONMENT_DISABLED);
        this.schedulePollingReconnect();
        return;
      }
      this.handleError(new Error('unexpected stream status 403'));
    });
  }

  /**
   * Emergency lockdown (423 service_locked): stop reconnecting completely so a
   * locked service does not hammer the backend with a reconnect loop.
   */
  private handleLocked(res: http.IncomingMessage, generation: number): void {
    readBoundedBody(res, (body) => {
      if (this.isStale(generation)) return;
      if (parseErrorCode(body) === SERVICE_LOCKED_CODE) {
        const err = new NexusServiceLockedError('stream');
        this.opts.logger.warn('nexus: the service is locked down, stopping stream reconnects');
        this.setStatus('fallback');
        this.opts.observer.fallback(FALLBACK_REASON_SERVICE_LOCKED);
        this.opts.observer.disconnected(err);
        this.opts.halt.record(err);
        return;
      }
      this.handleError(new Error('unexpected stream status 423'));
    });
  }

  private parseStream(res: http.IncomingMessage, generation: number): void {
    let buf = '';
    let currentEvent = '';

    res.setEncoding('utf8');
    this.armIdleTimer();

    res.on('data', (chunk: string) => {
      // Any byte from the server - including a keepalive comment - proves the
      // connection is alive, so the idle deadline restarts here rather than only
      // on a recognised event.
      this.armIdleTimer();

      buf += chunk;
      // The SSE grammar allows LF, CR, or CRLF as a line terminator. Splitting on
      // LF alone leaves a trailing CR on a CRLF stream, so the blank line that
      // ends an event block would never compare equal to '' and no event would
      // ever dispatch.
      const lines = buf.split(/\r\n|\r|\n/);
      buf = lines.pop() ?? '';
      // The limit is per line, not per chunk: one chunk may carry a whole burst of
      // complete events, while one line - terminated or not - may not grow unbounded.
      if (buf.length > MAX_LINE_BUFFER || lines.some((line) => line.length > MAX_LINE_BUFFER)) {
        // Destroying triggers 'error', which routes into the reconnect path.
        res.destroy(new Error('nexus: SSE line buffer overflow'));
        return;
      }

      for (const line of lines) {
        if (line === '') {
          // blank line = end of event block
          if (currentEvent === AUTH_EXPIRING_EVENT) {
            this.opts.onAuthExpiring();
          } else if (SSE_EVENTS.has(currentEvent)) {
            this.handleEvent(currentEvent);
          }
          currentEvent = '';
          continue;
        }
        if (line.startsWith(':')) continue; // keepalive comment
        if (line.startsWith('event:')) {
          currentEvent = line.slice('event:'.length).trim();
        }
        // id: / data: / retry: lines intentionally ignored - every event triggers a full sync
      }
    });

    res.on('end', () => {
      if (generation !== this.generation) return;
      this.clearIdleTimer();
      this.clearStableTimer();
      this.req = null;
      this.res = null;
      if (!this.aborted) {
        this.setStatus('disconnected');
        this.opts.observer.disconnected(null);
        this.handleError(new Error('stream closed by server'));
      }
    });

    res.on('error', (err) => {
      if (generation !== this.generation) return;
      this.clearIdleTimer();
      this.clearStableTimer();
      this.req = null;
      this.res = null;
      if (!this.aborted) {
        this.setStatus('disconnected');
        this.opts.observer.disconnected(err);
        this.handleError(err);
      }
    });
  }

  /**
   * (Re)arms the idle deadline. Firing it destroys the response with an error, so
   * the existing transport-error path performs the reconnect - a stalled stream and
   * a broken one deserve the same treatment.
   */
  private armIdleTimer(): void {
    this.clearIdleTimer();
    const timer = setTimeout(() => {
      this.idleTimer = null;
      const res = this.res;
      if (res === null) return;
      this.opts.logger.warn('nexus: stream idle deadline exceeded, reconnecting', {
        idleTimeoutMs: this.opts.idleTimeoutMs,
      });
      res.destroy(
        new Error(
          `nexus: no data on the stream for ${String(this.opts.idleTimeoutMs)}ms (idle deadline)`,
        ),
      );
    }, clampTimerDelay(this.opts.idleTimeoutMs));
    // The live socket is what keeps the process alive; the watchdog must not.
    timer.unref();
    this.idleTimer = timer;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private clearStableTimer(): void {
    if (this.stableTimer !== null) {
      clearTimeout(this.stableTimer);
      this.stableTimer = null;
    }
  }

  private teardownRequest(): void {
    if (this.res !== null) {
      this.res.destroy();
      this.res = null;
    }
    if (this.req !== null) {
      this.req.destroy();
      this.req = null;
    }
  }

  private markConnected(): void {
    this.clearPollingTimer();
    this.setStatus('connected');
    this.opts.logger.debug('nexus: stream connected');
    this.opts.observer.connected();
    this.clearStableTimer();
    const timer = setTimeout(() => {
      this.stableTimer = null;
      this.failedAttempts = 0;
      this.backoffMs = this.timing.backoffInitialMs;
      this.pollingAttempts = 0;
      this.unauthorizedRetried = false;
    }, clampTimerDelay(this.timing.streamStableMs));
    timer.unref();
    this.stableTimer = timer;
  }

  private handleEvent(name: string): void {
    this.opts.logger.debug('nexus: stream event', { event: name });
    this.opts.observer.event(name);
    this.opts.onSync();
  }

  private scheduleRateLimitedReconnect(delayMs: number): void {
    this.setStatus('disconnected');
    this.clearReconnectTimer();
    const timer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.aborted) this.openSafely();
    }, clampTimerDelay(delayMs));
    timer.unref();
    this.reconnectTimer = timer;
  }

  private handleError(cause: unknown): void {
    this.failedAttempts++;
    this.opts.logger.debug('nexus: stream error', {
      err: cause,
      consecutiveFailures: this.failedAttempts,
    });

    if (this.failedAttempts >= MAX_FAILURES) {
      this.opts.observer.fallback(FALLBACK_REASON_MAX_ERRORS);
      this.schedulePollingReconnect();
      return;
    }

    this.opts.observer.reconnectAttempt(this.failedAttempts);

    // Clearing first matters: two errors arriving close together (a request error
    // and a response error for the same attempt) would otherwise leave the first
    // timer running unreferenced and produce a duplicate connect.
    this.clearReconnectTimer();
    // Jittered into [0.5, 1.0] x the backoff so replicas restarted together do not reconnect together.
    const delay = this.backoffMs * (0.5 + this.timing.random() / 2);
    const timer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.aborted) this.openSafely();
    }, clampTimerDelay(delay));
    timer.unref();
    this.reconnectTimer = timer;

    this.backoffMs = Math.min(this.backoffMs * 2, BACKOFF_MAX_MS);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private schedulePollingReconnect(): void {
    this.setStatus('fallback');
    this.failedAttempts = 0;
    // The attempt after the cooldown starts a fresh backoff, as after a connection.
    this.backoffMs = this.timing.backoffInitialMs;
    const schedule = this.opts.pollingScheduleMs;
    // The schedule is validated non-empty at construction, so the last entry is
    // always a real delay and the stream stays at it indefinitely.
    const delay = schedule.at(Math.min(this.pollingAttempts, schedule.length - 1)) ?? BACKOFF_MAX_MS;
    this.pollingAttempts++;
    this.opts.logger.warn('nexus: falling back to polling, will retry the stream', {
      retryInMs: delay,
      attempt: this.pollingAttempts,
    });
    this.clearPollingTimer();
    // The polling timer keeps no process alive: TTL polling (itself unref'd) is the refresh.
    const timer = setTimeout(() => {
      this.pollingReconnectTimer = null;
      if (!this.aborted) {
        this.setStatus('disconnected');
        this.openSafely();
      }
    }, clampTimerDelay(delay));
    timer.unref();
    this.pollingReconnectTimer = timer;
  }

  private clearPollingTimer(): void {
    if (this.pollingReconnectTimer !== null) {
      clearTimeout(this.pollingReconnectTimer);
      this.pollingReconnectTimer = null;
    }
  }

  private setStatus(status: StreamStatus): void {
    if (this._status !== status) {
      this._status = status;
      this.opts.onStatusChange?.(status);
    }
  }
}

/**
 * Reads at most `ERROR_BODY_BYTES` of an error response, then stops reading and
 * destroys it: draining an unbounded error body is a slow-drip the SDK need not
 * sit through. A body cut off before its end, or a read error, reports to
 * `onError` when given and otherwise as the bytes that did arrive.
 */
function readBoundedBody(
  res: http.IncomingMessage,
  onBody: (body: string) => void,
  onError?: (err: unknown) => void,
): void {
  const chunks: Buffer[] = [];
  let total = 0;
  let done = false;
  const finish = (err: unknown): void => {
    if (done) return;
    done = true;
    if (err !== null && onError !== undefined) onError(err);
    else onBody(Buffer.concat(chunks).toString('utf8'));
  };
  res.on('data', (chunk: Buffer) => {
    if (done) return;
    const room = ERROR_BODY_BYTES - total;
    total += chunk.length;
    if (room > 0) chunks.push(chunk.subarray(0, room));
    if (total >= ERROR_BODY_BYTES) {
      finish(null);
      res.destroy();
    }
  });
  res.on('end', () => {
    finish(null);
  });
  res.on('error', (err) => {
    finish(err);
  });
  res.on('close', () => {
    if (!res.complete) finish(new Error('nexus: the error response was cut off'));
  });
}
