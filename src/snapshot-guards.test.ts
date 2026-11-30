import { NexusClient } from './client.js';
import * as errors from './errors.js';
import { NexusSecretNotFoundError, NexusServiceKindMismatchError } from './errors.js';
import { MAX_INTEGER_DIGITS, parseJsonLossless } from './json.js';
import { startMockServer, syncPayload, type MockServer } from './test-helpers.js';

/** The error the planned validation throws; looked up so a missing export fails as an assertion. */
const Malformed = (errors as Record<string, unknown>).NexusResponseMalformedError as
  | (new (...args: never[]) => Error)
  | undefined;

let syncBody = '';
let server: MockServer;

beforeEach(async () => {
  syncBody = JSON.stringify(
    syncPayload({
      configs: { obj: { value: { a: [1, 2] }, source: 'service' }, name: { value: 'v1', source: 'service' } },
      flags: { on: { is_active: true, source: 'service' } },
      secrets: { pw: { value: 'secret', version: 1, type: 'text', source: 'service' } } as never,
    }),
  );
  server = await startMockServer((req, res) => {
    if (req.url === '/v1/sync') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(syncBody);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
  });
});

afterEach(async () => {
  await server.close();
});

async function client(): Promise<NexusClient> {
  const c = await NexusClient.create({ endpoint: server.endpoint, apiKey: 'wxs_guard' });
  c.disconnectStream();
  return c;
}

describe('snapshot lookups ignore Object.prototype', () => {
  it('reports prototype names as absent everywhere', async () => {
    const c = await client();
    try {
      expect(c.hasFlag('toString')).toBe(false);
      expect(c.getFlag('constructor', true)).toBe(true);
      expect(c.getConfig('toString')).toBeUndefined();
      expect(c.getConfigRaw('hasOwnProperty')).toBeUndefined();
      expect(() => c.getSecret('__proto__')).toThrow(NexusSecretNotFoundError);
      expect(() => c.getSecret('toString')).toThrow(NexusSecretNotFoundError);
      expect(c.getSecretFilePath('valueOf')).toBeUndefined();
    } finally {
      await c.close();
    }
  });
});

describe('sync body validation', () => {
  it.each([
    ['an array', '[]'],
    ['null', 'null'],
    ['a string', '"x"'],
    ['a non-string synced_at', '{"synced_at":1,"key_type":"sk"}'],
    ['configs as an array', '{"synced_at":"t","key_type":"sk","configs":[]}'],
    ['a flag without is_active', '{"synced_at":"t","key_type":"sk","flags":{"f":{}}}'],
    ['a secret without a string value', '{"synced_at":"t","key_type":"sk","secrets":{"s":{"value":1,"type":"text"}}}'],
  ])('rejects %s and keeps the previous snapshot', async (_label, body) => {
    const c = await client();
    try {
      syncBody = body;
      const err = await c.refresh().then(
        () => null,
        (e: unknown) => e,
      );
      expect(Malformed).toBeDefined();
      expect(err).toBeInstanceOf(Malformed ?? Error);
      expect(c.getConfig('name')).toBe('v1');
      expect(c.getFlag('on')).toBe(true);
    } finally {
      await c.close();
    }
  });
});

describe('cached values', () => {
  it('cannot be mutated by a caller', async () => {
    const c = await client();
    try {
      const obj = c.getConfig('obj') as { a: number[] };
      expect(() => {
        obj.a.push(3);
      }).toThrow(TypeError);
      expect(c.getConfig('obj')).toEqual({ a: [1, 2] });
    } finally {
      await c.close();
    }
  });
});

describe('service kind from the session', () => {
  it('refuses secrets when only the WIF session says frontend', async () => {
    const kindless = await startMockServer((req, res) => {
      if (req.url === '/v1/auth/token-exchange') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"session_token":"s","token_type":"Bearer","expires_in":3600,"service_kind":"frontend"}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"synced_at":"t","key_type":"wif","secrets":{"pw":{"value":"x","version":1,"type":"text"}}}');
    });
    const c = await NexusClient.create({
      endpoint: kindless.endpoint,
      wif: { enabled: true, exchangePayload: () => Promise.resolve({ kind: 'oidc', token: 't' }) },
    });
    try {
      c.disconnectStream();
      expect(c.kind).toBe('frontend');
      expect(() => c.getSecret('pw')).toThrow(NexusServiceKindMismatchError);
    } finally {
      await c.close();
      await kindless.close();
    }
  });
});

describe('secret writes', () => {
  it('refuse a frontend service without sending', async () => {
    syncBody = JSON.stringify(syncPayload({ service_kind: 'frontend' }));
    const c = await client();
    try {
      const before = server.requests.length;
      await expect(c.setSecret('k', 'v')).rejects.toBeInstanceOf(NexusServiceKindMismatchError);
      await expect(c.deleteSecret('k')).rejects.toBeInstanceOf(NexusServiceKindMismatchError);
      await expect(c.deleteSecretVersion('k', 1)).rejects.toBeInstanceOf(NexusServiceKindMismatchError);
      expect(server.requests.length).toBe(before);
    } finally {
      await c.close();
    }
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'deleteSecretVersion refuses version %s without sending',
    async (version) => {
      const c = await client();
      try {
        const before = server.requests.length;
        await expect(c.deleteSecretVersion('k', version)).rejects.toBeInstanceOf(RangeError);
        expect(server.requests.length).toBe(before);
      } finally {
        await c.close();
      }
    },
  );

  it.each(['', 'x'.repeat(257)])('refuses the key %j without sending', async (key) => {
    const c = await client();
    try {
      const before = server.requests.length;
      await expect(c.setSecret(key, 'v')).rejects.toBeInstanceOf(RangeError);
      await expect(c.deleteSecret(key)).rejects.toBeInstanceOf(RangeError);
      expect(server.requests.length).toBe(before);
    } finally {
      await c.close();
    }
  });
});

describe('integer literal size', () => {
  it('caps the digits converted to bigint at 1000', () => {
    expect(MAX_INTEGER_DIGITS).toBe(1_000);
    const ok = '9'.repeat(1_000);
    expect(parseJsonLossless(ok)).toBe(BigInt(ok));
    expect(() => parseJsonLossless('9'.repeat(1_001))).toThrow(Malformed ?? Error);
    expect(() => parseJsonLossless(`-${'9'.repeat(1_001)}`)).toThrow(Malformed ?? Error);
  });

  it('rejects a 4M-digit literal before converting it', () => {
    const started = performance.now();
    expect(() => parseJsonLossless(`{"v":1${'0'.repeat(4_000_000)}}`)).toThrow(Malformed ?? Error);
    // BigInt() on it costs ~350 ms; the check must not get that far.
    expect(performance.now() - started).toBeLessThan(150);
  });
});
