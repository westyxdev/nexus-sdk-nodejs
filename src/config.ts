import { NexusConfigError, redactKey } from './errors';
import { envProxyEnabled } from './http';
import type { NexusLogger } from './logger';
import { resolveLogger } from './logger';
import type { StreamObserver } from './observer';
import { NOOP_STREAM_OBSERVER } from './observer';
import type { NexusConfig } from './types';
import { MAX_TIMER_DELAY_MS } from './timers';
import type { WIFConfig } from './wif';

/** Local cache TTL, i.e. the background refresh interval, when unset. */
export const DEFAULT_TTL_MS = 60_000;

/**
 * Floor for `ttl`. Below one second the refresh generates more load than the
 * cache saves, and a value under 1 000 is nearly always seconds mistaken for
 * milliseconds - `ttl: 60` meaning "a minute" would otherwise poll 16 times a
 * second.
 */
export const MIN_TTL_MS = 1_000;

/** Reconnect cooldown schedule, in minutes, when unset. */
export const DEFAULT_POLLING_SCHEDULE_MINUTES = [5, 10, 20, 40, 60] as const;

/** Shortest accepted cooldown entry, in minutes. */
export const MIN_COOLDOWN_MINUTES = 1;

/** Longest cooldown entry a timer can hold, in minutes. */
export const MAX_COOLDOWN_MINUTES = Math.floor(MAX_TIMER_DELAY_MS / 60_000);

/** Idle deadline on the SSE connection when unset. */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 90_000;

/** Floor for `streamIdleTimeout`. */
export const MIN_STREAM_IDLE_TIMEOUT_MS = 1_000;

/**
 * The backend sends an SSE keepalive comment on this interval. An idle deadline
 * shorter than it would expire on a healthy connection, so a value below a small
 * multiple of it is reported as suspicious at construction.
 */
export const BACKEND_KEEPALIVE_INTERVAL_MS = 30_000;

/** Deadline for DNS + TCP (+ TLS) establishment when unset. */
export const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;

/** Socket-inactivity deadline for request/response calls when unset. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/** Ceiling on a response body. `/v1/sync` is the largest response the SDK reads. */
export const MAX_RESPONSE_BYTES = 8 * 1_024 * 1_024;

/**
 * Every option resolved and validated, produced once by `resolveConfig`.
 *
 * Resolution happens at construction rather than at use, so a misconfigured value
 * is reported to the caller who can fix it - by throwing from `NexusClient.create`
 * with the offending value named. The previous behaviour coerced silently and
 * resolved the reconnect schedule on each use, deep inside a background handler
 * where the only ways out were a wrong value or an unhandled exception.
 */
export interface ResolvedConfig {
  readonly endpoint: string;
  readonly endpointUrl: URL;
  readonly apiKey: string;
  readonly ttlMs: number;
  readonly pollingScheduleMs: readonly number[];
  readonly streamIdleTimeoutMs: number;
  readonly connectTimeoutMs: number;
  readonly requestTimeoutMs: number;
  /** End-to-end bound on one request: always above both per-phase deadlines. */
  readonly requestDeadlineMs: number;
  /** Whether Node's env proxy is on, so the SDK's own agents follow it. */
  readonly useEnvProxy: boolean;
  readonly logSyncErrors: boolean;
  readonly logger: NexusLogger;
  /** Whether the application supplied `logger`, as opposed to the default. */
  readonly loggerSupplied: boolean;
  readonly observer: StreamObserver;
  readonly wif: WIFConfig | undefined;
}

/**
 * Reports whether `hostname` names the local machine - the only case where a
 * plain-http endpoint is tolerated (local development and tests).
 */
export function isLoopbackHost(hostname: string): boolean {
  // WHATWG URL keeps the brackets on IPv6 hostnames ("[::1]").
  const host = hostname.replace(/^\[/, '').replace(/\]$/, '').toLowerCase();
  if (host === 'localhost' || host === '::1') return true;
  // 127.0.0.0/8
  const match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  return match?.slice(1).every((octet) => Number(octet) <= 255) ?? false;
}

/** The endpoint as an error may show it: userinfo, query and fragment replaced by placeholders. */
export function redactedEndpoint(url: URL): string {
  const credentials = url.username !== '' || url.password !== '' ? '<credentials>@' : '';
  const query = url.search === '' ? '' : '?<redacted>';
  const fragment = url.hash === '' ? '' : '#<redacted>';
  return `${url.protocol}//${credentials}${url.host}${url.pathname}${query}${fragment}`;
}

/** Read when the config has no `endpoint`, so application code need not name one. */
export const SERVICE_ENDPOINT_ENV = 'WESTYX_SERVICE_ENDPOINT';

// The config field wins over the variable; a blank variable counts as unset.
// `source` names whichever one was used, so a later error points at it.
function resolveEndpoint(
  fromConfig: unknown,
  env: Readonly<Record<string, string | undefined>>,
): { endpoint: string; source: string } {
  if (fromConfig !== undefined && fromConfig !== '') {
    if (typeof fromConfig !== 'string') {
      throw new NexusConfigError('endpoint', fromConfig, 'must be a string');
    }
    return { endpoint: fromConfig, source: 'endpoint' };
  }
  const fromEnv = (env[SERVICE_ENDPOINT_ENV] ?? '').trim();
  if (fromEnv !== '') {
    return { endpoint: fromEnv, source: SERVICE_ENDPOINT_ENV };
  }
  throw new NexusConfigError(
    'endpoint',
    fromConfig,
    `is required - pass it in the config or set ${SERVICE_ENDPOINT_ENV}`,
  );
}

/**
 * Validates and resolves a `NexusConfig`.
 *
 * @throws {NexusConfigError} when any option is missing, malformed, or outside its
 *         accepted range. The message names the option, the offending value, and
 *         for an array the index at fault.
 */
export function resolveConfig(
  config: NexusConfig,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ResolvedConfig {
  const { endpoint, source } = resolveEndpoint(config.endpoint, env);
  const endpointUrl = parseEndpointUrl(endpoint, source);
  validateCredential(config);

  const logger = resolveLogger(config.logger);
  const streamIdleTimeoutMs = resolveDuration(
    'streamIdleTimeout',
    config.streamIdleTimeout,
    DEFAULT_STREAM_IDLE_TIMEOUT_MS,
    MIN_STREAM_IDLE_TIMEOUT_MS,
  );
  if (streamIdleTimeoutMs < BACKEND_KEEPALIVE_INTERVAL_MS * 2) {
    logger.warn('nexus: streamIdleTimeout is close to the backend keepalive interval', {
      streamIdleTimeoutMs,
      keepaliveIntervalMs: BACKEND_KEEPALIVE_INTERVAL_MS,
      consequence: 'a healthy connection may be treated as idle and reconnected',
    });
  }

  const connectTimeoutMs = resolveDuration(
    'connectTimeout',
    config.connectTimeout,
    DEFAULT_CONNECT_TIMEOUT_MS,
    1,
  );
  const requestTimeoutMs = resolveDuration(
    'requestTimeout',
    config.requestTimeout,
    DEFAULT_REQUEST_TIMEOUT_MS,
    1,
  );

  return {
    endpoint: trimTrailingSlashes(endpoint),
    endpointUrl,
    apiKey: config.apiKey ?? '',
    ttlMs: resolveDuration('ttl', config.ttl, DEFAULT_TTL_MS, MIN_TTL_MS),
    pollingScheduleMs: resolvePollingScheduleMs(config.sseReconnectCooldown),
    streamIdleTimeoutMs,
    connectTimeoutMs,
    requestTimeoutMs,
    requestDeadlineMs: Math.min(connectTimeoutMs + 2 * requestTimeoutMs, MAX_TIMER_DELAY_MS),
    useEnvProxy: envProxyEnabled(env),
    logSyncErrors: resolveLogSyncErrors(config.logSyncErrors),
    logger,
    loggerSupplied: config.logger !== undefined,
    observer: config.streamObserver ?? NOOP_STREAM_OBSERVER,
    wif: config.wif,
  };
}

/** Parses and checks the endpoint; an error never echoes a credential, query or fragment. */
function parseEndpointUrl(endpoint: string, source: string): URL {
  let endpointUrl: URL;
  try {
    endpointUrl = new URL(endpoint);
  } catch {
    // Unparsed, nothing about it is known to be safe to show: only its scheme and length.
    const scheme = /^[a-z][a-z0-9+.-]*:/i.exec(endpoint)?.[0] ?? '';
    throw new NexusConfigError(
      source,
      `${scheme}<unparseable, ${String(endpoint.length)} characters>`,
      'is not a valid URL',
    );
  }
  const shown = redactedEndpoint(endpointUrl);
  // Credentials (API key, OIDC token, session JWT) travel on every request, so a
  // plaintext endpoint is never acceptable outside local development.
  const plainLoopback = endpointUrl.protocol === 'http:' && isLoopbackHost(endpointUrl.hostname);
  if (endpointUrl.protocol !== 'https:' && !plainLoopback) {
    throw new NexusConfigError(
      source,
      shown,
      'must use https - plain http is allowed only for localhost/loopback',
    );
  }
  if (endpointUrl.username !== '' || endpointUrl.password !== '') {
    throw new NexusConfigError(source, shown, 'must not carry credentials - pass the API key as apiKey');
  }
  if (endpointUrl.search !== '' || endpointUrl.hash !== '') {
    throw new NexusConfigError(source, shown, 'must not carry a query string or a fragment');
  }
  return endpointUrl;
}

/** Exactly one credential: a visible-ASCII API key, or WIF. */
function validateCredential(config: NexusConfig): void {
  const apiKey: unknown = config.apiKey;
  if (apiKey === undefined || apiKey === '') {
    if (config.wif?.enabled === true) return;
    // Credential-valued, so it goes through `redactKey` even where the value that
    // reached this branch is empty: the rule is the option, not the instance.
    throw new NexusConfigError('apiKey', redactKey(apiKey), 'is required unless wif.enabled is true');
  }
  if (typeof apiKey !== 'string') throw new NexusConfigError('apiKey', typeof apiKey, 'must be a string');
  // It travels in a header: visible ASCII only, so it can neither split nor forge one.
  if (!/^[\x21-\x7e]+$/.test(apiKey)) {
    throw new NexusConfigError('apiKey', redactKey(apiKey), 'must not contain spaces or control characters');
  }
  if (config.wif?.enabled === true) {
    throw new NexusConfigError(
      'apiKey',
      redactKey(apiKey),
      'must not be set together with wif.enabled - choose one credential',
    );
  }
}

/** Drops every trailing slash - a loop, because an anchored regex backtracks on a long run of them. */
export function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.codePointAt(end - 1) === 0x2f) end--;
  return value.slice(0, end);
}

/**
 * Resolves one millisecond option.
 *
 * `undefined` takes the default; anything else must be a positive finite integer
 * at or above `minimum`. `0` is rejected explicitly: the previous `?? default`
 * only replaced `null` and `undefined`, so `ttl: 0` survived and produced a
 * zero-delay poll loop.
 */
export function resolveDuration(
  option: string,
  raw: unknown,
  defaultMs: number,
  minimumMs: number,
): number {
  if (raw === undefined || raw === null) return defaultMs;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw new NexusConfigError(option, raw, 'must be a number of milliseconds');
  }
  if (!Number.isInteger(raw)) {
    throw new NexusConfigError(option, raw, 'must be a whole number of milliseconds');
  }
  if (raw < minimumMs) {
    throw new NexusConfigError(option, raw, `must be at least ${String(minimumMs)}ms`);
  }
  if (raw > MAX_TIMER_DELAY_MS) {
    throw new NexusConfigError(option, raw, `must be at most ${String(MAX_TIMER_DELAY_MS)}ms (about 24.8 days)`);
  }
  return raw;
}

/**
 * Resolves `sseReconnectCooldown` (in minutes) to a schedule in milliseconds.
 *
 * An empty array must be rejected: `setTimeout` treats an undefined delay as zero,
 * turning the fallback path into a reconnect loop against the backend.
 */
export function resolvePollingScheduleMs(raw: unknown): number[] {
  if (raw === undefined || raw === null) {
    return DEFAULT_POLLING_SCHEDULE_MINUTES.map((minutes) => minutes * 60_000);
  }
  if (typeof raw === 'number') {
    return [validCooldownMinutes('sseReconnectCooldown', raw) * 60_000];
  }
  if (!Array.isArray(raw)) {
    throw new NexusConfigError(
      'sseReconnectCooldown',
      raw,
      'must be a number of minutes or a non-empty array of them',
    );
  }
  if (raw.length === 0) {
    throw new NexusConfigError('sseReconnectCooldown', raw, 'must not be an empty array');
  }
  return raw.map(
    (entry, index) =>
      validCooldownMinutes(`sseReconnectCooldown[${String(index)}]`, entry) * 60_000,
  );
}

function validCooldownMinutes(option: string, raw: unknown): number {
  // `typeof true !== 'number'`, so booleans land here rather than silently
  // becoming a one-minute cooldown, which is what a plain-JavaScript caller
  // passing `true` used to get.
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw new NexusConfigError(option, raw, 'must be a number of minutes');
  }
  if (raw < MIN_COOLDOWN_MINUTES) {
    throw new NexusConfigError(
      option,
      raw,
      `must be at least ${String(MIN_COOLDOWN_MINUTES)} minute`,
    );
  }
  if (raw * 60_000 > MAX_TIMER_DELAY_MS) {
    throw new NexusConfigError(option, raw, `must be at most ${String(MAX_COOLDOWN_MINUTES)} minutes`);
  }
  return raw;
}

function resolveLogSyncErrors(value: unknown): boolean {
  if (value === undefined) return true;
  if (typeof value !== 'boolean') {
    throw new NexusConfigError('logSyncErrors', value, 'must be a boolean');
  }
  return value;
}
