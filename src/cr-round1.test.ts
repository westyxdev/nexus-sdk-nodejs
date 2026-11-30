import { NexusClient } from './client.js';
import { NexusBillingError, NexusInitError, NexusServiceLockedError, NexusWIFTokenExchangeFailedError } from './errors.js';
import { HaltState } from './halt.js';
import { createAgents, destroyAgents, httpRequest } from './http.js';
import { ObserverDispatcher } from './observer.js';
import { StreamManager } from './stream.js';
import { capturingLogger, delay, startMockServer, syncPayload, waitFor } from './test-helpers.js';

describe('HaltState.retryAt under a higher-priority hold', () => {
  it('ignores a lower-priority hold that already lapsed', () => {
    const halt = new HaltState({ haltRetryMs: 300 });
    halt.record(new NexusBillingError(), 0); // until 300
    halt.record(new NexusServiceLockedError('sync'), 100); // until cleared
    expect(halt.blocking(400)).toBe('service_locked');
    expect(halt.retryAt(400)).toBeNull();
  });
});

describe('refresh() with an already aborted signal', () => {
  it('rejects with the reason and sends nothing', async () => {
    const srv = await startMockServer((req, res) => {
      if (req.url === '/v1/stream') {
        res.writeHead(503).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(syncPayload()));
    });
    const c = await NexusClient.create({ endpoint: srv.endpoint, apiKey: 'wxs_abort' });
    try {
      const syncs = srv.requestsTo('/v1/sync').length;
      const reason = new Error('already aborted');
      await expect(c.refresh({ signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
      await delay(50);
      expect(srv.requestsTo('/v1/sync')).toHaveLength(syncs);
    } finally {
      await c.close();
      await srv.close();
    }
  });
});

describe('httpRequest when the request cannot even be built', () => {
  it('rejects and leaves no timer or listener behind', async () => {
    const agents = createAgents();
    const controller = new AbortController();
    try {
      await expect(
        httpRequest({
          method: 'GET',
          url: new URL('http://127.0.0.1:9/v1/sync'),
          headers: { 'X-Bad': 'a\nb' },
          agent: agents.request.http,
          connectTimeoutMs: 1_000,
          deadlineMs: 50,
          maxResponseBytes: 1_024,
          signal: controller.signal,
        }),
      ).rejects.toThrow();
      // Past the deadline, then an abort: neither may reach a request that was never created.
      await delay(80);
      controller.abort(new Error('late'));
      await delay(10);
    } finally {
      destroyAgents(agents);
    }
  });
});

describe('a token exchange answering null', () => {
  it('is a NexusWIFTokenExchangeFailedError, not a TypeError', async () => {
    const srv = await startMockServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('null');
    });
    try {
      const err: unknown = await NexusClient.create({
        endpoint: srv.endpoint,
        wif: { enabled: true, exchangePayload: () => Promise.resolve({ kind: 'oidc', token: 't' }) },
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NexusInitError);
      expect((err as Error).cause).toBeInstanceOf(NexusWIFTokenExchangeFailedError);
    } finally {
      await srv.close();
    }
  });
});

describe('StreamManager.restart() on a live stream', () => {
  it('ignores the old connection ending after the restart', async () => {
    const srv = await startMockServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.flushHeaders();
    });
    const agents = createAgents();
    const logger = capturingLogger();
    const stream = new StreamManager({
      endpoint: srv.endpoint,
      observer: new ObserverDispatcher({}, logger),
      logger,
      authHeaders: () => Promise.resolve({ 'X-Nexus-API-Key': 'wxs_test' }),
      onSync: () => undefined,
      onAuthExpiring: () => undefined,
      agents: agents.stream,
      pollingScheduleMs: [60_000],
      idleTimeoutMs: 5_000,
      connectTimeoutMs: 1_000,
      halt: new HaltState({ haltRetryMs: 300_000 }),
      timing: { haltRetryMs: 300_000, backoffInitialMs: 50, streamStableMs: 30_000, random: () => 0.999 },
    });
    try {
      stream.connect();
      await waitFor(() => stream.connected);
      stream.restart();
      await waitFor(() => stream.connected);
      await delay(300);
      expect(srv.requestsTo('/v1/stream')).toHaveLength(2);
      expect(stream.connected).toBe(true);
      expect(logger.records.some((r) => r.message === 'nexus: stream error')).toBe(false);
    } finally {
      stream.disconnect();
      destroyAgents(agents);
      await srv.close();
    }
  });
});

describe('a stale 401 renewal after restart()', () => {
  it('does not open a second stream beside the restarted one', async () => {
    let calls = 0;
    const srv = await startMockServer((_req, res) => {
      calls++;
      if (calls === 1) {
        res.writeHead(401).end('{}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.flushHeaders();
    });
    const agents = createAgents();
    const logger = capturingLogger();
    let renew: (ok: boolean) => void = () => undefined;
    const stream = new StreamManager({
      endpoint: srv.endpoint,
      observer: new ObserverDispatcher({}, logger),
      logger,
      authHeaders: () => Promise.resolve({ Authorization: 'Bearer s' }),
      onSync: () => undefined,
      onAuthExpiring: () => undefined,
      onUnauthorized: () => new Promise<boolean>((resolve) => (renew = resolve)),
      agents: agents.stream,
      pollingScheduleMs: [60_000],
      idleTimeoutMs: 5_000,
      connectTimeoutMs: 1_000,
      halt: new HaltState({ haltRetryMs: 300_000 }),
      timing: { haltRetryMs: 300_000, backoffInitialMs: 50, streamStableMs: 30_000, random: () => 0.999 },
    });
    try {
      stream.connect();
      await waitFor(() => calls === 1);
      await delay(30); // the 401 renewal is now pending
      stream.restart();
      await waitFor(() => stream.connected);
      renew(true); // the superseded renewal completes
      await delay(150);
      expect(srv.requestsTo('/v1/stream')).toHaveLength(2);
    } finally {
      stream.disconnect();
      destroyAgents(agents);
      await srv.close();
    }
  });
});
