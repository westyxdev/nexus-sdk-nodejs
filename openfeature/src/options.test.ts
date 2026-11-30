import { describe, expect, it } from 'vitest';
import { resolveOptions } from './options';

describe('resolveOptions', () => {
  it('applies every default when nothing is passed', () => {
    expect(resolveOptions()).toEqual({
      targetingTtlMs: 30_000,
      maxTargetingKeys: 10_000,
      addonSuppressionMs: 300_000,
    });
  });

  it('keeps the defaults for the options that are not overridden', () => {
    const resolved = resolveOptions({ targetingTtlMs: 1_000 });
    expect(resolved.targetingTtlMs).toBe(1_000);
    expect(resolved.maxTargetingKeys).toBe(10_000);
    expect(resolved.addonSuppressionMs).toBe(300_000);
  });

  it('accepts a zero suppression window, which means "retry immediately"', () => {
    expect(resolveOptions({ addonSuppressionMs: 0 }).addonSuppressionMs).toBe(0);
  });

  /**
   * A `targetingTtlMs: 0` accepted quietly would turn every evaluation into a network
   * call. Rejecting it names the option and the value, because the alternative is
   * unexplained load days later with nothing pointing at the cause.
   */
  it.each([
    ['zero', 0],
    ['negative', -1],
  ])('rejects a %s targetingTtlMs, naming the option and the value', (_label, value) => {
    // Two literal assertions rather than one interpolated RegExp: the pattern
    // never varies, and a constructed RegExp trips security scanners.
    const evaluate = () => resolveOptions({ targetingTtlMs: value });
    expect(evaluate).toThrow(/targetingTtlMs/);
    expect(evaluate).toThrow(String(value));
  });

  it.each([
    ['zero', 0],
    ['negative', -5],
    ['fractional', 2.5],
  ])('rejects a %s maxTargetingKeys', (_label, value) => {
    expect(() => resolveOptions({ maxTargetingKeys: value })).toThrow(/maxTargetingKeys/);
  });

  it('rejects a negative addonSuppressionMs', () => {
    expect(() => resolveOptions({ addonSuppressionMs: -1 })).toThrow(/addonSuppressionMs/);
  });

  /**
   * NaN fails every comparison silently: `NaN <= 0` is false, so without an explicit
   * check a NaN TTL would pass the range test and then make every expiry comparison
   * false, which behaves as "never expires" rather than as a rejected option.
   */
  it.each([
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
  ])('rejects %s for targetingTtlMs', (_label, value) => {
    expect(() => resolveOptions({ targetingTtlMs: value })).toThrow(/finite/);
  });
});
