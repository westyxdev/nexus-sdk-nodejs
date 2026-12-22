import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';
import { NexusClient } from './client.js';
import { CA_CERT_ENV, CLOSED_NETWORK_ENV, PROXY_URL_ENV } from './config.js';
import { ConnectProxyAgent } from './connect-agent.js';
import { NexusTimeoutError } from './errors.js';
import { createAgents, destroyAgents, httpRequest } from './http.js';
import { metadataHttpRequest } from './metadata.js';
import { azureEntraTokenSource } from './wif-azure-entra.js';

function derLength(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTlv(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
}

function derOid(oid: string): Buffer {
  const arcs = oid.split('.').map(Number);
  const out = [40 * arcs[0]! + arcs[1]!];
  for (const arc of arcs.slice(2)) {
    const enc: number[] = [arc & 0x7f];
    let v = arc >>> 7;
    while (v > 0) {
      enc.unshift((v & 0x7f) | 0x80);
      v >>>= 7;
    }
    out.push(...enc);
  }
  return derTlv(0x06, Buffer.from(out));
}

function derName(cn: string): Buffer {
  return derTlv(
    0x30,
    derTlv(0x31, derTlv(0x30, derOid('2.5.4.3'), derTlv(0x0c, Buffer.from(cn, 'utf8')))),
  );
}

function derValidity(): Buffer {
  const now = new Date(Date.now() - 60_000);
  const later = new Date(Date.now() + 86_400_000);
  const fmt = (d: Date): Buffer =>
    Buffer.from(
      `${String(d.getUTCFullYear()).slice(2)}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}${String(d.getUTCHours()).padStart(2, '0')}${String(d.getUTCMinutes()).padStart(2, '0')}${String(d.getUTCSeconds()).padStart(2, '0')}Z`,
      'ascii',
    );
  return derTlv(0x30, derTlv(0x17, fmt(now)), derTlv(0x17, fmt(later)));
}

function toPem(label: string, der: Buffer): string {
  const lines = der.toString('base64').match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

interface TestPki {
  caPem: string;
  serverCertPem: string;
  serverKeyPem: string;
  localhostOnlyCertPem: string;
  localhostOnlyKeyPem: string;
  wrongHostCertPem: string;
  wrongHostKeyPem: string;
}

/** Pure Node.js ECDSA P-256 test PKI (no `openssl` binary required in Alpine CI). */
function generateTestPki(): TestPki {
  const sigAlg = derTlv(0x30, derOid('1.2.840.10045.4.3.2'));
  const caKeys = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const caName = derName('Westyx Test Root CA');
  const caBcExt = derTlv(
    0x30,
    derOid('2.5.29.19'),
    derTlv(0x01, Buffer.from([0xff])),
    derTlv(0x04, derTlv(0x30, derTlv(0x01, Buffer.from([0xff])))),
  );
  const caKuExt = derTlv(
    0x30,
    derOid('2.5.29.15'),
    derTlv(0x01, Buffer.from([0xff])),
    derTlv(0x04, derTlv(0x03, Buffer.from([0x01, 0x06]))),
  );
  const caTbs = derTlv(
    0x30,
    derTlv(0xa0, derTlv(0x02, Buffer.from([2]))),
    derTlv(0x02, Buffer.from([1])),
    sigAlg,
    caName,
    derValidity(),
    caName,
    caKeys.publicKey.export({ type: 'spki', format: 'der' }),
    derTlv(0xa3, derTlv(0x30, caBcExt, caKuExt)),
  );
  const caSig = crypto.sign('sha256', caTbs, caKeys.privateKey);
  const caPem = toPem('CERTIFICATE', derTlv(0x30, caTbs, sigAlg, derTlv(0x03, Buffer.from([0]), caSig)));

  const issueLeaf = (serial: number, cn: string, dns: string, ipv4?: number[]): { cert: string; key: string } => {
    const keys = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const sanEntries = [derTlv(0x82, Buffer.from(dns, 'ascii'))];
    if (ipv4 !== undefined) sanEntries.push(derTlv(0x87, Buffer.from(ipv4)));
    const leafBcExt = derTlv(
      0x30,
      derOid('2.5.29.19'),
      derTlv(0x01, Buffer.from([0xff])),
      derTlv(0x04, derTlv(0x30)),
    );
    const ekuExt = derTlv(
      0x30,
      derOid('2.5.29.37'),
      derTlv(0x04, derTlv(0x30, derOid('1.3.6.1.5.5.7.3.1'))),
    );
    const sanExt = derTlv(0x30, derOid('2.5.29.17'), derTlv(0x04, derTlv(0x30, ...sanEntries)));
    const tbs = derTlv(
      0x30,
      derTlv(0xa0, derTlv(0x02, Buffer.from([2]))),
      derTlv(0x02, Buffer.from([serial])),
      sigAlg,
      caName,
      derValidity(),
      derName(cn),
      keys.publicKey.export({ type: 'spki', format: 'der' }),
      derTlv(0xa3, derTlv(0x30, leafBcExt, ekuExt, sanExt)),
    );
    const sig = crypto.sign('sha256', tbs, caKeys.privateKey);
    return {
      cert: toPem('CERTIFICATE', derTlv(0x30, tbs, sigAlg, derTlv(0x03, Buffer.from([0]), sig))),
      key: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    };
  };

  const valid = issueLeaf(2, 'localhost', 'localhost', [127, 0, 0, 1]);
  const localhostOnly = issueLeaf(4, 'localhost', 'localhost');
  const wrong = issueLeaf(3, 'wrong.invalid', 'wrong.invalid');
  return {
    caPem,
    serverCertPem: valid.cert,
    serverKeyPem: valid.key,
    localhostOnlyCertPem: localhostOnly.cert,
    localhostOnlyKeyPem: localhostOnly.key,
    wrongHostCertPem: wrong.cert,
    wrongHostKeyPem: wrong.key,
  };
}

interface ConnectProxy {
  url: string;
  targets: string[];
  clientDisconnected: Promise<void>;
  close: () => Promise<void>;
}

async function startConnectProxy(opts: { rejectStatus?: number; stall?: boolean } = {}): Promise<ConnectProxy> {
  const targets: string[] = [];
  const sockets = new Set<net.Socket>();
  let resolveDisconnected: (() => void) | undefined;
  const clientDisconnected = new Promise<void>((resolve) => {
    resolveDisconnected = resolve;
  });
  const server = http.createServer((_req, res) => {
    res.writeHead(405).end();
  });
  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.once('end', () => resolveDisconnected?.());
    sock.once('close', () => {
      sockets.delete(sock);
      resolveDisconnected?.();
    });
  });
  server.on('connect', (req, clientSocket, head) => {
    const target = req.url ?? '';
    targets.push(target);
    if (opts.stall === true) {
      return;
    }
    if (opts.rejectStatus !== undefined) {
      clientSocket.write(`HTTP/1.1 ${String(opts.rejectStatus)} Proxy Error\r\n\r\n`);
      clientSocket.end();
      return;
    }
    const lastColon = target.lastIndexOf(':');
    const host = target.slice(0, lastColon).replace(/^\[/, '').replace(/\]$/, '');
    const port = Number(target.slice(lastColon + 1));
    const upstream = net.connect(port, host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    const teardown = (): void => {
      upstream.destroy();
      clientSocket.destroy();
    };
    upstream.on('error', teardown);
    clientSocket.on('error', teardown);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(port)}`,
    targets,
    clientDisconnected,
    close: () =>
      new Promise<void>((resolve) => {
        for (const sock of sockets) sock.destroy();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

describe('ConnectProxyAgent and closed-network integration', () => {
  const pki = generateTestPki();
  let tmpDir: string;
  let caFile: string;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-connect-test-'));
    caFile = path.join(tmpDir, 'ca.pem');
    fs.writeFileSync(caFile, pki.caPem);
    for (const k of [CLOSED_NETWORK_ENV, PROXY_URL_ENV, CA_CERT_ENV, 'NODE_USE_ENV_PROXY', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY']) {
      savedEnv[k] = process.env[k];
      Reflect.deleteProperty(process.env, k);
    }
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) Reflect.deleteProperty(process.env, k);
      else process.env[k] = v;
    }
  });

  it('tunnels /v1/sync, SSE /v1/stream, and WIF /v1/auth/token-exchange through CONNECT proxy with custom CA', async () => {
    const requests: string[] = [];
    let syncCount = 0;
    let sseRes: http.ServerResponse | undefined;
    let markStreamConnected: (() => void) | undefined;
    const streamConnected = new Promise<void>((resolve) => {
      markStreamConnected = resolve;
    });

    const backend = https.createServer(
      { cert: pki.serverCertPem, key: pki.serverKeyPem, minVersion: 'TLSv1.3' },
      (req, res) => {
        const pathname = new URL(req.url ?? '/', 'https://localhost').pathname;
        requests.push(`${req.method ?? 'GET'} ${pathname}`);
        if (pathname === '/v1/auth/token-exchange') {
          req.resume();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              session_token: 'sess-token-123',
              expires_in: 3600,
              service_kind: 'backend',
              wif_provider: 'kubernetes',
            }),
          );
          return;
        }
        if (pathname === '/v1/sync') {
          syncCount++;
          res.writeHead(200, { 'Content-Type': 'application/json', ETag: `"v${String(syncCount)}"` });
          res.end(
            JSON.stringify({
              synced_at: '2026-12-22T00:00:00Z',
              key_type: 'wif',
              service_kind: 'backend',
              configs: { greeting: { value: syncCount === 1 ? 'hello' : 'updated', source: 'service' } },
              secrets: { api_secret: { value: 's3cr3t', version: 1, type: 'text', source: 'service' } },
              flags: { feature_x: { is_active: true, source: 'service' } },
            }),
          );
          return;
        }
        if (pathname === '/v1/stream') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          });
          res.write(': connected\n\n');
          sseRes = res;
          markStreamConnected?.();
          return;
        }
        res.writeHead(404).end();
      },
    );
    await new Promise<void>((resolve) => backend.listen(0, '127.0.0.1', resolve));
    const backendPort = (backend.address() as AddressInfo).port;
    const proxy = await startConnectProxy();

    // Verify ambient NO_PROXY='*' cannot bypass the Nexus CONNECT proxy.
    process.env.NO_PROXY = '*';
    process.env.NODE_USE_ENV_PROXY = '1';

    let client: NexusClient | undefined;
    try {
      let markUpdated: (() => void) | undefined;
      const updated = new Promise<void>((resolve) => {
        markUpdated = resolve;
      });
      client = await NexusClient.create({
        endpoint: `https://localhost:${String(backendPort)}`,
        proxyUrl: proxy.url,
        caCertFile: caFile,
        wif: {
          enabled: true,
          provider: 'kubernetes',
          tokenSource: async () => 'oidc-jwt-token',
        },
      });
      expect(client.getConfig('greeting')).toBe('hello');
      expect(client.getSecret('api_secret')).toBe('s3cr3t');
      expect(client.getFlag('feature_x', false)).toBe(true);

      await streamConnected;
      client.onChange(() => markUpdated?.());
      sseRes?.write('event: config.updated\ndata: {}\n\n');
      await updated;
      expect(client.getConfig('greeting')).toBe('updated');

      expect(requests).toContain('POST /v1/auth/token-exchange');
      expect(requests).toContain('GET /v1/sync');
      expect(requests).toContain('GET /v1/stream');
      expect(proxy.targets.length).toBeGreaterThanOrEqual(2);
      expect(proxy.targets.every((t) => t === `localhost:${String(backendPort)}`)).toBe(true);
    } finally {
      await client?.close();
      sseRes?.end();
      backend.closeAllConnections();
      await new Promise<void>((resolve) => backend.close(() => resolve()));
      await proxy.close();
    }
  });

  it('supports WESTYX_CA_CERT standalone without a proxy and rejects without CA', async () => {
    const backend = https.createServer(
      { cert: pki.serverCertPem, key: pki.serverKeyPem, minVersion: 'TLSv1.3' },
      (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            synced_at: '2026-12-22T00:00:00Z',
            key_type: 'sk',
            configs: { mode: { value: 'direct', source: 'service' } },
            flags: {},
          }),
        );
      },
    );
    await new Promise<void>((resolve) => backend.listen(0, '127.0.0.1', resolve));
    const backendPort = (backend.address() as AddressInfo).port;
    const endpoint = `https://localhost:${String(backendPort)}`;

    try {
      await expect(NexusClient.create({ endpoint, apiKey: 'wxs_test' })).rejects.toThrow();

      process.env[CA_CERT_ENV] = caFile;
      const client = await NexusClient.create({ endpoint, apiKey: 'wxs_test' });
      try {
        expect(client.getConfig('mode')).toBe('direct');
      } finally {
        await client.close();
      }
    } finally {
      backend.closeAllConnections();
      await new Promise<void>((resolve) => backend.close(() => resolve()));
    }
  });

  it('rejects non-200 CONNECT responses and destroys sockets', async () => {
    const rejectProxy = await startConnectProxy({ rejectStatus: 502 });
    const rejectAgents = createAgents({
      useEnvProxy: false,
      proxyUrl: new URL(rejectProxy.url),
      ca: [pki.caPem],
      connectTimeoutMs: 2_000,
    });
    try {
      expect(rejectAgents.request.https).toBeInstanceOf(ConnectProxyAgent);
      await expect(
        httpRequest({
          method: 'GET',
          url: new URL('https://localhost:443/v1/sync'),
          agent: rejectAgents.request.https,
          connectTimeoutMs: 2_000,
          deadlineMs: 5_000,
          maxResponseBytes: 4_096,
        }),
      ).rejects.toThrow(/HTTP 502/);
    } finally {
      destroyAgents(rejectAgents);
      await rejectProxy.close();
    }
  });

  it('times out stalled CONNECT handshakes and destroys sockets', async () => {
    const stallProxy = await startConnectProxy({ stall: true });
    const stallAgents = createAgents({
      useEnvProxy: false,
      proxyUrl: new URL(stallProxy.url),
      ca: [pki.caPem],
      connectTimeoutMs: 150,
    });
    try {
      await expect(
        httpRequest({
          method: 'GET',
          url: new URL('https://localhost:443/v1/sync'),
          agent: stallAgents.request.https,
          connectTimeoutMs: 150,
          deadlineMs: 5_000,
          maxResponseBytes: 4_096,
        }),
      ).rejects.toBeInstanceOf(NexusTimeoutError);
      await stallProxy.clientDisconnected;
    } finally {
      destroyAgents(stallAgents);
      await stallProxy.close();
    }
  });

  it('aborts in-flight CONNECT handshakes when AbortSignal fires', async () => {
    const stallProxy = await startConnectProxy({ stall: true });
    const stallAgents = createAgents({
      useEnvProxy: false,
      proxyUrl: new URL(stallProxy.url),
      ca: [pki.caPem],
      connectTimeoutMs: 5_000,
    });
    try {
      const controller = new AbortController();
      const pendingAbort = httpRequest({
        method: 'GET',
        url: new URL('https://localhost:443/v1/sync'),
        agent: stallAgents.request.https,
        connectTimeoutMs: 5_000,
        deadlineMs: 10_000,
        maxResponseBytes: 4_096,
        signal: controller.signal,
      });
      setTimeout(() => controller.abort(new Error('caller cancelled')), 30);
      await expect(pendingAbort).rejects.toThrow(/caller cancelled/);
      await stallProxy.clientDisconnected;
    } finally {
      destroyAgents(stallAgents);
      await stallProxy.close();
    }
  });

  it('rejects wrong-hostname certificates through CONNECT proxy', async () => {
    const okProxy = await startConnectProxy();
    const wrongHostServer = https.createServer(
      { cert: pki.wrongHostCertPem, key: pki.wrongHostKeyPem, minVersion: 'TLSv1.3' },
      (_req, res) => res.writeHead(200).end('{}'),
    );
    await new Promise<void>((resolve) => wrongHostServer.listen(0, '127.0.0.1', resolve));
    const wrongPort = (wrongHostServer.address() as AddressInfo).port;
    const okAgents = createAgents({
      useEnvProxy: false,
      proxyUrl: new URL(okProxy.url),
      ca: [pki.caPem],
      connectTimeoutMs: 2_000,
    });
    try {
      await expect(
        httpRequest({
          method: 'GET',
          url: new URL(`https://localhost:${String(wrongPort)}/v1/sync`),
          agent: okAgents.request.https,
          connectTimeoutMs: 2_000,
          deadlineMs: 5_000,
          maxResponseBytes: 4_096,
        }),
      ).rejects.toThrow();
    } finally {
      destroyAgents(okAgents);
      wrongHostServer.closeAllConnections();
      await new Promise<void>((resolve) => wrongHostServer.close(() => resolve()));
      await okProxy.close();
    }
  });

  it('verifies IP-literal endpoints against the target IP, not the proxy hostname', async () => {
    const proxy = await startConnectProxy();
    const proxyPort = new URL(proxy.url).port;
    const hostnameProxyUrl = new URL(`http://localhost:${proxyPort}`);

    const ipSanServer = https.createServer(
      { cert: pki.serverCertPem, key: pki.serverKeyPem, minVersion: 'TLSv1.3' },
      (_req, res) => res.writeHead(200).end('{"ok":true}'),
    );
    const proxyNameCertServer = https.createServer(
      { cert: pki.localhostOnlyCertPem, key: pki.localhostOnlyKeyPem, minVersion: 'TLSv1.3' },
      (_req, res) => res.writeHead(200).end('{"ok":true}'),
    );
    await new Promise<void>((resolve) => ipSanServer.listen(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => proxyNameCertServer.listen(0, '127.0.0.1', resolve));
    const ipPort = (ipSanServer.address() as AddressInfo).port;
    const proxyCertPort = (proxyNameCertServer.address() as AddressInfo).port;

    const agents = createAgents({
      useEnvProxy: false,
      proxyUrl: hostnameProxyUrl,
      ca: [pki.caPem],
      connectTimeoutMs: 2_000,
    });
    try {
      const ok = await httpRequest({
        method: 'GET',
        url: new URL(`https://127.0.0.1:${String(ipPort)}/v1/sync`),
        agent: agents.request.https,
        connectTimeoutMs: 2_000,
        deadlineMs: 5_000,
        maxResponseBytes: 4_096,
      });
      expect(ok.statusCode).toBe(200);

      // A cert valid only for the proxy hostname ("localhost") MUST be rejected for 127.0.0.1.
      await expect(
        httpRequest({
          method: 'GET',
          url: new URL(`https://127.0.0.1:${String(proxyCertPort)}/v1/sync`),
          agent: agents.request.https,
          connectTimeoutMs: 2_000,
          deadlineMs: 5_000,
          maxResponseBytes: 4_096,
        }),
      ).rejects.toThrow(/IP: 127\.0\.0\.1|altnames/i);
    } finally {
      destroyAgents(agents);
      ipSanServer.closeAllConnections();
      proxyNameCertServer.closeAllConnections();
      await new Promise<void>((resolve) => ipSanServer.close(() => resolve()));
      await new Promise<void>((resolve) => proxyNameCertServer.close(() => resolve()));
      await proxy.close();
    }
  });

  it('keeps METADATA_AGENT and defaultEntraAgent isolated from Nexus proxy and CA env vars', async () => {
    const proxy = await startConnectProxy();
    const metaServer = http.createServer((_req, res) => {
      res.writeHead(200).end('meta-token');
    });
    const entraServer = https.createServer(
      { cert: pki.serverCertPem, key: pki.serverKeyPem, minVersion: 'TLSv1.3' },
      (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'entra-token' }));
      },
    );
    await new Promise<void>((resolve) => metaServer.listen(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => entraServer.listen(0, '127.0.0.1', resolve));
    const metaPort = (metaServer.address() as AddressInfo).port;
    const entraPort = (entraServer.address() as AddressInfo).port;

    process.env[CLOSED_NETWORK_ENV] = 'true';
    process.env[PROXY_URL_ENV] = proxy.url;
    process.env[CA_CERT_ENV] = caFile;

    try {
      const meta = await metadataHttpRequest(`http://127.0.0.1:${String(metaPort)}/token`);
      expect(meta.body).toBe('meta-token');
      expect(proxy.targets).toHaveLength(0);

      // defaultEntraAgent MUST NOT trust WESTYX_CA_CERT or route through WESTYX_PROXY_URL.
      const source = azureEntraTokenSource(
        `https://localhost:${String(entraPort)}`,
        'tenant-id',
        'client-id',
        'api://nexus-app',
        async () => 'projected-jwt',
      );
      await expect(source()).rejects.toThrow();
      expect(proxy.targets).toHaveLength(0);
    } finally {
      metaServer.closeAllConnections();
      entraServer.closeAllConnections();
      await new Promise<void>((resolve) => metaServer.close(() => resolve()));
      await new Promise<void>((resolve) => entraServer.close(() => resolve()));
      await proxy.close();
    }
  });

  it('rejects dropped proxy connection before CONNECT response', async () => {
    const dropServer = net.createServer((sock) => {
      sock.once('data', () => sock.destroy());
    });
    await new Promise<void>((resolve) => dropServer.listen(0, '127.0.0.1', resolve));
    const dropPort = (dropServer.address() as AddressInfo).port;
    const dropAgent = new ConnectProxyAgent({
      proxyUrl: new URL(`http://127.0.0.1:${String(dropPort)}`),
      connectTimeoutMs: 2_000,
    });
    try {
      await expect(
        httpRequest({
          method: 'GET',
          url: new URL('https://localhost:443/v1/sync'),
          agent: dropAgent,
          connectTimeoutMs: 2_000,
          deadlineMs: 5_000,
          maxResponseBytes: 4_096,
        }),
      ).rejects.toThrow();
    } finally {
      dropAgent.destroy();
      await new Promise<void>((resolve) => dropServer.close(() => resolve()));
    }
  });

  it('rejects unreachable proxy port', async () => {
    const closedServer = net.createServer();
    await new Promise<void>((resolve) => closedServer.listen(0, '127.0.0.1', resolve));
    const unusedPort = (closedServer.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closedServer.close(() => resolve()));
    const unreachableAgent = new ConnectProxyAgent({
      proxyUrl: new URL(`http://127.0.0.1:${String(unusedPort)}`),
      connectTimeoutMs: 2_000,
    });
    try {
      await expect(
        httpRequest({
          method: 'GET',
          url: new URL('https://localhost:443/v1/sync'),
          agent: unreachableAgent,
          connectTimeoutMs: 2_000,
          deadlineMs: 5_000,
          maxResponseBytes: 4_096,
        }),
      ).rejects.toThrow();
    } finally {
      unreachableAgent.destroy();
    }
  });

  it('handles direct createConnection callback and pre-aborted signal guards', async () => {
    const agent = new ConnectProxyAgent({
      proxyUrl: new URL('http://127.0.0.1'),
      connectTimeoutMs: 500,
      ca: [pki.caPem],
    });
    try {
      expect(() => agent.createConnection({ host: 'example.com', port: 443 })).toThrow(/callback/);

      const aborted = new AbortController();
      aborted.abort('string-reason');
      await expect(
        new Promise<void>((resolve, reject) => {
          agent.createConnection(
            { host: 'example.com:8443', port: '8443', signal: aborted.signal },
            (err) => (err !== null ? reject(err) : resolve()),
          );
        }),
      ).rejects.toThrow(/aborted/);

      const aborted2 = new AbortController();
      aborted2.abort(new Error('pre-aborted'));
      await expect(
        new Promise<void>((resolve, reject) => {
          agent.createConnection(
            { hostname: '[::1]', port: 0, signal: aborted2.signal },
            (err) => (err !== null ? reject(err) : resolve()),
          );
        }),
      ).rejects.toThrow(/pre-aborted/);
    } finally {
      agent.destroy();
    }
  });

  it('rejects when proxy closes tunnel immediately after 200 Connection Established', async () => {
    const sockets = new Set<net.Socket>();
    const emptyTunnelServer = http.createServer();
    emptyTunnelServer.on('connection', (s) => {
      sockets.add(s);
      s.once('close', () => sockets.delete(s));
    });
    emptyTunnelServer.on('connect', (_req, sock) => {
      sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      sock.end();
    });
    await new Promise<void>((resolve) => emptyTunnelServer.listen(0, '127.0.0.1', resolve));
    const emptyTunnelPort = (emptyTunnelServer.address() as AddressInfo).port;
    const emptyTunnelAgent = new ConnectProxyAgent({
      proxyUrl: new URL(`http://127.0.0.1:${String(emptyTunnelPort)}`),
      connectTimeoutMs: 2_000,
      ca: [pki.caPem],
    });
    try {
      await expect(
        httpRequest({
          method: 'GET',
          url: new URL('https://localhost:443/v1/sync'),
          agent: emptyTunnelAgent,
          connectTimeoutMs: 2_000,
          deadlineMs: 5_000,
          maxResponseBytes: 4_096,
        }),
      ).rejects.toThrow();
    } finally {
      emptyTunnelAgent.destroy();
      for (const s of sockets) s.destroy();
      emptyTunnelServer.closeAllConnections();
      await new Promise<void>((resolve) => emptyTunnelServer.close(() => resolve()));
    }
  });

  it('normalizes host, string port, IPv6 host, and pre-destroyed createSocket requests', async () => {
    const helperProxy = await startConnectProxy({ rejectStatus: 403 });
    const helperAgent = new ConnectProxyAgent({
      proxyUrl: new URL(helperProxy.url),
      connectTimeoutMs: 2_000,
    });
    try {
      for (const opts of [
        { host: 'example.com:8443' },
        { host: 'example.com', port: '8443' },
        { hostname: '[::1]' },
        { hostname: 'example.com', port: 443 },
      ] as https.RequestOptions[]) {
        await expect(
          new Promise<void>((resolve, reject) => {
            helperAgent.createConnection(opts, (err) => (err !== null ? reject(err) : resolve()));
          }),
        ).rejects.toThrow(/HTTP 403/);
      }

      const fakeReq = http.request({ host: '127.0.0.1', port: 1, method: 'GET' });
      fakeReq.on('error', () => undefined);
      fakeReq.destroy();
      const existingSignal = new AbortController().signal;
      await expect(
        new Promise<void>((resolve, reject) => {
          helperAgent.createSocket(
            fakeReq,
            { hostname: 'example.com', port: 443, signal: existingSignal },
            (err) => (err !== null ? reject(err) : resolve()),
          );
        }),
      ).rejects.toThrow();
    } finally {
      helperAgent.destroy();
      await helperProxy.close();
    }
  });
});
