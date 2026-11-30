import * as http from 'http';
import {
  NexusAbAddonNotAvailableError,
  NexusBillingError,
  NexusError,
  NexusNotFoundError,
  NexusQuarantinedError,
  NexusRateLimitedError,
  NexusResponseTooLargeError,
  NexusTimeoutError,
  NexusUnauthorizedError,
} from './errors.js';
import {
  createAgents,
  destroyAgents,
  httpRequest,
  isSuccess,
  mapErrorResponse,
  type HttpResponse,
} from './http.js';
import { parseJsonLossless } from './json.js';
import { startMockServer } from './test-helpers.js';

/** Narrows to an error class, failing the test when the value is not one. */
function narrow<T>(value: unknown, type: abstract new (...args: never[]) => T): T {
  if (!(value instanceof type)) throw new Error(`expected an instance of ${type.name}`);
  return value;
}

const agents = createAgents();

afterAll(() => {
  destroyAgents(agents);
});

function request(
  endpoint: string,
  pathAndQuery: string,
  overrides: Partial<Parameters<typeof httpRequest>[0]> = {},
): Promise<HttpResponse> {
  return httpRequest({
    method: 'GET',
    url: new URL(endpoint + pathAndQuery),
    agent: agents.request.http,
    connectTimeoutMs: 2_000,
    requestTimeoutMs: 2_000,
    deadlineMs: 10_000,
    maxResponseBytes: 1_024 * 1_024,
    ...overrides,
  });
}

describe('httpRequest body decoding', () => {
  /**
   * The defect this replaces: the body was accumulated with `data += chunk` on raw
   * `Buffer`s, which calls `toString()` on each chunk independently. A UTF-8
   * sequence split across a TCP chunk boundary therefore decoded to two replacement
   * characters - and nothing failed, because the surrounding JSON was still valid.
   * Any secret or config value with a non-ASCII character could come back wrong.
   */
  it('decodes a multi-byte character split across two chunks', async () => {
    const payload = Buffer.from(JSON.stringify({ secret: 'tükörfúrógép 🔑' }), 'utf8');
    // Split inside a multi-byte sequence: the first continuation byte we can find.
    const splitAt = payload.findIndex((byte, index) => index > 0 && (byte & 0xc0) === 0x80);
    expect(splitAt).toBeGreaterThan(0);

    const server = await startMockServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write(payload.subarray(0, splitAt));
      // A second event-loop turn guarantees a separate write, so the client really
      // does observe the sequence in two pieces.
      setTimeout(() => {
        res.end(payload.subarray(splitAt));
      }, 10);
    });
    try {
      const res = await request(server.endpoint, '/');
      expect(res.body).toBe(payload.toString('utf8'));
      expect((parseJsonLossless(res.body) as { secret: string }).secret).toBe('tükörfúrógép 🔑');
      expect(res.body).not.toContain('�');
    } finally {
      await server.close();
    }
  });

  it('preserves the query string', async () => {
    const server = await startMockServer((_req, res) => {
      res.writeHead(200).end('{}');
    });
    try {
      await request(server.endpoint, '/v1/secrets/x?version=3');
      expect(server.requests[0]!.path).toBe('/v1/secrets/x?version=3');
    } finally {
      await server.close();
    }
  });

  /**
   * Node sets `Host` from the request target, including the port when it is not the
   * scheme's default. The SDK used to overwrite it with the hostname alone, which
   * silently dropped the port for any endpoint that had one.
   */
  it('sends a Host header that includes the port', async () => {
    const server = await startMockServer((_req, res) => {
      res.writeHead(200).end('{}');
    });
    try {
      await request(server.endpoint, '/');
      const host = server.requests[0]!.headers.host;
      expect(host).toBe(new URL(server.endpoint).host);
      expect(host).toMatch(/:\d+$/);
    } finally {
      await server.close();
    }
  });
});

describe('httpRequest limits', () => {
  it('fails with a size error rather than parsing a truncated body', async () => {
    const server = await startMockServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ padding: 'x'.repeat(4_096) }));
    });
    try {
      await expect(request(server.endpoint, '/', { maxResponseBytes: 128 })).rejects.toThrow(
        NexusResponseTooLargeError,
      );
    } finally {
      await server.close();
    }
  });

  it('reports the limit in the error', async () => {
    const server = await startMockServer((_req, res) => {
      res.writeHead(200).end('x'.repeat(500));
    });
    try {
      await expect(request(server.endpoint, '/', { maxResponseBytes: 100 })).rejects.toThrow(
        /100-byte limit/,
      );
    } finally {
      await server.close();
    }
  });

  it('bounds a stalled response with the inactivity deadline', async () => {
    const server = await startMockServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"partial":');
      // and then nothing, ever
    });
    try {
      await expect(request(server.endpoint, '/', { requestTimeoutMs: 150 })).rejects.toThrow(
        NexusTimeoutError,
      );
    } finally {
      await server.close();
    }
  });

  /**
   * `request.setTimeout` cannot cover this: it is armed only once the socket is
   * connected, so a connect that never completes is bounded by nothing. 203.0.113.0/24
   * is reserved for documentation and is not routable, which makes it a reliable
   * black hole.
   */
  it('bounds connection establishment separately', async () => {
    await expect(
      httpRequest({
        method: 'GET',
        url: new URL('http://203.0.113.1:81/'),
        agent: agents.request.http,
        connectTimeoutMs: 200,
        deadlineMs: 10_000,
        maxResponseBytes: 1_024,
      }),
    ).rejects.toThrow(/timed out after 200ms/);
  });
});

describe('mapErrorResponse', () => {
  const res = (statusCode: number, body = ''): HttpResponse => ({
    statusCode,
    headers: {},
    body,
  });

  /**
   * One mapping for every endpoint. Each call site used to carry its own `switch`,
   * so the same status meant different things depending on the method: 429 was a
   * rate limit on writes, a generic failure on evaluation, and only the sync path
   * recognised a quarantine body at all.
   */
  it.each([
    [401, NexusUnauthorizedError],
    [402, NexusBillingError],
    [404, NexusNotFoundError],
    [429, NexusRateLimitedError],
    [500, NexusError],
    [418, NexusError],
  ])('maps %i', (status, expected) => {
    expect(mapErrorResponse('op', res(status))).toBeInstanceOf(expected);
  });

  it('recognises a quarantine 429 on any endpoint', () => {
    const body = JSON.stringify({
      error: 'quarantined',
      reason: 'abuse',
      expires_at: '2026-07-28T12:00:00Z',
    });
    const err = mapErrorResponse('setSecret', res(429, body));
    expect(err).toBeInstanceOf(NexusQuarantinedError);
    expect(narrow(err, NexusQuarantinedError).reason).toBe('abuse');
  });

  it('treats a non-quarantine 429 body as plain rate limiting', () => {
    expect(mapErrorResponse('op', res(429, '{"error":"rate_limited"}'))).toBeInstanceOf(
      NexusRateLimitedError,
    );
  });

  it('maps 403 to the AB add-on error only where that is what it means', () => {
    expect(
      mapErrorResponse('evaluateAB', res(403, '{"error":"ab_testing add-on not active"}'), {
        abAddon: true,
      }),
    ).toBeInstanceOf(NexusAbAddonNotAvailableError);
    expect(mapErrorResponse('setSecret', res(403))).not.toBeInstanceOf(
      NexusAbAddonNotAvailableError,
    );
  });

  it('names the operation in the fallback message', () => {
    expect(mapErrorResponse('evaluateFlags', res(503)).message).toMatch(
      /evaluateFlags: HTTP 503/,
    );
  });
});

describe('isSuccess', () => {
  it.each([200, 201, 204, 299])('accepts %i', (status) => {
    expect(isSuccess(status)).toBe(true);
  });
  it.each([0, 199, 300, 304, 400, 500])('rejects %i', (status) => {
    expect(isSuccess(status)).toBe(false);
  });
});

describe('createAgents', () => {
  /**
   * Using `http.globalAgent` would mean the SDK's pooling behaviour is whatever the
   * application, or an unrelated library, last set process-wide.
   */
  it('owns its pools rather than borrowing the process-global one', () => {
    expect(agents.request.http).not.toBe(http.globalAgent);
    expect(agents.stream.http).not.toBe(http.globalAgent);
    expect(agents.request.http).not.toBe(agents.stream.http);
  });

  /**
   * A request socket must not survive from one sync to the next, or the SDK pins one
   * resolved address for the life of the process and never observes a DNS change.
   * The stream socket is idle by design between events, so it gets no such timeout -
   * it has the idle deadline instead.
   */
  it('expires idle request sockets but not stream sockets', () => {
    // `options` is present at runtime but absent from @types/node 22's `Agent`.
    const opts = (agent: http.Agent): http.AgentOptions =>
      (agent as unknown as { options: http.AgentOptions }).options;

    expect(opts(agents.request.http).timeout).toBe(30_000);
    expect(opts(agents.request.https).timeout).toBe(30_000);
    expect(opts(agents.stream.http).timeout).toBeUndefined();
    expect(opts(agents.request.http).keepAlive).toBe(true);
    expect(opts(agents.stream.http).keepAlive).toBe(true);
  });
});
