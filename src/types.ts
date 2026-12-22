import type { NexusLogger } from './logger';
import type { StreamObserver } from './observer';
import type { WIFConfig } from './wif';

export interface NexusConfig {
  /**
   * Service-specific API key (`wxs_…` or `wxp_…`).
   * Required unless `wif.enabled` is true.
   */
  apiKey?: string;

  /**
   * Full service endpoint URL, e.g. `https://<slug>.westyx.dev`. When omitted, the
   * `WESTYX_SERVICE_ENDPOINT` environment variable is used, so the same code can run
   * against any environment.
   */
  endpoint?: string;

  /**
   * Local cache TTL in milliseconds - the background refresh interval. Defaults to
   * 60 000 ms. Must be at least 1 000 ms; `0` and negative values are rejected
   * rather than treated as "use the default".
   */
  ttl?: number;

  /**
   * Optional Workload Identity Federation config. When `enabled`, the SDK
   * exchanges a workload OIDC token for a Nexus session JWT and uses
   * `Authorization: Bearer` on subsequent calls. See `WIFConfig`.
   */
  wif?: WIFConfig;

  /**
   * Optional structured callback observer for SSE lifecycle events. When
   * unset the SDK uses `NOOP_STREAM_OBSERVER` at zero overhead. See
   * `StreamObserver`.
   */
  streamObserver?: StreamObserver;

  /**
   * Optional structured logger. Receives the SDK's diagnostics: sync outcomes,
   * stream lifecycle, WIF session refreshes, background failures, and the startup
   * summary. When unset, warnings and errors surface as Node process warnings and
   * debug and info records go to `util.debuglog`, shown with
   * `NODE_DEBUG=westyx-nexus`; `WESTYX_NEXUS_LOG_STARTUP=1` writes only the startup
   * summary to standard error. See `NexusLogger` for adapters.
   */
  logger?: NexusLogger;

  /**
   * After MAX_STREAM_ERRORS consecutive SSE failures (or a 429 with no
   * Retry-After), the SDK schedules an SSE reconnect attempt on this schedule.
   * Unit: minutes. Every entry must be at least 1.
   * - `undefined` (default): [5, 10, 20, 40, 60] minutes
   * - `number` e.g. `10`: fixed 10-minute interval
   * - `number[]` e.g. `[1, 2, 5]`: custom schedule; stays at last value
   */
  sseReconnectCooldown?: number | number[];

  /**
   * How long the SSE connection may deliver nothing - not even a keepalive - before
   * the SDK treats it as dead and reconnects. Milliseconds; defaults to 90 000.
   *
   * This is what detects a connection that has been silently dropped by a load
   * balancer or left open by a wedged server: such a connection is
   * indistinguishable from a healthy one at the socket level, so without a deadline
   * the SDK would report `connected` indefinitely while receiving nothing. The
   * backend sends a keepalive every 30 s, so keep this comfortably above that.
   */
  streamIdleTimeout?: number;

  /**
   * Deadline for establishing a connection - DNS, TCP, and the TLS handshake.
   * Milliseconds; defaults to 10 000.
   */
  connectTimeout?: number;

  /**
   * Socket-inactivity deadline for request/response calls. Milliseconds; defaults
   * to 30 000. Does not apply to the SSE stream, which uses `streamIdleTimeout`.
   */
  requestTimeout?: number;

  /**
   * Whether the client logs, as a warning, each resource the server reports it did
   * not deliver - a secret that has no value yet, a config whose secret reference
   * does not resolve. Defaults to `true`. Each omission is logged once, when it
   * first appears; `getSyncErrors()` returns the current list either way.
   */
  logSyncErrors?: boolean;

  /**
   * Enables closed-network mode, routing Nexus API/SSE traffic through an HTTP/1.1
   * CONNECT proxy at `http://127.0.0.1:<proxyPort>` unless `proxyUrl` (or
   * `WESTYX_PROXY_URL`) resolves. Overrides `WESTYX_CLOSED_NETWORK`. Explicit
   * `false` disables the proxy even if proxy env vars are set.
   */
  closedNetwork?: boolean;

  /**
   * Loopback proxy port used when closed-network mode is enabled without an
   * explicit `proxyUrl`. Overrides `WESTYX_PROXY_PORT`; defaults to `24790`.
   * Must be an integer in `1..65535` (validated even when the proxy is disabled).
   */
  proxyPort?: number;

  /**
   * Explicit HTTP/1.1 CONNECT proxy URL (e.g. `http://wxnet-sidecar:24790`).
   * Overrides `WESTYX_PROXY_URL` and implicitly enables proxy mode. Must use
   * `http://` only, with no userinfo, query, fragment, or non-root path.
   */
  proxyUrl?: string;

  /**
   * Path to a PEM file containing one or more custom Root CA certificates used
   * to augment the default root trust store for Nexus HTTPS connections.
   * Overrides `WESTYX_CA_CERT`. Usable standalone without proxy mode.
   */
  caCertFile?: string;
}

export interface ConfigEntry {
  /**
   * The decoded value. An integer beyond 2^53 arrives as a `bigint`, because a
   * JavaScript `number` cannot hold it exactly.
   */
  value: unknown;
  source: string;
}

export interface SecretEntry {
  value: string;
  version: number;
  type: 'text' | 'file';
  source: string;
}

export interface FlagEntry {
  is_active: boolean;
  source: string;
}

export interface SyncResponse {
  synced_at: string;
  /** `sk`, `pk`, or `wif` for a WIF session on a backend service. */
  key_type: string;
  service_kind?: string;
  configs: Record<string, ConfigEntry>;
  secrets?: Record<string, SecretEntry>;
  flags: Record<string, FlagEntry>;
}

/**
 * The `/v1/sync` payload exactly as it arrives. The server omits `configs`,
 * `secrets` and `flags` when the service has none, so only this shape is safe
 * to read a freshly parsed response through; `SyncResponse` is the normalised
 * snapshot the cache holds.
 */
export interface RawSyncResponse extends Omit<SyncResponse, 'configs' | 'flags'> {
  configs?: Record<string, ConfigEntry>;
  flags?: Record<string, FlagEntry>;
  /** What the server did not deliver. Read through `readSyncErrors`, never directly. */
  errors?: unknown;
}

export interface EvaluateFlagsResponse {
  flags: Record<string, boolean>;
}

export interface EvaluateABResponse {
  results: Record<string, boolean>;
}

export type StreamStatus = 'connected' | 'fallback' | 'disconnected';
