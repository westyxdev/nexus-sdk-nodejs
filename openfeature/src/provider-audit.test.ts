import { ErrorCode, ProviderEvents, StandardResolutionReasons } from '@openfeature/server-sdk';
import {
  NexusBillingError,
  NexusQuarantinedError,
  NexusServiceLockedError,
  type NexusClient,
} from '@westyx-nexus/sdk-nodejs';
import { describe, expect, it, vi } from 'vitest';
import { resolveOptions } from './options';
import { NexusProvider } from './provider';
import { TargetingMemo } from './targeting';

type Listener = (change: { etag: string | null }) => void;

function makeClient(opts: {
  flags?: Record<string, boolean>;
  configs?: Record<string, unknown>;
  evaluateAB?: (keys: string[], userId: string, attributes?: Record<string, string>) => Promise<Record<string, boolean>>;
} = {}) {
  const flags = opts.flags ?? { f: true };
  const configs = opts.configs ?? {};
  const listeners = new Set<Listener>();
  const unsubscribed = vi.fn();
  const evaluateAB = vi.fn(
    opts.evaluateAB ?? ((keys: string[]) => Promise.resolve(Object.fromEntries(keys.map((k) => [k, true])))),
  );
  const client = {
    getConfig: (key: string) => configs[key],
    hasFlag: (key: string) => key in flags,
    getFlag: (key: string, d = false) => flags[key] ?? d,
    getAllFlags: () => ({ ...flags }),
    evaluateAB,
    onChange: (l: Listener) => {
      listeners.add(l);
      return () => {
        unsubscribed();
        listeners.delete(l);
      };
    },
  } as unknown as NexusClient;
  const change = (): void => {
    for (const l of listeners) l({ etag: '"next"' });
  };
  return { client, evaluateAB, change, unsubscribed, listeners };
}

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

describe('TargetingMemo keys', () => {
  it('evaluates the same targeting key separately for different attributes', async () => {
    const { client, evaluateAB } = makeClient({
      evaluateAB: (keys, _u, attrs) => Promise.resolve(Object.fromEntries(keys.map((k) => [k, attrs?.plan === 'pro']))),
    });
    const p = new NexusProvider(client);
    const pro = await p.resolveBooleanEvaluation('f', false, { targetingKey: 'u1', plan: 'pro' }, logger);
    const free = await p.resolveBooleanEvaluation('f', true, { targetingKey: 'u1', plan: 'free' }, logger);
    expect(pro.value).toBe(true);
    expect(free.value).toBe(false);
    expect(evaluateAB).toHaveBeenCalledTimes(2);
  });

  it('gives each concurrent caller its own cohort', async () => {
    const { client, evaluateAB } = makeClient({
      evaluateAB: (keys, _u, attrs) =>
        new Promise((r) => setTimeout(() => r(Object.fromEntries(keys.map((k) => [k, attrs?.plan === 'pro']))), 20)),
    });
    const p = new NexusProvider(client);
    const [pro, free] = await Promise.all([
      p.resolveBooleanEvaluation('f', false, { targetingKey: 'u1', plan: 'pro' }, logger),
      p.resolveBooleanEvaluation('f', true, { targetingKey: 'u1', plan: 'free' }, logger),
    ]);
    expect([pro.value, free.value]).toEqual([true, false]);
    expect(evaluateAB).toHaveBeenCalledTimes(2);
  });

  it('does not depend on attribute order', async () => {
    const { client, evaluateAB } = makeClient();
    const p = new NexusProvider(client);
    await p.resolveBooleanEvaluation('f', false, { targetingKey: 'u1', a: '1', b: '2' }, logger);
    const again = await p.resolveBooleanEvaluation('f', false, { targetingKey: 'u1', b: '2', a: '1' }, logger);
    expect(again.reason).toBe(StandardResolutionReasons.CACHED);
    expect(evaluateAB).toHaveBeenCalledTimes(1);
  });

  it('forwards a __proto__ attribute as a plain attribute', async () => {
    const { client, evaluateAB } = makeClient();
    const p = new NexusProvider(client);
    const context = JSON.parse('{"targetingKey":"u1","__proto__":"x"}') as Record<string, string>;
    await p.resolveBooleanEvaluation('f', false, context, logger);
    expect(Object.prototype.hasOwnProperty.call(evaluateAB.mock.calls[0]?.[2] ?? {}, '__proto__')).toBe(true);
  });
});

describe('TargetingMemo eviction', () => {
  it('stays bounded and fast under churn', () => {
    const memo = new TargetingMemo(60_000, 10_000, 300_000);
    const started = performance.now();
    for (let i = 0; i < 200_000; i++) memo.store(`u${String(i)}`, new Map([['f', true]]));
    expect(memo.size).toBe(10_000);
    // Measured: ~1.4 s with O(1) eviction, ~32 s with the scan per new key it replaced.
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

describe('snapshot changes', () => {
  it('clear the memo and emit ConfigurationChanged', async () => {
    const { client, evaluateAB, change } = makeClient();
    const p = new NexusProvider(client);
    const emitted: unknown[] = [];
    p.events.addHandler(ProviderEvents.ConfigurationChanged, (e) => emitted.push(e));
    await p.resolveBooleanEvaluation('f', false, { targetingKey: 'u1' }, logger);
    change();
    const after = await p.resolveBooleanEvaluation('f', false, { targetingKey: 'u1' }, logger);
    expect(after.reason).toBe(StandardResolutionReasons.TARGETING_MATCH);
    expect(evaluateAB).toHaveBeenCalledTimes(2);
    expect(emitted).toHaveLength(1);
  });

  it('do not let a request started before the change repopulate the memo', async () => {
    const releases: (() => void)[] = [];
    let answer = true;
    const { client, evaluateAB, change } = makeClient({
      evaluateAB: (keys) =>
        new Promise((resolve) => {
          const value = answer;
          releases.push(() => resolve(Object.fromEntries(keys.map((k) => [k, value]))));
        }),
    });
    const p = new NexusProvider(client);
    const before = p.resolveBooleanEvaluation('f', false, { targetingKey: 'u1' }, logger);
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    answer = false; // the kill switch
    change();
    releases[0]?.();
    await before;
    const after = p.resolveBooleanEvaluation('f', true, { targetingKey: 'u1' }, logger);
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    releases[1]?.();
    const result = await after;
    expect(result.value).toBe(false);
    expect(result.reason).toBe(StandardResolutionReasons.TARGETING_MATCH);
    expect(evaluateAB).toHaveBeenCalledTimes(2);
  });

  it('stop after onClose, which unsubscribes and does not close the client', async () => {
    const { client, change, unsubscribed } = makeClient();
    const p = new NexusProvider(client);
    const emitted: unknown[] = [];
    p.events.addHandler(ProviderEvents.ConfigurationChanged, (e) => emitted.push(e));
    await p.onClose();
    change();
    expect(unsubscribed).toHaveBeenCalledTimes(1);
    expect(emitted).toEqual([]);
  });
});

describe('holds', () => {
  it.each<[string, Error]>([
    ['a quarantine', new NexusQuarantinedError('abuse', new Date(Date.now() + 60_000))],
    ['a billing hold', new NexusBillingError()],
    ['a lockdown', new NexusServiceLockedError('evaluateAB')],
  ])('%s stops further evaluate-ab calls and serves the snapshot as STALE', async (_l, err) => {
    const { client, evaluateAB } = makeClient({ evaluateAB: () => Promise.reject(err) });
    const p = new NexusProvider(client);
    const first = await p.resolveBooleanEvaluation('f', false, { targetingKey: 'u1' }, logger);
    const second = await p.resolveBooleanEvaluation('f', false, { targetingKey: 'u2' }, logger);
    expect(first.reason).toBe(StandardResolutionReasons.STALE);
    expect(second.reason).toBe(StandardResolutionReasons.STALE);
    expect(evaluateAB).toHaveBeenCalledTimes(1);
  });

  it('warns again when a new hold starts after an earlier one lapsed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const warn = vi.fn();
      const err = new NexusServiceLockedError('evaluateAB');
      const { client } = makeClient({ evaluateAB: () => Promise.reject(err) });
      const p = new NexusProvider(client, { addonSuppressionMs: 1_000 });
      const log = { ...logger, warn };
      await p.resolveBooleanEvaluation('f', false, { targetingKey: 'u1' }, log);
      vi.setSystemTime(Date.now() + 2_000);
      await p.resolveBooleanEvaluation('f', false, { targetingKey: 'u2' }, log);
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('object resolution', () => {
  it('reports TYPE_MISMATCH for an integer beyond 2^53 inside the value', async () => {
    const { client } = makeClient({ configs: { obj: { a: [1, { id: 9007199254740993n }] } } });
    const r = await new NexusProvider(client).resolveObjectEvaluation('obj', {}, {}, logger);
    expect(r.errorCode).toBe(ErrorCode.TYPE_MISMATCH);
    expect(r.value).toEqual({});
  });

  it('turns a bigint a number holds exactly into a number', async () => {
    const { client } = makeClient({ configs: { obj: { n: 42n } } });
    const r = await new NexusProvider(client).resolveObjectEvaluation('obj', {}, {}, logger);
    expect(r.value).toEqual({ n: 42 });
  });

  it('returns a copy the caller may change without touching the client', async () => {
    const source = { a: [1, 2] };
    const { client } = makeClient({ configs: { obj: source } });
    const r = await new NexusProvider(client).resolveObjectEvaluation('obj', {}, {}, logger);
    (r.value as { a: number[] }).a.push(3);
    expect(source).toEqual({ a: [1, 2] });
  });

  it('reports PARSE_ERROR past 64 levels of nesting', async () => {
    let deep: unknown = 1;
    for (let i = 0; i < 65; i++) deep = [deep];
    const { client } = makeClient({ configs: { obj: deep } });
    const r = await new NexusProvider(client).resolveObjectEvaluation('obj', {}, {}, logger);
    expect(r.errorCode).toBe(ErrorCode.PARSE_ERROR);
  });
});

describe('options', () => {
  it.each([
    [{ targetingTtlMs: 3_600_001 }, 'targetingTtlMs'],
    [{ maxTargetingKeys: 1_000_001 }, 'maxTargetingKeys'],
    [{ addonSuppressionMs: 86_400_001 }, 'addonSuppressionMs'],
  ])('rejects %o', (opts, name) => {
    expect(() => resolveOptions(opts)).toThrow(name);
  });
});
