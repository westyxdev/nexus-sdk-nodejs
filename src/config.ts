import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as tls from 'node:tls';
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

/** Default loopback port for the `wxnet` HTTP/1.1 CONNECT sidecar proxy. */
export const DEFAULT_PROXY_PORT = 24_790;

/** Environment variable controlling closed-network proxy mode. */
export const CLOSED_NETWORK_ENV = 'WESTYX_CLOSED_NETWORK';

/** Environment variable overriding the loopback proxy port (`1..65535`). */
export const PROXY_PORT_ENV = 'WESTYX_PROXY_PORT';

/** Environment variable specifying an explicit `http://` CONNECT proxy URL. */
export const PROXY_URL_ENV = 'WESTYX_PROXY_URL';

/** Environment variable specifying a custom Root CA PEM bundle path. */
export const CA_CERT_ENV = 'WESTYX_CA_CERT';

/** Size cap on a custom Root CA PEM bundle file (1 MiB). */
const MAX_CA_CERT_BYTES = 1_024 * 1_024;

const PEM_CERT_BEGIN = '-----BEGIN CERTIFICATE-----';
const PEM_CERT_END = '-----END CERTIFICATE-----';

const fsConstants = fs.constants as typeof fs.constants & { O_NONBLOCK?: number };
const O_NONBLOCK = fsConstants.O_NONBLOCK ?? 0;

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
  /** Resolved closed-network HTTP/1.1 CONNECT proxy URL, if active. */
  readonly proxyUrl: URL | undefined;
  /** Default root CAs augmented with `caCertFile` / `WESTYX_CA_CERT`, if set. */
  readonly ca: readonly string[] | undefined;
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

  const proxyUrl = resolveProxyUrl(config, env);
  if (proxyUrl !== undefined && endpointUrl.protocol !== 'https:') {
    throw new NexusConfigError(
      source,
      redactedEndpoint(endpointUrl),
      'must use https when closed-network proxy mode is active',
    );
  }
  const ca = resolveCaBundle(config, env);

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
    useEnvProxy: proxyUrl === undefined && envProxyEnabled(env),
    proxyUrl,
    ca,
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

function unparseableUrlSummary(raw: string): string {
  // Without a scheme, `alice:secret@host` parses `alice:` as the scheme; drop it whenever `@` appears.
  if (raw.includes('@')) return '<credentials-redacted>';
  const scheme = /^[a-z][a-z0-9+.-]*:/i.exec(raw)?.[0] ?? '';
  return `${scheme}<unparseable, ${String(raw.length)} characters>`;
}

/** Redacts userinfo, query and fragment from a proxy URL before placing it in an error. */
function redactProxyUrlForError(raw: string): string {
  if (raw.includes('@')) return '<credentials-redacted>';
  try {
    return redactedEndpoint(new URL(raw));
  } catch {
    return unparseableUrlSummary(raw);
  }
}

function resolveOptionalString(option: string, raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    throw new NexusConfigError(option, typeof raw, 'must be a string');
  }
  const trimmed = raw.trim();
  return trimmed === '' ? undefined : trimmed;
}

function resolveOptionalEnvString(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed === '' ? undefined : trimmed;
}

function resolveProxyPort(
  fromConfig: unknown,
  env: Readonly<Record<string, string | undefined>>,
): number {
  if (fromConfig !== undefined) {
    if (
      typeof fromConfig !== 'number' ||
      !Number.isFinite(fromConfig) ||
      !Number.isInteger(fromConfig) ||
      fromConfig < 1 ||
      fromConfig > 65_535
    ) {
      throw new NexusConfigError('proxyPort', fromConfig, 'must be an integer in 1..65535');
    }
    return fromConfig;
  }
  const fromEnv = resolveOptionalEnvString(env[PROXY_PORT_ENV]);
  if (fromEnv === undefined) return DEFAULT_PROXY_PORT;
  if (!/^\d+$/.test(fromEnv)) {
    throw new NexusConfigError(PROXY_PORT_ENV, fromEnv, 'must be an integer in 1..65535');
  }
  const port = Number(fromEnv);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new NexusConfigError(PROXY_PORT_ENV, fromEnv, 'must be an integer in 1..65535');
  }
  return port;
}

function resolveClosedNetworkFlag(
  fromConfig: unknown,
  env: Readonly<Record<string, string | undefined>>,
): { fromConfig: boolean | undefined; fromEnv: boolean | undefined } {
  let configFlag: boolean | undefined;
  if (fromConfig !== undefined) {
    if (typeof fromConfig !== 'boolean') {
      throw new NexusConfigError('closedNetwork', fromConfig, 'must be a boolean');
    }
    configFlag = fromConfig;
  }
  let envFlag: boolean | undefined;
  const rawEnv = resolveOptionalEnvString(env[CLOSED_NETWORK_ENV]);
  if (rawEnv !== undefined) {
    const normalized = rawEnv.toLowerCase();
    if (normalized === 'true' || normalized === '1') {
      envFlag = true;
    } else if (normalized === 'false' || normalized === '0') {
      envFlag = false;
    } else {
      throw new NexusConfigError(
        CLOSED_NETWORK_ENV,
        rawEnv,
        'must be a boolean ("true", "false", "1", or "0")',
      );
    }
  }
  return { fromConfig: configFlag, fromEnv: envFlag };
}

function parseProxyUrl(raw: string, source: string): URL {
  if (raw.includes('@')) {
    throw new NexusConfigError(
      source,
      '<credentials-redacted>',
      'must not carry credentials (userinfo is not allowed)',
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new NexusConfigError(source, unparseableUrlSummary(raw), 'is not a valid URL');
  }
  const shown = redactedEndpoint(parsed);
  if (parsed.username !== '' || parsed.password !== '') {
    throw new NexusConfigError(
      source,
      '<credentials-redacted>',
      'must not carry credentials (userinfo is not allowed)',
    );
  }
  if (parsed.protocol !== 'http:') {
    throw new NexusConfigError(
      source,
      shown,
      'must use http:// (https:// proxy URLs are not supported)',
    );
  }
  if (parsed.hostname === '' || parsed.host === '') {
    throw new NexusConfigError(source, shown, 'must include a non-empty host');
  }
  if (parsed.search !== '' || raw.includes('?')) {
    throw new NexusConfigError(source, shown, 'must not carry a query string');
  }
  if (parsed.hash !== '' || raw.includes('#')) {
    throw new NexusConfigError(source, shown, 'must not carry a fragment');
  }
  if (parsed.pathname !== '' && parsed.pathname !== '/') {
    throw new NexusConfigError(source, shown, 'must not carry a path');
  }
  return parsed;
}

/**
 * Resolves closed-network proxy settings using strict per-field precedence:
 * explicit config > env var; `proxyPort` is always validated even when disabled.
 */
function resolveProxyUrl(
  config: NexusConfig,
  env: Readonly<Record<string, string | undefined>>,
): URL | undefined {
  const effectivePort = resolveProxyPort(config.proxyPort, env);
  const { fromConfig: configClosedNetwork, fromEnv: envClosedNetwork } = resolveClosedNetworkFlag(
    config.closedNetwork,
    env,
  );
  const configProxyUrl = resolveOptionalString('proxyUrl', config.proxyUrl);
  const envProxyUrl = resolveOptionalEnvString(env[PROXY_URL_ENV]);

  if (configProxyUrl !== undefined && configClosedNetwork === false) {
    throw new NexusConfigError(
      'proxyUrl',
      redactProxyUrlForError(configProxyUrl),
      'cannot be set when closedNetwork is false',
    );
  }
  if (configClosedNetwork === false) {
    return undefined;
  }
  if (configProxyUrl !== undefined) {
    return parseProxyUrl(configProxyUrl, 'proxyUrl');
  }
  if (envProxyUrl !== undefined) {
    return parseProxyUrl(envProxyUrl, PROXY_URL_ENV);
  }
  if (configClosedNetwork ?? envClosedNetwork ?? false) {
    return new URL(`http://127.0.0.1:${String(effectivePort)}`);
  }
  return undefined;
}

function readCaFileBounded(filePath: string, source: string): string {
  let fd: number;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NONBLOCK);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new NexusConfigError(source, filePath, `could not be opened: ${detail}`);
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new NexusConfigError(source, filePath, 'must be a regular file');
    }
    if (stat.size > MAX_CA_CERT_BYTES) {
      throw new NexusConfigError(
        source,
        filePath,
        `must not exceed ${String(MAX_CA_CERT_BYTES)} bytes`,
      );
    }
    const buffer = Buffer.alloc(MAX_CA_CERT_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const bytesRead = fs.readSync(fd, buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > MAX_CA_CERT_BYTES) {
      throw new NexusConfigError(
        source,
        filePath,
        `must not exceed ${String(MAX_CA_CERT_BYTES)} bytes`,
      );
    }
    return buffer.subarray(0, length).toString('utf8');
  } catch (err) {
    if (err instanceof NexusConfigError) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    throw new NexusConfigError(source, filePath, `could not be read: ${detail}`);
  } finally {
    fs.closeSync(fd);
  }
}

function parsePemCertificates(text: string, filePath: string, source: string): string[] {
  const certs: string[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const begin = text.indexOf(PEM_CERT_BEGIN, cursor);
    if (begin === -1) break;
    const end = text.indexOf(PEM_CERT_END, begin + PEM_CERT_BEGIN.length);
    if (end === -1) {
      throw new NexusConfigError(source, filePath, 'contains an unclosed PEM certificate block');
    }
    const nestedBegin = text.indexOf(PEM_CERT_BEGIN, begin + PEM_CERT_BEGIN.length);
    if (nestedBegin !== -1 && nestedBegin < end) {
      throw new NexusConfigError(source, filePath, 'contains a malformed PEM certificate block');
    }
    const pem = text.slice(begin, end + PEM_CERT_END.length);
    try {
      // Validates DER/X.509 structure eagerly so corrupt certs fail at startup.
      new crypto.X509Certificate(pem);
    } catch {
      throw new NexusConfigError(source, filePath, 'contains an invalid PEM X.509 certificate');
    }
    certs.push(pem);
    cursor = end + PEM_CERT_END.length;
  }
  if (certs.length === 0) {
    throw new NexusConfigError(
      source,
      filePath,
      'must contain at least one valid PEM X.509 certificate',
    );
  }
  return certs;
}

function resolveCaBundle(
  config: NexusConfig,
  env: Readonly<Record<string, string | undefined>>,
): readonly string[] | undefined {
  const fromConfig = resolveOptionalString('caCertFile', config.caCertFile);
  const fromEnv = resolveOptionalEnvString(env[CA_CERT_ENV]);
  const filePath = fromConfig ?? fromEnv;
  if (filePath === undefined) return undefined;
  const source = fromConfig !== undefined ? 'caCertFile' : CA_CERT_ENV;

  const text = readCaFileBounded(filePath, source);
  const customCerts = parsePemCertificates(text, filePath, source);
  // `getCACertificates` exists from Node 22.15+ and preserves NODE_EXTRA_CA_CERTS / --use-system-ca.
  const getCACertificates = (
    tls as {
      getCACertificates?: (type?: 'default' | 'system' | 'bundled' | 'extra') => string[];
    }
  ).getCACertificates;
  const baseCerts =
    typeof getCACertificates === 'function'
      ? getCACertificates('default')
      : tls.rootCertificates;
  return [...baseCerts, ...customCerts];
}
