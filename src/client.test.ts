import * as fs from 'fs';
import { NexusClient } from './client.js';
import { FileSecretManager } from './file-secrets.js';
import { inspect } from 'node:util';
import {
  NexusBillingError,
  NexusClientClosedError,
  NexusPublicKeyError,
  NexusQuarantinedError,
  NexusRateLimitedError,
} from './errors.js';
import {
  capturingLogger,
  delay,
  startMockServer,
  syncOnly,
  syncPayload,
  waitFor,
  type MockHandler,
  type MockServer,
} from './test-helpers.js';
import type { NexusConfig, SyncResponse } from './types.js';
import type { NexusLogger } from './logger.js';

const BEYOND_SAFE = '9007199254740993';


/**
 * Creates a client and, unless a test asks otherwise, drops the SSE stream: most of
 * these tests are about the sync path, and a stream reconnecting in the background
 * only adds noise.
 */
async function createClient(
  server: MockServer,
  config: Partial<NexusConfig> = {},
  { keepStream = false } = {},
): Promise<NexusClient> {
  const client = await NexusClient.create({
    endpoint: server.endpoint,
    apiKey: 'wxs_test',
    ...config,
  });
  if (!keepStream) client.disconnectStream();
  return client;
}

/** Serves `/v1/sync` from a mutable holder and 404s the stream. */
function syncServer(state: { body: string; status?: number; etag?: string }): MockHandler {
  return (req, res) => {
    if (req.url !== '/v1/sync') {
      res.writeHead(404).end();
      return;
    }
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (state.etag !== undefined) headers.ETag = state.etag;
    res.writeHead(state.status ?? 200, headers).end(state.body);
  };
}

describe('config values', () => {
  /**
   * `JSON.parse` turns any integer above 2^53 into a different integer and reports
   * nothing wrong - an id, an amount in minor units, or a nanosecond timestamp.
   */
  it('returns an integer beyond 2^53 exactly, as a bigint', async () => {
    const server = await startMockServer(
      syncServer({
        body: `{"synced_at":"2026-07-28T10:00:00Z","key_type":"sk","configs":{"order_id":{"value":${BEYOND_SAFE},"source":"service"}},"flags":{}}`,
      }),
    );
    const client = await createClient(server);
    try {
      expect(client.getConfig('order_id')).toBe(9007199254740993n);
      expect(client.getConfigRaw('order_id')).toBe(BEYOND_SAFE);
      // Converting back to a number reproduces the precision loss this API avoids.
      expect(String(Number(client.getConfig('order_id')))).toBe('9007199254740992');
      expect((client.getConfig('order_id') as bigint).toString()).toBe(BEYOND_SAFE);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('leaves ordinary values with the types JSON.parse would give them', async () => {
    const configs = {
      n: { value: 42, source: 's' },
      f: { value: 1.5, source: 's' },
      s: { value: 'text', source: 's' },
      b: { value: true, source: 's' },
      o: { value: { nested: [1, 2] }, source: 's' },
    };
    const server = await startMockServer(
      syncServer({ body: JSON.stringify(syncPayload({ configs })) }),
    );
    const client = await createClient(server);
    try {
      expect(client.getConfig('n')).toBe(42);
      expect(client.getConfig('f')).toBe(1.5);
      expect(client.getConfig('s')).toBe('text');
      expect(client.getConfig('b')).toBe(true);
      expect(client.getConfig('o')).toEqual({ nested: [1, 2] });
      expect(client.getConfigRaw('o')).toBe('{"nested":[1,2]}');
      expect(client.getConfigRaw('absent')).toBeUndefined();
      expect(client.getAllConfigs()).toHaveProperty('n', 42);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('distinguishes an absent flag from one that is off', async () => {
    const server = await startMockServer(
      syncServer({
        body: JSON.stringify(
          syncPayload({ flags: { off: { is_active: false, source: 'service' } } }),
        ),
      }),
    );
    const client = await createClient(server);
    try {
      expect(client.hasFlag('off')).toBe(true);
      expect(client.getFlag('off')).toBe(false);
      expect(client.hasFlag('absent')).toBe(false);
      expect(client.getFlag('absent', true)).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe('sync coalescing', () => {
  /**
   * There was no in-flight guard at all, and every SSE event triggered a sync - so a
   * bulk config import, which emits one event per key, started one request per event.
   * Two overlapping responses could also apply out of order, leaving the cache holding
   * the older snapshot.
   */
  it('collapses concurrent syncs into one in flight and one queued', async () => {
    let served = 0;
    const server = await startMockServer((req, res) => {
      if (req.url !== '/v1/sync') {
        res.writeHead(404).end();
        return;
      }
      served++;
      // Slow enough that the concurrent callers all arrive while this is in flight.
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(syncPayload()));
      }, 40);
    });
    const client = await createClient(server);
    const afterCreate = served;
    try {
      await Promise.all([client.refresh(), client.refresh(), client.refresh(), client.refresh()]);
      // One runs immediately; the three that arrive during it collapse into a single
      // follow-up rather than three more round trips.
      await waitFor(() => served - afterCreate >= 2);
      expect(served - afterCreate).toBeLessThanOrEqual(2);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe('billing halt', () => {
  /**
   * A 402 billing halt must not permanently stop background refresh - the next
   * successful sync clears it, regardless of which code path set it.
   */
  it('recovers as soon as a sync succeeds', async () => {
    const state = { body: '{}', status: 402 };
    const server = await startMockServer(syncServer(state));
    const client = await NexusClient.create({
      endpoint: server.endpoint,
      apiKey: 'wxs_test',
      logger: capturingLogger(),
    }).catch(() => null);
    // The initial sync fails on 402, so construction fails too.
    expect(client).toBeNull();

    // Now the same condition arising *after* a healthy start.
    state.status = 200;
    state.body = JSON.stringify(syncPayload());
    const live = await createClient(server, { logger: capturingLogger() });
    try {
      state.status = 402;
      await expect(live.refresh()).rejects.toThrow(NexusBillingError);
      expect(live.billingOverdue).toBe(true);

      // The invoice is settled.
      state.status = 200;
      await live.refresh();
      expect(live.billingOverdue).toBe(false);
    } finally {
      await live.close();
      await server.close();
    }
  });

  it('throttles background refresh while overdue instead of stopping it', async () => {
    const state = { body: JSON.stringify(syncPayload()), status: 200 };
    const server = await startMockServer(syncServer(state));
    const client = await createClient(server, { ttl: 1_000, logger: capturingLogger() });
    try {
      state.status = 402;
      await expect(client.refresh()).rejects.toThrow(NexusBillingError);
      const afterHalt = server.requestsTo('/v1/sync').length;

      // Well past two poll intervals: the background loop must not be hammering a
      // backend that has told it to stop, but the client is still alive and the flag
      // is still clearable.
      await waitFor(() => server.requestsTo('/v1/sync').length > afterHalt, {
        timeoutMs: 2_500,
      }).catch(() => undefined);
      expect(server.requestsTo('/v1/sync').length).toBe(afterHalt);
      expect(client.billingOverdue).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe('quarantine', () => {
  it('surfaces a quarantine 429 and notifies the observer', async () => {
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const state = { body: JSON.stringify(syncPayload()), status: 200 };
    const server = await startMockServer(syncServer(state));
    const seen: { reason: string; expiresAt: Date }[] = [];
    const client = await createClient(server, {
      streamObserver: { onQuarantined: (reason, at) => seen.push({ reason, expiresAt: at }) },
    });
    try {
      state.status = 429;
      state.body = JSON.stringify({ error: 'quarantined', reason: 'abuse', expires_at: expiresAt });
      await expect(client.refresh()).rejects.toThrow(NexusQuarantinedError);
      expect(seen).toHaveLength(1);
      expect(seen[0]!.reason).toBe('abuse');

      // A refresh during quarantine is refused locally - the SDK does not send a
      // request the backend has just told it to stop sending.
      const before = server.requestsTo('/v1/sync').length;
      await expect(client.refresh()).rejects.toThrow(NexusQuarantinedError);
      expect(server.requestsTo('/v1/sync').length).toBe(before);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('maps a non-quarantine 429 to plain rate limiting', async () => {
    const state = { body: JSON.stringify(syncPayload()), status: 200 };
    const server = await startMockServer(syncServer(state));
    const client = await createClient(server);
    try {
      state.status = 429;
      state.body = '{"error":"rate_limited"}';
      await expect(client.refresh()).rejects.toThrow(NexusRateLimitedError);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe('lifecycle', () => {
  it('stops polling once closed', async () => {
    const server = await startMockServer(syncServer({ body: JSON.stringify(syncPayload()) }));
    const client = await createClient(server, { ttl: 1_000 });
    await client.close();
    const after = server.requestsTo('/v1/sync').length;
    await waitFor(() => server.requestsTo('/v1/sync').length > after, { timeoutMs: 2_500 }).catch(
      () => undefined,
    );
    expect(server.requestsTo('/v1/sync').length).toBe(after);
    await server.close();
  });

  /**
   * `close()` cleared the timer, but an in-flight sync's `.finally` re-armed it
   * afterwards - so the poll loop, and the event loop with it, outlived the close.
   */
  it('a sync in flight during close does not re-arm the poll timer', async () => {
    let served = 0;
    const server = await startMockServer((req, res) => {
      if (req.url !== '/v1/sync') {
        res.writeHead(404).end();
        return;
      }
      served++;
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(syncPayload()));
      }, 50);
    });
    const client = await createClient(server, { ttl: 1_000 });
    try {
      const inFlight = client.refresh();
      await client.close();
      // close() aborts the request rather than letting it complete.
      await expect(inFlight).rejects.toBeInstanceOf(NexusClientClosedError);
      const after = served;
      await waitFor(() => served > after, { timeoutMs: 2_000 }).catch(() => undefined);
      expect(served).toBe(after);
    } finally {
      await server.close();
    }
  });

  it('releases the secret directory and refuses further writes', async () => {
    const server = await startMockServer(
      syncServer({
        body: JSON.stringify(
          syncPayload({
            secrets: { CERT: { value: 'pem-data', version: 1, type: 'file', source: 'service' } },
          }),
        ),
      }),
    );
    const client = await createClient(server);
    const filepath = client.getSecretFilePath('CERT');
    expect(filepath).toBeDefined();
    expect(fs.existsSync(filepath!)).toBe(true);

    await client.close();
    expect(fs.existsSync(filepath!)).toBe(false);
    await expect(client.setSecret('K', 'v')).rejects.toThrow(NexusClientClosedError);
    await expect(client.refresh()).rejects.toThrow(NexusClientClosedError);
    // Reads keep working against the last snapshot, which makes shutdown ordering
    // forgiving.
    expect(client.getConfig('anything')).toBeUndefined();
    expect(() => {
      void client.close();
    }).not.toThrow();
    await server.close();
  });

  /**
   * The private directory is created in the constructor, before the initial sync. A
   * failing sync used to propagate straight out, so every unsuccessful `create()` left
   * one behind.
   */
  it('leaves no temp directory behind when create() fails', async () => {
    const server = await startMockServer((_req, res) => {
      res.writeHead(401).end('{}');
    });
    // The client's own directory, recorded as it is cleaned up - never a listing of the
    // shared temp folder, which parallel test files and other processes also write to.
    const cleaned: string[] = [];
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called with the instance below
    const original = FileSecretManager.prototype.cleanup;
    const spy = vi.spyOn(FileSecretManager.prototype, 'cleanup').mockImplementation(function (
      this: FileSecretManager,
    ) {
      cleaned.push(this.directory);
      original.call(this);
    });
    try {
      await expect(
        NexusClient.create({ endpoint: server.endpoint, apiKey: 'wxs_test' }),
      ).rejects.toThrow(/initial sync failed/);
      expect(cleaned).toHaveLength(1);
      expect(fs.existsSync(cleaned[0] ?? '')).toBe(false);
    } finally {
      spy.mockRestore();
      await server.close();
    }
  });
});

describe('file-type secrets', () => {
  it('materialises them and removes ones that leave the snapshot', async () => {
    const withSecret = syncPayload({
      secrets: { CERT: { value: 'pem-data', version: 1, type: 'file', source: 'service' } },
    });
    const state = { body: JSON.stringify(withSecret) };
    const server = await startMockServer(syncServer(state));
    const client = await createClient(server);
    try {
      const filepath = client.getSecretFilePath('CERT');
      expect(fs.readFileSync(filepath!, 'utf8')).toBe('pem-data');

      state.body = JSON.stringify(syncPayload());
      await client.refresh();
      expect(fs.existsSync(filepath!)).toBe(false);
      expect(client.getSecretFilePath('CERT')).toBeUndefined();
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe('write API status mapping', () => {
  it.each([
    [401, /unauthorized/],
    [402, /payment required/],
    [404, /not found/],
    [429, /rate limited/],
    [500, /setSecret: HTTP 500/],
  ])('maps %i on setSecret', async (status, message) => {
    const server = await startMockServer((req, res) => {
      if (req.url === '/v1/sync') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(syncPayload()));
        return;
      }
      res.writeHead(status).end('{}');
    });
    const client = await createClient(server);
    try {
      await expect(client.setSecret('K', 'v')).rejects.toThrow(message);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('honours a 304 without discarding the cache', async () => {
    const state = {
      body: JSON.stringify(syncPayload({ configs: { a: { value: 1, source: 's' } } })),
      status: 200,
      etag: 'W/"v1"',
    };
    const server = await startMockServer(syncServer(state));
    const client = await createClient(server);
    try {
      expect(client.getConfig('a')).toBe(1);
      state.status = 304;
      state.body = '';
      await client.refresh();
      expect(client.getConfig('a')).toBe(1);
      const sent = server.requestsTo('/v1/sync').at(-1);
      expect(sent!.headers['if-none-match']).toBe('W/"v1"');
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe('logging', () => {
  /**
   * A secret must never reach the logger, at any level - not its value and not its
   * key, since the key names what the value is for.
   */
  it('never logs a secret value', async () => {
    const sync: SyncResponse = syncPayload({
      configs: { PUBLIC_SETTING: { value: 'harmless', source: 'service' } },
      secrets: {
        DATABASE_PASSWORD: { value: 'hunter2-plaintext', version: 1, type: 'text', source: 's' },
        TLS_PRIVATE_KEY: {
          value: ['-----BEGIN ', 'PRIVATE KEY-----abc'].join(''),
          version: 1,
          type: 'file',
          source: 's',
        },
      },
    });
    const server = await startMockServer(syncServer({ body: JSON.stringify(sync) }));
    const logger = capturingLogger();
    const client = await createClient(server, { logger }, { keepStream: true });
    try {
      await client.refresh();
      expect(client.getSecret('DATABASE_PASSWORD')).toBe('hunter2-plaintext');
      const dump = logger.dump();
      expect(dump).not.toContain('hunter2-plaintext');
      expect(dump).not.toContain('BEGIN PRIVATE KEY');
      // Something was logged, or the assertions above would be vacuous.
      expect(logger.records.length).toBeGreaterThan(0);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('tags every record with the component that produced it', async () => {
    const server = await startMockServer(syncServer({ body: JSON.stringify(syncPayload()) }));
    const logger = capturingLogger();
    const client = await createClient(server, { logger });
    try {
      await client.refresh();
      const components = new Set(logger.records.map((r) => r.fields?.component));
      expect(components.has('client')).toBe(true);
      expect([...components].every((c) => typeof c === 'string')).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('a logger that throws on every method does not fail create() or a read', async () => {
    const boom = (): never => {
      throw new Error('logger sink down');
    };
    const logger: NexusLogger = { debug: boom, info: boom, warn: boom, error: boom };
    const server = await startMockServer(syncServer({ body: JSON.stringify(syncPayload()) }));
    const client = await createClient(server, { logger });
    try {
      await client.refresh();
      expect(client.getConfig('anything')).toBeUndefined();
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe('the public-key guard honours the backend, not only the prefix', () => {
  const SECRET = {
    DB_PASSWORD: { value: 'hunter2', version: 1, type: 'text' as const, source: 's' },
  };

  /** A snapshot the backend would only ever send to a secret key. */
  function payload(keyType: 'sk' | 'pk'): string {
    return JSON.stringify(syncPayload({ key_type: keyType, secrets: SECRET }));
  }

  it.each([
    ['a legacy public key', 'pk_live_abcdef'],
    ['a key with no recognised prefix', 'not-a-key'],
  ])('refuses secrets for %s once the backend reports pk', async (_label, apiKey) => {
    const server = await startMockServer(syncOnly(payload('pk')));
    const client = await createClient(server, { apiKey });
    try {
      expect(() => client.getSecret('DB_PASSWORD')).toThrow(NexusPublicKeyError);
      expect(() => client.getSecretFilePath('DB_PASSWORD')).toThrow(NexusPublicKeyError);
      await expect(client.setSecret('K', 'v')).rejects.toThrow(NexusPublicKeyError);
      await expect(client.deleteSecret('K')).rejects.toThrow(NexusPublicKeyError);
      await expect(client.deleteSecretVersion('K', 1)).rejects.toThrow(NexusPublicKeyError);
      expect(client.keyType).toBe('pk');
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('still refuses a wxp_ key, which the prefix alone already caught', async () => {
    const server = await startMockServer(syncOnly(payload('pk')));
    const client = await createClient(server, { apiKey: 'wxp_abcdef' });
    try {
      expect(() => client.getSecret('DB_PASSWORD')).toThrow(NexusPublicKeyError);
      expect(client.keyType).toBe('pk');
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('still serves secrets to a secret key', async () => {
    const server = await startMockServer(syncOnly(payload('sk')));
    const client = await createClient(server, { apiKey: 'wxs_abcdef' });
    try {
      expect(client.getSecret('DB_PASSWORD')).toBe('hunter2');
      expect(client.keyType).toBe('sk');
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('reports the effective type in the redacted rendering', async () => {
    const server = await startMockServer(syncOnly(payload('pk')));
    const client = await createClient(server, { apiKey: 'pk_live_abcdef' });
    try {
      expect(inspect(client)).toContain('keyType=pk');
      expect(inspect(client)).not.toContain('pk_live');
    } finally {
      await client.close();
      await server.close();
    }
  });
});

/**
 * `/v1/sync` omits `configs`, `secrets` and `flags` entirely when the service
 * has none - the server marshals all three with `omitempty`. Reported from an
 * SSR Angular app on v0.16.0: a service with no feature flags crashed the
 * client during `create()`, because the snapshot was read as if the maps were
 * always present.
 */
describe('a sync payload with the empty maps omitted', () => {
  const bare = '{"synced_at":"2026-09-27T10:00:00Z","key_type":"sk"}';

  it('creates a client instead of throwing', async () => {
    const server = await startMockServer(syncServer({ body: bare }));
    const client = await createClient(server);
    try {
      expect(client).toBeDefined();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('answers every read with the absent-value result', async () => {
    const server = await startMockServer(syncServer({ body: bare }));
    const client = await createClient(server);
    try {
      expect(client.getConfig('missing')).toBeUndefined();
      expect(client.getConfigRaw('missing')).toBeUndefined();
      expect(client.getFlag('missing')).toBe(false);
      expect(client.getFlag('missing', true)).toBe(true);
      expect(client.hasFlag('missing')).toBe(false);
      expect(client.getAllConfigs()).toEqual({});
      expect(client.getAllFlags()).toEqual({});
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('still reads the map that is present when only one is omitted', async () => {
    const flagsOnly =
      '{"synced_at":"2026-09-27T10:00:00Z","key_type":"sk",' +
      '"flags":{"beta":{"is_active":true,"source":"service"}}}';
    const server = await startMockServer(syncServer({ body: flagsOnly }));
    const client = await createClient(server);
    try {
      expect(client.getFlag('beta')).toBe(true);
      expect(client.getAllConfigs()).toEqual({});
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe('the safety-net poll', () => {
  it('returns to the configured TTL when the stream is no longer connected', async () => {
    const server = await startMockServer((req, res) => {
      if (req.url === '/v1/sync') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(syncPayload()));
        return;
      }
      if (req.url === '/v1/stream') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.flushHeaders();
        return;
      }
      res.writeHead(404).end();
    });
    const client = await createClient(server, { ttl: 1_000 }, { keepStream: true });
    try {
      await waitFor(() => client.streamConnected);
      // Connected: the poll is at least 60 s, so nothing arrives in the next TTL.
      const connected = server.requestsTo('/v1/sync').length;
      await delay(1_300);
      expect(server.requestsTo('/v1/sync')).toHaveLength(connected);

      client.disconnectStream();
      await waitFor(() => server.requestsTo('/v1/sync').length > connected, {
        timeoutMs: 2_500,
      });
    } finally {
      await client.close();
      await server.close();
    }
  });
});
