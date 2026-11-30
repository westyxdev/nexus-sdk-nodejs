import { NexusClient } from './client.js';
import {
  NexusAbAddonNotAvailableError,
  NexusApiError,
  NexusEnvironmentDisabledError,
  NexusError,
  NexusInitError,
  NexusWIFTokenExchangeFailedError,
} from './errors.js';
import { type HttpResponse, createAgents, destroyAgents, mapErrorResponse } from './http.js';
import { FALLBACK_REASON_ENVIRONMENT_DISABLED, ObserverDispatcher } from './observer.js';
import { HaltState } from './halt.js';
import { StreamManager } from './stream.js';
import {
  capturingLogger,
  startMockServer,
  syncPayload,
  waitFor,
  delay,
  type MockServer,
} from './test-helpers.js';

/** Narrows to an error class, failing the test when the value is not one. */
function narrow<T>(value: unknown, type: abstract new (...args: never[]) => T): T {
  if (!(value instanceof type)) throw new Error(`expected an instance of ${type.name}`);
  return value;
}

const DISABLED = '{"error":"environment_disabled"}';

const res = (statusCode: number, body = ''): HttpResponse => ({ statusCode, headers: {}, body });

describe('coded API errors', () => {
  it('maps environment_disabled to its own error on every operation', () => {
    for (const op of ['sync', 'setSecret', 'token-exchange']) {
      const err = mapErrorResponse(op, res(403, DISABLED));
      expect(err).toBeInstanceOf(NexusEnvironmentDisabledError);
      expect(err).toBeInstanceOf(NexusApiError);
      expect(err).toBeInstanceOf(NexusError);
      expect(narrow(err, NexusApiError).status).toBe(403);
      expect(narrow(err, NexusApiError).code).toBe('environment_disabled');
      expect(narrow(err, NexusApiError).operation).toBe(op);
    }
  });

  it('does not report a switched-off environment as a missing AB add-on', () => {
    const err = mapErrorResponse('evaluateAB', res(403, DISABLED), { abAddon: true });
    expect(err).toBeInstanceOf(NexusEnvironmentDisabledError);
    expect(err).not.toBeInstanceOf(NexusAbAddonNotAvailableError);
    expect(
      mapErrorResponse('evaluateAB', res(403, '{"error":"ab_testing add-on not active"}'), {
        abAddon: true,
      }),
    ).toBeInstanceOf(NexusAbAddonNotAvailableError);
  });

  it.each([
    ['a coded body', 410, '{"error":"tenant_deleted"}', 'tenant_deleted'],
    ['another 403', 403, '{"error":"developer_wif_env_not_allowed"}', 'developer_wif_env_not_allowed'],
    ['an html body', 502, '<html>bad gateway</html>', undefined],
    ['an empty body', 502, '', undefined],
    ['a non-string code', 502, '{"error":42}', undefined],
    ['an empty code', 502, '{"error":""}', undefined],
    ['an array', 502, '["error"]', undefined],
    ['null', 502, 'null', undefined],
    ['an oversized body', 502, `{"error":"x","pad":"${'a'.repeat(5_000)}"}`, undefined],
  ])('keeps the status and the code of %s', (_name, status, body, code) => {
    const err = mapErrorResponse('sync', res(status, body));
    expect(err).toBeInstanceOf(NexusApiError);
    expect(err).not.toBeInstanceOf(NexusEnvironmentDisabledError);
    expect(narrow(err, NexusApiError).status).toBe(status);
    expect(narrow(err, NexusApiError).code).toBe(code);
    expect(err.message).not.toContain('<html>');
    expect(err.message).toContain(`HTTP ${String(status)}`);
  });
});

/** Serves `/v1/sync` until `refuse` is set, then answers it with a 403 environment_disabled. */
async function switchableServer(): Promise<{ server: MockServer; state: { refuse: boolean } }> {
  const state = { refuse: false };
  const server = await startMockServer((req, res) => {
    if (req.url === '/v1/sync') {
      if (state.refuse) {
        res.writeHead(403, { 'Content-Type': 'application/json' }).end(DISABLED);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(syncPayload({ configs: { greeting: { value: 'hi', source: 's' } } })));
      return;
    }
    if (req.url === '/v1/secrets') {
      res.writeHead(403, { 'Content-Type': 'application/json' }).end(DISABLED);
      return;
    }
    res.writeHead(404).end();
  });
  return { server, state };
}

describe('a switched-off environment', () => {
  it('surfaces by name and keeps the cache serving', async () => {
    const { server, state } = await switchableServer();
    const client = await NexusClient.create({ endpoint: server.endpoint, apiKey: 'wxs_test' });
    client.disconnectStream();
    try {
      state.refuse = true;
      await expect(client.refresh()).rejects.toBeInstanceOf(NexusEnvironmentDisabledError);
      await expect(client.setSecret('k', 'v')).rejects.toBeInstanceOf(
        NexusEnvironmentDisabledError,
      );
      expect(client.getConfig('greeting')).toBe('hi');
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('holds the background refresh until a sync succeeds again', async () => {
    const { server, state } = await switchableServer();
    const logger = capturingLogger();
    const client = await NexusClient.create({
      endpoint: server.endpoint,
      apiKey: 'wxs_test',
      ttl: 1_000,
      logger,
    });
    client.disconnectStream();
    try {
      state.refuse = true;
      await expect(client.refresh()).rejects.toBeInstanceOf(NexusEnvironmentDisabledError);
      const held = server.requestsTo('/v1/sync').length;

      // Two TTLs pass; the background refresh must not ask again.
      await delay(2_300);
      expect(server.requestsTo('/v1/sync')).toHaveLength(held);
      expect(logger.records.filter((r) => r.level === 'warn' && r.message.includes('switched off'))).toHaveLength(1);
      expect(logger.records.some((r) => r.level === 'error')).toBe(false);

      state.refuse = false;
      await client.refresh();
      const resumed = server.requestsTo('/v1/sync').length;
      await waitFor(() => server.requestsTo('/v1/sync').length > resumed, { timeoutMs: 3_000 });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('keeps both errors when the token exchange is refused', async () => {
    const server = await startMockServer((_req, res) => {
      res.writeHead(403, { 'Content-Type': 'application/json' }).end(DISABLED);
    });
    try {
      const err: unknown = await NexusClient.create({
        endpoint: server.endpoint,
        wif: { enabled: true, tokenSource: () => Promise.resolve('oidc') },
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NexusInitError);
      const exchange = narrow(err, NexusInitError).cause;
      expect(exchange).toBeInstanceOf(NexusWIFTokenExchangeFailedError);
      expect((exchange as Error).cause).toBeInstanceOf(NexusEnvironmentDisabledError);
    } finally {
      await server.close();
    }
  });
});

describe('the stream and a switched-off environment', () => {
  const agents = createAgents();
  afterAll(() => {
    destroyAgents(agents);
  });

  function stream(server: MockServer, onFallback: string[], onAttempt: number[]): StreamManager {
    const logger = capturingLogger();
    return new StreamManager({
      endpoint: server.endpoint,
      observer: new ObserverDispatcher(
        {
          onFallback: (r) => onFallback.push(r),
          onReconnectAttempt: (n) => onAttempt.push(n),
        },
        logger,
      ),
      logger,
      authHeaders: () => Promise.resolve({ 'X-Nexus-API-Key': 'wxs_test' }),
      onSync: () => undefined,
      onAuthExpiring: () => undefined,
      agents: agents.stream,
      pollingScheduleMs: [60_000],
      idleTimeoutMs: 1_000,
      connectTimeoutMs: 1_000,
      halt: new HaltState({ haltRetryMs: 300_000 }),
    });
  }

  it('moves to the cooldown schedule without counting a failure', async () => {
    const server = await startMockServer((_req, res) => {
      res.writeHead(403, { 'Content-Type': 'application/json' }).end(DISABLED);
    });
    const fallbacks: string[] = [];
    const attempts: number[] = [];
    const s = stream(server, fallbacks, attempts);
    try {
      s.connect();
      await waitFor(() => fallbacks.length > 0);
      expect(fallbacks).toEqual([FALLBACK_REASON_ENVIRONMENT_DISABLED]);
      expect(attempts).toEqual([]);
      expect(s.status).toBe('fallback');
    } finally {
      s.disconnect();
      await server.close();
    }
  });

  it('treats any other 403 as a transport failure', async () => {
    const server = await startMockServer((_req, res) => {
      res.writeHead(403, { 'Content-Type': 'application/json' }).end('{"error":"forbidden"}');
    });
    const fallbacks: string[] = [];
    const attempts: number[] = [];
    const s = stream(server, fallbacks, attempts);
    try {
      s.connect();
      await waitFor(() => attempts.length > 0);
      expect(attempts).toEqual([1]);
      expect(fallbacks).toEqual([]);
    } finally {
      s.disconnect();
      await server.close();
    }
  });
});
