import * as http from 'node:http';
import * as https from 'node:https';
import { ConnectProxyAgent } from './connect-agent';
import {
  AB_ADDON_NOT_ACTIVE_CODE,
  ENVIRONMENT_DISABLED_CODE,
  NexusAbAddonNotAvailableError,
  NexusApiError,
  NexusBillingError,
  NexusEnvironmentDisabledError,
  NexusError,
  NexusNotFoundError,
  NexusQuarantinedError,
  NexusRateLimitedError,
  NexusResponseTooLargeError,
  NexusServiceLockedError,
  NexusTimeoutError,
  NexusUnauthorizedError,
  NexusTenantDeletedError,
  SERVICE_LOCKED_CODE,
  TENANT_DELETED_CODE,
} from './errors';
import { tryParseQuarantine } from './quarantine';
import { clampTimerDelay } from './timers';

/** How much of an error response body is read before deciding what it means. */
export const ERROR_BODY_BYTES = 4_096;

/** A completed HTTP response with a fully decoded body. */
export interface HttpResponse {
  readonly statusCode: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: string;
}

export interface HttpRequestOptions {
  readonly method: string;
  readonly url: URL;
  readonly headers?: Record<string, string> | undefined;
  readonly body?: string | undefined;
  /** Bounds DNS resolution plus TCP (and TLS) establishment. */
  readonly connectTimeoutMs: number;
  /** Socket-inactivity deadline once connected. Omit to leave the read unbounded. */
  readonly requestTimeoutMs?: number | undefined;
  /** End-to-end deadline from the call to the last byte, including time queued for a socket. */
  readonly deadlineMs: number;
  /** Cancels the request; it rejects with the signal's `reason`. */
  readonly signal?: AbortSignal | undefined;
  /** Hard ceiling on the response body; exceeding it fails the request. */
  readonly maxResponseBytes: number;
  readonly agent: http.Agent | https.Agent;
}

/**
 * The SDK's own connection pools.
 *
 * Two of them, because the two workloads want opposite socket policies and one
 * agent cannot express both. Using `http.globalAgent` for either would mean the
 * SDK's pooling behaviour is whatever the application - or an unrelated library -
 * last configured process-wide.
 */
export interface NexusAgents {
  /** Short request/response calls: `/v1/sync`, writes, evaluation. */
  readonly request: { http: http.Agent; https: https.Agent };
  /** The long-lived SSE connection. */
  readonly stream: { http: http.Agent; https: https.Agent };
}

/**
 * Idle timeout for pooled request sockets. Deliberately shorter than the poll
 * interval, so a socket does not survive from one sync to the next: that is what
 * makes the SDK observe a DNS change (a re-pointed endpoint, a rolled load
 * balancer) rather than pinning one address for the process's whole life, which
 * is the failure mode a keep-alive pool with no expiry has.
 */
const REQUEST_SOCKET_IDLE_MS = 30_000;
const DEFAULT_AGENT_CONNECT_TIMEOUT_MS = 10_000;

export interface AgentOptions {
  /**
   * Whether Node's built-in env proxy is on (`NODE_USE_ENV_PROXY=1` / `--use-env-proxy`).
   * A custom agent does not inherit it, so the SDK opts in explicitly.
   */
  readonly useEnvProxy: boolean;
  /** Resolved closed-network `http://` CONNECT proxy URL, if active. */
  readonly proxyUrl?: URL | undefined;
  /** Default root CAs augmented with `WESTYX_CA_CERT` / `caCertFile`, if set. */
  readonly ca?: readonly string[] | undefined;
  /** Connect timeout forwarded to `ConnectProxyAgent` when proxy mode is active. */
  readonly connectTimeoutMs?: number | undefined;
}

export function createAgents(opts?: AgentOptions): NexusAgents {
  const proxyUrl = opts?.proxyUrl;
  const ca = opts?.ca;
  const connectTimeoutMs = opts?.connectTimeoutMs ?? DEFAULT_AGENT_CONNECT_TIMEOUT_MS;
  // Disable env proxy explicitly when the Nexus CONNECT proxy is active so Node >= 22.21
  // cannot double-proxy or bypass via NO_PROXY.
  let proxy: { proxyEnv: Record<string, string | undefined> } | Record<string, never> = {};
  if (proxyUrl !== undefined) {
    proxy = { proxyEnv: {} };
  } else if (opts?.useEnvProxy === true) {
    proxy = { proxyEnv: process.env };
  }
  const requestOptions = {
    keepAlive: true,
    keepAliveMsecs: 1_000,
    maxSockets: 64,
    timeout: REQUEST_SOCKET_IDLE_MS,
    ...proxy,
  };
  // The stream socket is idle by design between server-sent events, so it gets no
  // socket timeout at all - the stream applies its own idle deadline, which knows
  // that a keepalive comment counts as liveness.
  const streamOptions = { keepAlive: true, maxSockets: 8, ...proxy };
  // A process-wide `--tls-min-v1.0` must not lower what credentials travel over.
  const tlsOptions: https.AgentOptions = {
    minVersion: 'TLSv1.2',
    ...(ca !== undefined ? { ca: [...ca] } : {}),
  };
  return {
    request: {
      http: new http.Agent(requestOptions),
      https:
        proxyUrl !== undefined
          ? new ConnectProxyAgent({ ...requestOptions, proxyUrl, connectTimeoutMs, ca })
          : new https.Agent({ ...requestOptions, ...tlsOptions }),
    },
    stream: {
      http: new http.Agent(streamOptions),
      https:
        proxyUrl !== undefined
          ? new ConnectProxyAgent({ ...streamOptions, proxyUrl, connectTimeoutMs, ca })
          : new https.Agent({ ...streamOptions, ...tlsOptions }),
    },
  };
}

/** Whether Node's env proxy is enabled for this process, by any of its three switches. */
export function envProxyEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
  execArgv: readonly string[] = process.execArgv,
): boolean {
  if (env.NODE_USE_ENV_PROXY === '1') return true;
  if (execArgv.includes('--use-env-proxy')) return true;
  return (env.NODE_OPTIONS ?? '').split(/\s+/).includes('--use-env-proxy');
}

export function destroyAgents(agents: NexusAgents): void {
  for (const pair of [agents.request, agents.stream]) {
    pair.http.destroy();
    pair.https.destroy();
  }
}

/** Picks the agent matching the URL's scheme. */
export function agentFor(
  pair: { http: http.Agent; https: https.Agent },
  url: URL,
): http.Agent | https.Agent {
  return url.protocol === 'https:' ? pair.https : pair.http;
}

/**
 * Arms a deadline covering connection establishment only.
 *
 * `request.setTimeout` cannot do this: the Node documentation is explicit that it
 * is a socket-*inactivity* timeout armed "once a socket is assigned to this
 * request and is connected", so a TCP connect to a black-holed address is bounded
 * by nothing but the operating system.
 *
 * A socket taken from the keep-alive pool is already connected, so it is skipped.
 */
export function armConnectTimeout(
  req: http.ClientRequest,
  url: URL,
  timeoutMs: number,
  onTimeout: (err: Error) => void,
): void {
  req.on('socket', (socket) => {
    if (!socket.connecting) return;
    const timer = setTimeout(() => {
      onTimeout(new NexusTimeoutError(`nexus: connecting to ${url.host} timed out after ${timeoutMs}ms`));
    }, clampTimerDelay(timeoutMs));
    // A pending connect timer must never be the reason a process stays alive.
    timer.unref();
    const clear = (): void => clearTimeout(timer);
    // For TLS the handshake is part of establishing the connection, so the plain
    // 'connect' event is too early to consider the connection usable.
    socket.once(url.protocol === 'https:' ? 'secureConnect' : 'connect', clear);
    socket.once('error', clear);
    socket.once('close', clear);
  });
}

/**
 * Performs one request and reads the whole response.
 *
 * The body is accumulated as `Buffer`s and decoded once. Appending each chunk to
 * a string instead - which is the obvious way to write this - decodes every chunk
 * independently, so a multi-byte UTF-8 sequence split across a TCP chunk boundary
 * becomes two replacement characters in a value that is then parsed without
 * complaint. Any config or secret containing a non-ASCII character is at risk, so
 * the decode happens after concatenation, never before.
 */
export function httpRequest(opts: HttpRequestOptions): Promise<HttpResponse> {
  return new Promise<HttpResponse>((resolve, reject) => {
    const { url } = opts;
    const lib = url.protocol === 'https:' ? https : http;
    if (opts.signal?.aborted === true) {
      reject(abortReason(opts.signal));
      return;
    }

    const headers: Record<string, string> = { ...opts.headers };
    if (opts.body !== undefined) {
      headers['Content-Length'] = String(Buffer.byteLength(opts.body));
    }

    // One signal ends the request for either reason; which one fired decides the error.
    const deadline = new AbortController();
    const signal =
      opts.signal === undefined ? deadline.signal : AbortSignal.any([deadline.signal, opts.signal]);
    // Settled directly, not through the request's 'error': a request still queued for
    // a socket only reports its abort once a socket is assigned.
    const deadlineTimer = setTimeout(() => {
      deadline.abort(
        new NexusTimeoutError(
          `nexus: ${opts.method} ${url.pathname} did not complete within ${String(opts.deadlineMs)}ms`,
        ),
      );
      fail(abortReason(deadline.signal));
    }, clampTimerDelay(opts.deadlineMs));
    deadlineTimer.unref();
    const onCallerAbort = (): void => {
      if (opts.signal !== undefined) fail(abortReason(opts.signal));
    };
    opts.signal?.addEventListener('abort', onCallerAbort, { once: true });

    let settled = false;
    let req: http.ClientRequest | undefined;
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      opts.signal?.removeEventListener('abort', onCallerAbort);
      req?.destroy();
      reject(signal.aborted ? abortReason(signal) : err);
    };
    const succeed = (res: HttpResponse): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      opts.signal?.removeEventListener('abort', onCallerAbort);
      resolve(res);
    };

    // The URL object, not `hostname`: an IPv6 literal keeps its brackets in
    // `url.hostname`, which the resolver then cannot look up.
    try {
      req = lib.request(
      url,
      { method: opts.method, headers, agent: opts.agent, signal },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > opts.maxResponseBytes) {
            // Truncating and parsing the fragment would surface as an opaque JSON
            // syntax error; the size is the actual problem, so say so.
            //
            // `fail` first, then the teardown it performs: destroying the response
            // emits 'aborted' synchronously, so tearing down before settling would
            // let the generic abort error win the race and hide the real reason.
            fail(new NexusResponseTooLargeError(opts.maxResponseBytes));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          succeed({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', (err) => {
          fail(res.complete ? err : new NexusError('nexus: the response was aborted', err));
        });
        // 'aborted' is deprecated; a response that closes before 'end' is incomplete.
        res.on('close', () => {
          if (!res.complete) fail(new NexusError('nexus: the response was aborted'));
        });
      },
    );
    } catch (err) {
      // A header Node refuses throws here, synchronously, before any request exists.
      fail(err instanceof Error ? err : new NexusError(String(err)));
      return;
    }
    const built = req;

    armConnectTimeout(built, url, opts.connectTimeoutMs, fail);
    if (opts.requestTimeoutMs !== undefined) {
      built.setTimeout(opts.requestTimeoutMs, () => {
        fail(
          new NexusTimeoutError(
            `nexus: ${opts.method} ${url.pathname} timed out after ${String(opts.requestTimeoutMs)}ms of inactivity`,
          ),
        );
      });
    }
    built.on('error', fail);
    if (opts.body !== undefined) built.write(opts.body);
    built.end();
  });
}

// Retry-After honoring window for 429 SSE responses. Clamps both the minimum
// (so a hostile server cannot induce reconnect spam) and the maximum (so a
// buggy or malicious value cannot stall the stream for hours).
export const RETRY_AFTER_MIN_MS = 5_000;
const RETRY_AFTER_MAX_MS = 5 * 60_000;

/**
 * Parse a Retry-After header (delta-seconds form only) and clamp to
 * `[RETRY_AFTER_MIN_MS, RETRY_AFTER_MAX_MS]`.
 *
 * Returns `null` for missing or unparseable values so the caller can
 * preserve the historical terminate-on-429 + TTL polling fallback.
 */
export function parseRetryAfterMs(header: string | string[] | undefined): number | null {
  if (header === undefined) return null;
  const raw = Array.isArray(header) ? header[0] : header;
  if (raw === undefined) return null;
  const seconds = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return Math.max(RETRY_AFTER_MIN_MS, Math.min(RETRY_AFTER_MAX_MS, seconds * 1_000));
}

/** The reason an aborted signal carries, as an `Error` the caller can throw. */
function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new NexusError('nexus: the request was aborted');
}

/**
 * Maps a non-success response to the SDK error that describes it - one mapping for
 * every endpoint, so a given status always produces the same error type regardless
 * of which method triggered it.
 */
export function mapErrorResponse(
  operation: string,
  res: HttpResponse,
  opts: { readonly abAddon?: boolean } = {},
): NexusError {
  switch (res.statusCode) {
    case 401:
      return new NexusUnauthorizedError();
    case 402:
      return new NexusBillingError();
    case 403: {
      const code = parseErrorCode(res.body);
      if (code === ENVIRONMENT_DISABLED_CODE) return new NexusEnvironmentDisabledError(operation);
      return opts.abAddon === true && code === AB_ADDON_NOT_ACTIVE_CODE
        ? new NexusAbAddonNotAvailableError()
        : new NexusApiError(operation, 403, code);
    }
    case 404:
      return new NexusNotFoundError();
    case 410: {
      const code = parseErrorCode(res.body);
      if (code === TENANT_DELETED_CODE) return new NexusTenantDeletedError(operation);
      return new NexusApiError(operation, 410, code);
    }
    case 423: {
      const code = parseErrorCode(res.body);
      if (code === SERVICE_LOCKED_CODE) return new NexusServiceLockedError(operation);
      return new NexusApiError(operation, 423, code);
    }
    case 429: {
      const quarantine = tryParseQuarantine(res.body.slice(0, ERROR_BODY_BYTES));
      return quarantine === null
        ? new NexusRateLimitedError(parseRetryAfterMs(res.headers['retry-after']))
        : new NexusQuarantinedError(quarantine.reason, quarantine.expiresAt);
    }
    default:
      return new NexusApiError(operation, res.statusCode, parseErrorCode(res.body));
  }
}

/**
 * The `error` field of a JSON error body, or `undefined` when the body is not one.
 * Only the first `ERROR_BODY_BYTES` are considered: an error response worth reading
 * is a few dozen bytes, and anything larger is not an error document.
 */
export function parseErrorCode(body: string): string | undefined {
  if (body.length > ERROR_BODY_BYTES) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const code = (parsed as Record<string, unknown>).error;
  return typeof code === 'string' && code !== '' ? code : undefined;
}

/** Reports whether a status code is a success. */
export function isSuccess(statusCode: number): boolean {
  return statusCode >= 200 && statusCode < 300;
}
