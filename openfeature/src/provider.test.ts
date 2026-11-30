import { ErrorCode, type Logger, StandardResolutionReasons } from '@openfeature/server-sdk';
import {
  NexusAbAddonNotAvailableError,
  NexusEnvironmentDisabledError,
  type NexusClient,
} from '@westyx-nexus/sdk-nodejs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NexusProvider } from './provider';

type EvaluateAbStub = (
  keys: string[],
  userId: string,
  attributes?: Record<string, string>,
) => Promise<Record<string, boolean>>;

interface Stub {
  readonly client: NexusClient;
  readonly getAllFlags: ReturnType<typeof vi.fn>;
  readonly evaluateAB: ReturnType<typeof vi.fn>;
}

/** Minimal NexusClient stub - only the methods NexusProvider calls. */
function makeClient(overrides: {
  configs?: Record<string, unknown>;
  flags?: Record<string, boolean>;
  evaluateAB?: EvaluateAbStub;
}): Stub {
  const configs = overrides.configs ?? {};
  const flags = overrides.flags ?? {};
  const getAllFlags = vi.fn(() => ({ ...flags }));
  // Absent an override the backend agrees with the snapshot, so a test that only cares
  // about *whether* the call happened does not have to describe its result.
  const evaluateAB = vi.fn<EvaluateAbStub>(
    overrides.evaluateAB ??
      ((keys) => Promise.resolve(Object.fromEntries(keys.map((k) => [k, flags[k] ?? false])))),
  );
  return {
    getAllFlags,
    evaluateAB,
    client: {
      getConfig: (key: string) => configs[key],
      hasFlag: (key: string) => key in flags,
      getFlag: (key: string, defaultValue = false) => flags[key] ?? defaultValue,
      getAllFlags,
      evaluateAB,
      onChange: () => () => undefined,
    } as unknown as NexusClient,
  };
}

const ctx = {};
const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

/** A logger whose calls one test alone can assert on. */
function spyLogger(): Logger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

describe('NexusProvider - metadata', () => {
  it('declares itself as a server-side provider', () => {
    const provider = new NexusProvider(makeClient({}).client);
    expect(provider.metadata.name).toBe('NexusProvider');
    expect(provider.runsOn).toBe('server');
  });
});

describe('NexusProvider - resolveBooleanEvaluation', () => {
  it('returns flag value when flag exists and is true', async () => {
    const provider = new NexusProvider(makeClient({ flags: { 'dark-mode': true } }).client);
    const result = await provider.resolveBooleanEvaluation('dark-mode', false, ctx, logger);
    expect(result.value).toBe(true);
    expect(result.reason).toBe(StandardResolutionReasons.STATIC);
    expect(result.errorCode).toBeUndefined();
  });

  it('returns flag value when flag exists and is false', async () => {
    const provider = new NexusProvider(makeClient({ flags: { 'dark-mode': false } }).client);
    const result = await provider.resolveBooleanEvaluation('dark-mode', true, ctx, logger);
    expect(result.value).toBe(false);
    expect(result.reason).toBe(StandardResolutionReasons.STATIC);
  });

  it('returns default value with FLAG_NOT_FOUND when flag is missing', async () => {
    const provider = new NexusProvider(makeClient({ flags: {} }).client);
    const result = await provider.resolveBooleanEvaluation('missing-flag', true, ctx, logger);
    expect(result.value).toBe(true);
    expect(result.reason).toBe(StandardResolutionReasons.DEFAULT);
    expect(result.errorCode).toBe(ErrorCode.FLAG_NOT_FOUND);
  });

  // Answering "does this flag exist" must not rebuild the whole flag map - that is
  // meant to be the cheapest call in the SDK.
  it('does not rebuild the flag map to answer one evaluation', async () => {
    const stub = makeClient({ flags: { 'dark-mode': true } });
    const provider = new NexusProvider(stub.client);
    for (let i = 0; i < 10; i++) {
      await provider.resolveBooleanEvaluation('dark-mode', false, ctx, logger);
    }
    expect(stub.getAllFlags).not.toHaveBeenCalled();
  });
});

describe('NexusProvider - resolveStringEvaluation', () => {
  it('returns string config value when key exists', async () => {
    const provider = new NexusProvider(makeClient({ configs: { GREETING: 'hello' } }).client);
    const result = await provider.resolveStringEvaluation('GREETING', 'default', ctx, logger);
    expect(result.value).toBe('hello');
    expect(result.reason).toBe(StandardResolutionReasons.STATIC);
  });

  it('returns default with FLAG_NOT_FOUND when key missing', async () => {
    const provider = new NexusProvider(makeClient({ configs: {} }).client);
    const result = await provider.resolveStringEvaluation('MISSING', 'fallback', ctx, logger);
    expect(result.value).toBe('fallback');
    expect(result.errorCode).toBe(ErrorCode.FLAG_NOT_FOUND);
  });

  it.each([
    ['a number', 8080],
    ['a boolean', true],
    ['an object', { a: 1 }],
  ])('returns default with TYPE_MISMATCH when the value is %s', async (_label, value) => {
    const provider = new NexusProvider(makeClient({ configs: { K: value } }).client);
    const result = await provider.resolveStringEvaluation('K', 'fallback', ctx, logger);
    expect(result.value).toBe('fallback');
    expect(result.errorCode).toBe(ErrorCode.TYPE_MISMATCH);
  });
});

describe('NexusProvider - resolveNumberEvaluation', () => {
  it('returns the number when the value is one', async () => {
    const provider = new NexusProvider(makeClient({ configs: { TIMEOUT: 30 } }).client);
    const result = await provider.resolveNumberEvaluation('TIMEOUT', 60, ctx, logger);
    expect(result.value).toBe(30);
    expect(result.reason).toBe(StandardResolutionReasons.STATIC);
  });

  it('returns default with FLAG_NOT_FOUND when key missing', async () => {
    const provider = new NexusProvider(makeClient({ configs: {} }).client);
    const result = await provider.resolveNumberEvaluation('MISSING', 99, ctx, logger);
    expect(result.value).toBe(99);
    expect(result.errorCode).toBe(ErrorCode.FLAG_NOT_FOUND);
  });

  /**
   * These all used to resolve, because the fallback was `Number(raw)`: `Number(true)` is
   * 1, and `Number("")` and `Number([])` are both 0. A boolean or an empty string
   * therefore produced a confident-looking STATIC zero, which is worse than an error -
   * it is a wrong answer with no signal attached. `'42'` is rejected for the same
   * reason: the config holds a string, and quietly reinterpreting it hides the mistake.
   */
  it.each([
    ['a boolean', true],
    ['an empty string', ''],
    ['an empty array', []],
    ['a numeric string', '42'],
    ['a non-numeric string', 'not-a-number'],
    ['an object', { value: 1 }],
  ])('returns default with TYPE_MISMATCH for %s', async (_label, value) => {
    const provider = new NexusProvider(makeClient({ configs: { N: value } }).client);
    const result = await provider.resolveNumberEvaluation('N', 60, ctx, logger);
    expect(result.value).toBe(60);
    expect(result.errorCode).toBe(ErrorCode.TYPE_MISMATCH);
  });

  /**
   * A config integer beyond 2^53 arrives from the SDK as a bigint, precisely so it is
   * not silently altered. One that fits a number converts; one that does not must not,
   * or the provider would undo the exactness the SDK went to trouble to preserve.
   */
  it('converts a bigint that a number can hold exactly', async () => {
    const provider = new NexusProvider(makeClient({ configs: { ID: 42n } }).client);
    const result = await provider.resolveNumberEvaluation('ID', 0, ctx, logger);
    expect(result.value).toBe(42);
    expect(result.reason).toBe(StandardResolutionReasons.STATIC);
  });

  it('refuses a bigint a number cannot hold', async () => {
    const provider = new NexusProvider(makeClient({ configs: { ID: 9007199254740993n } }).client);
    const result = await provider.resolveNumberEvaluation('ID', 0, ctx, logger);
    expect(result.value).toBe(0);
    expect(result.errorCode).toBe(ErrorCode.TYPE_MISMATCH);
  });
});

describe('NexusProvider - resolveObjectEvaluation', () => {
  it('returns object value when key exists and is an object', async () => {
    const obj = { host: 'db.local', port: 5432 };
    const provider = new NexusProvider(makeClient({ configs: { DB_CONFIG: obj } }).client);
    const result = await provider.resolveObjectEvaluation('DB_CONFIG', {}, ctx, logger);
    expect(result.value).toEqual(obj);
    expect(result.reason).toBe(StandardResolutionReasons.STATIC);
  });

  it('returns an array value, which is a JSON object type too', async () => {
    const provider = new NexusProvider(makeClient({ configs: { LIST: [1, 2, 3] } }).client);
    const result = await provider.resolveObjectEvaluation('LIST', [], ctx, logger);
    expect(result.value).toEqual([1, 2, 3]);
  });

  it('returns default with FLAG_NOT_FOUND when key missing', async () => {
    const provider = new NexusProvider(makeClient({ configs: {} }).client);
    const result = await provider.resolveObjectEvaluation('MISSING', { x: 1 }, ctx, logger);
    expect(result.value).toEqual({ x: 1 });
    expect(result.errorCode).toBe(ErrorCode.FLAG_NOT_FOUND);
  });

  it.each([
    ['a string', 'not-an-object'],
    ['a number', 5],
    ['a boolean', false],
  ])('returns default with TYPE_MISMATCH when the value is %s', async (_label, value) => {
    const provider = new NexusProvider(makeClient({ configs: { DB_CONFIG: value } }).client);
    const result = await provider.resolveObjectEvaluation('DB_CONFIG', { x: 1 }, ctx, logger);
    expect(result.value).toEqual({ x: 1 });
    expect(result.errorCode).toBe(ErrorCode.TYPE_MISMATCH);
  });

  /**
   * A composite value has no short semantic identifier, and serialising one into a
   * variant would produce an unbounded string nobody can use as a variant name.
   */
  it('does not populate variant for a composite value', async () => {
    const provider = new NexusProvider(makeClient({ configs: { DB_CONFIG: { a: 1 } } }).client);
    const result = await provider.resolveObjectEvaluation('DB_CONFIG', {}, ctx, logger);
    expect(result.variant).toBeUndefined();
  });

  it('reports TYPE_MISMATCH for an integer beyond 2^53 at any depth, as the scalar path does', async () => {
    const provider = new NexusProvider(
      makeClient({
        configs: {
          PAYLOAD: { tenant: 'acme', nested: { id: 9007199254740993n } },
          IDS: [3, 9007199254740993n],
        },
      }).client,
    );
    const nested = await provider.resolveObjectEvaluation('PAYLOAD', { fallback: true }, ctx, logger);
    expect(nested.errorCode).toBe(ErrorCode.TYPE_MISMATCH);
    expect(nested.value).toEqual({ fallback: true });
    const inArray = await provider.resolveObjectEvaluation('IDS', [], ctx, logger);
    expect(inArray.errorCode).toBe(ErrorCode.TYPE_MISMATCH);
  });

  it('leaves ordinary numbers unchanged, and the scalar path still refuses the large value', async () => {
    const provider = new NexusProvider(
      makeClient({
        configs: { PAYLOAD: { retries: 3, ratio: 0.25 }, ID: 9007199254740993n },
      }).client,
    );
    const composite = await provider.resolveObjectEvaluation('PAYLOAD', {}, ctx, logger);
    expect(composite.value).toEqual({ retries: 3, ratio: 0.25 });
    const scalar = await provider.resolveNumberEvaluation('ID', 0, ctx, logger);
    expect(scalar.errorCode).toBe(ErrorCode.TYPE_MISMATCH);
  });
});

describe('NexusProvider - variant', () => {
  it('is the string form of the resolved value', async () => {
    const provider = new NexusProvider(
      makeClient({ flags: { on: true }, configs: { S: 'x', N: 7 } }).client,
    );
    expect((await provider.resolveBooleanEvaluation('on', false, ctx, logger)).variant).toBe('true');
    expect((await provider.resolveStringEvaluation('S', '', ctx, logger)).variant).toBe('x');
    expect((await provider.resolveNumberEvaluation('N', 0, ctx, logger)).variant).toBe('7');
  });
});

// ── Targeted evaluation ────────────────────────────────────────────────────────

const targeted = { targetingKey: 'user-1' };

describe('NexusProvider - targeted boolean evaluation', () => {
  it('asks the backend and reports TARGETING_MATCH when a targeting key is present', async () => {
    const stub = makeClient({
      flags: { 'dark-mode': false },
      evaluateAB: () => Promise.resolve({ 'dark-mode': true }),
    });
    const provider = new NexusProvider(stub.client);

    const result = await provider.resolveBooleanEvaluation('dark-mode', false, targeted, logger);

    // The snapshot says false; this user is in the cohort, so the answer is true.
    expect(result.value).toBe(true);
    expect(result.reason).toBe(StandardResolutionReasons.TARGETING_MATCH);
    expect(result.errorCode).toBeUndefined();
    expect(stub.evaluateAB).toHaveBeenCalledTimes(1);
    expect(stub.evaluateAB).toHaveBeenCalledWith(['dark-mode'], 'user-1', {});
  });

  it('never calls the backend when the context carries no targeting key', async () => {
    const stub = makeClient({ flags: { 'dark-mode': true } });
    const provider = new NexusProvider(stub.client);

    const result = await provider.resolveBooleanEvaluation('dark-mode', false, ctx, logger);

    expect(result.reason).toBe(StandardResolutionReasons.STATIC);
    expect(stub.evaluateAB).not.toHaveBeenCalled();
  });

  it('treats an empty targeting key as no targeting key', async () => {
    const stub = makeClient({ flags: { 'dark-mode': true } });
    const provider = new NexusProvider(stub.client);

    const result = await provider.resolveBooleanEvaluation(
      'dark-mode',
      false,
      { targetingKey: '' },
      logger,
    );

    expect(result.reason).toBe(StandardResolutionReasons.STATIC);
    expect(stub.evaluateAB).not.toHaveBeenCalled();
  });

  /**
   * The backend answers `false` for a key it does not know, which is indistinguishable
   * from "exists and off". Sending an unknown key would therefore override the caller's
   * `true` default while reporting a successful targeted evaluation - so the existence
   * check has to come first, before any request.
   */
  it('does not call the backend for a flag the snapshot does not have', async () => {
    const stub = makeClient({ flags: {} });
    const provider = new NexusProvider(stub.client);

    const result = await provider.resolveBooleanEvaluation('missing', true, targeted, logger);

    expect(result.value).toBe(true);
    expect(result.reason).toBe(StandardResolutionReasons.DEFAULT);
    expect(result.errorCode).toBe(ErrorCode.FLAG_NOT_FOUND);
    expect(stub.evaluateAB).not.toHaveBeenCalled();
  });

  it('evaluates every known flag in one call, not one call per flag', async () => {
    const stub = makeClient({
      flags: { a: false, b: false, c: false },
      evaluateAB: () => Promise.resolve({ a: true, b: true, c: false }),
    });
    const provider = new NexusProvider(stub.client);

    const first = await provider.resolveBooleanEvaluation('a', false, targeted, logger);
    const second = await provider.resolveBooleanEvaluation('b', false, targeted, logger);

    expect(first.value).toBe(true);
    expect(second.value).toBe(true);
    expect(second.reason).toBe(StandardResolutionReasons.CACHED);
    expect(stub.evaluateAB).toHaveBeenCalledTimes(1);
    expect(stub.evaluateAB.mock.calls[0]?.[0]).toEqual(['a', 'b', 'c']);
  });

  it('coalesces concurrent evaluations for one targeting key into a single call', async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stub = makeClient({
      flags: { a: false, b: false },
      evaluateAB: async (keys) => {
        await gate;
        return Object.fromEntries(keys.map((k) => [k, true]));
      },
    });
    const provider = new NexusProvider(stub.client);

    // Eight evaluations start before the first request can finish. Without the in-flight
    // guard each one starts its own.
    const pending = Array.from({ length: 8 }, () =>
      provider.resolveBooleanEvaluation('a', false, targeted, logger),
    );
    release?.();
    const results = await Promise.all(pending);

    expect(stub.evaluateAB).toHaveBeenCalledTimes(1);
    for (const result of results) {
      expect(result.value).toBe(true);
    }
  });

  it('sends string attributes and does not forward the targeting key as one', async () => {
    const stub = makeClient({ flags: { a: false } });
    const provider = new NexusProvider(stub.client);

    await provider.resolveBooleanEvaluation(
      'a',
      false,
      { targetingKey: 'user-1', plan: 'pro', region: 'eu' },
      logger,
    );

    expect(stub.evaluateAB).toHaveBeenCalledWith(['a'], 'user-1', { plan: 'pro', region: 'eu' });
  });

  /**
   * The backend's cohort matcher compares string values with eq / neq / in, so a
   * non-string field cannot participate in a rule. Stringifying it here would send
   * something that matches nothing while looking like it should - harder to diagnose than
   * an absent attribute, which is why the drop is logged with the field name and type.
   */
  it.each([
    ['a number', 30, 'number'],
    ['a boolean', true, 'boolean'],
    ['null', null, 'null'],
    ['an array', ['a'], 'array'],
    ['an object', { nested: 'x' }, 'object'],
  ])('drops %s attribute and logs it rather than sending it', async (_label, value, type) => {
    const stub = makeClient({ flags: { a: false } });
    const provider = new NexusProvider(stub.client);
    const log = spyLogger();

    await provider.resolveBooleanEvaluation(
      'a',
      false,
      { targetingKey: 'user-1', plan: 'pro', odd: value },
      log,
    );

    expect(stub.evaluateAB).toHaveBeenCalledWith(['a'], 'user-1', { plan: 'pro' });
    expect(log.debug).toHaveBeenCalledWith(expect.stringContaining('non-string'), {
      field: 'odd',
      type,
    });
  });

  it('splits a snapshot larger than the 200-key cap into successive calls', async () => {
    const flags: Record<string, boolean> = {};
    for (let i = 0; i < 250; i++) flags[`flag-${i}`] = false;
    const stub = makeClient({
      flags,
      evaluateAB: (keys) => Promise.resolve(Object.fromEntries(keys.map((k) => [k, true]))),
    });
    const provider = new NexusProvider(stub.client);

    const result = await provider.resolveBooleanEvaluation('flag-249', false, targeted, logger);

    expect(result.value).toBe(true);
    expect(result.reason).toBe(StandardResolutionReasons.TARGETING_MATCH);
    expect(stub.evaluateAB).toHaveBeenCalledTimes(2);
    expect(stub.evaluateAB.mock.calls[0]?.[0]).toHaveLength(200);
    expect(stub.evaluateAB.mock.calls[1]?.[0]).toHaveLength(50);
  });

  /**
   * The specification requires that evaluation not throw and that an abnormal execution
   * return the *default*. Reporting an error here would hand back the caller's default
   * for a flag that is genuinely on, because of one failed request. The snapshot value
   * with STALE is honest: real, but not freshly targeted.
   */
  it('serves the snapshot as STALE when the request fails', async () => {
    const stub = makeClient({
      flags: { 'dark-mode': true },
      evaluateAB: () => Promise.reject(new Error('connect ECONNREFUSED')),
    });
    const provider = new NexusProvider(stub.client);

    const result = await provider.resolveBooleanEvaluation('dark-mode', false, targeted, logger);

    expect(result.value).toBe(true);
    expect(result.reason).toBe(StandardResolutionReasons.STALE);
    expect(result.errorCode).toBeUndefined();
    // A normal-execution resolution must not populate the error-message field, and a
    // STALE fallback is a normal execution.
    expect(result.errorMessage).toBeUndefined();
  });

  it('retries after a failure rather than memoising it', async () => {
    let attempt = 0;
    const stub = makeClient({
      flags: { a: false },
      evaluateAB: () => {
        attempt += 1;
        return attempt === 1 ? Promise.reject(new Error('boom')) : Promise.resolve({ a: true });
      },
    });
    const provider = new NexusProvider(stub.client);

    const first = await provider.resolveBooleanEvaluation('a', false, targeted, logger);
    const second = await provider.resolveBooleanEvaluation('a', false, targeted, logger);

    expect(first.reason).toBe(StandardResolutionReasons.STALE);
    expect(second.reason).toBe(StandardResolutionReasons.TARGETING_MATCH);
    expect(second.value).toBe(true);
  });

  /**
   * The flag was in the snapshot a moment ago and is missing from the response, so the
   * snapshot value is the honest answer while not being authoritative for this user -
   * which is what STALE means. Reading the absence as a targeted `false` would invent a
   * result the backend never gave.
   */
  it('does not read a key missing from the response as a targeted false', async () => {
    const stub = makeClient({
      flags: { a: true },
      evaluateAB: () => Promise.resolve({}),
    });
    const provider = new NexusProvider(stub.client);

    const result = await provider.resolveBooleanEvaluation('a', false, targeted, logger);

    expect(result.value).toBe(true);
    expect(result.reason).toBe(StandardResolutionReasons.STALE);
  });
});

describe('NexusProvider - the AB add-on gate', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * For a project without the add-on the snapshot *is* authoritative, so this is STATIC
   * rather than STALE - there is nothing stale about it - and the consumer sees no error
   * for a configuration they have deliberately not bought.
   */
  it('serves the snapshot as STATIC and reports no error', async () => {
    const stub = makeClient({
      flags: { a: true },
      evaluateAB: () => Promise.reject(new NexusAbAddonNotAvailableError()),
    });
    const provider = new NexusProvider(stub.client);

    const result = await provider.resolveBooleanEvaluation('a', false, targeted, logger);

    expect(result.value).toBe(true);
    expect(result.reason).toBe(StandardResolutionReasons.STATIC);
    expect(result.errorCode).toBeUndefined();
  });

  it('stops calling for five minutes, then tries again', async () => {
    let attempt = 0;
    const stub = makeClient({
      flags: { a: true },
      evaluateAB: () => {
        attempt += 1;
        return Promise.reject(new NexusAbAddonNotAvailableError());
      },
    });
    const provider = new NexusProvider(stub.client);

    await provider.resolveBooleanEvaluation('a', false, targeted, logger);
    expect(attempt).toBe(1);

    // Inside the window nothing is sent, for any user - the add-on is a project-level
    // fact, not a per-user one.
    vi.advanceTimersByTime(299_000);
    await provider.resolveBooleanEvaluation('a', false, targeted, logger);
    await provider.resolveBooleanEvaluation('a', false, { targetingKey: 'user-2' }, logger);
    expect(attempt).toBe(1);

    // A throttle, not a latch: it expires on its own with nothing to restart.
    vi.advanceTimersByTime(2_000);
    await provider.resolveBooleanEvaluation('a', false, targeted, logger);
    expect(attempt).toBe(2);
  });

  it('clears the suppression on the first success', async () => {
    let addonActive = false;
    const stub = makeClient({
      flags: { a: false },
      evaluateAB: () =>
        addonActive
          ? Promise.resolve({ a: true })
          : Promise.reject(new NexusAbAddonNotAvailableError()),
    });
    const provider = new NexusProvider(stub.client, { addonSuppressionMs: 1_000 });

    await provider.resolveBooleanEvaluation('a', false, targeted, logger);
    addonActive = true;
    vi.advanceTimersByTime(1_001);

    const recovered = await provider.resolveBooleanEvaluation('a', false, targeted, logger);
    expect(recovered.reason).toBe(StandardResolutionReasons.TARGETING_MATCH);
    expect(recovered.value).toBe(true);

    // The suppression is gone, not merely lapsed: a later evaluation for a new user still
    // reaches the backend without waiting out another window.
    const other = await provider.resolveBooleanEvaluation(
      'a',
      false,
      { targetingKey: 'user-2' },
      logger,
    );
    expect(other.reason).toBe(StandardResolutionReasons.TARGETING_MATCH);
  });

  /**
   * Retrying cannot succeed until the environment is switched back on, so a second
   * identity inside the window must not reach the backend either.
   */
  it('serves the snapshot as STALE and stops calling a switched-off environment', async () => {
    let attempt = 0;
    const stub = makeClient({
      flags: { a: true },
      evaluateAB: () => {
        attempt += 1;
        return Promise.reject(new NexusEnvironmentDisabledError('evaluateAB'));
      },
    });
    const provider = new NexusProvider(stub.client);

    const first = await provider.resolveBooleanEvaluation('a', false, targeted, logger);
    const second = await provider.resolveBooleanEvaluation('a', false, { targetingKey: 'user-2' }, logger);
    expect(first.value).toBe(true);
    expect(first.reason).toBe(StandardResolutionReasons.STALE);
    expect(first.errorCode).toBeUndefined();
    expect(second.reason).toBe(StandardResolutionReasons.STALE);
    expect(attempt).toBe(1);

    vi.advanceTimersByTime(301_000);
    await provider.resolveBooleanEvaluation('a', false, { targetingKey: 'user-3' }, logger);
    expect(attempt).toBe(2);
  });

  /**
   * This package ships both ESM and CommonJS builds, so one process can hold two copies
   * of the core module and two copies mean two distinct class identities. An error that
   * `instanceof` cannot recognise must still be recognised, or a missing add-on would be
   * misread as a transport failure and re-requested every TTL window forever.
   */
  it('recognises the add-on error from a duplicate copy of the core module', async () => {
    class DuplicateCopyError extends Error {
      constructor() {
        super('nexus: AB testing add-on is not active for this project');
        this.name = 'NexusAbAddonNotAvailableError';
      }
    }
    let attempt = 0;
    const stub = makeClient({
      flags: { a: true },
      evaluateAB: () => {
        attempt += 1;
        return Promise.reject(new DuplicateCopyError());
      },
    });
    const provider = new NexusProvider(stub.client);

    const result = await provider.resolveBooleanEvaluation('a', false, targeted, logger);
    expect(result.reason).toBe(StandardResolutionReasons.STATIC);

    await provider.resolveBooleanEvaluation('a', false, targeted, logger);
    expect(attempt).toBe(1);
  });
});

describe('NexusProvider - the memo', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reuses a targeted result inside the TTL and asks again after it', async () => {
    const stub = makeClient({ flags: { a: false }, evaluateAB: () => Promise.resolve({ a: true }) });
    const provider = new NexusProvider(stub.client);

    const first = await provider.resolveBooleanEvaluation('a', false, targeted, logger);
    expect(first.reason).toBe(StandardResolutionReasons.TARGETING_MATCH);

    vi.advanceTimersByTime(29_000);
    const cached = await provider.resolveBooleanEvaluation('a', false, targeted, logger);
    expect(cached.reason).toBe(StandardResolutionReasons.CACHED);
    expect(cached.value).toBe(true);
    expect(stub.evaluateAB).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(2_000);
    const refreshed = await provider.resolveBooleanEvaluation('a', false, targeted, logger);
    expect(refreshed.reason).toBe(StandardResolutionReasons.TARGETING_MATCH);
    expect(stub.evaluateAB).toHaveBeenCalledTimes(2);
  });

  it('honours a configured TTL', async () => {
    const stub = makeClient({ flags: { a: false }, evaluateAB: () => Promise.resolve({ a: true }) });
    const provider = new NexusProvider(stub.client, { targetingTtlMs: 1_000 });

    await provider.resolveBooleanEvaluation('a', false, targeted, logger);
    vi.advanceTimersByTime(1_001);
    await provider.resolveBooleanEvaluation('a', false, targeted, logger);

    expect(stub.evaluateAB).toHaveBeenCalledTimes(2);
  });

  it('keeps separate results per targeting key', async () => {
    const stub = makeClient({
      flags: { a: false },
      evaluateAB: (_keys, userId) => Promise.resolve({ a: userId === 'user-1' }),
    });
    const provider = new NexusProvider(stub.client);

    const one = await provider.resolveBooleanEvaluation('a', false, targeted, logger);
    const two = await provider.resolveBooleanEvaluation(
      'a',
      false,
      { targetingKey: 'user-2' },
      logger,
    );

    expect(one.value).toBe(true);
    expect(two.value).toBe(false);
    expect(stub.evaluateAB).toHaveBeenCalledTimes(2);
  });

  /**
   * A provider is an application-lifetime singleton, so an unbounded per-user memo is a
   * memory leak with a slow fuse. At the cap an entry is evicted, which is observable as
   * the evicted user needing a fresh call inside what would otherwise be its TTL.
   */
  it('evicts at the cap instead of growing without bound', async () => {
    const stub = makeClient({ flags: { a: true } });
    const provider = new NexusProvider(stub.client, { maxTargetingKeys: 1 });

    await provider.resolveBooleanEvaluation('a', false, { targetingKey: 'user-1' }, logger);
    expect(stub.evaluateAB).toHaveBeenCalledTimes(1);

    // Storing user-2 has to evict user-1: the cap is one.
    await provider.resolveBooleanEvaluation('a', false, { targetingKey: 'user-2' }, logger);
    expect(stub.evaluateAB).toHaveBeenCalledTimes(2);

    // user-1 is gone even though its TTL has not elapsed, so this is a call and not a
    // CACHED hit.
    const evicted = await provider.resolveBooleanEvaluation(
      'a',
      false,
      { targetingKey: 'user-1' },
      logger,
    );
    expect(evicted.reason).toBe(StandardResolutionReasons.TARGETING_MATCH);
    expect(stub.evaluateAB).toHaveBeenCalledTimes(3);
  });

  /**
   * The control for the test above: the same sequence under a cap that accommodates both
   * users must serve user-1 from the memo. Without this, an eviction test passes just as
   * happily against a memo that stores nothing at all.
   */
  it('keeps both users when the cap accommodates them', async () => {
    const stub = makeClient({ flags: { a: true } });
    const provider = new NexusProvider(stub.client, { maxTargetingKeys: 2 });

    await provider.resolveBooleanEvaluation('a', false, { targetingKey: 'user-1' }, logger);
    await provider.resolveBooleanEvaluation('a', false, { targetingKey: 'user-2' }, logger);
    const revisited = await provider.resolveBooleanEvaluation(
      'a',
      false,
      { targetingKey: 'user-1' },
      logger,
    );

    expect(revisited.reason).toBe(StandardResolutionReasons.CACHED);
    expect(stub.evaluateAB).toHaveBeenCalledTimes(2);
  });
});

describe('NexusProvider - construction', () => {
  it('rejects an unusable option at construction, not at the first evaluation', () => {
    const { client } = makeClient({});
    expect(() => new NexusProvider(client, { targetingTtlMs: 0 })).toThrow(/targetingTtlMs/);
  });
});
