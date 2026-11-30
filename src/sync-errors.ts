/**
 * What the server reports in the `errors` array of a `/v1/sync` response: the
 * resources it did not deliver, and why. No entry ever carries a value.
 */
export interface SyncError {
  /** `secret_not_set`, `config_unresolved_secret`, or a code a newer server adds. */
  readonly code: string;
  /** `secret` or `config`. */
  readonly resourceType: string;
  /** The key of the resource that was not delivered. */
  readonly key: string;
  /** `config_unresolved_secret` only: the secret the config references. */
  readonly secret?: string;
  /** A sentence explaining the omission. */
  readonly detail: string;
}

/** A sync reports at most this many omissions; a longer list is a malformed response. */
const MAX_SYNC_ERRORS = 200;
const MAX_FIELD_LENGTH = 512;

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value.slice(0, MAX_FIELD_LENGTH) : undefined;
}

/** Reads the wire array, keeping only well-formed entries: this field must never fail a sync. */
export function readSyncErrors(raw: unknown): readonly SyncError[] {
  if (!Array.isArray(raw)) return [];
  const out: SyncError[] = [];
  for (const item of raw.slice(0, MAX_SYNC_ERRORS) as unknown[]) {
    if (typeof item !== 'object' || item === null) continue;
    const entry = item as Record<string, unknown>;
    const code = text(entry.code);
    const resourceType = text(entry.resource_type);
    const key = text(entry.key);
    if (code === undefined || resourceType === undefined || key === undefined) continue;
    const secret = text(entry.secret);
    out.push({
      code,
      resourceType,
      key,
      ...(secret === undefined ? {} : { secret }),
      detail: text(entry.detail) ?? '',
    });
  }
  return out;
}

function identity(e: SyncError): string {
  return `${e.code}\u0000${e.resourceType}\u0000${e.key}\u0000${e.secret ?? ''}`;
}

/** The entries of `current` that `previous` did not already report. */
export function newSyncErrors(previous: readonly SyncError[], current: readonly SyncError[]): SyncError[] {
  const seen = new Set(previous.map(identity));
  return current.filter((e) => !seen.has(identity(e)));
}
