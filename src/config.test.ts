import { NexusConfigError } from './errors.js';
import { resolveConfig, resolveDuration, resolvePollingScheduleMs } from './config.js';
import { capturingLogger } from './test-helpers.js';

const BASE = { endpoint: 'https://svc.example.dev', apiKey: 'wxs_test' } as const;

describe('resolvePollingScheduleMs', () => {
  it('defaults to [5,10,20,40,60] minutes in ms', () => {
    expect(resolvePollingScheduleMs(undefined)).toEqual([
      300_000, 600_000, 1_200_000, 2_400_000, 3_600_000,
    ]);
  });

  it('accepts a fixed interval as a single-entry schedule', () => {
    expect(resolvePollingScheduleMs(2)).toEqual([120_000]);
  });

  it('maps a custom schedule from minutes to ms', () => {
    expect(resolvePollingScheduleMs([1, 3, 10])).toEqual([60_000, 180_000, 600_000]);
  });

  // A cooldown of "0" (or negative/NaN/Infinity/sub-minute) is a mistake; rejecting it
  // beats silently coercing to a plausible-looking default that hides the bug.
  it.each([
    ['zero', 0],
    ['negative', -5],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['below one minute', 0.5],
  ])('rejects %s', (_label, value) => {
    expect(() => resolvePollingScheduleMs(value)).toThrow(NexusConfigError);
  });

  it('rejects an array entry that is out of range, naming its index', () => {
    expect(() => resolvePollingScheduleMs([5, 0, 10])).toThrow(/sseReconnectCooldown\[1\]/);
  });

  /**
   * The empty array is the one that mattered most: it produced a schedule of length
   * zero, so the fallback path indexed `schedule[-1]`, got `undefined`, and handed
   * that to `setTimeout` - which treats it as zero. The result was a reconnect loop
   * against the backend at whatever rate the event loop allowed.
   */
  it('rejects an empty array rather than producing a zero delay', () => {
    expect(() => resolvePollingScheduleMs([])).toThrow(/must not be an empty array/);
  });

  /**
   * TypeScript would refuse this, but the package is published as JavaScript and
   * plain-JS callers exist. The old code reached `raw.map` and threw a TypeError from
   * inside an SSE response handler, where nothing catches it: an uncaught exception,
   * i.e. process exit.
   */
  it.each([
    ['a string', '10'],
    ['a boolean', true],
    ['an object', { minutes: 5 }],
  ])('rejects %s at construction instead of failing inside the stream', (_label, value) => {
    expect(() => resolvePollingScheduleMs(value)).toThrow(NexusConfigError);
  });
});

describe('resolveDuration', () => {
  it('takes the default only for undefined and null', () => {
    expect(resolveDuration('ttl', undefined, 60_000, 1_000)).toBe(60_000);
    expect(resolveDuration('ttl', null, 60_000, 1_000)).toBe(60_000);
  });

  /**
   * `config.ttl ?? DEFAULT` let `0` through, and a zero poll interval is a
   * `setTimeout(…, 0)` loop hitting the backend as fast as the event loop turns.
   */
  it('rejects zero rather than treating it as unset', () => {
    expect(() => resolveDuration('ttl', 0, 60_000, 1_000)).toThrow(/at least 1000ms/);
  });

  it.each([
    ['negative', -1],
    ['fractional', 1_500.5],
    ['NaN', Number.NaN],
    ['a string', '5000'],
  ])('rejects %s', (_label, value) => {
    expect(() => resolveDuration('ttl', value, 60_000, 1_000)).toThrow(NexusConfigError);
  });

  it('names the option and the offending value', () => {
    expect(() => resolveDuration('streamIdleTimeout', 5, 90_000, 1_000)).toThrow(
      /"streamIdleTimeout".*at least 1000ms.*got 5/,
    );
  });
});

describe('resolveConfig', () => {
  it('rejects a missing endpoint', () => {
    expect(() => resolveConfig({ endpoint: '', apiKey: 'wxs_x' })).toThrow(/"endpoint" is required/);
  });

  it('rejects an unparseable endpoint', () => {
    expect(() => resolveConfig({ endpoint: 'not a url', apiKey: 'wxs_x' })).toThrow(
      /is not a valid URL/,
    );
  });

  it('rejects plain http on a non-loopback host', () => {
    expect(() => resolveConfig({ endpoint: 'http://svc.example.dev', apiKey: 'wxs_x' })).toThrow(
      /must use https/,
    );
  });

  it.each(['http://localhost:8080', 'http://127.0.0.1:3000', 'http://[::1]:9000'])(
    'allows plain http on %s',
    (endpoint) => {
      expect(() => resolveConfig({ endpoint, apiKey: 'wxs_x' })).not.toThrow();
    },
  );

  it('requires an apiKey unless WIF is enabled', () => {
    expect(() => resolveConfig({ endpoint: BASE.endpoint })).toThrow(/"apiKey" is required/);
    expect(() =>
      resolveConfig({ endpoint: BASE.endpoint, wif: { enabled: true } }),
    ).not.toThrow();
  });

  it('strips a trailing slash from the endpoint', () => {
    expect(resolveConfig({ ...BASE, endpoint: 'https://svc.example.dev/' }).endpoint).toBe(
      'https://svc.example.dev',
    );
  });

  it('applies every default', () => {
    const resolved = resolveConfig({ ...BASE });
    expect(resolved.ttlMs).toBe(60_000);
    expect(resolved.streamIdleTimeoutMs).toBe(90_000);
    expect(resolved.connectTimeoutMs).toBe(10_000);
    expect(resolved.requestTimeoutMs).toBe(30_000);
    expect(resolved.pollingScheduleMs).toHaveLength(5);
  });

  /**
   * An idle deadline shorter than the backend's keepalive interval would expire on a
   * perfectly healthy connection. It is accepted - it is the caller's knob - but not
   * silently.
   */
  it('warns when the idle timeout approaches the backend keepalive interval', () => {
    const logger = capturingLogger();
    resolveConfig({ ...BASE, streamIdleTimeout: 20_000, logger });
    expect(logger.dump()).toMatch(/close to the backend keepalive interval/);
  });

  it('does not warn for the default idle timeout', () => {
    const logger = capturingLogger();
    resolveConfig({ ...BASE, logger });
    expect(logger.records).toHaveLength(0);
  });
});
