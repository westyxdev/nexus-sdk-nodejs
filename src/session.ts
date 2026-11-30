import type { WIFProviderReported } from './wif';

/**
 * Refresh the WIF session this far ahead of its expiry.
 *
 * Lives here rather than on the client so every credential source can select
 * against the same window: a source that hands back a session already inside it
 * would be re-read on every request until the session truly expired.
 */
export const SESSION_REFRESH_WINDOW_MS = 60_000;

/** Internal - the most recently issued session JWT plus its metadata. */
export interface Session {
  readonly token: string;
  readonly expiresAt: number; // Date.now() + expires_in*1000
  readonly serviceKind: string;
  readonly wifProvider: WIFProviderReported;
}

/** A Nexus session that has already been issued - used as the Bearer directly. */
export interface IssuedSession {
  readonly token: string;
  /** Epoch milliseconds. */
  readonly expiresAt: number;
  /** `''` when the source cannot know it; the sync response supplies it instead. */
  readonly serviceKind: string;
}

/** Returns `true` when the session is missing or expires within `windowMs`. */
export function sessionExpiringSoon(session: Session | null, windowMs: number): boolean {
  if (!session) return true;
  return Date.now() + windowMs >= session.expiresAt;
}
