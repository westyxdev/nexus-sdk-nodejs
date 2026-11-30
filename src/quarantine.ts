/** Shape of the backend's quarantine 429 body. */
export interface QuarantineBody {
  error: string;
  reason: string;
  expires_at: string;
}

/**
 * Recognises a quarantine 429 body and extracts its reason and expiry.
 *
 * Returns `null` for anything that is not one - a plain rate-limit body, an HTML
 * error page from an intermediary, a truncated fragment - so the caller can treat
 * the response as ordinary rate limiting instead.
 */
export function tryParseQuarantine(body: string): { reason: string; expiresAt: Date } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const candidate = parsed as Partial<QuarantineBody>;
  if (candidate.error !== 'quarantined') return null;
  if (typeof candidate.expires_at !== 'string') return null;
  const expiresAt = new Date(candidate.expires_at);
  if (Number.isNaN(expiresAt.getTime())) return null;
  // `reason` is informational and server-supplied; a body without one is still a
  // valid quarantine and must not be downgraded to plain rate limiting.
  return { reason: typeof candidate.reason === 'string' ? candidate.reason : 'quarantined', expiresAt };
}
