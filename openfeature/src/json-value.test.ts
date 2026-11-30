import { describe, expect, it } from 'vitest';
import { JsonValueDepthError, JsonValueRangeError, MAX_JSON_DEPTH, toJsonValue } from './json-value';

const BEYOND_SAFE = 9007199254740993n;

describe('toJsonValue', () => {
  it('refuses an integer a JsonValue number cannot hold, at any depth', () => {
    expect(() => toJsonValue(BEYOND_SAFE)).toThrow(JsonValueRangeError);
    expect(() => toJsonValue({ outer: { inner: { id: -BEYOND_SAFE } } })).toThrow(JsonValueRangeError);
    expect(() => toJsonValue([3, BEYOND_SAFE])).toThrow(JsonValueRangeError);
  });

  it('turns a bigint inside +-2^53 into a number', () => {
    expect(toJsonValue({ a: [42n, { b: -7n }] })).toEqual({ a: [42, { b: -7 }] });
  });

  it('always returns a fresh copy', () => {
    const input = { tenant: 'acme', nested: { ratio: 0.25 }, list: [1, 2] };
    const result = toJsonValue(input) as typeof input;
    expect(result).toEqual(input);
    expect(result).not.toBe(input);
    expect(result.nested).not.toBe(input.nested);
    expect(result.list).not.toBe(input.list);
  });

  it('copies a frozen value into one the caller may change', () => {
    const frozen = Object.freeze({ list: Object.freeze([1]) });
    const result = toJsonValue(frozen) as { list: number[] };
    result.list.push(2);
    expect(frozen.list).toEqual([1]);
  });

  it('keeps a "__proto__" key as a key', () => {
    const input = JSON.parse('{"__proto__":{"polluted":true}}') as Record<string, unknown>;
    const result = toJsonValue(input) as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(result, '__proto__')).toBe(true);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it(`accepts ${String(MAX_JSON_DEPTH)} levels and refuses one more`, () => {
    let ok: unknown = 1;
    for (let i = 0; i < MAX_JSON_DEPTH; i++) ok = [ok];
    expect(() => toJsonValue(ok)).not.toThrow();
    expect(() => toJsonValue([ok])).toThrow(JsonValueDepthError);
  });

  it('leaves ordinary numbers, strings, booleans and null untouched', () => {
    expect(toJsonValue(3)).toBe(3);
    expect(toJsonValue(0.25)).toBe(0.25);
    expect(toJsonValue('text')).toBe('text');
    expect(toJsonValue(true)).toBe(true);
    expect(toJsonValue(null)).toBeNull();
    expect(toJsonValue(9007199254740991)).toBe(9007199254740991);
  });
});
