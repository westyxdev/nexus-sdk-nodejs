import { isIntegerLiteral, parseJsonLossless, stringifyLossless } from './json.js';

/**
 * The number 2^53 + 1 is the smallest integer a JavaScript `number` cannot
 * represent: it rounds to 2^53. Ids, amounts in minor units, and nanosecond
 * timestamps all live above that line, and `JSON.parse` rounds them silently,
 * with nothing reporting a problem.
 */
const BEYOND_SAFE = '9007199254740993';

describe('parseJsonLossless', () => {
  it('is what plain JSON.parse is not: exact at 2^53 + 1', () => {
    expect(JSON.parse(`{"id":${BEYOND_SAFE}}`)).toEqual({ id: 9_007_199_254_740_992 });
    expect(parseJsonLossless(`{"id":${BEYOND_SAFE}}`)).toEqual({ id: 9007199254740993n });
  });

  it('keeps a number a number whenever a number is exact', () => {
    const parsed = parseJsonLossless('{"a":1,"b":-42,"c":9007199254740991,"d":0}') as Record<
      string,
      unknown
    >;
    for (const key of ['a', 'b', 'c', 'd']) {
      expect(typeof parsed[key]).toBe('number');
    }
    expect(parsed).toEqual({ a: 1, b: -42, c: 9_007_199_254_740_991, d: 0 });
  });

  it('leaves fractional and exponential literals as numbers', () => {
    // Both are exactly representable, so converting them would change a consumer's
    // value type for no gain.
    const parsed = parseJsonLossless('{"a":1.5,"b":1e3,"c":1.0,"d":0.1}') as Record<
      string,
      unknown
    >;
    expect(Object.values(parsed).every((v) => typeof v === 'number')).toBe(true);
    expect(parsed).toEqual({ a: 1.5, b: 1000, c: 1, d: 0.1 });
  });

  it('handles negative and very large integers', () => {
    expect(parseJsonLossless(`{"n":-${BEYOND_SAFE}}`)).toEqual({ n: -9007199254740993n });
    expect(parseJsonLossless('{"n":123456789012345678901234567890}')).toEqual({
      n: 123456789012345678901234567890n,
    });
  });

  it('preserves nesting, strings, booleans and null untouched', () => {
    const input = `{"o":{"deep":[1,${BEYOND_SAFE},"s"]},"t":true,"z":null}`;
    expect(parseJsonLossless(input)).toEqual({
      o: { deep: [1, 9007199254740993n, 's'] },
      t: true,
      z: null,
    });
  });

  it('preserves multi-byte characters', () => {
    expect(parseJsonLossless('{"s":"tükörfúrógép 🔑"}')).toEqual({ s: 'tükörfúrógép 🔑' });
  });

  it('throws on malformed input, as JSON.parse does', () => {
    expect(() => parseJsonLossless('{"a":')).toThrow(SyntaxError);
  });
});

describe('isIntegerLiteral', () => {
  it.each(['0', '1', '-1', '9007199254740993'])('accepts %s', (source) => {
    expect(isIntegerLiteral(source)).toBe(true);
  });

  it.each(['1.0', '1e3', '1E+2', '-1.5', '', 'x'])('rejects %s', (source) => {
    expect(isIntegerLiteral(source)).toBe(false);
  });
});

describe('stringifyLossless', () => {
  it('writes a bigint as an exact unquoted number', () => {
    expect(stringifyLossless({ id: 9007199254740993n })).toBe(`{"id":${BEYOND_SAFE}}`);
  });

  it('plain JSON.stringify cannot do this at all', () => {
    expect(() => JSON.stringify({ id: 9007199254740993n })).toThrow(TypeError);
  });

  it('round-trips through parseJsonLossless unchanged', () => {
    const text = `{"a":1,"big":${BEYOND_SAFE},"s":"x","f":1.5,"nested":{"b":[${BEYOND_SAFE}]}}`;
    expect(stringifyLossless(parseJsonLossless(text))).toBe(text);
  });

  it('renders undefined as null rather than returning undefined', () => {
    expect(stringifyLossless(undefined)).toBe('null');
  });
});
