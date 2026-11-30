import * as fs from 'node:fs';
import * as path from 'node:path';
import { NexusClient } from './client.js';
import { startMockServer, syncPayload, waitFor } from './test-helpers.js';
import { gcpTokenSourceAt } from './wif.js';

const pkg = JSON.parse(
  fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'package.json'), 'utf8'),
) as { version: string };
const EXPECTED = `nodejs/${pkg.version}`;

describe('X-Nexus-SDK header', () => {
  it('names this SDK and its semver version', () => {
    expect(EXPECTED).toMatch(/^nodejs\/\d+\.\d+\.\d+(-[\w.]+)?$/);
  });

  it('is sent on every Nexus request and on the stream handshake', async () => {
    const server = await startMockServer((req, res) => {
      switch (`${req.method ?? ''} ${(req.url ?? '').split('?')[0] ?? ''}`) {
        case 'POST /v1/auth/token-exchange':
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ session_token: 'sess', token_type: 'Bearer', expires_in: 3600, service_kind: 'backend' }));
          return;
        case 'GET /v1/sync':
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(syncPayload({ key_type: 'wif' })));
          return;
        case 'POST /v1/flags/evaluate':
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"flags":{}}');
          return;
        case 'POST /v1/flags/evaluate-ab':
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"results":{}}');
          return;
        case 'POST /v1/secrets':
          res.writeHead(201).end();
          return;
        case 'DELETE /v1/secrets/k':
          res.writeHead(204).end();
          return;
        case 'GET /v1/stream':
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(': keepalive\n\n');
          return;
        default:
          res.writeHead(404).end();
      }
    });
    const client = await NexusClient.create({
      endpoint: server.endpoint,
      wif: { enabled: true, exchangePayload: () => Promise.resolve({ kind: 'oidc', token: 'oidc' }) },
    });
    try {
      await client.evaluateFlags(['f']);
      await client.evaluateAB(['f'], 'user-1');
      await client.setSecret('k', 'v');
      await client.deleteSecret('k');
      await client.deleteSecretVersion('k', 1);
      await waitFor(() => server.requestsTo('/v1/stream').length > 0);

      const seen = new Set(server.requests.map((r) => `${r.method} ${r.path.split('?')[0] ?? ''}`));
      for (const route of [
        'POST /v1/auth/token-exchange',
        'GET /v1/sync',
        'POST /v1/flags/evaluate',
        'POST /v1/flags/evaluate-ab',
        'POST /v1/secrets',
        'DELETE /v1/secrets/k',
        'GET /v1/stream',
      ]) {
        expect(seen).toContain(route);
      }
      for (const r of server.requests) {
        expect({ route: `${r.method} ${r.path}`, header: r.headers['x-nexus-sdk'] }).toEqual({
          route: `${r.method} ${r.path}`,
          header: EXPECTED,
        });
      }
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('is not sent to a cloud metadata endpoint', async () => {
    const server = await startMockServer((_req, res) => res.end('token'));
    try {
      await gcpTokenSourceAt(`${server.endpoint}/identity`, 'aud')();
      expect(server.requests).toHaveLength(1);
      expect(server.requests[0]?.headers['x-nexus-sdk']).toBeUndefined();
    } finally {
      await server.close();
    }
  });
});
