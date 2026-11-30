import * as errors from './errors.js';
import {
  NexusAbAddonNotAvailableError,
  NexusApiError,
  NexusQuarantinedError,
  NexusRateLimitedError,
} from './errors.js';
import { mapErrorResponse, type HttpResponse } from './http.js';

/** Narrows to an error class, failing the test when the value is not one. */
function narrow<T>(value: unknown, type: abstract new (...args: never[]) => T): T {
  if (!(value instanceof type)) throw new Error(`expected an instance of ${type.name}`);
  return value;
}

const ADDON = '{"error":"ab_testing add-on not active"}';

function res(statusCode: number, body = '', headers: HttpResponse['headers'] = {}): HttpResponse {
  return { statusCode, headers, body };
}

const TenantDeleted = (errors as Record<string, unknown>).NexusTenantDeletedError as
  | (new (...args: never[]) => Error)
  | undefined;

describe('403 on evaluateAB', () => {
  it('is the add-on error only for the backend add-on code', () => {
    expect(mapErrorResponse('evaluateAB', res(403, ADDON), { abAddon: true })).toBeInstanceOf(
      NexusAbAddonNotAvailableError,
    );
  });

  it('is a plain API error for any other 403, including an empty body', () => {
    for (const body of ['', '{"error":"developer_wif_env_not_allowed"}', '<html>WAF</html>']) {
      const err = mapErrorResponse('evaluateAB', res(403, body), { abAddon: true });
      expect(err).not.toBeInstanceOf(NexusAbAddonNotAvailableError);
      expect(err).toBeInstanceOf(NexusApiError);
      expect(narrow(err, NexusApiError).status).toBe(403);
    }
  });
});

describe('410 tenant_deleted', () => {
  it('maps to NexusTenantDeletedError on every operation', () => {
    expect(TenantDeleted).toBeDefined();
    for (const op of ['sync', 'evaluateAB', 'setSecret', 'token-exchange']) {
      const err = mapErrorResponse(op, res(410, '{"error":"tenant_deleted"}'));
      expect(err).toBeInstanceOf(TenantDeleted ?? Error);
      expect(err).toBeInstanceOf(NexusApiError);
      expect(narrow(err, NexusApiError).status).toBe(410);
      expect(narrow(err, NexusApiError).code).toBe('tenant_deleted');
    }
  });
});

describe('429', () => {
  it('exposes the Retry-After delay on a plain rate limit', () => {
    const err = mapErrorResponse('sync', res(429, '', { 'retry-after': '7' }));
    expect(err).toBeInstanceOf(NexusRateLimitedError);
    expect(narrow(err, NexusRateLimitedError).retryAfterMs).toBe(7_000);
    const none = mapErrorResponse('sync', res(429));
    expect(narrow(none, NexusRateLimitedError).retryAfterMs).toBeNull();
  });

  it('treats a quarantine body with an unreadable expiry as a plain rate limit', () => {
    const err = mapErrorResponse('sync', res(429, '{"error":"quarantined","expires_at":"soon"}'));
    expect(err).toBeInstanceOf(NexusRateLimitedError);
  });

  it('does not throw when constructed with an invalid Date', () => {
    expect(() => new NexusQuarantinedError('abuse', new Date(Number.NaN))).not.toThrow();
  });
});

describe('server-supplied strings', () => {
  it('cap and strip control characters from reason and code', () => {
    const evil = `x\u001b[31mred\r\nforged ${'a'.repeat(500)}`;
    const q = narrow(mapErrorResponse(
      'sync',
      res(429, JSON.stringify({ error: 'quarantined', reason: evil, expires_at: '2099-01-01T00:00:00Z' })),
    ), NexusQuarantinedError);
    expect(q.reason.length).toBeLessThanOrEqual(128);
    // eslint-disable-next-line no-control-regex -- asserting control characters are gone
    expect(q.reason).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    // eslint-disable-next-line no-control-regex -- asserting control characters are gone
    expect(q.message).not.toMatch(/[\r\n\u001b]/);

    const api = narrow(mapErrorResponse('sync', res(500, JSON.stringify({ error: evil }))), NexusApiError);
    expect((api.code ?? '').length).toBeLessThanOrEqual(128);
    // eslint-disable-next-line no-control-regex -- asserting control characters are gone
    expect(api.code).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    // eslint-disable-next-line no-control-regex -- asserting control characters are gone
    expect(api.message).not.toMatch(/[\r\n\u001b]/);
  });
});
