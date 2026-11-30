import {
  ErrorCode,
  type EvaluationContext,
  type EvaluationContextValue,
  type JsonValue,
  type Logger,
  OpenFeatureEventEmitter,
  type Provider,
  ProviderEvents,
  type ResolutionDetails,
  StandardResolutionReasons,
} from '@openfeature/server-sdk';
import {
  NexusAbAddonNotAvailableError,
  NexusBillingError,
  NexusEnvironmentDisabledError,
  NexusQuarantinedError,
  NexusServiceLockedError,
  type NexusClient,
} from '@westyx-nexus/sdk-nodejs';
import { JsonValueDepthError, JsonValueRangeError, toJsonValue } from './json-value';
import { type NexusProviderOptions, resolveOptions } from './options';
import { memoKey, TargetingMemo } from './targeting';

/**
 * `@openfeature/core` is a direct dependency of this package, not an accident:
 * `@openfeature/server-sdk` declares it as a **peer** dependency and imports it at
 * runtime, so whoever depends on the server SDK has to provide it. Removing it as
 * "already transitive" makes every import of this package fail with
 * `Cannot find package '@openfeature/core'`.
 */

/**
 * OpenFeature Server SDK provider wrapping an existing NexusClient.
 *
 * Construct a NexusClient via NexusClient.create() then pass it here:
 *
 *   const nexus = await NexusClient.create({ endpoint, apiKey });
 *   OpenFeature.setProvider(new NexusProvider(nexus));
 *
 * Boolean flags resolve against the Nexus feature-flag cache; the other types resolve
 * against config values.
 *
 * **A boolean evaluation may perform one network call.** When the evaluation context
 * carries a `targetingKey`, the provider asks the backend how the flag resolves for that
 * user, so AB tests, cohort rules and percentage rollouts apply - which is the whole
 * point of passing a targeting key. Results are memoised per targeting key for 30
 * seconds by default and one round trip covers every flag in the snapshot, so a request
 * that reads several flags still costs at most one call. An evaluation with no targeting
 * key remains a pure local cache read, as does every non-boolean resolution: string,
 * number and object values map to config, and `evaluate-ab` is a flag concept, so there
 * is no such thing as a targeted config value.
 *
 * Only string attributes are sent. The backend's cohort matcher compares string values
 * with `eq` / `neq` / `in`, so a non-string context field cannot participate in a rule;
 * one is dropped and reported through the OpenFeature logger at debug level rather than
 * stringified, because a coerced value that matches nothing is harder to diagnose than
 * an absent one.
 */
export class NexusProvider implements Provider {
  readonly metadata = { name: 'NexusProvider' } as const;

  /** This provider is for server-side evaluation only. */
  readonly runsOn = 'server' as const;

  /** Emits `ConfigurationChanged` whenever the client applies a new snapshot. */
  readonly events = new OpenFeatureEventEmitter();

  private readonly memo: TargetingMemo;
  private readonly unsubscribe: () => void;

  constructor(
    private readonly client: NexusClient,
    options?: NexusProviderOptions,
  ) {
    const resolved = resolveOptions(options);
    this.memo = new TargetingMemo(
      resolved.targetingTtlMs,
      resolved.maxTargetingKeys,
      resolved.addonSuppressionMs,
    );
    // A targeted result was computed against the old flags; an operator's kill
    // switch must not wait out the memo TTL.
    this.unsubscribe = client.onChange(() => {
      this.memo.clear();
      this.events.emit(ProviderEvents.ConfigurationChanged, {});
    });
  }

  /**
   * Stops listening to the client and drops the memo. The client is not closed:
   * the provider wraps a client the application owns, and may share with others.
   */
  onClose(): Promise<void> {
    this.unsubscribe();
    this.memo.clear();
    return Promise.resolve();
  }

  async resolveBooleanEvaluation(
    flagKey: string,
    defaultValue: boolean,
    context: EvaluationContext,
    logger: Logger,
  ): Promise<ResolutionDetails<boolean>> {
    // `hasFlag` + `getFlag` are two map lookups. Asking `getAllFlags()` whether the key
    // exists - which is what this used to do - rebuilt the entire flag map on every
    // single evaluation, allocating one object and one entry array per flag on what is
    // meant to be the cheapest call in the SDK.
    //
    // Answering this before anything else also keeps an unknown key away from
    // `evaluate-ab`, where the backend returns `false` for a key it does not know. That
    // is indistinguishable from "exists and off", so it would override the caller's
    // `true` default while reporting a successful targeted evaluation.
    if (!this.client.hasFlag(flagKey)) {
      return notFound(defaultValue);
    }
    const snapshotValue = this.client.getFlag(flagKey, defaultValue);

    // A consumer that passes no identity is completely unaffected by targeting.
    const targetingKey = context.targetingKey;
    if (targetingKey === undefined || targetingKey === '') {
      return success(snapshotValue, StandardResolutionReasons.STATIC);
    }

    // For a project without the AB Testing add-on the snapshot *is* authoritative, so
    // this is STATIC rather than STALE - there is nothing stale about it.
    if (this.memo.addonSuppressed) {
      return success(snapshotValue, StandardResolutionReasons.STATIC);
    }

    // Retrying cannot succeed until the environment is switched back on or lockdown is lifted.
    if (
      this.memo.environmentHeld ||
      this.memo.serviceLockedHeld ||
      this.memo.quarantineHeld ||
      this.memo.billingHeld
    ) {
      return success(snapshotValue, StandardResolutionReasons.STALE);
    }

    const attributes = attributesFrom(context, logger);
    const key = memoKey(targetingKey, attributes);
    const memoised = this.memo.lookup(key, flagKey);
    if (memoised !== undefined) {
      return success(memoised, StandardResolutionReasons.CACHED);
    }

    // Every known flag is evaluated in one request rather than only the one being asked
    // for: an application typically reads several flags while handling a request, and one
    // round trip for all of them is the difference between this being affordable and not.
    // Rebuilding the flag map is acceptable here because it happens on a memo miss, not
    // on every evaluation.
    const keys = Object.keys(this.client.getAllFlags());

    try {
      const results = await this.memo.fetchOnce(key, targetingKey, keys, attributes, (k, u, a) =>
        this.client.evaluateAB(k, u, a),
      );
      const targeted = results.get(flagKey);
      if (targeted === undefined) {
        // The flag was in the snapshot a moment ago and is not in the response. The
        // snapshot value is the honest answer and it is not authoritative for this user,
        // which is exactly what STALE means.
        return success(snapshotValue, StandardResolutionReasons.STALE);
      }
      return success(targeted, StandardResolutionReasons.TARGETING_MATCH);
    } catch (err) {
      return this.handleTargetedError(err, flagKey, snapshotValue, logger);
    }
  }

  private handleTargetedError(
    err: unknown,
    flagKey: string,
    snapshotValue: boolean,
    logger: Logger,
  ): ResolutionDetails<boolean> {
    if (isAddonMissing(err)) {
      this.memo.suppressAddon();
      logger.debug(
        'nexus-openfeature: AB Testing add-on is not active; serving the synced snapshot',
        { flag: flagKey },
      );
      return success(snapshotValue, StandardResolutionReasons.STATIC);
    }
    if (isEnvironmentDisabled(err)) {
      if (this.memo.holdEnvironment()) {
        logger.warn(
          'nexus-openfeature: the environment is switched off; targeted evaluations serve the synced snapshot',
          { flag: flagKey },
        );
      }
      return success(snapshotValue, StandardResolutionReasons.STALE);
    }
    if (err instanceof NexusQuarantinedError || isNamed(err, 'NexusQuarantinedError')) {
      const expiresAt = (err as NexusQuarantinedError).expiresAt;
      if (this.memo.holdQuarantine(expiresAt instanceof Date ? expiresAt : new Date(Number.NaN))) {
        logger.warn('nexus-openfeature: the service is quarantined; targeted evaluations serve the synced snapshot', {
          flag: flagKey,
        });
      }
      return success(snapshotValue, StandardResolutionReasons.STALE);
    }
    if (err instanceof NexusBillingError || isNamed(err, 'NexusBillingError')) {
      if (this.memo.holdBilling()) {
        logger.warn('nexus-openfeature: the tenant has overdue invoices; targeted evaluations serve the synced snapshot', {
          flag: flagKey,
        });
      }
      return success(snapshotValue, StandardResolutionReasons.STALE);
    }
    if (isServiceLocked(err)) {
      if (this.memo.holdServiceLocked()) {
        logger.warn(
          'nexus-openfeature: the service is locked down; targeted evaluations serve the synced snapshot',
          { flag: flagKey },
        );
      }
      return success(snapshotValue, StandardResolutionReasons.STALE);
    }
    // Deliberately not an error resolution. The OpenFeature specification requires
    // that evaluation not throw and that an abnormal execution returns the *default*
    // value - so reporting an error here would hand back the caller's default for a
    // flag that is genuinely on, because of one failed request. The snapshot value
    // with STALE is honest and strictly better.
    logger.debug('nexus-openfeature: targeted evaluation failed; serving the synced snapshot', {
      flag: flagKey,
      error: err,
    });
    return success(snapshotValue, StandardResolutionReasons.STALE);
  }

  resolveStringEvaluation(
    flagKey: string,
    defaultValue: string,
    _context: EvaluationContext,
    _logger: Logger,
  ): Promise<ResolutionDetails<string>> {
    const raw = this.client.getConfig(flagKey);
    if (raw === undefined || raw === null) return Promise.resolve(notFound(defaultValue));
    if (typeof raw !== 'string') return Promise.resolve(typeMismatch(defaultValue));
    return Promise.resolve(success(raw, StandardResolutionReasons.STATIC));
  }

  resolveNumberEvaluation(
    flagKey: string,
    defaultValue: number,
    _context: EvaluationContext,
    _logger: Logger,
  ): Promise<ResolutionDetails<number>> {
    const raw = this.client.getConfig(flagKey);
    if (raw === undefined || raw === null) return Promise.resolve(notFound(defaultValue));

    if (typeof raw === 'number') {
      return Promise.resolve(success(raw, StandardResolutionReasons.STATIC));
    }
    // A config integer beyond 2^53 arrives as a bigint. Reporting it as a number would
    // mean handing back a different value than the one configured, so only an exactly
    // representable one converts.
    if (typeof raw === 'bigint') {
      return Promise.resolve(
        bigintFitsNumber(raw)
          ? success(Number(raw), StandardResolutionReasons.STATIC)
          : typeMismatch(defaultValue),
      );
    }
    // Anything else is a type mismatch, and is reported as one. `Number()` would have
    // accepted it: `Number(true)` is 1, `Number("")` and `Number([])` are both 0, so a
    // boolean or an empty string used to resolve to a confident-looking STATIC zero.
    return Promise.resolve(typeMismatch(defaultValue));
  }

  resolveObjectEvaluation<T extends JsonValue>(
    flagKey: string,
    defaultValue: T,
    _context: EvaluationContext,
    _logger: Logger,
  ): Promise<ResolutionDetails<T>> {
    const raw = this.client.getConfig(flagKey);
    if (raw === undefined || raw === null) return Promise.resolve(notFound(defaultValue));
    if (typeof raw !== 'object') return Promise.resolve(typeMismatch(defaultValue));
    let value: JsonValue;
    try {
      value = toJsonValue(raw);
    } catch (err) {
      if (err instanceof JsonValueRangeError) return Promise.resolve(typeMismatch(defaultValue));
      if (err instanceof JsonValueDepthError) {
        return Promise.resolve({
          value: defaultValue,
          reason: StandardResolutionReasons.ERROR,
          errorCode: ErrorCode.PARSE_ERROR,
        });
      }
      throw err;
    }
    // No `variant`: a composite value has no short semantic identifier, and serialising
    // it into one would produce an unbounded string nobody can use as a variant name.
    return Promise.resolve({ value: value as T, reason: StandardResolutionReasons.STATIC });
  }
}

/**
 * Builds a successful resolution.
 *
 * Per the specification the error-message field must not be populated in normal
 * execution, so nothing here sets one - including the STALE path, which is a success.
 *
 * `variant` is the string form of the resolved value, which is the rule the whole SDK
 * suite follows for scalar flag types.
 */
function success<T extends boolean | string | number>(
  value: T,
  reason: string,
): ResolutionDetails<T> {
  return { value, reason, variant: String(value) };
}

/**
 * Extracts the attribute map the backend can actually match on.
 *
 * `targetingKey` is a distinguished field carried separately as the user id, not an
 * attribute, so forwarding it as one as well would let a cohort rule be written against
 * an attribute the SDK only sends by accident.
 */
function attributesFrom(context: EvaluationContext, logger: Logger): Record<string, string> {
  // Null prototype: an attribute named "__proto__" is an attribute, not a prototype.
  const attributes = Object.create(null) as Record<string, string>;
  for (const [key, value] of Object.entries(context)) {
    if (key === 'targetingKey') continue;
    if (typeof value === 'string') {
      attributes[key] = value;
      continue;
    }
    logger.debug(
      'nexus-openfeature: dropping non-string evaluation-context field; the backend matches ' +
        'cohort rules on string values only',
      { field: key, type: describeType(value) },
    );
  }
  return attributes;
}

/** Names the type of a dropped context field usefully, including `null` and arrays. */
function describeType(value: EvaluationContextValue): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (value instanceof Date) return 'Date';
  return typeof value;
}

/**
 * Reports whether an `evaluate-ab` failure is the add-on gate rather than a transport or
 * server failure. The two get different treatment: an absent add-on means the snapshot is
 * authoritative, a transport failure means it is merely the best available answer.
 *
 * The `name` check is not redundant. This package ships both ESM and CommonJS builds, so
 * one process can hold two copies of the core module - the consumer requiring the CJS
 * build while this provider is loaded as ESM, or the reverse - and two copies mean two
 * distinct class identities for which `instanceof` is false. Without the fallback, a
 * missing add-on would be misread as a transport failure and re-requested every TTL
 * window forever, which is exactly the throttle this is meant to arm. `name` is set
 * explicitly by every error in the SDK's hierarchy and is stable across both builds.
 */
function isAddonMissing(err: unknown): boolean {
  if (err instanceof NexusAbAddonNotAvailableError) return true;
  return err instanceof Error && err.name === 'NexusAbAddonNotAvailableError';
}

/** As {@link isAddonMissing}, for a switched-off environment. */
function isEnvironmentDisabled(err: unknown): boolean {
  if (err instanceof NexusEnvironmentDisabledError) return true;
  return err instanceof Error && err.name === 'NexusEnvironmentDisabledError';
}

/** As {@link isAddonMissing}, for a locked-down service. */
function isServiceLocked(err: unknown): boolean {
  return err instanceof NexusServiceLockedError || isNamed(err, 'NexusServiceLockedError');
}

/** The name check covers a duplicate copy of the core module, where `instanceof` fails. */
function isNamed(err: unknown, name: string): boolean {
  return err instanceof Error && err.name === name;
}

/** A bigint round-trips through `number` only inside the safe-integer range. */
function bigintFitsNumber(value: bigint): boolean {
  return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER);
}

function notFound<T>(defaultValue: T): ResolutionDetails<T> {
  return {
    value: defaultValue,
    reason: StandardResolutionReasons.DEFAULT,
    errorCode: ErrorCode.FLAG_NOT_FOUND,
  };
}

function typeMismatch<T>(defaultValue: T): ResolutionDetails<T> {
  return {
    value: defaultValue,
    reason: StandardResolutionReasons.ERROR,
    errorCode: ErrorCode.TYPE_MISMATCH,
  };
}
