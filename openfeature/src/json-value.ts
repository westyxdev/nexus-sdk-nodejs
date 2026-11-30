import type { JsonValue } from '@openfeature/server-sdk';

/** An integer outside +-2^53: a `JsonValue` number cannot hold it. */
export class JsonValueRangeError extends Error {}

/** A value nested deeper than `MAX_JSON_DEPTH`. */
export class JsonValueDepthError extends Error {}

/** Deeper nesting is refused rather than recursed into. */
export const MAX_JSON_DEPTH = 64;

/**
 * Converts a config value into an OpenFeature `JsonValue` - always a fresh copy, so
 * the caller can change it without changing what the client serves everyone else.
 *
 * A `bigint` inside +-2^53 becomes a `number`; one outside it throws
 * `JsonValueRangeError`, because a `JsonValue` number would hold a different value
 * and a string would silently change its type. Nesting past `MAX_JSON_DEPTH`
 * throws `JsonValueDepthError`.
 */
export function toJsonValue(raw: unknown, depth = 0): JsonValue {
  if (typeof raw === 'bigint') {
    if (raw >= MIN_SAFE && raw <= MAX_SAFE) return Number(raw);
    throw new JsonValueRangeError('integer beyond 2^53');
  }
  if (Array.isArray(raw)) {
    if (depth >= MAX_JSON_DEPTH) throw new JsonValueDepthError(`nested deeper than ${String(MAX_JSON_DEPTH)}`);
    return raw.map((element: unknown) => toJsonValue(element, depth + 1));
  }
  if (raw !== null && typeof raw === 'object') {
    if (depth >= MAX_JSON_DEPTH) throw new JsonValueDepthError(`nested deeper than ${String(MAX_JSON_DEPTH)}`);
    // fromEntries defines own properties, so a "__proto__" key stays a key.
    return Object.fromEntries(
      Object.entries(raw as Record<string, unknown>).map(([key, value]) => [key, toJsonValue(value, depth + 1)]),
    );
  }
  return raw as JsonValue;
}

const MIN_SAFE = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
