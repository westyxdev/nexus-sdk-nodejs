/**
 * Exception hierarchy for the Westyx Nexus Node.js SDK.
 *
 * Catch `NexusError` to handle every SDK-thrown error in one place.
 * The hierarchy mirrors the Spring Boot, Python, Go, and frontend SDKs so
 * cross-language error handling stays consistent.
 */

/** From the global registry, so the ESM and CommonJS builds resolve the same symbol. */
const BRAND = Symbol.for('westyx-nexus.error.chain');

/** The `errorName` chain an instance was branded with, or `undefined`. */
function brandOf(value: unknown): readonly string[] | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  const chain = (value as Record<symbol, unknown>)[BRAND];
  return Array.isArray(chain) ? (chain as readonly string[]) : undefined;
}

/** Own `errorName` values up the constructor chain; inherited ones do not count. */
function brandChain(target: unknown): readonly string[] {
  const chain: string[] = [];
  for (let ctor = target; typeof ctor === 'function'; ctor = Object.getPrototypeOf(ctor)) {
    const own = Object.getOwnPropertyDescriptor(ctor, 'errorName');
    if (typeof own?.value === 'string') chain.push(own.value);
  }
  return chain;
}

/**
 * Base class for all SDK-thrown errors.
 *
 * `cause` is set through the standard `Error` option, so it behaves exactly like
 * any other error's cause: `err.cause` when one was supplied, and no `cause`
 * property at all when none was.
 *
 * `instanceof` answers from a branded name chain, not the prototype chain, so it
 * holds across the package's ESM and CommonJS builds. `errorName` is a string
 * literal because a bundler rewrites `Function.name`.
 */
export class NexusError extends Error {
  /** `string`, not the literal, so a subclass may narrow it. */
  static readonly errorName: string = 'NexusError';

  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'NexusError';
    // Non-enumerable: it is machinery, not diagnostics.
    Object.defineProperty(this, BRAND, {
      value: brandChain(new.target),
      enumerable: false,
      writable: false,
      configurable: false,
    });
  }

  static override [Symbol.hasInstance](this: unknown, value: unknown): boolean {
    const own =
      typeof this === 'function' ? Object.getOwnPropertyDescriptor(this, 'errorName') : undefined;
    const expected: unknown = own?.value;
    if (typeof expected !== 'string') {
      // A consumer's subclass inherits this trap but declares no `errorName`, so
      // it keeps ordinary prototype semantics.
      const proto: unknown = (this as { prototype?: unknown }).prototype;
      if (proto === null || typeof proto !== 'object') return false;
      if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
        return false;
      }
      return Object.prototype.isPrototypeOf.call(proto, value);
    }
    return brandOf(value)?.includes(expected) ?? false;
  }
}

/**
 * Thrown by `NexusClient.create()` when a configuration option is missing,
 * malformed, or outside its accepted range.
 *
 * The message names the option and the offending value, because the alternative -
 * coercing an unusable value to a default - hides the mistake until it shows up as
 * unexplained load or a stalled stream.
 */
export class NexusConfigError extends NexusError {
  static override readonly errorName = 'NexusConfigError';

  constructor(
    readonly option: string,
    readonly value: unknown,
    requirement: string,
  ) {
    super(`nexus: config option "${option}" ${requirement} (got ${describeValue(value)})`);
    this.name = 'NexusConfigError';
  }
}

/**
 * Reduces a key to its prefix so a credential-valued option can be named in an
 * error without the value reaching the message. The same helper the browser SDKs
 * use. A value that is not a non-empty string is returned unchanged, so
 * `undefined` and `''` still describe themselves.
 */
export function redactKey(key: unknown): unknown {
  if (typeof key !== 'string' || key === '') return key;
  // Only the SDK's own prefixes survive: anything before an underscore in some other
  // string - a password, a JWT - may itself be secret.
  const prefix = NEXUS_KEY_PREFIXES.find((p) => key.startsWith(p)) ?? '';
  return `${prefix}...`;
}

const NEXUS_KEY_PREFIXES = ['wxs_', 'wxp_', 'wxm_'] as const;

/** Longest rendering of a rejected value in a message. */
const DESCRIBE_MAX = 200;

/** Renders a rejected configuration value compactly, bounded, and without throwing. */
function describeValue(value: unknown): string {
  const text = renderValue(value);
  return text.length > DESCRIBE_MAX ? `${text.slice(0, DESCRIBE_MAX)}...` : text;
}

function renderValue(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'bigint') return `${value.toString()}n`;
  if (Array.isArray(value)) return `[${value.slice(0, 20).map(renderValue).join(', ')}]`;
  if (value === undefined) return 'undefined';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    // The lib signature says `string`, but a value JSON cannot represent yields
    // undefined.
    const text = JSON.stringify(value) as string | undefined;
    return text ?? Object.prototype.toString.call(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
}

/**
 * Thrown by `NexusClient.create()` when the initial blocking sync fails.
 * The `cause` property carries the underlying error.
 */
export class NexusInitError extends NexusError {
  static override readonly errorName = 'NexusInitError';

  constructor(cause?: unknown) {
    super('nexus: initial sync failed', cause);
    this.name = 'NexusInitError';
  }
}

/**
 * Thrown when the API key is invalid or the slug/key combination fails the
 * backend's Double-Gate check (HTTP 401).
 */
export class NexusUnauthorizedError extends NexusError {
  static override readonly errorName = 'NexusUnauthorizedError';

  constructor() {
    super('nexus: unauthorized - invalid API key or endpoint mismatch');
    this.name = 'NexusUnauthorizedError';
  }
}

/**
 * Thrown when the requested resource or subdomain does not exist (HTTP 404).
 */
export class NexusNotFoundError extends NexusError {
  static override readonly errorName = 'NexusNotFoundError';

  constructor() {
    super('nexus: resource not found');
    this.name = 'NexusNotFoundError';
  }
}

/**
 * Thrown by `getSecret()` and the write methods when the key is public - either by
 * its `wxp_` prefix or by the backend's own classification. Secrets are not
 * accessible with a public key.
 */
export class NexusPublicKeyError extends NexusError {
  static override readonly errorName = 'NexusPublicKeyError';

  constructor() {
    super('nexus: secrets are not accessible with a public key');
    this.name = 'NexusPublicKeyError';
  }
}

/**
 * Thrown by `getSecret()` when the requested key does not exist in the local cache.
 */
export class NexusSecretNotFoundError extends NexusError {
  static override readonly errorName = 'NexusSecretNotFoundError';

  constructor(readonly key: string) {
    super(`nexus: secret not found in cache: "${key.slice(0, 128)}"`);
    this.name = 'NexusSecretNotFoundError';
  }
}

/**
 * Thrown when the backend returns HTTP 402 - the tenant has at least one
 * invoice overdue by more than 14 days. While overdue the SDK throttles its
 * background refresh and keeps serving the last cached snapshot; the condition
 * clears as soon as any sync succeeds, so settling the invoice restores normal
 * operation without restarting the process.
 */
export class NexusBillingError extends NexusError {
  static override readonly errorName = 'NexusBillingError';

  constructor() {
    super('nexus: payment required - tenant has overdue invoices');
    this.name = 'NexusBillingError';
  }
}

/**
 * Thrown by `getSecret()` when the service's `kind` is `"frontend"`.
 * Frontend services are public by design and must not hold secrets,
 * regardless of the configured key type.
 */
export class NexusServiceKindMismatchError extends NexusError {
  static override readonly errorName = 'NexusServiceKindMismatchError';

  constructor() {
    super('nexus: secrets are not allowed on frontend services');
    this.name = 'NexusServiceKindMismatchError';
  }
}

/**
 * Thrown when `wif.enabled` is true but no usable workload-identity
 * provider matched the running environment, or when an explicit
 * `tokenSource` returned an empty token.
 */
export class NexusWIFNotConfiguredError extends NexusError {
  static override readonly errorName = 'NexusWIFNotConfiguredError';

  constructor(
    message = 'nexus: workload identity federation is not configured for this environment',
    cause?: unknown,
  ) {
    super(message, cause);
    this.name = 'NexusWIFNotConfiguredError';
  }
}

/**
 * Thrown when `POST /v1/auth/token-exchange` returns a non-2xx response
 * or when the response cannot be decoded.
 */
export class NexusWIFTokenExchangeFailedError extends NexusError {
  static override readonly errorName = 'NexusWIFTokenExchangeFailedError';

  constructor(message: string, cause?: unknown) {
    super(message, cause);
    this.name = 'NexusWIFTokenExchangeFailedError';
  }
}

/**
 * Thrown when a request needs a WIF session, the one the client holds has expired,
 * and refreshing it failed. `cause` carries the refresh error. The cache keeps
 * serving, and the next request tries the refresh again.
 */
export class NexusSessionExpiredError extends NexusError {
  static override readonly errorName = 'NexusSessionExpiredError';

  constructor(cause?: unknown) {
    super('nexus: WIF session token expired and refresh failed', cause);
    this.name = 'NexusSessionExpiredError';
  }
}

/**
 * Thrown (sync path) or signalled via `observer.onQuarantined` (stream path)
 * when the backend returns HTTP 429 with `{"error":"quarantined"}`. The service
 * is temporarily blocked until `expiresAt`. `reason` is a server-supplied
 * classification string (e.g. `"abuse"`).
 */
export class NexusQuarantinedError extends NexusError {
  static override readonly errorName = 'NexusQuarantinedError';

  readonly reason: string;

  constructor(
    reason: string,
    readonly expiresAt: Date,
  ) {
    const safe = serverText(reason);
    const until = Number.isNaN(expiresAt.getTime()) ? 'an unknown time' : expiresAt.toISOString();
    super(`nexus: service quarantined until ${until} (reason: ${safe})`);
    this.reason = safe;
    this.name = 'NexusQuarantinedError';
  }
}

/** Longest server-supplied string an error carries. */
const SERVER_TEXT_MAX = 128;

/**
 * A server-supplied string made safe for a message or a log line: control
 * characters (C0, DEL, C1 - which include ESC) become `?`, and the length is capped.
 */
export function serverText(value: string): string {
  // eslint-disable-next-line no-control-regex -- matching control characters is the point
  return value.slice(0, SERVER_TEXT_MAX).replace(/[\u0000-\u001f\u007f-\u009f]/g, '?');
}

/** The `error` code the data plane answers a switched-off environment with. */
export const ENVIRONMENT_DISABLED_CODE = 'environment_disabled';

/** The `error` code the data plane answers a locked-down service with. */
export const SERVICE_LOCKED_CODE = 'service_locked';

/**
 * Thrown for an API response no more specific error describes. `status` is the HTTP
 * status and `code` the response's `error` field (`undefined` when it had none), the
 * same pair OpenAI's and Stripe's Node SDKs expose. The message never carries the
 * response body.
 */
export class NexusApiError extends NexusError {
  static override readonly errorName: string = 'NexusApiError';

  readonly code: string | undefined;

  constructor(
    readonly operation: string,
    readonly status: number,
    code: string | undefined,
  ) {
    const safe = code === undefined ? undefined : serverText(code);
    const suffix = safe === undefined ? '' : ` (${safe})`;
    super(`nexus: ${operation}: HTTP ${String(status)}${suffix}`);
    this.code = safe;
    this.name = 'NexusApiError';
  }
}

/** The `error` code the data plane answers a deleted tenant with. */
export const TENANT_DELETED_CODE = 'tenant_deleted';

/**
 * Thrown when the tenant that owns the service has been deleted: HTTP 410 with
 * `{"error":"tenant_deleted"}`. Background work stops for five minutes between
 * attempts, because only restoring the tenant can make a request succeed.
 */
export class NexusTenantDeletedError extends NexusApiError {
  static override readonly errorName = 'NexusTenantDeletedError';

  constructor(operation: string) {
    super(operation, 410, TENANT_DELETED_CODE);
    this.name = 'NexusTenantDeletedError';
  }
}

/**
 * Thrown when the project has switched the service's environment off: HTTP 403
 * with `{"error":"environment_disabled"}`. The cache keeps serving; the background
 * refresh and the stream wait five minutes between attempts until someone switches
 * the environment back on, and the first successful sync clears it.
 */
export class NexusEnvironmentDisabledError extends NexusApiError {
  static override readonly errorName = 'NexusEnvironmentDisabledError';

  constructor(operation: string) {
    super(operation, 403, ENVIRONMENT_DISABLED_CODE);
    this.name = 'NexusEnvironmentDisabledError';
  }
}

/**
 * Thrown when the service is under emergency lockdown: HTTP 423 with
 * `{"error":"service_locked"}`. The cache keeps serving; the stream stops
 * reconnecting and background sync halts until the lockdown is lifted and
 * a manual sync succeeds.
 */
export class NexusServiceLockedError extends NexusApiError {
  static override readonly errorName = 'NexusServiceLockedError';

  constructor(operation: string) {
    super(operation, 423, SERVICE_LOCKED_CODE);
    this.name = 'NexusServiceLockedError';
  }
}

/** The `error` the backend answers `evaluate-ab` with when the AB Testing add-on is off. */
export const AB_ADDON_NOT_ACTIVE_CODE = 'ab_testing add-on not active';

/**
 * Thrown by `evaluateAB` when the backend returns HTTP 403 with the add-on code -
 * the AB Testing add-on is not active for this project.
 */
export class NexusAbAddonNotAvailableError extends NexusError {
  static override readonly errorName = 'NexusAbAddonNotAvailableError';

  constructor() {
    super('nexus: AB testing add-on is not active for this project');
    this.name = 'NexusAbAddonNotAvailableError';
  }
}

/**
 * Thrown when the backend returns HTTP 429 outside the quarantine context - the
 * caller is sending requests too frequently.
 */
export class NexusRateLimitedError extends NexusError {
  static override readonly errorName = 'NexusRateLimitedError';

  /** The delay the server's `Retry-After` asked for, clamped to [5 s, 5 min]; `null` when it sent none. */
  constructor(readonly retryAfterMs: number | null = null) {
    super('nexus: rate limited');
    this.name = 'NexusRateLimitedError';
  }
}

/**
 * Thrown when a response body exceeds the SDK's ceiling. Reported as its own
 * error rather than by parsing a truncated document, which would surface the size
 * problem as an unrelated JSON syntax error.
 */
export class NexusResponseTooLargeError extends NexusError {
  static override readonly errorName = 'NexusResponseTooLargeError';

  constructor(readonly limitBytes: number) {
    super(`nexus: response exceeded the ${String(limitBytes)}-byte limit`);
    this.name = 'NexusResponseTooLargeError';
  }
}

/**
 * Thrown when a successful response is not the document the endpoint defines - an
 * intermediary's page, a truncated body, or a value the SDK refuses to decode (an
 * integer literal over 1000 digits). The cache keeps its last good snapshot.
 */
export class NexusResponseMalformedError extends NexusError {
  static override readonly errorName = 'NexusResponseMalformedError';

  constructor(
    readonly operation: string,
    readonly detail: string,
  ) {
    super(`nexus: ${operation} returned a malformed body: ${detail}`);
    this.name = 'NexusResponseMalformedError';
  }
}

/** Thrown when a connection or a request exceeds its deadline. */
export class NexusTimeoutError extends NexusError {
  static override readonly errorName = 'NexusTimeoutError';

  constructor(message: string) {
    super(message);
    this.name = 'NexusTimeoutError';
  }
}

/**
 * Thrown when the client has been closed. A closed client is final: it releases
 * its timers, connections, and materialised secret files, so any further call
 * would operate on state the SDK has already torn down.
 */
export class NexusClientClosedError extends NexusError {
  static override readonly errorName = 'NexusClientClosedError';

  constructor() {
    super('nexus: the client is closed');
    this.name = 'NexusClientClosedError';
  }
}
