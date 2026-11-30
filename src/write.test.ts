import * as http from 'http';
import type { AddressInfo } from 'net';
import { NexusClient } from './client.js';
import {
  NexusPublicKeyError,
  NexusUnauthorizedError,
  NexusBillingError,
  NexusNotFoundError,
  NexusRateLimitedError,
  NexusError,
} from './errors.js';

// Minimal sync payload to satisfy NexusClient.create().
const SYNC_PAYLOAD = JSON.stringify({
  configs: {},
  flags: {},
  secrets: {},
  service_kind: 'backend',
  synced_at: new Date().toISOString(),
  key_type: 'sk',
});

interface StubRoute {
  method: string;
  path: string;
  statusCode: number;
  body?: string;
}

/**
 * Creates a tiny HTTP test server that routes requests by method+path.
 *
 * Special handling:
 *  - GET /v1/sync: always responds 200 + SYNC_PAYLOAD (initial sync).
 *  - GET /v1/stream: responds 503 immediately to put StreamManager into
 *    fallback/error mode so it does not interfere with API tests.
 *  - Everything else: consumed in order from the `routes` array.
 */
function makeServer(routes: StubRoute[]): Promise<{
  endpoint: string;
  captured: { method: string; path: string; body: string }[];
  close: () => void;
}> {
  return new Promise((resolve) => {
    const captured: { method: string; path: string; body: string }[] = [];
    let routeIndex = 0;

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const method = req.method ?? '';
        const path = req.url ?? '';

        // Initial sync - always serve the snapshot.
        if (method === 'GET' && path === '/v1/sync') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(SYNC_PAYLOAD);
          return;
        }

        // SSE stream - reject immediately so StreamManager enters fallback
        // and stops making further requests during the test.
        if (method === 'GET' && path === '/v1/stream') {
          res.writeHead(503);
          res.end();
          return;
        }

        // Record the real API call and dispatch from the routes table.
        captured.push({ method, path, body: Buffer.concat(chunks).toString('utf8') });

        const route = routes[routeIndex++];
        if (!route) {
          res.writeHead(500);
          res.end('unexpected request');
          return;
        }
        res.writeHead(route.statusCode, { 'Content-Type': 'application/json' });
        res.end(route.body ?? '');
      });
    });

    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        endpoint: `http://127.0.0.1:${port}`,
        captured,
        close: () => server.close(),
      });
    });
  });
}

async function makeClient(endpoint: string, apiKey: string): Promise<NexusClient> {
  return NexusClient.create({ endpoint, apiKey });
}

// ── setSecret ─────────────────────────────────────────────────────────────────

describe('setSecret', () => {
  it('calls POST /v1/secrets with correct body and returns on 201', async () => {
    const { endpoint, captured, close } = await makeServer([
      { method: 'POST', path: '/v1/secrets', statusCode: 201 },
    ]);
    try {
      const client = await makeClient(endpoint, 'wxs_test');
      await client.setSecret('DB_PASS', 'hunter2');

      expect(captured).toHaveLength(1);
      expect(captured[0]!.method).toBe('POST');
      expect(captured[0]!.path).toBe('/v1/secrets');
      const requestBody = JSON.parse(captured[0]!.body);
      expect(requestBody).toEqual({ key: 'DB_PASS', value: 'hunter2', type: 'text' });
    } finally {
      close();
    }
  });

  it('throws NexusPublicKeyError when using a wxp_ key', async () => {
    const { endpoint, close } = await makeServer([]);
    try {
      const client = await makeClient(endpoint, 'wxp_test');
      await expect(client.setSecret('DB_PASS', 'secret')).rejects.toThrow(NexusPublicKeyError);
    } finally {
      close();
    }
  });

  it('throws NexusUnauthorizedError on 401', async () => {
    const { endpoint, close } = await makeServer([
      { method: 'POST', path: '/v1/secrets', statusCode: 401 },
    ]);
    try {
      const client = await makeClient(endpoint, 'wxs_test');
      await expect(client.setSecret('KEY', 'val')).rejects.toThrow(NexusUnauthorizedError);
    } finally {
      close();
    }
  });

  it('throws NexusBillingError on 402', async () => {
    const { endpoint, close } = await makeServer([
      { method: 'POST', path: '/v1/secrets', statusCode: 402 },
    ]);
    try {
      const client = await makeClient(endpoint, 'wxs_test');
      await expect(client.setSecret('KEY', 'val')).rejects.toThrow(NexusBillingError);
    } finally {
      close();
    }
  });

  it('throws NexusRateLimitedError on 429', async () => {
    const { endpoint, close } = await makeServer([
      { method: 'POST', path: '/v1/secrets', statusCode: 429, body: '{"error":"rate-limited"}' },
    ]);
    try {
      const client = await makeClient(endpoint, 'wxs_test');
      await expect(client.setSecret('KEY', 'val')).rejects.toThrow(NexusRateLimitedError);
    } finally {
      close();
    }
  });

  it('throws NexusError on unexpected status', async () => {
    const { endpoint, close } = await makeServer([
      { method: 'POST', path: '/v1/secrets', statusCode: 500 },
    ]);
    try {
      const client = await makeClient(endpoint, 'wxs_test');
      await expect(client.setSecret('KEY', 'val')).rejects.toThrow(NexusError);
    } finally {
      close();
    }
  });
});

// ── deleteSecret ──────────────────────────────────────────────────────────────

describe('deleteSecret', () => {
  it('calls DELETE /v1/secrets/:key and returns on 200', async () => {
    const { endpoint, captured, close } = await makeServer([
      { method: 'DELETE', path: '/v1/secrets/DB_PASS', statusCode: 200 },
    ]);
    try {
      const client = await makeClient(endpoint, 'wxs_test');
      await client.deleteSecret('DB_PASS');

      expect(captured).toHaveLength(1);
      expect(captured[0]!.method).toBe('DELETE');
      expect(captured[0]!.path).toBe('/v1/secrets/DB_PASS');
    } finally {
      close();
    }
  });

  it('throws NexusPublicKeyError when using a wxp_ key', async () => {
    const { endpoint, close } = await makeServer([]);
    try {
      const client = await makeClient(endpoint, 'wxp_test');
      await expect(client.deleteSecret('DB_PASS')).rejects.toThrow(NexusPublicKeyError);
    } finally {
      close();
    }
  });

  it('throws NexusNotFoundError on 404', async () => {
    const { endpoint, close } = await makeServer([
      { method: 'DELETE', path: '/v1/secrets/MISSING', statusCode: 404 },
    ]);
    try {
      const client = await makeClient(endpoint, 'wxs_test');
      await expect(client.deleteSecret('MISSING')).rejects.toThrow(NexusNotFoundError);
    } finally {
      close();
    }
  });

  it('throws NexusUnauthorizedError on 401', async () => {
    const { endpoint, close } = await makeServer([
      { method: 'DELETE', path: '/v1/secrets/KEY', statusCode: 401 },
    ]);
    try {
      const client = await makeClient(endpoint, 'wxs_test');
      await expect(client.deleteSecret('KEY')).rejects.toThrow(NexusUnauthorizedError);
    } finally {
      close();
    }
  });

  it('throws NexusBillingError on 402', async () => {
    const { endpoint, close } = await makeServer([
      { method: 'DELETE', path: '/v1/secrets/KEY', statusCode: 402 },
    ]);
    try {
      const client = await makeClient(endpoint, 'wxs_test');
      await expect(client.deleteSecret('KEY')).rejects.toThrow(NexusBillingError);
    } finally {
      close();
    }
  });

  it('throws NexusRateLimitedError on 429', async () => {
    const { endpoint, close } = await makeServer([
      { method: 'DELETE', path: '/v1/secrets/KEY', statusCode: 429 },
    ]);
    try {
      const client = await makeClient(endpoint, 'wxs_test');
      await expect(client.deleteSecret('KEY')).rejects.toThrow(NexusRateLimitedError);
    } finally {
      close();
    }
  });
});

// ── deleteSecretVersion ───────────────────────────────────────────────────────

describe('deleteSecretVersion', () => {
  it('calls DELETE /v1/secrets/:key?version=N and returns on 200', async () => {
    const { endpoint, captured, close } = await makeServer([
      { method: 'DELETE', path: '/v1/secrets/DB_PASS?version=2', statusCode: 200 },
    ]);
    try {
      const client = await makeClient(endpoint, 'wxs_test');
      await client.deleteSecretVersion('DB_PASS', 2);

      expect(captured).toHaveLength(1);
      expect(captured[0]!.method).toBe('DELETE');
      expect(captured[0]!.path).toBe('/v1/secrets/DB_PASS?version=2');
    } finally {
      close();
    }
  });

  it('throws NexusPublicKeyError when using a wxp_ key', async () => {
    const { endpoint, close } = await makeServer([]);
    try {
      const client = await makeClient(endpoint, 'wxp_test');
      await expect(client.deleteSecretVersion('DB_PASS', 1)).rejects.toThrow(NexusPublicKeyError);
    } finally {
      close();
    }
  });

  it('throws NexusNotFoundError on 404', async () => {
    const { endpoint, close } = await makeServer([
      { method: 'DELETE', path: '/v1/secrets/KEY?version=5', statusCode: 404 },
    ]);
    try {
      const client = await makeClient(endpoint, 'wxs_test');
      await expect(client.deleteSecretVersion('KEY', 5)).rejects.toThrow(NexusNotFoundError);
    } finally {
      close();
    }
  });

  it('throws NexusUnauthorizedError on 401', async () => {
    const { endpoint, close } = await makeServer([
      { method: 'DELETE', path: '/v1/secrets/KEY?version=1', statusCode: 401 },
    ]);
    try {
      const client = await makeClient(endpoint, 'wxs_test');
      await expect(client.deleteSecretVersion('KEY', 1)).rejects.toThrow(NexusUnauthorizedError);
    } finally {
      close();
    }
  });

  it('throws NexusBillingError on 402', async () => {
    const { endpoint, close } = await makeServer([
      { method: 'DELETE', path: '/v1/secrets/KEY?version=1', statusCode: 402 },
    ]);
    try {
      const client = await makeClient(endpoint, 'wxs_test');
      await expect(client.deleteSecretVersion('KEY', 1)).rejects.toThrow(NexusBillingError);
    } finally {
      close();
    }
  });

  it('throws NexusRateLimitedError on 429', async () => {
    const { endpoint, close } = await makeServer([
      { method: 'DELETE', path: '/v1/secrets/KEY?version=3', statusCode: 429 },
    ]);
    try {
      const client = await makeClient(endpoint, 'wxs_test');
      await expect(client.deleteSecretVersion('KEY', 3)).rejects.toThrow(NexusRateLimitedError);
    } finally {
      close();
    }
  });
});
