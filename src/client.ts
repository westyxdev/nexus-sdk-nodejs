import { newSyncErrors, readSyncErrors, type SyncError } from './sync-errors';
import { Cache } from './cache';
import type { ResolvedConfig } from './config';
import { MAX_RESPONSE_BYTES, resolveConfig } from './config';
import {
  NexusClientClosedError,
  NexusError,
  NexusInitError,
  NexusPublicKeyError,
  NexusQuarantinedError,
  NexusSecretNotFoundError,
  NexusServiceKindMismatchError,
  NexusServiceLockedError,
  NexusSessionExpiredError,
  NexusWIFNotConfiguredError,
  NexusWIFTokenExchangeFailedError,
} from './errors';
import { FileSecretManager } from './file-secrets';
import type { HttpResponse, NexusAgents } from './http';
import {
  agentFor,
  createAgents,
  destroyAgents,
  httpRequest,
  isSuccess,
  mapErrorResponse,
} from './http';
import { parseJsonLossless, stringifyLossless } from './json';
import { parseEvaluateAB, parseEvaluateFlags, parseSyncResponse } from './sync-schema';
import type { NexusLogger } from './logger';
import {
  LOG_COMPONENT_CLIENT,
  LOG_COMPONENT_STREAM,
  LOG_COMPONENT_WIF,
  LOG_STARTUP_ENV,
  componentLogger,
  startupLine,
  startupNames,
} from './logger';
import { ObserverDispatcher } from './observer';
import { StreamManager } from './stream';
import { clampTimerDelay } from './timers';
import { SDK_HEADER, SDK_HEADER_VALUE } from './version';
import type { NexusConfig, StreamStatus, SyncResponse } from './types';
import type { Session } from './session';
import { SESSION_REFRESH_WINDOW_MS, sessionExpiringSoon } from './session';
import type {
  ExchangeContext,
  TokenExchangeResponse,
  WIFCredential,
  WIFProviderReported,
} from './wif';
import { assertHeaderSafe, exchangeRequestBody, resolveWIFCredential } from './wif';
import { HaltState, type HaltReason } from './halt';
import { currentTiming, type SdkTiming } from './timing';

/** Poll interval used while the SSE stream is delivering events. */
const SSE_POLL_INTERVAL = 60_000;

/** Holds that also close the stream: nothing the stream receives can matter until they lapse. */
const HOLDS_THAT_CLOSE_THE_STREAM: ReadonlySet<HaltReason> = new Set([
  'unauthorized',
  'not_found',
  'tenant_deleted',
  'service_locked',
  'quarantined',
]);

const KEY_TYPE_PK = 'pk';
const KEY_TYPE_SK = 'sk';
const PUBLIC_KEY_PREFIX = 'wxp_';
const SERVICE_KIND_FRONTEND = 'frontend';

export { isLoopbackHost } from './config';

/** Per-call options. `signal` cancels the call; it rejects with the signal's `reason`. */
export interface CallOptions {
  readonly signal?: AbortSignal;
}

/** What `onChange` reports: the ETag of the snapshot just applied (`null` when the server sent none). */
export interface SnapshotChange {
  readonly etag: string | null;
}

/** The classified API key: secret, public, or none when WIF supplies the credential. */
export type KeyType = 'sk' | 'pk' | '';

/** `''` when WIF supplies the credential and there is no key to classify. */
function detectKeyType(apiKey: string): KeyType {
  if (apiKey === '') return '';
  return apiKey.startsWith(PUBLIC_KEY_PREFIX) ? KEY_TYPE_PK : KEY_TYPE_SK;
}

export class NexusClient {
  // `#` fields, not TypeScript `private`: the latter is erased at compile time, so
  // these would be enumerable own properties that `util.inspect`, `console.log` and
  // `JSON.stringify` all walk. A `#` field is invisible to every one of them.
  readonly #cache = new Cache();
  readonly #config: ResolvedConfig;
  #session: Session | null = null;
  /** Aborted by `close()`: every request in flight rejects with `NexusClientClosedError`. */
  readonly #lifetime = new AbortController();
  #closing: Promise<void> | null = null;
  readonly #changeListeners = new Set<(change: SnapshotChange) => void>();

  private readonly fileSecrets: FileSecretManager;
  private readonly stream: StreamManager;
  private readonly agents: NexusAgents;
  private readonly logger: NexusLogger;
  private readonly wifLogger: NexusLogger;
  private readonly observer: ObserverDispatcher;
  private readonly _keyType: KeyType;

  private readonly wifCredential: WIFCredential | null;
  private readonly wifProvider: WIFProviderReported;
  private sessionRefresh: Promise<void> | null = null;
  private lastAuthExpiringRefresh = Number.NEGATIVE_INFINITY;

  private pollInterval: number;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  /** At most one sync runs at a time; at most one more is remembered behind it. */
  private syncInFlight: Promise<void> | null = null;
  private syncQueued = false;

  // Every hold the backend imposed, shared with the stream (see `HaltState`).
  private readonly halt: HaltState;
  private readonly timing: SdkTiming;
  private haltTimer: ReturnType<typeof setTimeout> | null = null;
  // Whether the application wants the stream: create() and connectStream() set it.
  private streamWanted = false;

  // What the last sync said it did not deliver.
  #syncErrors: readonly SyncError[] = [];

  private constructor(
    config: ResolvedConfig,
    wifCredential: WIFCredential | null,
    wifProvider: WIFProviderReported,
  ) {
    this.#config = config;
    this.logger = componentLogger(config.logger, LOG_COMPONENT_CLIENT);
    this.wifLogger = componentLogger(config.logger, LOG_COMPONENT_WIF);
    this.observer = new ObserverDispatcher(config.observer, config.logger);
    this._keyType = detectKeyType(config.apiKey);
    this.pollInterval = config.ttlMs;
    this.wifCredential = wifCredential;
    this.wifProvider = wifProvider;

    this.timing = currentTiming();
    this.halt = new HaltState(this.timing);
    this.halt.onChange((reason) => {
      this.onHaltChange(reason);
    });
    this.agents = createAgents({
      useEnvProxy: config.useEnvProxy,
      proxyUrl: config.proxyUrl,
      ca: config.ca,
      connectTimeoutMs: config.connectTimeoutMs,
    });
    this.fileSecrets = new FileSecretManager(this.logger);
    this.stream = new StreamManager({
      endpoint: config.endpoint,
      observer: this.observer,
      logger: componentLogger(config.logger, LOG_COMPONENT_STREAM),
      authHeaders: () => this.authHeaders(),
      onSync: () => {
        void this.backgroundSync();
      },
      onAuthExpiring: () => {
        this.triggerSessionRefresh();
      },
      ...(wifCredential === null ? {} : { onUnauthorized: () => this.forceSessionRefresh() }),
      halt: this.halt,
      timing: this.timing,
      agents: this.agents.stream,
      pollingScheduleMs: config.pollingScheduleMs,
      idleTimeoutMs: config.streamIdleTimeoutMs,
      connectTimeoutMs: config.connectTimeoutMs,
      onStatusChange: (status) => {
        // While events drive freshness the safety-net poll can slow down; without the
        // stream the poll is the only refresh, so it returns to the configured TTL.
        const interval =
          status === 'connected'
            ? Math.max(SSE_POLL_INTERVAL, this.#config.ttlMs)
            : this.#config.ttlMs;
        if (interval === this.pollInterval) return;
        this.pollInterval = interval;
        if (!this.closed) this.reschedulePoll();
      },
    });
  }

  /**
   * Creates a NexusClient and performs the initial blocking sync.
   *
   * @throws {NexusConfigError} when an option is missing, malformed, or out of
   *         range. Every option is validated here rather than coerced at the point
   *         of use, so a mistake is reported to the caller who can fix it.
   * @throws {NexusInitError} when the initial sync fails for any reason.
   *         The `cause` property carries the underlying error
   *         (often `NexusUnauthorizedError`, a transport-level error, or
   *         `NexusWIFTokenExchangeFailedError` when WIF is enabled).
   */
  static async create(config: NexusConfig, opts: CallOptions = {}): Promise<NexusClient> {
    const { signal } = opts;
    if (signal?.aborted === true) throw abortReason(signal);
    const resolved = resolveConfig(config);
    // Resolve the WIF credential up front. Auto-detection probes the environment
    // (token files, metadata servers, the developer credentials file), so this is
    // async.
    const [wifCredential, wifProvider] = await resolveWIFCredential(resolved.wif, {
      serverId: resolved.endpointUrl.host,
      endpointOrigin: resolved.endpointUrl.origin,
      logger: componentLogger(resolved.logger, LOG_COMPONENT_WIF),
    });
    const client = new NexusClient(resolved, wifCredential, wifProvider);
    // Aborting create() closes the half-built client, which aborts its requests.
    const onAbort = (): void => {
      client.close().catch(() => undefined);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      if (signal !== undefined && isAborted(signal)) throw abortReason(signal);
      // When WIF is enabled, obtain a session before the initial sync.
      if (client.wifCredential !== null) await client.refreshSession();
      await client.doSync();
    } catch (err) {
      // The constructor already created a private directory and connection pools;
      // without this the failure would leak both on every unsuccessful create().
      await client.close();
      if (signal !== undefined && isAborted(signal)) throw abortReason(signal);
      throw new NexusInitError(err);
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    client.reportStartup();
    client.schedulePoll();
    client.streamWanted = true;
    client.stream.connect();
    return client;
  }

  // ── Read API ──────────────────────────────────────────────────────────────

  /**
   * Returns a config value.
   *
   * An integer too large for a JavaScript `number` to hold exactly - beyond
   * 2^53 - is returned as a `bigint` rather than as a silently different number.
   * Every other value has the type `JSON.parse` would give it. Use
   * `getConfigRaw` when you need the JSON text itself.
   */
  getConfig(key: string): unknown {
    return this.#cache.get()?.configs[key]?.value;
  }

  /**
   * Returns a config value as JSON text, exactly as the SDK holds it, or
   * `undefined` when the key is absent.
   *
   * This is the escape hatch for a value that needs a numeric type the SDK does not
   * choose for you - a decimal library, for instance. Integers of any magnitude are
   * exact here; a fractional literal carrying more precision than a double can hold
   * is already rounded by then, so store such values as strings if you need them
   * digit-for-digit.
   */
  getConfigRaw(key: string): string | undefined {
    const entry = this.#cache.get()?.configs[key];
    return entry === undefined ? undefined : stringifyLossless(entry.value);
  }

  getFlag(key: string, defaultValue = false): boolean {
    const entry = this.#cache.get()?.flags[key];
    return entry === undefined ? defaultValue : entry.is_active;
  }

  /**
   * Reports whether a flag exists in the current snapshot - distinguishing "absent"
   * from "present and false", which `getFlag` cannot since both return `false`.
   */
  hasFlag(key: string): boolean {
    return this.#cache.get()?.flags[key] !== undefined;
  }

  /**
   * Returns the plaintext value of a text-type secret.
   *
   * @throws {NexusPublicKeyError} when the key is public - a `wxp_` prefix, or the
   *         backend reporting `key_type: 'pk'`.
   * @throws {NexusServiceKindMismatchError} when the service's kind is `"frontend"`.
   * @throws {NexusSecretNotFoundError} when the key is absent from the cache,
   *         or when the entry is a file-type secret (use `getSecretFilePath` for those).
   */
  getSecret(key: string): string {
    this.assertSecretsAvailable();
    const entry = this.#cache.get()?.secrets?.[key];
    if (entry === undefined || entry.type === 'file') throw new NexusSecretNotFoundError(key);
    return entry.value;
  }

  /**
   * Returns the filesystem path of a file-type secret, or `undefined` if
   * the key does not exist or is a text-type secret.
   *
   * The file is created `0600` inside a private directory belonging to this client
   * instance, so two clients holding the same secret never share one file.
   *
   * @throws {NexusPublicKeyError} when the key is public - a `wxp_` prefix, or the
   *         backend reporting `key_type: 'pk'`.
   * @throws {NexusServiceKindMismatchError} when the service's kind is `"frontend"`.
   */
  getSecretFilePath(key: string): string | undefined {
    this.assertSecretsAvailable();
    const entry = this.#cache.get()?.secrets?.[key];
    if (entry?.type !== 'file') return undefined;
    return this.fileSecrets.getPath(key);
  }

  getAllConfigs(): Record<string, unknown> {
    const configs = this.#cache.get()?.configs ?? {};
    return Object.fromEntries(Object.entries(configs).map(([key, entry]) => [key, entry.value]));
  }

  /**
   * What the last sync reported it did not deliver: a secret that has no value
   * yet (`secret_not_set`), a config whose secret reference does not resolve
   * (`config_unresolved_secret`). Empty when everything was delivered. Such a
   * secret or config reads as absent - `getSecret` throws
   * `NexusSecretNotFoundError`, `getConfig` returns `undefined` - and this is
   * where the reason is.
   */
  getSyncErrors(): readonly SyncError[] {
    return this.#syncErrors;
  }

  getAllFlags(): Record<string, boolean> {
    const flags = this.#cache.get()?.flags ?? {};
    return Object.fromEntries(Object.entries(flags).map(([key, entry]) => [key, entry.is_active]));
  }

  /**
   * Public if the key's prefix says so, or if the backend's `key_type` does.
   *
   * Either signal is enough, because the guard refuses: a key that is public
   * without carrying the `wxp_` prefix would otherwise pass a prefix-only check,
   * leaving the server as the only thing standing between it and a secret.
   */
  private isPublicKey(): boolean {
    return this._keyType === KEY_TYPE_PK || this.#cache.get()?.key_type === KEY_TYPE_PK;
  }

  /** The one guard every secret path goes through, read and write alike. */
  private assertSecretsAvailable(): void {
    if (this.isPublicKey()) throw new NexusPublicKeyError();
    // `kind`, not the snapshot alone: a WIF session can report the kind before any sync does.
    if (this.kind === SERVICE_KIND_FRONTEND) throw new NexusServiceKindMismatchError();
  }

  // ── Write API ─────────────────────────────────────────────────────────────

  /**
   * Creates or updates a text-type secret.
   *
   * @throws {NexusPublicKeyError} when the key is public - a `wxp_` prefix, or the
   *         backend reporting `key_type: 'pk'`.
   * @throws {NexusUnauthorizedError} on HTTP 401.
   * @throws {NexusBillingError} on HTTP 402.
   * @throws {NexusQuarantinedError} on a quarantine HTTP 429.
   * @throws {NexusRateLimitedError} on any other HTTP 429.
   * @throws {NexusEnvironmentDisabledError} when the environment is switched off.
   * @throws {NexusApiError} on any other non-2xx response, with its `status` and `code`.
   */
  async setSecret(key: string, value: string, opts: CallOptions = {}): Promise<void> {
    assertSecretKey('setSecret', key);
    this.assertSecretsAvailable();
    const res = await this.authedRequest(
      'POST',
      '/v1/secrets',
      JSON.stringify({ key, value, type: 'text' }),
      {},
      opts,
    );
    this.assertSuccess('setSecret', res);
  }

  /**
   * Deletes all versions of a secret by key.
   *
   * @throws {NexusPublicKeyError} when the key is public - a `wxp_` prefix, or the
   *         backend reporting `key_type: 'pk'`.
   * @throws {NexusNotFoundError} on HTTP 404.
   * @throws {NexusError} and its subclasses as `setSecret` does.
   */
  async deleteSecret(key: string, opts: CallOptions = {}): Promise<void> {
    assertSecretKey('deleteSecret', key);
    this.assertSecretsAvailable();
    const res = await this.authedRequest(
      'DELETE',
      `/v1/secrets/${encodeURIComponent(key)}`,
      undefined,
      {},
      opts,
    );
    this.assertSuccess('deleteSecret', res);
  }

  /**
   * Deletes a specific version of a secret.
   *
   * @throws {NexusPublicKeyError} when the key is public - a `wxp_` prefix, or the
   *         backend reporting `key_type: 'pk'`.
   * @throws {NexusNotFoundError} on HTTP 404.
   * @throws {NexusError} and its subclasses as `setSecret` does.
   */
  async deleteSecretVersion(key: string, version: number, opts: CallOptions = {}): Promise<void> {
    assertSecretKey('deleteSecretVersion', key);
    if (!Number.isSafeInteger(version) || version < 1) {
      throw new RangeError(
        `nexus: deleteSecretVersion "version" must be a positive integer (got ${String(version)})`,
      );
    }
    this.assertSecretsAvailable();
    const res = await this.authedRequest(
      'DELETE',
      `/v1/secrets/${encodeURIComponent(key)}?version=${String(version)}`,
      undefined,
      {},
      opts,
    );
    this.assertSuccess('deleteSecretVersion', res);
  }

  // ── Metadata ──────────────────────────────────────────────────────────────

  /**
   * The key type: `'sk'`, `'pk'`, or `''` when WIF supplies the credential and
   * there is no key to classify. Once a snapshot exists the backend's own
   * classification is honoured, so this is not merely the prefix.
   */
  get keyType(): KeyType {
    // WIF has no key; the backend reports `pk` for a session on a frontend service.
    if (this._keyType === '') return this.#cache.get()?.key_type === KEY_TYPE_PK ? KEY_TYPE_PK : '';
    return this.isPublicKey() ? KEY_TYPE_PK : KEY_TYPE_SK;
  }

  /**
   * The service kind reported by the backend: `"frontend"`, `"backend"`,
   * or `''` if not yet known. Available after the first successful sync
   * (or token exchange when WIF is enabled).
   */
  get kind(): string {
    return this.#cache.get()?.service_kind ?? this.#session?.serviceKind ?? '';
  }

  /** The timestamp of the last successful sync, or `null` before the first one completes. */
  get syncedAt(): Date | null {
    const at = this.#cache.get()?.synced_at;
    return at === undefined ? null : new Date(at);
  }

  /**
   * `true` after the most recent sync attempt returned 402 Payment Required.
   * While `true` the SDK throttles its background refresh and keeps serving the
   * last cached snapshot. Cleared automatically as soon as any sync succeeds.
   */
  get billingOverdue(): boolean {
    return this.halt.isHeld('billing_overdue');
  }

  /**
   * Why background work (TTL refresh and the stream) is on hold, or `null`. A
   * permanent refusal (`unauthorized`, `not_found`, `tenant_deleted`), a billing
   * hold or a switched-off environment is retried every five minutes; a quarantine
   * lapses at its expiry; `service_locked` lasts until an explicit `refresh()`
   * succeeds. Explicit calls still reach the server, except during a quarantine or
   * lockdown, which refuse them without sending.
   */
  get haltReason(): HaltReason | null {
    return this.halt.blocking();
  }

  /** `true` while the SSE stream is connected and delivering events. */
  get streamConnected(): boolean {
    return this.stream.connected;
  }

  get streamStatus(): StreamStatus {
    return this.stream.status;
  }

  /**
   * What `console.log` and `util.inspect` render for a client.
   *
   * `Symbol.for(...)` rather than an import of `util.inspect.custom`, which is the
   * spelling Node's own documentation recommends so the class stays portable to a
   * bundle with no `util`. The rendering carries no credential material at all -
   * not a prefix, not a length - because a redaction that reveals a shape is still
   * a disclosure.
   */
  [Symbol.for('nodejs.util.inspect.custom')](): string {
    const snapshot = this.#cache.get();
    const fields = [
      `endpoint=${this.#config.endpoint}`,
      `keyType=${this.keyType === '' ? 'none' : this.keyType}`,
      `wif=${this.wifProvider === '' ? 'disabled' : this.wifProvider}`,
      `configs=${String(Object.keys(snapshot?.configs ?? {}).length)}`,
      `flags=${String(Object.keys(snapshot?.flags ?? {}).length)}`,
      `secrets=${String(Object.keys(snapshot?.secrets ?? {}).length)}`,
      `closed=${String(this.closed)}`,
    ];
    return `NexusClient { ${fields.join(', ')} }`;
  }

  /**
   * Calls `listener` after every sync that delivered a new snapshot (not after a
   * `304`), with the new ETag. A listener that throws is logged and does not stop
   * the others. Returns the function that removes it.
   */
  onChange(listener: (change: SnapshotChange) => void): () => void {
    this.#changeListeners.add(listener);
    return () => {
      this.#changeListeners.delete(listener);
    };
  }

  // ── Remote evaluation ─────────────────────────────────────────────────────

  async evaluateFlags(keys: string[], opts: CallOptions = {}): Promise<Record<string, boolean>> {
    const res = await this.authedRequest('POST', '/v1/flags/evaluate', JSON.stringify({ keys }), {}, opts);
    this.assertSuccess('evaluateFlags', res);
    return parseEvaluateFlags(res.body);
  }

  async evaluateAB(
    keys: string[],
    userId: string,
    attributes?: Record<string, string>,
    opts: CallOptions = {},
  ): Promise<Record<string, boolean>> {
    const res = await this.authedRequest(
      'POST',
      '/v1/flags/evaluate-ab',
      JSON.stringify({ keys, user_id: userId, attributes }),
      {},
      opts,
    );
    this.assertSuccess('evaluateAB', res, { abAddon: true });
    const { results, missing } = parseEvaluateAB(res.body);
    if (missing.length > 0) this.logger.debug('nexus: evaluate-ab did not know some keys', { missing: missing.length });
    return results;
  }

  // ── Stream ────────────────────────────────────────────────────────────────

  connectStream(): void {
    this.assertOpen();
    this.streamWanted = true;
    this.stream.connect();
  }

  disconnectStream(): void {
    this.streamWanted = false;
    this.stream.disconnect();
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  /**
   * Refreshes the cache now, bypassing the TTL.
   *
   * Errors are thrown rather than logged, since the caller asked for this sync.
   * A sync already in flight is awaited instead of a second one being started.
   *
   * @throws {NexusQuarantinedError} while the service is quarantined - the SDK will
   *         not send a request the backend has told it to stop sending.
   */
  async refresh(opts: CallOptions = {}): Promise<void> {
    this.assertOpen();
    if (opts.signal !== undefined && isAborted(opts.signal)) throw abortReason(opts.signal);
    // The sync may be shared with other callers, so the signal ends this caller's wait, not the sync.
    await abortable(this.refreshNow(), opts.signal);
  }

  private async refreshNow(): Promise<void> {
    const until = this.halt.quarantinedUntil();
    if (until !== null) throw new NexusQuarantinedError('quarantined', until);
    // A sync already running may have started before the change the caller wants
    // to see, so the caller waits for one that starts after this call.
    const inFlight = this.syncInFlight;
    if (inFlight !== null) await inFlight.catch(() => undefined);
    await this.serialisedSync();
  }

  /**
   * Releases every resource the client holds: the SSE connection, the poll timer,
   * the connection pools, the session, and the materialised secret files.
   *
   * Final and idempotent: every caller - concurrent ones included - resolves only
   * once the teardown is complete, so `await client.close()` before exit means no
   * secret file is left on disk. Requests still in flight, including a session
   * refresh, are aborted and reject with `NexusClientClosedError`. A closed client
   * throws `NexusClientClosedError` from any method that would need the resources
   * it has released; reads keep working against the last snapshot, which is what
   * makes shutdown ordering forgiving.
   */
  close(): Promise<void> {
    this.#closing ??= this.teardown();
    return this.#closing;
  }

  /** `await using client = await NexusClient.create(...)` closes it at the end of the scope. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  private async teardown(): Promise<void> {
    this.closed = true;
    this.#lifetime.abort(new NexusClientClosedError());
    this.stream.disconnect();
    this.clearPollTimer();
    this.clearHaltTimer();
    // In-flight work must finish (it is aborted) before files and pools go away.
    await this.syncInFlight?.catch(() => undefined);
    await this.sessionRefresh?.catch(() => undefined);
    this.syncQueued = false;
    this.fileSecrets.cleanup();
    this.#session = null;
    destroyAgents(this.agents);
    this.logger.debug('nexus: client closed');
  }

  private assertOpen(): void {
    if (this.closed) throw new NexusClientClosedError();
  }

  // ── Sync ──────────────────────────────────────────────────────────────────

  /**
   * Runs a sync, coalescing concurrent requests.
   *
   * At most one sync is in flight and at most one is remembered behind it, so a
   * burst of SSE events - a bulk config import emits one per key - collapses into
   * two syncs rather than one per event. Without the guard two responses could also
   * apply out of order and leave the cache holding the older snapshot.
   */
  private serialisedSync(): Promise<void> {
    const inFlight = this.syncInFlight;
    if (inFlight !== null) {
      this.syncQueued = true;
      return inFlight;
    }
    const promise = this.doSync().then(
      () => {
        this.syncInFlight = null;
        this.drainQueuedSync();
      },
      (err: unknown) => {
        // After a failure the next poll or event retries; draining now would retry at once.
        this.syncInFlight = null;
        this.syncQueued = false;
        throw err;
      },
    );
    this.syncInFlight = promise;
    return promise;
  }

  private drainQueuedSync(): void {
    const queued = this.syncQueued;
    this.syncQueued = false;
    if (!queued || this.closed) return;
    void this.backgroundSync();
  }

  /**
   * The background refresh path: every failure is logged and swallowed, because
   * there is no caller to return it to and the cache stays usable.
   */
  private async backgroundSync(): Promise<void> {
    if (this.closed) return;
    const held = this.halt.blocking();
    if (held !== null) {
      this.logger.debug('nexus: background sync skipped, on hold', {
        reason: held,
        retryInMs: Math.max(0, (this.halt.retryAt() ?? Date.now()) - Date.now()),
      });
      return;
    }
    try {
      await this.serialisedSync();
    } catch (err) {
      // close() aborting the sync is the client's own doing, not a failure.
      if (err instanceof NexusClientClosedError) return;
      // A refusal is expected: its hold is recorded and the cache keeps serving.
      if (this.recordServiceHalt(err) !== null) return;
      this.logger.error('nexus: background sync failed', { err });
    }
  }

  /** Reacts to a hold starting, changing or ending - wherever it was learned. */
  private onHaltChange(reason: HaltReason | null): void {
    if (this.closed) return;
    this.clearHaltTimer();
    if (reason === null) {
      this.resumeStream();
      return;
    }
    if (HOLDS_THAT_CLOSE_THE_STREAM.has(reason) && this.stream.status !== 'fallback') {
      this.stream.disconnect();
    }
    this.scheduleHaltTimer(Date.now());
  }

  private onHaltTimer(): void {
    this.haltTimer = null;
    if (this.closed) return;
    // One clock reading for the whole decision: a timer may fire a moment before the
    // hold lapses, and a second reading could see it lapsed and schedule nothing.
    const now = Date.now();
    if (this.halt.blocking(now) === null) {
      this.resumeStream();
      return;
    }
    this.scheduleHaltTimer(now);
  }

  private scheduleHaltTimer(now: number): void {
    this.clearHaltTimer();
    const retryAt = this.halt.retryAt(now);
    if (retryAt === null) return;
    const timer = setTimeout(() => {
      this.onHaltTimer();
    }, clampTimerDelay(Math.max(1, retryAt - now)));
    timer.unref();
    this.haltTimer = timer;
  }

  private resumeStream(): void {
    if (this.streamWanted && !this.closed && !this.stream.connected) this.stream.restart();
  }

  private clearHaltTimer(): void {
    if (this.haltTimer !== null) {
      clearTimeout(this.haltTimer);
      this.haltTimer = null;
    }
  }

  /** The names the first sync delivered, never a value. */
  private reportStartup(): void {
    const snapshot = this.#cache.get();
    const names = {
      configs: startupNames(Object.keys(snapshot?.configs ?? {})),
      secrets: startupNames(Object.keys(snapshot?.secrets ?? {})),
      flags: startupNames(Object.keys(snapshot?.flags ?? {})),
    };
    this.logger.info('nexus: client loaded', names);
    if (!this.#config.loggerSupplied && process.env[LOG_STARTUP_ENV] === '1') {
      process.stderr.write(startupLine(names));
    }
  }

  /**
   * Performs the actual HTTP sync call.
   *
   * @throws {NexusUnauthorizedError} on HTTP 401
   * @throws {NexusBillingError} on HTTP 402 (also sets `billingOverdue`)
   * @throws {NexusQuarantinedError} on a quarantine HTTP 429
   * @throws {NexusEnvironmentDisabledError} when the environment is switched off
   * @throws {NexusApiError} on any other non-2xx / non-304 response
   */
  private async doSync(): Promise<void> {
    const headers: Record<string, string> = {};
    const etag = this.#cache.getEtag();
    if (etag !== null) headers['If-None-Match'] = etag;

    // An explicit refresh is how a lockdown is found to be lifted, so it is sent through holds.
    const res = await this.authedRequest('GET', '/v1/sync', undefined, headers, { allowHeld: true });

    if (res.statusCode === 304) {
      // Nothing changed, but the backend answered - which is a success, and clears
      // any billing halt just as a 200 does.
      this.clearBillingHalt();
      return;
    }
    if (!isSuccess(res.statusCode)) {
      const err = mapErrorResponse('sync', res);
      this.recordServiceHalt(err);
      throw err;
    }

    const { snapshot, errors } = parseSyncResponse(res.body);
    const responseEtag = typeof res.headers.etag === 'string' ? res.headers.etag : null;
    await this.applySync(snapshot, errors, responseEtag);
    this.clearBillingHalt();
  }

  /** Records the hold a refusal carries, logging when one begins; returns its reason or `null`. */
  private recordServiceHalt(err: unknown): HaltReason | null {
    const before = this.halt.blocking();
    const reason = this.halt.record(err);
    if (reason === null) return null;
    if (err instanceof NexusQuarantinedError) this.observer.quarantined(err.reason, err.expiresAt);
    if (reason === 'billing_overdue') {
      this.logger.warn('nexus: sync refused, tenant has overdue invoices', {
        retryInMs: this.timing.haltRetryMs,
      });
    } else if (reason !== before) {
      this.logger.warn(HOLD_MESSAGES[reason], {
        reason,
        ...(Number.isFinite(this.halt.retryAt() ?? Number.NaN)
          ? { retryInMs: Math.max(0, (this.halt.retryAt() ?? 0) - Date.now()) }
          : {}),
      });
    }
    return reason;
  }

  /** Keeps the current omissions and logs the ones the previous sync did not report. */
  private recordSyncErrors(current: readonly SyncError[]): void {
    const fresh = newSyncErrors(this.#syncErrors, current);
    this.#syncErrors = current;
    if (!this.#config.logSyncErrors) return;
    for (const e of fresh) {
      this.logger.warn('nexus: the server did not deliver a resource', {
        code: e.code,
        resourceType: e.resourceType,
        key: e.key,
        ...(e.secret === undefined ? {} : { secret: e.secret }),
        detail: e.detail,
      });
    }
  }

  /** A sync the backend answered clears every halt a refused one set. */
  private clearBillingHalt(): void {
    this.halt.clear();
  }

  /** The only path into the cache; `parseSyncResponse` has normalised and frozen it. */
  private async applySync(snapshot: SyncResponse, errors: unknown, etag: string | null): Promise<void> {
    this.#cache.set(snapshot, etag);
    this.recordSyncErrors(readSyncErrors(errors));

    // Each key's file is independent of every other's, so they are written together.
    const fileEntries = Object.entries(snapshot.secrets ?? {}).filter(([, e]) => e.type === 'file');
    const activeFileKeys = new Set(fileEntries.map(([key]) => key));
    await Promise.all(
      fileEntries.map(async ([key, entry]) => {
        try {
          await this.fileSecrets.write(key, entry.value);
        } catch (err) {
          // A sync finishing during close() writes nothing; that is not a failure.
          if (err instanceof NexusClientClosedError) return;
          // One unwritable secret must not abandon the rest of the snapshot. The key
          // is deliberately absent from the record - it identifies a secret.
          this.logger.error('nexus: materialising a file-type secret failed', { err });
        }
      }),
    );

    // Remove file secrets that are no longer in the snapshot.
    const removed = [...this.fileSecrets.getTrackedKeys()].filter((key) => !activeFileKeys.has(key));
    await Promise.all(removed.map((key) => this.fileSecrets.remove(key)));

    // A snapshot: a listener may subscribe or unsubscribe during the call, and a Set
    // visits what is added while it is being iterated - a re-subscribing listener forever.
    const listeners = Array.from(this.#changeListeners);
    for (const listener of listeners) {
      try {
        listener({ etag });
      } catch (err) {
        this.logger.error('nexus: a change listener threw', { err });
      }
    }

    this.logger.debug('nexus: sync applied', {
      configs: Object.keys(snapshot.configs).length,
      flags: Object.keys(snapshot.flags).length,
      fileSecrets: activeFileKeys.size,
    });
  }

  private schedulePoll(): void {
    if (this.closed) return;
    const timer = setTimeout(() => {
      this.pollTimer = null;
      void this.backgroundSync().finally(() => {
        this.schedulePoll();
      });
    }, clampTimerDelay(this.pollInterval));
    // A background refresh must never be the reason a process refuses to exit.
    timer.unref();
    this.pollTimer = timer;
  }

  private reschedulePoll(): void {
    this.clearPollTimer();
    this.schedulePoll();
  }

  private clearPollTimer(): void {
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  // ── Auth (Bearer if WIF, X-Nexus-API-Key otherwise) ──────────────────────

  /**
   * A failed exchange while the held session is still valid does not fail the
   * request: the session is used until it expires. A credential that is gone or
   * misconfigured fails closed at once.
   */
  private async authHeaders(): Promise<Record<string, string>> {
    if (this.wifCredential === null) return { 'X-Nexus-API-Key': this.#config.apiKey };
    try {
      await this.ensureSessionFresh();
    } catch (err) {
      if (err instanceof NexusWIFNotConfiguredError || err instanceof NexusClientClosedError) throw err;
      // A refusal (lockdown, deleted tenant, switched-off environment) is not a transient
      // exchange failure: the held session must not paper over it.
      if (this.recordServiceHalt(err) !== null) throw err;
      const held = this.#session;
      if (held === null || held.expiresAt <= Date.now()) throw new NexusSessionExpiredError(err);
      this.wifLogger.warn('nexus: WIF session refresh failed, using the current session', {
        err,
        expiresInSeconds: Math.round((held.expiresAt - Date.now()) / 1_000),
      });
    }
    const session = this.#session;
    if (session === null) throw new NexusSessionExpiredError();
    return { Authorization: `Bearer ${session.token}` };
  }

  private async ensureSessionFresh(): Promise<void> {
    if (this.wifCredential === null) return;
    if (!sessionExpiringSoon(this.#session, SESSION_REFRESH_WINDOW_MS)) return;

    const pending = this.sessionRefresh;
    if (pending !== null) {
      await pending;
      return;
    }
    this.sessionRefresh = this.refreshSession().finally(() => {
      this.sessionRefresh = null;
    });
    await this.sessionRefresh;
  }

  private async refreshSession(): Promise<void> {
    const credential = this.wifCredential;
    if (credential === null) return;
    // `.host`: the backend matches the signed X-Nexus-Server-ID against the
    // request's Host, which carries a non-default port.
    const ctx: ExchangeContext = { serverId: this.#config.endpointUrl.host };

    if (credential.kind === 'session') {
      // Already issued - no exchange. The source re-reads its input on every
      // refresh, so a credential renewed while the process runs is picked up
      // without a restart.
      const issued = await credential.session(ctx);
      assertHeaderSafe(issued.token, 'the developer session source returned a token');
      this.#session = {
        token: issued.token,
        expiresAt: issued.expiresAt,
        serviceKind: issued.serviceKind,
        wifProvider: this.wifProvider,
      };
      this.wifLogger.debug('nexus: WIF session loaded', {
        provider: this.wifProvider,
        expiresInSeconds: Math.max(0, Math.round((issued.expiresAt - Date.now()) / 1_000)),
      });
      return;
    }

    // The producer mints a FRESH credential on every call - a signature-based one
    // such as aws_iam has a short validity window.
    const payload = exchangeRequestBody(await credential.payload(ctx));

    const res = await this.request('POST', '/v1/auth/token-exchange', payload, {
      'Content-Type': 'application/json',
    });

    if (!isSuccess(res.statusCode)) {
      const mapped = mapErrorResponse('token-exchange', res);
      throw res.statusCode === 401
        ? mapped
        : new NexusWIFTokenExchangeFailedError(
            `nexus: token-exchange returned HTTP ${String(res.statusCode)}`,
            mapped,
          );
    }

    let decoded: unknown;
    try {
      decoded = parseJsonLossless(res.body);
    } catch (err) {
      throw new NexusWIFTokenExchangeFailedError(
        'nexus: decoding token-exchange response failed',
        err,
      );
    }
    if (decoded === null || typeof decoded !== 'object' || Array.isArray(decoded)) {
      throw new NexusWIFTokenExchangeFailedError('nexus: token-exchange returned no JSON object');
    }
    const body = decoded as Partial<TokenExchangeResponse>;
    if (typeof body.session_token !== 'string' || body.session_token === '') {
      throw new NexusWIFTokenExchangeFailedError(
        'nexus: token-exchange returned an empty session_token',
      );
    }
    if (!/^[\x21-\x7e]+$/.test(body.session_token)) {
      throw new NexusWIFTokenExchangeFailedError(
        'nexus: token-exchange returned a session_token an HTTP header cannot carry',
      );
    }
    const expiresIn = sessionLifetimeSeconds(body.expires_in);
    this.#session = {
      token: body.session_token,
      expiresAt: Date.now() + expiresIn * 1_000,
      serviceKind: body.service_kind ?? '',
      wifProvider: body.wif_provider ?? this.wifProvider,
    };
    this.wifLogger.debug('nexus: WIF session refreshed', {
      provider: this.#session.wifProvider,
      expiresInSeconds: expiresIn,
    });
  }

  /**
   * The SSE `auth_expiring` handler. The backend sends it about five minutes before
   * the session expires, well outside the 60 s refresh window, so the session is
   * replaced unconditionally - at most once a minute - and the stream reopens on
   * the new one; the old stream would otherwise be closed by the backend at expiry.
   */
  private triggerSessionRefresh(): void {
    if (this.wifCredential === null || this.closed) return;
    const now = Date.now();
    if (now - this.lastAuthExpiringRefresh < AUTH_EXPIRING_MIN_INTERVAL_MS) {
      this.wifLogger.debug('nexus: auth_expiring ignored, the session was replaced less than a minute ago');
      return;
    }
    this.lastAuthExpiringRefresh = now;
    void this.forceSessionRefresh()
      .then((renewed) => {
        if (renewed && this.streamWanted && !this.closed) this.stream.restart();
      })
      .catch((err: unknown) => {
        this.wifLogger.error('nexus: reopening the stream on the renewed session failed', { err });
      });
  }

  // ── HTTP ──────────────────────────────────────────────────────────────────

  /** Sends a request carrying the current credentials. */
  private async authedRequest(
    method: string,
    path: string,
    body: string | undefined,
    extraHeaders: Record<string, string> = {},
    opts: { readonly allowHeld?: boolean; readonly signal?: AbortSignal | undefined } = {},
  ): Promise<HttpResponse> {
    this.assertOpen();
    if (opts.signal?.aborted === true) throw abortReason(opts.signal);
    if (opts.allowHeld !== true) this.assertNotHeld(path);
    const headers = await abortable(this.authHeaders(), opts.signal);
    const res = await this.request(method, path, body, { ...extraHeaders, ...headers }, opts.signal);
    // A WIF 401 is first a stale session (a rotated signing key, clock skew): renew once and retry once.
    if (res.statusCode === 401 && this.wifCredential !== null && (await abortable(this.forceSessionRefresh(), opts.signal))) {
      const renewed = await abortable(this.authHeaders(), opts.signal);
      return this.request(method, path, body, { ...extraHeaders, ...renewed }, opts.signal);
    }
    return res;
  }

  /** The backend asked for silence: a quarantine or a lockdown refuses explicit calls without sending. */
  private assertNotHeld(path: string): void {
    const until = this.halt.quarantinedUntil();
    if (until !== null) throw new NexusQuarantinedError('quarantined', until);
    if (this.halt.isHeld('service_locked')) throw new NexusServiceLockedError(path.replace(/^\/v1\//, ''));
  }

  /**
   * Replaces the WIF session now, joining a refresh already running. Resolves
   * `true` when a new session was obtained; a refusal is recorded as a hold.
   */
  private async forceSessionRefresh(): Promise<boolean> {
    if (this.wifCredential === null || this.closed) return false;
    this.sessionRefresh ??= this.refreshSession().finally(() => {
      this.sessionRefresh = null;
    });
    try {
      await this.sessionRefresh;
      return true;
    } catch (err) {
      this.recordServiceHalt(err);
      this.wifLogger.warn('nexus: renewing the WIF session failed', { err });
      return false;
    }
  }

  private request(
    method: string,
    path: string,
    body: string | undefined,
    headers: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<HttpResponse> {
    const url = new URL(this.#config.endpoint + path);
    const allHeaders = { ...headers };
    if (body !== undefined) allHeaders['Content-Type'] = 'application/json';
    allHeaders[SDK_HEADER] = SDK_HEADER_VALUE;
    // No explicit Host header: Node derives it from the request target and, unlike
    // a hand-written one, includes the port when it is not the scheme's default.
    return httpRequest({
      method,
      url,
      headers: allHeaders,
      body,
      agent: agentFor(this.agents.request, url),
      signal: signal === undefined ? this.#lifetime.signal : AbortSignal.any([this.#lifetime.signal, signal]),
      connectTimeoutMs: this.#config.connectTimeoutMs,
      requestTimeoutMs: this.#config.requestTimeoutMs,
      deadlineMs: this.#config.requestDeadlineMs,
      maxResponseBytes: MAX_RESPONSE_BYTES,
    });
  }

  private assertSuccess(
    operation: string,
    res: HttpResponse,
    opts: { readonly abAddon?: boolean } = {},
  ): void {
    if (isSuccess(res.statusCode)) return;
    const err = mapErrorResponse(operation, res, opts);
    this.recordServiceHalt(err);
    throw err;
  }
}

/** Read through a call so the compiler does not narrow a state that changes while awaiting. */
function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

/** The reason an aborted signal carries, as an `Error`. */
function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new NexusError('nexus: the call was aborted');
}

/** Rejects with the signal's reason when it aborts first; the work itself carries on. */
function abortable<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return work;
  if (signal.aborted) {
    // The work is already running; its outcome no longer has a caller.
    work.catch(() => undefined);
    return Promise.reject(abortReason(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(abortReason(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err instanceof Error ? err : new NexusError(String(err)));
      },
    );
  });
}

/** Longest secret key the SDK sends; the backend's own limit is far below a URL's. */
const MAX_SECRET_KEY_LENGTH = 256;

function assertSecretKey(method: string, key: unknown): void {
  if (typeof key !== 'string' || key === '' || key.length > MAX_SECRET_KEY_LENGTH) {
    throw new RangeError(
      `nexus: ${method} "key" must be a non-empty string of at most ${String(MAX_SECRET_KEY_LENGTH)} characters`,
    );
  }
}

/** `auth_expiring` replaces the session at most this often. */
const AUTH_EXPIRING_MIN_INTERVAL_MS = 60_000;

/** Longest session lifetime honoured; a larger `expires_in` would only delay the refresh. */
const MAX_SESSION_SECONDS = 86_400;

/**
 * The session lifetime from `expires_in`: absent or not positive takes one hour
 * (a floor, so a zero cannot cause a refresh storm), above a day is capped, and
 * anything that is not a finite number - a string, an overflowed literal, a bigint -
 * is refused rather than guessed at.
 */
function sessionLifetimeSeconds(raw: unknown): number {
  if (raw === undefined || raw === null) return 3_600;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw new NexusWIFTokenExchangeFailedError('nexus: token-exchange returned an invalid expires_in');
  }
  if (raw <= 0) return 3_600;
  return Math.min(raw, MAX_SESSION_SECONDS);
}

const HOLD_MESSAGES: Record<HaltReason, string> = {
  unauthorized: 'nexus: the credential was refused, background work is on hold',
  not_found: 'nexus: the endpoint and credential do not match a service, background work is on hold',
  tenant_deleted: 'nexus: the tenant has been deleted, background work is on hold',
  billing_overdue: 'nexus: sync refused, tenant has overdue invoices',
  environment_disabled: 'nexus: the environment is switched off, serving the last cache',
  service_locked: 'nexus: the service is locked down, serving the last cache',
  quarantined: 'nexus: the service is quarantined, serving the last cache',
};

export { DEFAULT_TTL_MS } from './config';
