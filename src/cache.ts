import type { SyncResponse } from './types';

/**
 * Holds the most recent successful sync snapshot.
 *
 * Reads always return the cached snapshot, whether or not it is older than the
 * TTL: serving slightly stale configuration is always preferable to blocking an
 * application read on a network call. The TTL is therefore purely a refresh
 * interval and lives on the client, which owns the poll timer - the cache used to
 * carry a second copy of it plus an `isExpired()` nothing called, and the two
 * silently diverged as soon as an SSE connection lengthened the poll interval.
 */
export class Cache {
  private data: SyncResponse | null = null;
  private etag: string | null = null;

  set(data: SyncResponse, etag: string | null): void {
    this.data = data;
    this.etag = etag;
  }

  get(): SyncResponse | null {
    return this.data;
  }

  getEtag(): string | null {
    return this.etag;
  }
}
