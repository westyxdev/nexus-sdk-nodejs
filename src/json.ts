import { NexusResponseMalformedError } from './errors';

/**
 * Preserves integers above 2^53 - which `JSON.parse`'s `number` cannot hold
 * exactly - as `BigInt`, using Node 22's `JSON.parse` source-text context and
 * `JSON.rawJSON`. Every other value decodes exactly as `JSON.parse` would.
 */

/**
 * Minimal declarations for the `json-parse-with-source` additions. TypeScript's
 * bundled `ES2022` library predates them, while every runtime the SDK supports
 * (Node >= 22) implements them - verified against Node 22.22.0.
 */
interface JsonParseContext {
  readonly source?: string;
}

type JsonReviverWithSource = (
  this: unknown,
  key: string,
  value: unknown,
  context?: JsonParseContext,
) => unknown;

interface RawJsonCapableJson {
  parse(text: string, reviver?: JsonReviverWithSource): unknown;
  rawJSON(text: string): unknown;
  isRawJSON(value: unknown): boolean;
}

const JSONWithSource = JSON as unknown as RawJsonCapableJson;

/**
 * Reports whether a JSON number literal denotes an integer - no fraction and no
 * exponent. `1e3` and `1.0` are excluded deliberately: both are exactly
 * representable as doubles, so there is nothing to preserve, and treating them as
 * integers would change a consumer's value type for no benefit.
 */
export function isIntegerLiteral(source: string): boolean {
  return /^-?\d+$/.test(source);
}

/**
 * Parses JSON, preserving integers that a `number` cannot hold exactly as
 * `BigInt`. Every other value decodes exactly as `JSON.parse` would.
 */
export function parseJsonLossless(text: string, operation = 'response'): unknown {
  return JSONWithSource.parse(text, function reviveExact(_key, value, context) {
    if (typeof value !== 'number' || context?.source === undefined) return value;
    if (Number.isSafeInteger(value)) return value;
    const source = context.source;
    if (!isIntegerLiteral(source)) return value;
    // BigInt() is quadratic in the digit count; checked before converting.
    const digits = source.startsWith('-') ? source.length - 1 : source.length;
    if (digits > MAX_INTEGER_DIGITS) {
      throw new NexusResponseMalformedError(
        operation,
        `an integer literal has ${String(digits)} digits (limit ${String(MAX_INTEGER_DIGITS)})`,
      );
    }
    return BigInt(source);
  });
}

/** Longest integer literal decoded to a `bigint`; a longer one fails the decode. */
export const MAX_INTEGER_DIGITS = 1_000;

/** Freezes a decoded JSON value and everything inside it, so no reader can change it. */
export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

/**
 * Serialises a value parsed by `parseJsonLossless` back to JSON text, writing a
 * `BigInt` as an exact unquoted number rather than throwing (which is what
 * `JSON.stringify` does with a `BigInt` on its own).
 */
export function stringifyLossless(value: unknown): string {
  // `JSON.stringify` yields `undefined` - not a string - for a top-level undefined,
  // function, or symbol. Its type signature does not say so, so the case is handled
  // here rather than with a `??` the compiler believes is unreachable.
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    return 'null';
  }
  return JSON.stringify(value, (_key, entry: unknown) =>
    typeof entry === 'bigint' ? JSONWithSource.rawJSON(entry.toString()) : entry,
  );
}
