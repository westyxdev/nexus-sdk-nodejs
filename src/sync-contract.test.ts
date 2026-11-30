import * as fs from 'node:fs';
import * as path from 'node:path';
import { NexusClient } from './client.js';
import { NexusPublicKeyError, NexusServiceKindMismatchError } from './errors.js';
import { startMockServer, type MockServer } from './test-helpers.js';

/**
 * Bodies produced by the backend's own `/v1/sync` handler (v0.4.1). They are served
 * as raw text and never parsed here: a parse would round 9007199254740993 before the
 * SDK ever saw it.
 */
const dir = path.join(path.dirname(new URL(import.meta.url).pathname), 'testdata', 'sync-v0.4.1');
const fixture = (name: string): string => fs.readFileSync(path.join(dir, `${name}.json`), 'utf8');

async function serve(body: string): Promise<MockServer> {
  return startMockServer((req, res) => {
    if (req.url === '/v1/auth/token-exchange') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"session_token":"sess","token_type":"Bearer","expires_in":3600}');
      return;
    }
    if (req.url === '/v1/sync') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(body);
      return;
    }
    res.writeHead(404).end();
  });
}

const wif = { enabled: true, exchangePayload: () => Promise.resolve({ kind: 'oidc' as const, token: 'oidc' }) };

async function withClient(
  name: string,
  auth: { apiKey: string } | { wif: typeof wif },
  body: (client: NexusClient) => void | Promise<void>,
): Promise<void> {
  const server = await serve(fixture(name));
  const client = await NexusClient.create({ endpoint: server.endpoint, ...auth });
  try {
    client.disconnectStream();
    await body(client);
  } finally {
    await client.close();
    await server.close();
  }
}

describe('backend v0.4.1 /v1/sync contract', () => {
  it('decodes every config type of a secret-key sync exactly', () =>
    withClient('sk-all', { apiKey: 'wxs_contract' }, (c) => {
      expect(c.getConfig('int_big')).toBe(9007199254740993n);
      expect(c.getConfigRaw('int_big')).toBe('9007199254740993');
      expect(c.getConfig('int_small')).toBe(42);
      expect(c.getConfig('float')).toBe(1.5);
      expect(c.getConfig('bool')).toBe(true);
      expect(c.getConfig('str')).toBe('héllo');
      expect(c.getConfig('nul')).toBeNull();
      expect(c.getConfig('obj')).toEqual({ a: [1, { b: 9007199254740993n }], n: null });
      expect(c.getAllConfigs().int_big).toBe(9007199254740993n);
      expect(c.getSecret('db_password')).toBe('pä$$wörd');
      const certPath = c.getSecretFilePath('tls_cert');
      expect(certPath).toBeDefined();
      expect(fs.readFileSync(certPath ?? '', 'utf8')).toContain('BEGIN CERTIFICATE');
      expect(c.getFlag('dark_mode')).toBe(true);
      expect(c.hasFlag('beta_feature')).toBe(true);
      expect(c.getSyncErrors().map((e) => e.code)).toEqual(['secret_not_set']);
      expect(c.kind).toBe('backend');
      expect(c.keyType).toBe('sk');
    }));

  it('reads a backend WIF sync, whose key_type is wif', () =>
    withClient('wif-backend', { wif }, (c) => {
      expect(c.kind).toBe('backend');
      expect(c.keyType).toBe('');
      expect(c.getSecret('db_password')).toBe('pä$$wörd');
      expect(c.getConfig('int_big')).toBe(9007199254740993n);
    }));

  it('treats a frontend WIF session, which the backend reports as pk, as public', () =>
    withClient('wif-frontend', { wif }, (c) => {
      expect(c.kind).toBe('frontend');
      expect(c.keyType).toBe('pk');
      expect(() => c.getSecret('db_password')).toThrow(NexusPublicKeyError);
    }));

  it('refuses secrets on a public-key sync, which carries no secrets field', () =>
    withClient('pk-all', { apiKey: 'wxp_contract' }, (c) => {
      expect(c.kind).toBe('frontend');
      expect(c.keyType).toBe('pk');
      expect(() => c.getSecret('db_password')).toThrow(NexusPublicKeyError);
      expect(c.getConfig('obj')).toEqual({ a: [1, { b: 9007199254740993n }], n: null });
    }));

  it('normalises a service with nothing in it, where only three fields are present', () =>
    withClient('empty-service', { apiKey: 'wxs_contract' }, (c) => {
      expect(c.getAllConfigs()).toEqual({});
      expect(c.getAllFlags()).toEqual({});
      expect(c.getSyncErrors()).toEqual([]);
      expect(c.kind).toBe('backend');
      expect(() => c.getSecret('anything')).not.toThrow(NexusServiceKindMismatchError);
    }));
});
