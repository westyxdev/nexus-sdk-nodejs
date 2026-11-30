import { tryParseQuarantine } from './quarantine.js';

describe('tryParseQuarantine', () => {
  it('returns parsed values for valid quarantine body', () => {
    const expiresAt = new Date(Date.now() + 600_000);
    const body = JSON.stringify({ error: 'quarantined', reason: 'abuse', expires_at: expiresAt.toISOString() });
    const result = tryParseQuarantine(body);
    expect(result).not.toBeNull();
    expect(result!.reason).toBe('abuse');
    expect(Math.abs(result!.expiresAt.getTime() - expiresAt.getTime())).toBeLessThan(1000);
  });

  it('returns null for non-quarantine 429 body', () => {
    expect(tryParseQuarantine('{"error":"rate-limited"}')).toBeNull();
  });

  it('returns null for malformed JSON', () => {
    expect(tryParseQuarantine('not json')).toBeNull();
  });

  it('returns null for invalid date', () => {
    expect(tryParseQuarantine('{"error":"quarantined","reason":"abuse","expires_at":"not-a-date"}')).toBeNull();
  });

  it('returns null for empty string', () => {
    expect(tryParseQuarantine('')).toBeNull();
  });
});
