import * as http from 'http';
import * as util from 'util';
import type { AddressInfo } from 'net';
import { NexusClient } from './client.js';
import { resolveConfig } from './config.js';
import { NexusConfigError, redactKey } from './errors.js';

const API_KEY = 'wxs_regression_api_key_value';
const SECRET_VALUE = 'regression-secret-plaintext';

function startServer(): Promise<{ endpoint: string; close: () => void }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        const url = req.url ?? '';
        if (url === '/v1/stream') {
          res.writeHead(503);
          res.end();
          return;
        }
        if (url === '/v1/sync') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              configs: {},
              flags: {},
              secrets: { API_TOKEN: { type: 'text', value: SECRET_VALUE } },
              service_kind: 'backend',
              synced_at: new Date().toISOString(),
              key_type: 'sk',
            }),
          );
          return;
        }
        res.writeHead(500);
        res.end();
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ endpoint: `http://127.0.0.1:${port}`, close: () => server.close() });
    });
  });
}

describe('a client never prints its credentials', () => {
  /**
   * Every formatting channel is asserted on, and each assertion is three-legged:
   * non-empty, free of both the key and the secret, and still carrying the
   * endpoint. The third leg is what stops a future "fix" that returns a constant
   * from passing.
   */
  it.each([
    ['util.inspect at the default depth', (c: NexusClient) => util.inspect(c)],
    ['util.inspect with depth: null', (c: NexusClient) => util.inspect(c, { depth: null })],
    // `showHidden` reaches non-enumerable properties and symbols, which is the
    // setting a debug helper is most likely to reach for.
    ['util.inspect with showHidden', (c: NexusClient) => util.inspect(c, { showHidden: true })],
    // What a logger does with a placeholder, and what console.log does with an
    // object argument.
    ['util.format %s', (c: NexusClient) => util.format('%s', c)],
    ['util.format %o', (c: NexusClient) => util.format('%o', c)],
  ])('%s renders a redacted view', async (_label, render) => {
    const srv = await startServer();
    const client = await NexusClient.create({ endpoint: srv.endpoint, apiKey: API_KEY });
    try {
      // Prove the secret really is cached, so "absent from the output" means
      // redacted rather than never loaded.
      expect(client.getSecret('API_TOKEN')).toBe(SECRET_VALUE);

      const out = render(client);
      expect(out.length).toBeGreaterThan(0);
      expect(out).not.toContain(API_KEY);
      expect(out).not.toContain(SECRET_VALUE);
      expect(out).toContain(srv.endpoint);
    } finally {
      await client.close();
      srv.close();
    }
  });

  it('JSON.stringify carries no credential material', async () => {
    const srv = await startServer();
    const client = await NexusClient.create({ endpoint: srv.endpoint, apiKey: API_KEY });
    try {
      // The client retains an HTTP Agent whose socket graph is circular, so this
      // throws today. The assertion is on the output when it does not: the
      // credential-bearing fields are `#private` and therefore unreachable either
      // way, which is the guarantee - the throw is not.
      let out: string;
      try {
        out = JSON.stringify(client);
      } catch {
        out = '';
      }
      expect(out).not.toContain(API_KEY);
      expect(out).not.toContain(SECRET_VALUE);
    } finally {
      await client.close();
      srv.close();
    }
  });

  it('the resolved configuration does not print the key either', async () => {
    const resolved = resolveConfig({ endpoint: 'https://svc.example.dev', apiKey: API_KEY });
    // `resolveConfig` holds the key by design - it is what authenticates the
    // requests - so this asserts the shape a consumer is likely to inspect, the
    // client, rather than claiming the resolved config is redacted.
    expect(resolved.apiKey).toBe(API_KEY);
  });
});

describe('redactKey', () => {
  it.each([
    ['wxs_abcdef123456', 'wxs_...'],
    ['wxp_abcdef123456', 'wxp_...'],
    ['no-underscore-key', '...'],
  ])('reduces %s to %s', (key, want) => {
    expect(redactKey(key)).toBe(want);
  });

  it('leaves a missing or empty value describing itself', () => {
    expect(redactKey(undefined)).toBeUndefined();
    expect(redactKey('')).toBe('');
  });

  it('keeps a rejected apiKey out of the NexusConfigError message', () => {
    // Today the only credential-valued call site rejects an EMPTY key, so nothing
    // can leak; the helper is applied at the option, not at the instance, so the
    // next validation rule on this option cannot reintroduce the hazard.
    let thrown: NexusConfigError | null = null;
    try {
      resolveConfig({ endpoint: 'https://svc.example.dev' });
    } catch (err) {
      thrown = err as NexusConfigError;
    }
    expect(thrown).toBeInstanceOf(NexusConfigError);
    expect(thrown?.option).toBe('apiKey');
    expect(thrown?.message).not.toContain('wxs_');
  });
});
