import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { NexusError, NexusTimeoutError } from './errors.js';
import {
  createAgents,
  destroyAgents,
  envProxyEnabled,
  httpRequest,
  type HttpRequestOptions,
} from './http.js';
import { startMockServer } from './test-helpers.js';

const agents = createAgents({ useEnvProxy: false });

afterAll(() => {
  destroyAgents(agents);
});

function request(url: string, overrides: Partial<HttpRequestOptions> = {}): ReturnType<typeof httpRequest> {
  return httpRequest({
    method: 'GET',
    url: new URL(url),
    agent: agents.request.http,
    connectTimeoutMs: 2_000,
    requestTimeoutMs: 2_000,
    deadlineMs: 5_000,
    maxResponseBytes: 1_024 * 1_024,
    ...overrides,
  });
}

describe('httpRequest overall deadline', () => {
  it('aborts a response that drips one byte just inside the inactivity deadline', async () => {
    const timers: NodeJS.Timeout[] = [];
    const server = await startMockServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      timers.push(setInterval(() => res.write(' '), 150));
    });
    const started = performance.now();
    try {
      await expect(
        request(`${server.endpoint}/v1/sync`, { requestTimeoutMs: 200, deadlineMs: 600 }),
      ).rejects.toBeInstanceOf(NexusTimeoutError);
      const elapsed = performance.now() - started;
      expect(elapsed).toBeGreaterThanOrEqual(550);
      expect(elapsed).toBeLessThan(1_500);
    } finally {
      for (const t of timers) clearInterval(t);
      await server.close();
    }
  });

  it('bounds a request queued behind maxSockets', async () => {
    const server = await startMockServer(() => {
      // Never answers: the first request holds the only socket.
    });
    const single = new http.Agent({ keepAlive: true, maxSockets: 1 });
    try {
      const first = request(`${server.endpoint}/hold`, { agent: single, deadlineMs: 3_000 });
      first.catch(() => undefined);
      const started = performance.now();
      await expect(
        request(`${server.endpoint}/queued`, { agent: single, deadlineMs: 300 }),
      ).rejects.toBeInstanceOf(NexusTimeoutError);
      expect(performance.now() - started).toBeLessThan(1_500);
    } finally {
      single.destroy();
      await server.close();
    }
  });
});

describe('httpRequest cancellation', () => {
  it('rejects with the caller signal reason and stops the request', async () => {
    const server = await startMockServer(() => {
      // Hangs until aborted.
    });
    const controller = new AbortController();
    const reason = new Error('caller gave up');
    try {
      const pending = request(`${server.endpoint}/v1/sync`, { signal: controller.signal });
      setTimeout(() => controller.abort(reason), 50);
      await expect(pending).rejects.toBe(reason);
    } finally {
      await server.close();
    }
  });

  it('sends nothing when the signal is already aborted', async () => {
    const server = await startMockServer((_req, res) => res.end('{}'));
    const reason = new Error('already aborted');
    try {
      await expect(
        request(`${server.endpoint}/v1/sync`, { signal: AbortSignal.abort(reason) }),
      ).rejects.toBe(reason);
      expect(server.requests).toHaveLength(0);
    } finally {
      await server.close();
    }
  });
});

describe('httpRequest response completeness', () => {
  it('rejects a response closed before its declared length arrived', async () => {
    const server = await startMockServer((_req, res) => {
      res.writeHead(200, { 'Content-Length': '100' });
      res.write('0123456789');
      setTimeout(() => res.socket?.destroy(), 20);
    });
    try {
      await expect(request(`${server.endpoint}/v1/sync`)).rejects.toBeInstanceOf(NexusError);
    } finally {
      await server.close();
    }
  });
});

describe('httpRequest IPv6 loopback', () => {
  let server: http.Server | null = null;
  let port = 0;

  beforeAll(async () => {
    const candidate = http.createServer((_req, res) => res.end('ok'));
    port = await new Promise<number>((resolve) => {
      candidate.once('error', () => resolve(0));
      candidate.listen(0, '::1', () => resolve((candidate.address() as AddressInfo).port));
    });
    server = port === 0 ? null : candidate;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => (server === null ? resolve() : server.close(() => resolve())));
  });

  it('reaches http://[::1]:<port>', async (ctx) => {
    if (server === null) ctx.skip();
    const res = await request(`http://[::1]:${String(port)}/v1/sync`);
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('ok');
  });
});

describe('createAgents', () => {
  it('pins TLS 1.2 as the floor on both https agents', () => {
    expect((agents.request.https as unknown as { options: { minVersion?: string } }).options.minVersion).toBe('TLSv1.2');
    expect((agents.stream.https as unknown as { options: { minVersion?: string } }).options.minVersion).toBe('TLSv1.2');
  });

  it("follows Node's env proxy only when it is enabled", () => {
    const proxied = createAgents({ useEnvProxy: true });
    try {
      for (const agent of [proxied.request.http, proxied.request.https, proxied.stream.http, proxied.stream.https]) {
        // Identity, not equality: a failing equality assertion would print the whole environment.
        expect((agent as unknown as { options: { proxyEnv?: unknown } }).options.proxyEnv === process.env).toBe(true);
      }
      for (const agent of [agents.request.http, agents.stream.https]) {
        expect((agent as unknown as { options: { proxyEnv?: unknown } }).options.proxyEnv).toBeUndefined();
      }
    } finally {
      destroyAgents(proxied);
    }
  });
});

describe('envProxyEnabled', () => {
  it('is on for each of the three switches Node reads', () => {
    expect(envProxyEnabled({ NODE_USE_ENV_PROXY: '1' }, [])).toBe(true);
    expect(envProxyEnabled({}, ['--use-env-proxy'])).toBe(true);
    expect(envProxyEnabled({ NODE_OPTIONS: '--max-old-space-size=512 --use-env-proxy' }, [])).toBe(true);
  });

  it('is off otherwise', () => {
    expect(envProxyEnabled({}, [])).toBe(false);
    expect(envProxyEnabled({ NODE_USE_ENV_PROXY: '0', NODE_OPTIONS: '--use-env-proxy-x' }, [])).toBe(false);
  });
});

describe('credential-bearing requests', () => {
  it('do not follow a redirect and send no cookie back', async () => {
    const srv = await startMockServer((req, res) => {
      if (req.url === '/v1/sync') {
        res.writeHead(302, { Location: '/elsewhere', 'Set-Cookie': 'session=tracked; Path=/' }).end();
        return;
      }
      res.writeHead(200).end('{}');
    });
    try {
      const first = await request(`${srv.endpoint}/v1/sync`, { headers: { 'X-Nexus-API-Key': 'wxs_test' } });
      expect(first.statusCode).toBe(302);
      await request(`${srv.endpoint}/v1/flags`, { headers: { 'X-Nexus-API-Key': 'wxs_test' } });
      expect(srv.requestsTo('/elsewhere')).toHaveLength(0);
      expect(srv.requestsTo('/v1/flags')[0]?.headers.cookie).toBeUndefined();
    } finally {
      await srv.close();
    }
  });
});
