import { randomUUID } from 'node:crypto';
import type * as http from 'node:http';
import { NexusClient } from './client.js';
import { NexusQuarantinedError, NexusServiceLockedError } from './errors.js';
import { createAgents, destroyAgents } from './http.js';
import { ObserverDispatcher } from './observer.js';
import { StreamManager } from './stream.js';
import { capturingLogger, delay, startMockServer, syncPayload, waitFor, type MockServer } from './test-helpers.js';
import { HaltState } from './halt.js';
import { setTimingForTests } from './timing.js';

const SYNC = JSON.stringify(syncPayload({ flags: { f: { is_active: true, source: 'service' } } }));
const json = (res: http.ServerResponse, status: number, body: string): void => {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(body);
};
const sse = (res: http.ServerResponse): void => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.flushHeaders();
};

let restoreTiming: () => void = () => undefined;
beforeEach(() => {
  restoreTiming = setTimingForTests({ haltRetryMs: 300, backoffInitialMs: 20, streamStableMs: 500, random: () => 0.999 });
});
afterEach(() => {
  restoreTiming();
});

type Route = (req: http.IncomingMessage, res: http.ServerResponse, n: { stream: number; sync: number }) => void;
async function server(route: Route): Promise<MockServer> {
  const n = { stream: 0, sync: 0 };
  return startMockServer((req, res) => {
    if (req.url === '/v1/stream') n.stream++;
    if (req.url === '/v1/sync') n.sync++;
    route(req, res, n);
  });
}

describe('permanent refusals on the stream', () => {
  it.each([
    [401, '{"error":"invalid API key"}', 'unauthorized'],
    [404, '{"error":"not found"}', 'not_found'],
    [410, '{"error":"tenant_deleted"}', 'tenant_deleted'],
  ])('%s stops reconnects for the hold window and sets haltReason', async (status, body, reason) => {
    const srv = await server((req, res) => (req.url === '/v1/stream' ? json(res, status, body) : json(res, 200, SYNC)));
    const c = await NexusClient.create({ endpoint: srv.endpoint, apiKey: 'wxs_halt' });
    try {
      await waitFor(() => srv.requestsTo('/v1/stream').length === 1);
      await delay(200);
      expect(srv.requestsTo('/v1/stream')).toHaveLength(1);
      expect(c.haltReason).toBe(reason);
      await waitFor(() => srv.requestsTo('/v1/stream').length >= 2, { timeoutMs: 1_500 });
    } finally {
      await c.close();
      await srv.close();
    }
  });
});

describe('the hold timer', () => {
  it('resumes the stream when the hold lapses between the check and the reschedule', async () => {
    const srv = await server((req, res) =>
      req.url === '/v1/stream' ? json(res, 401, '{"error":"invalid API key"}') : json(res, 200, SYNC),
    );
    const c = await NexusClient.create({ endpoint: srv.endpoint, apiKey: 'wxs_timer' });
    const internals = c as unknown as {
      halt: { retryAt(): number | null };
      haltTimer: NodeJS.Timeout | null;
      onHaltTimer(): void;
      stream: { generation: number; status: string };
    };
    try {
      // The stream records the hold itself and stops in fallback - the state the race needs.
      await waitFor(() => c.haltReason === 'unauthorized' && internals.stream.status === 'fallback');
      const until = internals.halt.retryAt() ?? 0;
      if (internals.haltTimer !== null) clearTimeout(internals.haltTimer);
      const generation = internals.stream.generation;
      // The timer fired a moment early: the first clock read still sees the hold, every
      // later read is past it - what a libuv timer and Date.now() can produce under load.
      const reads = [until - 1];
      const spy = vi.spyOn(Date, 'now').mockImplementation(() => reads.shift() ?? until + 1);
      try {
        internals.onHaltTimer();
      } finally {
        spy.mockRestore();
      }
      const resumed = internals.stream.generation > generation;
      expect(resumed || internals.haltTimer !== null).toBe(true);
    } finally {
      await c.close();
      await srv.close();
    }
  });
});

describe('holds learned by the stream reach the client', () => {
  it('402 sets billingOverdue and holds the background refresh', async () => {
    restoreTiming();
    restoreTiming = setTimingForTests({ haltRetryMs: 5_000, backoffInitialMs: 20, streamStableMs: 500, random: () => 0.999 });
    const srv = await server((req, res) => (req.url === '/v1/stream' ? json(res, 402, '{}') : json(res, 200, SYNC)));
    const c = await NexusClient.create({ endpoint: srv.endpoint, apiKey: 'wxs_halt', ttl: 1_000 });
    try {
      await waitFor(() => c.billingOverdue);
      expect(c.haltReason).toBe('billing_overdue');
      const syncs = srv.requestsTo('/v1/sync').length;
      await delay(1_200);
      expect(srv.requestsTo('/v1/sync')).toHaveLength(syncs);
    } finally {
      await c.close();
      await srv.close();
    }
  });

  it('403 environment_disabled sets the environment hold', async () => {
    const srv = await server((req, res) =>
      req.url === '/v1/stream' ? json(res, 403, '{"error":"environment_disabled"}') : json(res, 200, SYNC),
    );
    const c = await NexusClient.create({ endpoint: srv.endpoint, apiKey: 'wxs_halt' });
    try {
      await waitFor(() => c.haltReason === 'environment_disabled');
    } finally {
      await c.close();
      await srv.close();
    }
  });

  it('423 locks the client; connectStream is a no-op until refresh() succeeds', async () => {
    let locked = true;
    const srv = await server((req, res) => {
      if (req.url === '/v1/stream') {
        if (locked) json(res, 423, '{"error":"service_locked"}');
        else sse(res);
        return;
      }
      json(res, 200, SYNC);
    });
    const c = await NexusClient.create({ endpoint: srv.endpoint, apiKey: 'wxs_halt' });
    try {
      await waitFor(() => c.haltReason === 'service_locked');
      expect(c.streamStatus).toBe('fallback');
      c.connectStream();
      await delay(100);
      expect(srv.requestsTo('/v1/stream')).toHaveLength(1);
      locked = false;
      await c.refresh();
      expect(c.haltReason).toBeNull();
      await waitFor(() => c.streamConnected);
    } finally {
      await c.close();
      await srv.close();
    }
  });
});

describe('a halt learned on another path', () => {
  it('closes the open stream (a 401 on evaluateAB)', async () => {
    let streamClosed = false;
    const srv = await server((req, res) => {
      if (req.url === '/v1/stream') {
        sse(res);
        req.socket.once('close', () => (streamClosed = true));
        return;
      }
      if (req.url === '/v1/flags/evaluate-ab') {
        json(res, 401, '{"error":"invalid API key"}');
        return;
      }
      json(res, 200, SYNC);
    });
    const c = await NexusClient.create({ endpoint: srv.endpoint, apiKey: 'wxs_halt' });
    try {
      await waitFor(() => c.streamConnected);
      await expect(c.evaluateAB(['f'], 'u')).rejects.toThrow();
      await waitFor(() => streamClosed);
      expect(c.streamConnected).toBe(false);
      await delay(150);
      expect(srv.requestsTo('/v1/stream')).toHaveLength(1);
    } finally {
      await c.close();
      await srv.close();
    }
  });

  it('closes the stream when the token exchange inside authHeaders is locked', async () => {
    let exchanges = 0;
    const srv = await server((req, res) => {
      if (req.url === '/v1/auth/token-exchange') {
        exchanges++;
        if (exchanges === 1) json(res, 200, '{"session_token":"s","token_type":"Bearer","expires_in":61}');
        else json(res, 423, '{"error":"service_locked"}');
        return;
      }
      if (req.url === '/v1/stream') {
        sse(res);
        return;
      }
      json(res, 200, SYNC);
    });
    const c = await NexusClient.create({
      endpoint: srv.endpoint,
      wif: { enabled: true, exchangePayload: () => Promise.resolve({ kind: 'oidc', token: 't' }) },
    });
    try {
      // expires_in 61 s is inside the 60 s refresh window after one second.
      await delay(1_100);
      await expect(c.refresh()).rejects.toThrow();
      await waitFor(() => c.haltReason === 'service_locked');
      await waitFor(() => !c.streamConnected);
    } finally {
      await c.close();
      await srv.close();
    }
  });
});

describe('WIF 401', () => {
  it('on the stream refreshes the session and reconnects once; a second 401 halts', async () => {
    let exchanges = 0;
    const srv = await server((req, res) => {
      if (req.url === '/v1/auth/token-exchange') {
        exchanges++;
        json(res, 200, JSON.stringify({ session_token: `s${String(exchanges)}`, token_type: 'Bearer', expires_in: 3600 }));
        return;
      }
      if (req.url === '/v1/stream') {
        json(res, 401, '{"error":"invalid session"}');
        return;
      }
      json(res, 200, SYNC);
    });
    const c = await NexusClient.create({
      endpoint: srv.endpoint,
      wif: { enabled: true, exchangePayload: () => Promise.resolve({ kind: 'oidc', token: 't' }) },
    });
    try {
      await waitFor(() => c.haltReason === 'unauthorized');
      expect(exchanges).toBe(2);
      const streams = srv.requestsTo('/v1/stream');
      expect(streams).toHaveLength(2);
      expect(streams[1]?.headers.authorization).toBe('Bearer s2');
    } finally {
      await c.close();
      await srv.close();
    }
  });

  it('on a request refreshes once and retries once', async () => {
    let exchanges = 0;
    let evaluations = 0;
    const srv = await server((req, res) => {
      if (req.url === '/v1/auth/token-exchange') {
        exchanges++;
        json(res, 200, JSON.stringify({ session_token: `s${String(exchanges)}`, token_type: 'Bearer', expires_in: 3600 }));
        return;
      }
      if (req.url === '/v1/flags/evaluate') {
        evaluations++;
        if (evaluations === 1) json(res, 401, '{}');
        else json(res, 200, '{"flags":{"f":true}}');
        return;
      }
      if (req.url === '/v1/stream') {
        sse(res);
        return;
      }
      json(res, 200, SYNC);
    });
    const c = await NexusClient.create({
      endpoint: srv.endpoint,
      wif: { enabled: true, exchangePayload: () => Promise.resolve({ kind: 'oidc', token: 't' }) },
    });
    try {
      await expect(c.evaluateFlags(['f'])).resolves.toEqual({ f: true });
      expect(exchanges).toBe(2);
      expect(evaluations).toBe(2);
      expect(c.haltReason).toBeNull();
    } finally {
      await c.close();
      await srv.close();
    }
  });
});

describe('stream reconnect shape', () => {
  it('backs off when a stream closes right after 200 instead of reconnecting every time', async () => {
    restoreTiming();
    // Production backoff (1 s doubling); only the jitter is pinned to its upper end.
    restoreTiming = setTimingForTests({ random: () => 0.999 });
    const srv = await server((req, res) => {
      if (req.url === '/v1/stream') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end('event: resync\ndata: {}\n\n');
        return;
      }
      json(res, 200, SYNC);
    });
    const c = await NexusClient.create({ endpoint: srv.endpoint, apiKey: 'wxs_flap' });
    try {
      await delay(7_500);
      // 1 + 2 + 4 s: four connects in 7.5 s. Resetting the backoff on every 200
      // reconnects once a second, eight times.
      expect(srv.requestsTo('/v1/stream').length).toBeLessThanOrEqual(5);
    } finally {
      await c.close();
      await srv.close();
    }
  }, 12_000);

  it('honours a 503 Retry-After with the 5 s floor, not as a 1 s retry', async () => {
    const srv = await server((req, res) => {
      if (req.url === '/v1/stream') {
        res.writeHead(503, { 'Retry-After': '1' }).end('{"error":"shutting_down"}');
        return;
      }
      json(res, 200, SYNC);
    });
    const c = await NexusClient.create({ endpoint: srv.endpoint, apiKey: 'wxs_503' });
    try {
      await waitFor(() => srv.requestsTo('/v1/stream').length === 1);
      await delay(1_500);
      expect(srv.requestsTo('/v1/stream')).toHaveLength(1);
    } finally {
      await c.close();
      await srv.close();
    }
  });
});

describe('StreamManager internals', () => {
  const agents = createAgents();
  afterAll(() => {
    destroyAgents(agents);
  });

  function manager(
    srv: MockServer,
    overrides: Partial<ConstructorParameters<typeof StreamManager>[0]> = {},
  ): { stream: StreamManager; logger: ReturnType<typeof capturingLogger>; events: string[] } {
    const logger = capturingLogger();
    const events: string[] = [];
    const stream = new StreamManager({
      endpoint: srv.endpoint,
      observer: new ObserverDispatcher({ onEvent: (e) => events.push(e) }, logger),
      logger,
      authHeaders: () => Promise.resolve({ 'X-Nexus-API-Key': 'wxs_test' }),
      onSync: () => undefined,
      onAuthExpiring: () => undefined,
      agents: agents.stream,
      pollingScheduleMs: [60_000],
      idleTimeoutMs: 5_000,
      connectTimeoutMs: 1_000,
      halt: new HaltState({ haltRetryMs: 300 }),
      timing: { haltRetryMs: 300, backoffInitialMs: 200, streamStableMs: 500, random: () => 0 },
      ...overrides,
    });
    return { stream, logger, events };
  }

  it('jitters the backoff into [0.5, 1.0] x the base', async () => {
    const at: number[] = [];
    const srv = await startMockServer((_req, res) => {
      at.push(Date.now());
      res.writeHead(500).end();
    });
    const { stream } = manager(srv);
    try {
      stream.connect();
      await waitFor(() => at.length >= 2);
      const gap = (at[1] ?? 0) - (at[0] ?? 0);
      expect(gap).toBeGreaterThanOrEqual(90);
      expect(gap).toBeLessThan(180);
    } finally {
      stream.disconnect();
      await srv.close();
    }
  });

  it('opens one connection when connect() runs twice while auth headers are pending', async () => {
    const srv = await startMockServer((_req, res) => sse(res));
    const pending: ((h: Record<string, string>) => void)[] = [];
    const { stream } = manager(srv, {
      authHeaders: () => new Promise((resolve) => pending.push(resolve)),
    });
    try {
      stream.connect();
      stream.connect();
      for (const resolve of pending) resolve({ 'X-Nexus-API-Key': 'wxs_test' });
      await waitFor(() => stream.connected);
      await delay(50);
      expect(srv.requestsTo('/v1/stream')).toHaveLength(1);
    } finally {
      stream.disconnect();
      await srv.close();
    }
  });

  it('reconnects when restart() runs while an earlier open still awaits its auth headers', async () => {
    const srv = await startMockServer((_req, res) => sse(res));
    const pending: ((h: Record<string, string>) => void)[] = [];
    const { stream } = manager(srv, {
      authHeaders: () => new Promise((resolve) => pending.push(resolve)),
    });
    try {
      stream.connect();
      stream.restart();
      for (const resolve of pending) resolve({ 'X-Nexus-API-Key': 'wxs_test' });
      await waitFor(() => stream.connected);
      await delay(50);
      expect(srv.requestsTo('/v1/stream')).toHaveLength(1);
    } finally {
      stream.disconnect();
      await srv.close();
    }
  });

  it('never lets a reconnect or cooldown timer hold the process open', async () => {
    const srv = await startMockServer((_req, res) => res.writeHead(500).end());
    const { stream } = manager(srv, { pollingScheduleMs: [60_000] });
    const internals = stream as unknown as {
      reconnectTimer: NodeJS.Timeout | null;
      pollingReconnectTimer: NodeJS.Timeout | null;
    };
    try {
      stream.connect();
      await waitFor(() => internals.reconnectTimer !== null);
      expect(internals.reconnectTimer?.hasRef()).toBe(false);
      await waitFor(() => internals.pollingReconnectTimer !== null, { timeoutMs: 3_000 });
      expect(internals.pollingReconnectTimer?.hasRef()).toBe(false);
    } finally {
      stream.disconnect();
      await srv.close();
    }
  });

  it('stops reading an error body past 4 KiB and still schedules a reconnect', async () => {
    let requestClosed = false;
    const writers: NodeJS.Timeout[] = [];
    const srv = await startMockServer((req, res) => {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.write('x'.repeat(5_000));
      writers.push(setInterval(() => res.write('y'.repeat(1_024)), 10));
      req.socket.once('close', () => (requestClosed = true));
    });
    const { stream, logger } = manager(srv);
    try {
      stream.connect();
      await waitFor(() => requestClosed, { timeoutMs: 1_000 });
      await waitFor(() => logger.records.some((r) => r.message === 'nexus: stream error'));
    } finally {
      for (const w of writers) clearInterval(w);
      stream.disconnect();
      await srv.close();
    }
  });

  it('still schedules a reconnect when an error body is cut off', async () => {
    const srv = await startMockServer((_req, res) => {
      res.writeHead(429, { 'Content-Length': '1000' });
      res.write('{"error":');
      setTimeout(() => res.socket?.destroy(), 20);
    });
    const { stream } = manager(srv);
    const internals = stream as unknown as { reconnectTimer: unknown; pollingReconnectTimer: unknown };
    try {
      stream.connect();
      await waitFor(() => internals.reconnectTimer !== null || internals.pollingReconnectTimer !== null);
    } finally {
      stream.disconnect();
      await srv.close();
    }
  });

  it('parses a 70 KiB burst of events in one chunk rather than treating it as overflow', async () => {
    const burst = 'event: config.updated\ndata: {}\n\n'.repeat(2_300);
    expect(burst.length).toBeGreaterThan(70 * 1_024);
    const srv = await startMockServer((_req, res) => {
      sse(res);
      // An unterminated line first, so the burst lands on a non-empty remainder: one
      // 64 KiB socket read plus that remainder is what a whole-chunk limit refused.
      res.write('event: config.upd');
      setTimeout(() => res.write('ated\ndata: {}\n\n' + burst), 30);
    });
    const { stream, events } = manager(srv);
    try {
      stream.connect();
      await waitFor(() => events.length === 2_301, { timeoutMs: 3_000 });
      expect(stream.connected).toBe(true);
    } finally {
      stream.disconnect();
      await srv.close();
    }
  });

  it.each([
    ['unterminated', 'data: ' + 'x'.repeat(70 * 1_024)],
    ['terminated', 'data: ' + 'x'.repeat(70 * 1_024) + '\n\n'],
  ])('destroys the stream on a single %s line over 64 KiB', async (_label, frame) => {
    const srv = await startMockServer((_req, res) => {
      sse(res);
      res.write(frame);
    });
    const { stream, logger } = manager(srv);
    try {
      stream.connect();
      await waitFor(() => logger.records.some((r) => String(r.fields?.err).includes('line buffer overflow')));
    } finally {
      stream.disconnect();
      await srv.close();
    }
  });

  it('contains a synchronous throw while opening and schedules a reconnect', async () => {
    const nonce = randomUUID();
    const unhandled: unknown[] = [];
    const listener = (reason: unknown): void => {
      if (String(reason).includes(nonce) || String((reason as { message?: string }).message).includes('Invalid character')) {
        unhandled.push(reason);
      }
    };
    process.on('unhandledRejection', listener);
    const srv = await startMockServer((_req, res) => sse(res));
    const { stream, logger } = manager(srv, {
      authHeaders: () => Promise.resolve({ Authorization: `Bearer ${nonce}\nX-Injected: 1` }),
    });
    const internals = stream as unknown as { reconnectTimer: unknown };
    try {
      stream.connect();
      await waitFor(() => internals.reconnectTimer !== null);
      await delay(20);
      expect(unhandled).toEqual([]);
      expect(srv.requests).toHaveLength(0);
      expect(logger.records.some((r) => r.level === 'error')).toBe(true);
    } finally {
      process.off('unhandledRejection', listener);
      stream.disconnect();
      await srv.close();
    }
  });
});

describe('explicit calls and announced holds', () => {
  it.each([
    ['a quarantine', 429, '{"error":"quarantined","reason":"abuse","expires_at":"2099-01-01T00:00:00Z"}', NexusQuarantinedError],
    ['a lockdown', 423, '{"error":"service_locked"}', NexusServiceLockedError],
  ])('refuses evaluateFlags, evaluateAB and the writes during %s without sending', async (_l, status, body, Err) => {
    let refuse = false;
    const srv = await server((req, res) => {
      if (req.url === '/v1/stream') {
        sse(res);
        return;
      }
      if (refuse && req.url === '/v1/sync') {
        json(res, status, body);
        return;
      }
      json(res, 200, req.url === '/v1/sync' ? SYNC : '{"flags":{},"results":{}}');
    });
    const c = await NexusClient.create({ endpoint: srv.endpoint, apiKey: 'wxs_hold' });
    try {
      refuse = true;
      await expect(c.refresh()).rejects.toBeInstanceOf(Err);
      const before = srv.requests.length;
      await expect(c.evaluateFlags(['f'])).rejects.toBeInstanceOf(Err);
      await expect(c.evaluateAB(['f'], 'u')).rejects.toBeInstanceOf(Err);
      await expect(c.setSecret('k', 'v')).rejects.toBeInstanceOf(Err);
      await expect(c.deleteSecret('k')).rejects.toBeInstanceOf(Err);
      expect(srv.requests.length).toBe(before);
    } finally {
      await c.close();
      await srv.close();
    }
  });
});

describe('sync coalescing', () => {
  it('refresh() during a background sync waits for a sync that started after it', async () => {
    let release: () => void = () => undefined;
    let syncs = 0;
    const srv = await server((req, res) => {
      if (req.url === '/v1/stream') {
        sse(res);
        return;
      }
      syncs++;
      if (syncs === 2) {
        release = () => json(res, 200, SYNC);
        return;
      }
      json(res, 200, SYNC);
    });
    const c = await NexusClient.create({ endpoint: srv.endpoint, apiKey: 'wxs_coalesce' });
    try {
      const internals = c as unknown as { backgroundSync(): Promise<void> };
      const background = internals.backgroundSync();
      await waitFor(() => syncs === 2);
      const refreshed = c.refresh();
      release();
      await refreshed;
      await background;
      expect(syncs).toBe(3);
    } finally {
      await c.close();
      await srv.close();
    }
  });

  it('a failed sync does not start the queued one immediately', async () => {
    let syncs = 0;
    const srv = await server((req, res) => {
      if (req.url === '/v1/stream') {
        sse(res);
        return;
      }
      syncs++;
      if (syncs === 1) {
        json(res, 200, SYNC);
        return;
      }
      setTimeout(() => json(res, 500, '{}'), 50);
    });
    const c = await NexusClient.create({ endpoint: srv.endpoint, apiKey: 'wxs_coalesce' });
    try {
      const internals = c as unknown as { backgroundSync(): Promise<void> };
      void internals.backgroundSync();
      await waitFor(() => syncs === 2);
      void internals.backgroundSync();
      await delay(300);
      expect(syncs).toBe(2);
    } finally {
      await c.close();
      await srv.close();
    }
  });

  it('100 stream events during a sync produce at most one more sync', async () => {
    let syncs = 0;
    let push: (s: string) => void = () => undefined;
    const srv = await server((req, res) => {
      if (req.url === '/v1/stream') {
        sse(res);
        push = (s) => res.write(s);
        return;
      }
      syncs++;
      setTimeout(() => json(res, 200, SYNC), syncs === 1 ? 0 : 100);
    });
    const c = await NexusClient.create({ endpoint: srv.endpoint, apiKey: 'wxs_coalesce' });
    try {
      await waitFor(() => c.streamConnected);
      push('event: config.updated\ndata: {}\n\n'.repeat(100));
      await delay(500);
      expect(syncs).toBeLessThanOrEqual(3);
    } finally {
      await c.close();
      await srv.close();
    }
  });
});
