import { NexusClient } from './client.js';
import { NexusConfigError, NexusSecretNotFoundError } from './errors.js';
import { capturingLogger, startMockServer, type MockServer } from './test-helpers.js';

// The server leaves out a secret that has no value and a config whose secret reference does not
// resolve, and reports both in a top-level `errors` array. These pin how the client reads that.
const everything = JSON.stringify({
  synced_at: '2026-10-03T08:00:00Z',
  key_type: 'sk',
  service_kind: 'backend',
  configs: { DATABASE_URL: { value: 'postgres://db/app', source: 'service' } },
  secrets: { DB_PASSWORD: { value: 's3cret', version: 1, type: 'text', source: 'service' } },
});

const omissions = JSON.stringify({
  synced_at: '2026-10-03T08:01:00Z',
  key_type: 'sk',
  service_kind: 'backend',
  errors: [
    { code: 'config_unresolved_secret', resource_type: 'config', key: 'DATABASE_URL', secret: 'DB_PASSWORD', detail: 'not delivered' },
    { code: 'secret_not_set', resource_type: 'secret', key: 'DB_PASSWORD', detail: 'no value yet' },
  ],
});

describe('values the server stops delivering', () => {
  it('parses a payload with an errors array and drops the omitted secret and config', async () => {
    let calls = 0;
    const server = await startMockServer((req, res) => {
      if (req.url !== '/v1/sync') {
        res.writeHead(404).end();
        return;
      }
      calls += 1;
      res
        .writeHead(200, { 'Content-Type': 'application/json', ETag: `"v${String(calls)}"` })
        .end(calls === 1 ? everything : omissions);
    });
    const client = await NexusClient.create({ endpoint: server.endpoint, apiKey: 'wxs_test', logger: capturingLogger() });
    client.disconnectStream();
    try {
      expect(client.getSecret('DB_PASSWORD')).toBe('s3cret');
      expect(client.getConfig('DATABASE_URL')).toBe('postgres://db/app');

      await client.refresh();

      expect(() => client.getSecret('DB_PASSWORD')).toThrow(NexusSecretNotFoundError);
      expect(client.getConfig('DATABASE_URL')).toBeUndefined();
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe('sync errors', () => {
  const DELIVERY = 'nexus: the server did not deliver a resource';

  /** Serves the given bodies in order, repeating the last one. */
  async function serve(...bodies: string[]): Promise<MockServer> {
    let calls = 0;
    return startMockServer((req, res) => {
      if (req.url !== '/v1/sync') {
        res.writeHead(404).end();
        return;
      }
      const body = bodies[Math.min(calls, bodies.length - 1)];
      calls += 1;
      res.writeHead(200, { 'Content-Type': 'application/json', ETag: `"v${String(calls)}"` }).end(body);
    });
  }

  it('exposes the omissions and logs each one once, as a warning', async () => {
    const server = await serve(omissions);
    const logger = capturingLogger();
    const client = await NexusClient.create({ endpoint: server.endpoint, apiKey: 'wxs_test', logger });
    client.disconnectStream();
    try {
      expect(client.getSyncErrors()).toEqual([
        { code: 'config_unresolved_secret', resourceType: 'config', key: 'DATABASE_URL', secret: 'DB_PASSWORD', detail: 'not delivered' },
        { code: 'secret_not_set', resourceType: 'secret', key: 'DB_PASSWORD', detail: 'no value yet' },
      ]);
      const warned = () => logger.records.filter((r) => r.level === 'warn' && r.message === DELIVERY);
      expect(warned()).toHaveLength(2);
      expect(warned()[1]?.fields).toMatchObject({ code: 'secret_not_set', resourceType: 'secret', key: 'DB_PASSWORD' });

      await client.refresh();
      expect(warned()).toHaveLength(2);
      expect(client.getSyncErrors()).toHaveLength(2);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('clears the list when the server delivers everything again, and warns anew if it recurs', async () => {
    const server = await serve(omissions, everything, omissions);
    const logger = capturingLogger();
    const client = await NexusClient.create({ endpoint: server.endpoint, apiKey: 'wxs_test', logger });
    client.disconnectStream();
    try {
      await client.refresh();
      expect(client.getSyncErrors()).toEqual([]);
      expect(client.getSecret('DB_PASSWORD')).toBe('s3cret');

      await client.refresh();
      expect(logger.records.filter((r) => r.message === DELIVERY)).toHaveLength(4);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('is empty and silent when nothing was left out', async () => {
    const server = await serve(everything);
    const logger = capturingLogger();
    const client = await NexusClient.create({ endpoint: server.endpoint, apiKey: 'wxs_test', logger });
    client.disconnectStream();
    try {
      expect(client.getSyncErrors()).toEqual([]);
      expect(logger.records.filter((r) => r.message === DELIVERY)).toEqual([]);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('keeps the list and logs nothing with logSyncErrors: false', async () => {
    const server = await serve(omissions);
    const logger = capturingLogger();
    const client = await NexusClient.create({ endpoint: server.endpoint, apiKey: 'wxs_test', logger, logSyncErrors: false });
    client.disconnectStream();
    try {
      expect(client.getSyncErrors()).toHaveLength(2);
      expect(logger.records.filter((r) => r.message === DELIVERY)).toEqual([]);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('survives a malformed errors field', async () => {
    const server = await serve(JSON.stringify({ synced_at: '2026-10-03T08:00:00Z', key_type: 'sk', errors: 'broken' }));
    const client = await NexusClient.create({ endpoint: server.endpoint, apiKey: 'wxs_test', logger: capturingLogger() });
    client.disconnectStream();
    try {
      expect(client.getSyncErrors()).toEqual([]);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('rejects a logSyncErrors that is not a boolean', async () => {
    await expect(
      NexusClient.create({ endpoint: 'https://svc.westyx.dev', apiKey: 'wxs_test', logSyncErrors: 'yes' as unknown as boolean }),
    ).rejects.toThrow(NexusConfigError);
  });
});
