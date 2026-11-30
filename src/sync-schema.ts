import { NexusResponseMalformedError } from './errors';
import { deepFreeze, parseJsonLossless } from './json';
import type { ConfigEntry, FlagEntry, SecretEntry, SyncResponse } from './types';

/** A validated `/v1/sync` body: the frozen snapshot plus the raw `errors` field. */
export interface ParsedSync {
  readonly snapshot: SyncResponse;
  /** Read through `readSyncErrors`, which tolerates any shape. */
  readonly errors: unknown;
}

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Validates a `/v1/sync` body before anything reaches the cache.
 *
 * The indices are null-prototype objects, so `toString` or `__proto__` never
 * resolves to an inherited member, and the whole snapshot is frozen once here so
 * a caller holding a config object cannot change what every other reader sees.
 *
 * @throws {NexusResponseMalformedError} when the body is not a sync document.
 */
export function parseSyncResponse(body: string): ParsedSync {
  const fail = (detail: string): never => {
    throw new NexusResponseMalformedError('sync', detail);
  };
  let root: unknown;
  try {
    root = parseJsonLossless(body, 'sync');
  } catch (err) {
    if (err instanceof NexusResponseMalformedError) throw err;
    return fail('not JSON');
  }
  if (!isObject(root)) return fail('the root is not an object');
  if (typeof root.synced_at !== 'string') return fail('synced_at is not a string');
  if (typeof root.key_type !== 'string' || root.key_type === '') {
    return fail('key_type is not a non-empty string');
  }
  if (root.service_kind !== undefined && typeof root.service_kind !== 'string') {
    return fail('service_kind is not a string');
  }

  const configs = index<ConfigEntry>(root.configs, 'configs', fail, (entry) =>
    'value' in entry ? { value: entry.value, source: text(entry.source) } : null,
  );
  const flags = index<FlagEntry>(root.flags, 'flags', fail, (entry) =>
    typeof entry.is_active === 'boolean' ? { is_active: entry.is_active, source: text(entry.source) } : null,
  );
  const secrets =
    root.secrets === undefined
      ? undefined
      : index<SecretEntry>(root.secrets, 'secrets', fail, (entry) =>
          typeof entry.value === 'string' && (entry.type === 'text' || entry.type === 'file')
            ? {
                value: entry.value,
                version: typeof entry.version === 'number' ? entry.version : 0,
                type: entry.type,
                source: text(entry.source),
              }
            : null,
        );

  const snapshot: SyncResponse = {
    synced_at: root.synced_at,
    key_type: root.key_type,
    ...(root.service_kind === undefined ? {} : { service_kind: root.service_kind }),
    configs,
    flags,
    ...(secrets === undefined ? {} : { secrets }),
  };
  return { snapshot: deepFreeze(snapshot), errors: root.errors };
}

function index<T>(
  raw: unknown,
  field: string,
  fail: (detail: string) => never,
  entry: (value: Json) => T | null,
): Record<string, T> {
  const out = Object.create(null) as Record<string, T>;
  if (raw === undefined) return out;
  if (!isObject(raw)) return fail(`${field} is not an object`);
  for (const [key, value] of Object.entries(raw)) {
    const parsed = isObject(value) ? entry(value) : null;
    if (parsed === null) return fail(`${field} entry ${JSON.stringify(key.slice(0, 64))} has the wrong shape`);
    out[key] = parsed;
  }
  return out;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** `/v1/flags/evaluate`: `{ flags: { key: boolean } }`. */
export function parseEvaluateFlags(body: string): Record<string, boolean> {
  return booleanMap(decodeObject(body, 'evaluateFlags'), 'evaluateFlags', 'flags');
}

/** `/v1/flags/evaluate-ab`: `{ results: { key: boolean }, missing?: string[] }`. */
export function parseEvaluateAB(body: string): { results: Record<string, boolean>; missing: string[] } {
  const root = decodeObject(body, 'evaluateAB');
  const missing = Array.isArray(root.missing)
    ? root.missing.filter((k): k is string => typeof k === 'string')
    : [];
  return { results: booleanMap(root, 'evaluateAB', 'results'), missing };
}

function decodeObject(body: string, operation: string): Json {
  let root: unknown;
  try {
    root = parseJsonLossless(body, operation);
  } catch (err) {
    if (err instanceof NexusResponseMalformedError) throw err;
    throw new NexusResponseMalformedError(operation, 'not JSON');
  }
  if (!isObject(root)) throw new NexusResponseMalformedError(operation, 'the root is not an object');
  return root;
}

function booleanMap(root: Json, operation: string, field: string): Record<string, boolean> {
  const raw = root[field];
  if (!isObject(raw)) throw new NexusResponseMalformedError(operation, `${field} is not an object`);
  const out = Object.create(null) as Record<string, boolean>;
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== 'boolean') {
      throw new NexusResponseMalformedError(operation, `${field} entry is not a boolean`);
    }
    out[key] = value;
  }
  return out;
}
