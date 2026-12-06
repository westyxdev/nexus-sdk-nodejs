import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as https from 'node:https';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  NexusWIFNotConfiguredError,
  NexusWIFTokenExchangeFailedError,
} from './errors.js';
import { NOOP_LOGGER } from './logger.js';
import { startMockServer } from './test-helpers.js';
import {
  autoDetectCredential,
  azureExchangeSource,
  DEFAULT_AUDIENCE,
  resolveWIFCredential,
  type ExchangeContext,
} from './wif.js';
import {
  AZURE_AUTHORITY_HOST_ENV,
  AZURE_CLIENT_ID_ENV,
  AZURE_TENANT_ID_ENV,
  azureEntraTokenSource,
  ENTRA_CLIENT_ASSERTION_TYPE,
  isValidAzureAPIAudience,
  validateAzureAuthorityHost,
  validateAzureClientId,
  validateAzureTenantId,
} from './wif-azure-entra.js';
import { METADATA_BODY_CAP } from './metadata.js';

const AZURE_FEDERATED_TOKEN_ENV = 'AZURE_FEDERATED_TOKEN_FILE';
const CTX: ExchangeContext = { serverId: 'svc.example.dev' };

const ENV_KEYS = [
  AZURE_FEDERATED_TOKEN_ENV,
  AZURE_CLIENT_ID_ENV,
  AZURE_TENANT_ID_ENV,
  AZURE_AUTHORITY_HOST_ENV,
  'AWS_WEB_IDENTITY_TOKEN_FILE',
];

let tmpDir: string;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-wif-azure-entra-'));
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    Reflect.deleteProperty(process.env, key);
  }
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = savedEnv[key];
  }
});

function derLen(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  for (let n = len; n > 0; n >>= 8) bytes.unshift(n & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTlv(tag: number, ...parts: readonly Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
}

function derUtcTime(date: Date): Buffer {
  const p = (n: number): string => String(n).padStart(2, '0');
  const s =
    p(date.getUTCFullYear() % 100) +
    p(date.getUTCMonth() + 1) +
    p(date.getUTCDate()) +
    p(date.getUTCHours()) +
    p(date.getUTCMinutes()) +
    p(date.getUTCSeconds()) +
    'Z';
  return derTlv(0x17, Buffer.from(s, 'ascii'));
}

/** Generates a self-signed loopback cert in pure Node.js (no openssl binary needed on Alpine). */
function generateLoopbackCert(): { key: string; cert: string } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  // OID 1.2.840.10045.4.3.2 (ecdsa-with-SHA256)
  const sigAlg = derTlv(0x30, Buffer.from([0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]));
  // CN=127.0.0.1
  const name = derTlv(
    0x30,
    derTlv(0x31, derTlv(0x30, Buffer.from([0x06, 0x03, 0x55, 0x04, 0x03]), derTlv(0x0c, Buffer.from('127.0.0.1')))),
  );
  const now = Date.now();
  const validity = derTlv(0x30, derUtcTime(new Date(now - 60_000)), derUtcTime(new Date(now + 86_400_000)));
  // SAN extension (OID 2.5.29.17): IPAddress 127.0.0.1
  const sanValue = derTlv(0x30, derTlv(0x87, Buffer.from([127, 0, 0, 1])));
  const sanExt = derTlv(0x30, Buffer.from([0x06, 0x03, 0x55, 0x1d, 0x11]), derTlv(0x04, sanValue));
  const extensions = derTlv(0xa3, derTlv(0x30, sanExt));

  const tbs = derTlv(
    0x30,
    derTlv(0xa0, derTlv(0x02, Buffer.from([2]))), // v3
    derTlv(0x02, Buffer.from([1])), // serialNumber
    sigAlg,
    name,
    validity,
    name,
    spki,
    extensions,
  );
  const sig = crypto.sign('sha256', tbs, privateKey);
  const certDer = derTlv(0x30, tbs, sigAlg, derTlv(0x03, Buffer.from([0]), sig));
  const b64 = certDer.toString('base64').replace(/.{1,64}/g, '$&\n');
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    cert: `-----BEGIN CERTIFICATE-----\n${b64}-----END CERTIFICATE-----\n`,
  };
}

function writeTokenFile(content: string): string {
  const file = path.join(tmpDir, 'federated-token');
  fs.writeFileSync(file, content, { mode: 0o600 });
  return file;
}

describe('Azure AKS Entra ID token exchange', () => {
  it('exchanges the projected JWT and re-reads the file on rotation', async () => {
    const tokenFile = writeTokenFile('aks-federated-jwt-1\n');
    const captured: {
      method: string | undefined;
      url: string | undefined;
      contentType: string | undefined;
      accept: string | undefined;
      params: URLSearchParams;
    }[] = [];
    let calls = 0;

    const srv = await startMockServer((req, res, { body }) => {
      calls++;
      captured.push({
        method: req.method,
        url: req.url,
        contentType: req.headers['content-type'],
        accept: req.headers.accept,
        params: new URLSearchParams(body),
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          token_type: 'Bearer',
          expires_in: 3600,
          access_token: `entra-v2-access-token-${String(calls)}`,
        }),
      );
    });

    try {
      const tenantId = '11111111-2222-3333-4444-555555555555';
      const clientId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
      const audience = 'api://99999999-8888-7777-6666-555555555555';

      process.env[AZURE_FEDERATED_TOKEN_ENV] = tokenFile;
      process.env[AZURE_CLIENT_ID_ENV] = clientId;
      process.env[AZURE_TENANT_ID_ENV] = tenantId;
      process.env[AZURE_AUTHORITY_HOST_ENV] = `${srv.endpoint}/`;

      const src = azureExchangeSource(
        { enabled: true, provider: 'azure', audience: `${audience}/` },
        { allowLoopbackHttp: true },
      );

      const first = await src(CTX);
      expect(first).toEqual({ kind: 'oidc', token: 'entra-v2-access-token-1' });
      expect(captured[0]?.method).toBe('POST');
      expect(captured[0]?.url).toBe(`/${tenantId}/oauth2/v2.0/token`);
      expect(captured[0]?.contentType).toBe('application/x-www-form-urlencoded');
      expect(captured[0]?.accept).toBe('application/json');
      expect(captured[0]?.params.get('grant_type')).toBe('client_credentials');
      expect(captured[0]?.params.get('client_id')).toBe(clientId);
      expect(captured[0]?.params.get('client_assertion_type')).toBe(ENTRA_CLIENT_ASSERTION_TYPE);
      expect(captured[0]?.params.get('client_assertion')).toBe('aks-federated-jwt-1');
      expect(captured[0]?.params.get('scope')).toBe(`${audience}/.default`);

      // Simulate kubelet rotating the projected token file.
      fs.writeFileSync(tokenFile, 'aks-federated-jwt-2', { mode: 0o600 });
      const second = await src(CTX);
      expect(second).toEqual({ kind: 'oidc', token: 'entra-v2-access-token-2' });
      expect(captured[1]?.params.get('client_assertion')).toBe('aks-federated-jwt-2');
    } finally {
      await srv.close();
    }
  });

  it('passes production validation (allowLoopbackHttp=false) against an HTTPS server', async () => {
    const { key, cert } = generateLoopbackCert();
    const tlsServer = https.createServer({ key, cert }, (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'entra-tls-access-token' }));
    });
    await new Promise<void>((resolve) => tlsServer.listen(0, '127.0.0.1', resolve));
    const { port } = tlsServer.address() as AddressInfo;
    const agent = new https.Agent({ ca: cert, keepAlive: false });

    try {
      const tokenFile = writeTokenFile('aks-jwt-tls');
      process.env[AZURE_FEDERATED_TOKEN_ENV] = tokenFile;
      process.env[AZURE_CLIENT_ID_ENV] = 'client-123';
      process.env[AZURE_TENANT_ID_ENV] = 'contoso.onmicrosoft.com';
      process.env[AZURE_AUTHORITY_HOST_ENV] = `https://127.0.0.1:${String(port)}`;

      const src = azureExchangeSource(
        { enabled: true, provider: 'azure', audience: 'api://app-123' },
        { allowLoopbackHttp: false, agent },
      );
      await expect(src(CTX)).resolves.toEqual({ kind: 'oidc', token: 'entra-tls-access-token' });
    } finally {
      agent.destroy();
      await new Promise<void>((resolve) => tlsServer.close(() => resolve()));
    }
  });

  it.each(['', DEFAULT_AUDIENCE, 'https://management.azure.com'])(
    'preserves the backward-compatible direct federated file path for audience %j',
    async (audience) => {
      const tokenFile = writeTokenFile('direct-aks-jwt');
      process.env[AZURE_FEDERATED_TOKEN_ENV] = tokenFile;

      const src = azureExchangeSource({ enabled: true, provider: 'azure', audience });
      await expect(src(CTX)).resolves.toEqual({ kind: 'oidc', token: 'direct-aks-jwt' });
    },
  );

  it.each([
    ['missing client id', '', 'tenant-1', 'https://login.microsoftonline.com/', AZURE_CLIENT_ID_ENV],
    ['missing tenant id', 'client-1', '', 'https://login.microsoftonline.com/', AZURE_TENANT_ID_ENV],
    ['missing authority host', 'client-1', 'tenant-1', '', AZURE_AUTHORITY_HOST_ENV],
  ])(
    'rejects %s with NexusWIFNotConfiguredError naming the env var',
    (_label, clientId, tenantId, authority, wantEnv) => {
      process.env[AZURE_FEDERATED_TOKEN_ENV] = writeTokenFile('aks-jwt');
      process.env[AZURE_CLIENT_ID_ENV] = clientId;
      process.env[AZURE_TENANT_ID_ENV] = tenantId;
      process.env[AZURE_AUTHORITY_HOST_ENV] = authority;

      expect(() =>
        azureExchangeSource({ enabled: true, provider: 'azure', audience: 'api://app-id' }),
      ).toThrow(NexusWIFNotConfiguredError);
      expect(() =>
        azureExchangeSource({ enabled: true, provider: 'azure', audience: 'api://app-id' }),
      ).toThrow(wantEnv);
    },
  );

  it.each([
    'api://',
    'api:///',
    ' api://x',
    'api://x ',
    'api://x y',
    'api://x?a=1',
    'api://x#frag',
    'api://x\u0007',
  ])('rejects invalid api:// audience %j on the AKS Entra path', (badAudience) => {
    process.env[AZURE_FEDERATED_TOKEN_ENV] = writeTokenFile('aks-jwt');
    process.env[AZURE_CLIENT_ID_ENV] = 'client-1';
    process.env[AZURE_TENANT_ID_ENV] = 'tenant-1';
    process.env[AZURE_AUTHORITY_HOST_ENV] = 'https://login.microsoftonline.com/';

    expect(() =>
      azureExchangeSource({ enabled: true, provider: 'azure', audience: badAudience }),
    ).toThrow(NexusWIFNotConfiguredError);
  });

  it('rejects non-2xx responses without leaking response body or client_assertion', async () => {
    const secretAssertion = 'hdr.super-secret-assertion.sig';
    const secretBodyLeak = 'AADSTS70021-sensitive-echo-do-not-leak';

    for (const status of [400, 401, 500]) {
      const srv = await startMockServer((_req, res) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: 'invalid_client',
            error_description: `${secretBodyLeak} ${secretAssertion}`,
          }),
        );
      });
      try {
        const src = azureEntraTokenSource(
          srv.endpoint,
          'tenant-1',
          'client-1',
          'api://app-1',
          () => Promise.resolve(secretAssertion),
        );
        const err: unknown = await src().catch((e: unknown) => e);
        expect(err).toBeInstanceOf(NexusWIFTokenExchangeFailedError);
        const msg = (err as Error).message;
        expect(msg).toContain(String(status));
        expect(msg).not.toContain(secretBodyLeak);
        expect(msg).not.toContain(secretAssertion);
      } finally {
        await srv.close();
      }
    }
  });

  it('refuses redirects so client_assertion is never forwarded', async () => {
    const secretAssertion = 'hdr.redirect-secret.sig';
    let landed = 0;

    const elsewhere = await startMockServer((_req, res) => {
      landed++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'stolen' }));
    });
    const entra = await startMockServer((_req, res) => {
      res.writeHead(307, { Location: elsewhere.endpoint });
      res.end();
    });

    try {
      const src = azureEntraTokenSource(
        entra.endpoint,
        'tenant-1',
        'client-1',
        'api://app-1',
        () => Promise.resolve(secretAssertion),
      );
      const err: unknown = await src().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NexusWIFTokenExchangeFailedError);
      expect(landed).toBe(0);
      expect((err as Error).message).toContain('redirect');
      expect((err as Error).message).not.toContain(secretAssertion);
    } finally {
      await entra.close();
      await elsewhere.close();
    }
  });

  it.each([
    ['oversize body', 'a'.repeat(METADATA_BODY_CAP + 1)],
    ['invalid json', 'not-json-at-all'],
    ['null json', 'null'],
    ['empty access_token', JSON.stringify({ token_type: 'Bearer', access_token: '' })],
  ])('rejects malformed Entra response: %s', async (_label, body) => {
    const srv = await startMockServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(body);
    });
    try {
      const src = azureEntraTokenSource(
        srv.endpoint,
        'tenant-1',
        'client-1',
        'api://app-1',
        () => Promise.resolve('aks-jwt'),
      );
      await expect(src()).rejects.toThrow(NexusWIFTokenExchangeFailedError);
    } finally {
      await srv.close();
    }
  });

  it('rejects a response cut off before its declared length', async () => {
    const srv = await startMockServer((_req, res) => {
      res.writeHead(200, { 'Content-Length': '100' });
      res.write('short');
      setTimeout(() => res.socket?.destroy(), 20);
    });
    try {
      const src = azureEntraTokenSource(
        srv.endpoint,
        'tenant-1',
        'client-1',
        'api://app-1',
        () => Promise.resolve('aks-jwt'),
      );
      await expect(src()).rejects.toThrow(NexusWIFTokenExchangeFailedError);
    } finally {
      await srv.close();
    }
  });

  it('times out when Entra ID stalls before headers', async () => {
    const srv = await startMockServer(() => undefined);
    try {
      const src = azureEntraTokenSource(
        srv.endpoint,
        'tenant-1',
        'client-1',
        'api://app-1',
        () => Promise.resolve('aks-jwt'),
        { timeoutMs: 100 },
      );
      await expect(src()).rejects.toThrow(/timed out/);
    } finally {
      await srv.close();
    }
  });

  it('reports timeout when Entra ID stalls mid-body after headers', async () => {
    const srv = await startMockServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"access_token":"partial');
    });
    try {
      const src = azureEntraTokenSource(
        srv.endpoint,
        'tenant-1',
        'client-1',
        'api://app-1',
        () => Promise.resolve('aks-jwt'),
        { timeoutMs: 100 },
      );
      await expect(src()).rejects.toThrow(/timed out/);
    } finally {
      await srv.close();
    }
  });

  it('rejects a path-traversal AZURE_TENANT_ID inside azureExchangeSource', () => {
    process.env[AZURE_FEDERATED_TOKEN_ENV] = writeTokenFile('aks-jwt');
    process.env[AZURE_CLIENT_ID_ENV] = 'client-1';
    process.env[AZURE_TENANT_ID_ENV] = '../other';
    process.env[AZURE_AUTHORITY_HOST_ENV] = 'https://login.microsoftonline.com/';

    expect(() =>
      azureExchangeSource({ enabled: true, provider: 'azure', audience: 'api://app-1' }),
    ).toThrow(NexusWIFNotConfiguredError);
  });

  it('routes explicit provider: azure through resolveWIFCredential', async () => {
    const tokenFile = writeTokenFile('aks-explicit-jwt');
    const srv = await startMockServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'entra-explicit-access-token' }));
    });
    try {
      process.env[AZURE_FEDERATED_TOKEN_ENV] = tokenFile;
      process.env[AZURE_CLIENT_ID_ENV] = 'client-explicit';
      process.env[AZURE_TENANT_ID_ENV] = 'tenant-explicit';
      process.env[AZURE_AUTHORITY_HOST_ENV] = srv.endpoint;

      const [cred, provider] = await resolveWIFCredential(
        { enabled: true, provider: 'azure', audience: 'api://app-explicit' },
        {
          serverId: 'svc.example.dev',
          logger: NOOP_LOGGER,
          probes: { azureEntra: { allowLoopbackHttp: true } },
        },
      );
      expect(provider).toBe('azure');
      expect(cred?.kind).toBe('exchange');
      if (cred?.kind === 'exchange') {
        await expect(cred.payload(CTX)).resolves.toEqual({
          kind: 'oidc',
          token: 'entra-explicit-access-token',
        });
      }
    } finally {
      await srv.close();
    }
  });

  it('wraps transport errors without leaking client_assertion', async () => {
    const secretAssertion = 'hdr.transport-secret.sig';
    const src = azureEntraTokenSource(
      'http://127.0.0.1:1',
      'tenant-1',
      'client-1',
      'api://app-1',
      () => Promise.resolve(secretAssertion),
    );
    const err: unknown = await src().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NexusWIFTokenExchangeFailedError);
    expect((err as Error).message).not.toContain(secretAssertion);
  });

  it('rejects an empty or header-unsafe federated token file', async () => {
    const emptySrc = azureEntraTokenSource(
      'https://login.microsoftonline.com',
      'tenant-1',
      'client-1',
      'api://app-1',
      () => Promise.resolve('   \n'),
    );
    await expect(emptySrc()).rejects.toThrow(NexusWIFNotConfiguredError);

    const badSrc = azureEntraTokenSource(
      'https://login.microsoftonline.com',
      'tenant-1',
      'client-1',
      'api://app-1',
      () => Promise.resolve('jwt\r\nX-Injected: 1'),
    );
    await expect(badSrc()).rejects.toThrow(NexusWIFNotConfiguredError);
  });

  it('routes auto-detect through the AKS Entra ID exchange when audience starts with api:// even when k8s token exists', async () => {
    const k8sTokenFile = path.join(tmpDir, 'k8s-sa-token');
    fs.writeFileSync(k8sTokenFile, 'k8s-sa-jwt', 'utf8');
    const tokenFile = writeTokenFile('aks-auto-jwt');
    let seenAssertion: string | undefined;
    const srv = await startMockServer((_req, res, { body }) => {
      const params = new URLSearchParams(body);
      seenAssertion = params.get('client_assertion') ?? undefined;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'entra-auto-access-token' }));
    });
    try {
      process.env[AZURE_FEDERATED_TOKEN_ENV] = tokenFile;
      process.env[AZURE_CLIENT_ID_ENV] = 'client-auto';
      process.env[AZURE_TENANT_ID_ENV] = 'tenant-auto';
      process.env[AZURE_AUTHORITY_HOST_ENV] = srv.endpoint;

      const [cred, provider] = await autoDetectCredential(
        { enabled: true, audience: 'api://app-auto' },
        'api://app-auto',
        {
          serverId: 'svc.example.dev',
          logger: NOOP_LOGGER,
          probes: {
            k8sTokenPath: k8sTokenFile,
            devCredentialsPath: null,
            azureEntra: { allowLoopbackHttp: true },
          },
        },
      );
      expect(provider).toBe('azure');
      expect(cred.kind).toBe('exchange');
      if (cred.kind === 'exchange') {
        await expect(cred.payload(CTX)).resolves.toEqual({
          kind: 'oidc',
          token: 'entra-auto-access-token',
        });
      }
      expect(seenAssertion).toBe('aks-auto-jwt');
    } finally {
      await srv.close();
    }
  });
});

describe('Azure Entra validators', () => {
  it('validates api:// audiences', () => {
    expect(isValidAzureAPIAudience('api://app-123')).toBe(true);
    expect(isValidAzureAPIAudience('api://app-123/')).toBe(true);
    expect(isValidAzureAPIAudience('api://')).toBe(false);
    expect(isValidAzureAPIAudience('api:///')).toBe(false);
    expect(isValidAzureAPIAudience('https://management.azure.com')).toBe(false);
    expect(isValidAzureAPIAudience('api://x?a=1')).toBe(false);
    expect(isValidAzureAPIAudience('api://x#frag')).toBe(false);
  });

  it('validates AZURE_AUTHORITY_HOST in production and test-seam modes', () => {
    expect(validateAzureAuthorityHost('https://login.microsoftonline.com', false)).toBe(
      'https://login.microsoftonline.com',
    );
    expect(validateAzureAuthorityHost('https://login.microsoftonline.com/', false)).toBe(
      'https://login.microsoftonline.com',
    );
    expect(validateAzureAuthorityHost('https://login.microsoftonline.us:8443/', false)).toBe(
      'https://login.microsoftonline.us:8443',
    );
    expect(validateAzureAuthorityHost('  https://login.chinacloudapi.cn/  ', false)).toBe(
      'https://login.chinacloudapi.cn',
    );

    const badHosts = [
      '',
      '   ',
      'http://login.microsoftonline.com',
      'http://127.0.0.1:8080',
      'http://localhost:8080',
      'ftp://login.microsoftonline.com',
      'file:///etc/passwd',
      'https://user:supersecret@login.microsoftonline.com',
      'https://login.microsoftonline.com?token=supersecret',
      'https://login.microsoftonline.com?',
      'https://login.microsoftonline.com#supersecret',
      'https://login.microsoftonline.com#',
      'https://login.microsoftonline.com/evil/path',
      'https://',
      'https://:443',
      '://bad-url',
    ];
    for (const bad of badHosts) {
      let caught: unknown;
      try {
        validateAzureAuthorityHost(bad, false);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(NexusWIFNotConfiguredError);
      expect((caught as Error).message).not.toContain('supersecret');
    }

    expect(validateAzureAuthorityHost('http://127.0.0.1:12345/', true)).toBe(
      'http://127.0.0.1:12345',
    );
    expect(() => validateAzureAuthorityHost('http://login.microsoftonline.com', true)).toThrow(
      NexusWIFNotConfiguredError,
    );
  });

  it('validates AZURE_TENANT_ID and AZURE_CLIENT_ID', () => {
    for (const good of ['11111111-2222-3333-4444-555555555555', 'contoso.onmicrosoft.com', 'common']) {
      expect(validateAzureTenantId(good)).toBe(good);
    }
    for (const bad of [
      '',
      '   ',
      '.',
      '..',
      '../other',
      'tenant/other',
      'tenant\\evil',
      'tenant%2fother',
      'tenant?a=1',
      'tenant#frag',
      'tenant id',
      '.leading',
      'trailing.',
      'a..b',
      'a'.repeat(256),
    ]) {
      expect(() => validateAzureTenantId(bad)).toThrow(NexusWIFNotConfiguredError);
    }

    expect(validateAzureClientId('  client-123  ')).toBe('client-123');
    for (const bad of ['', '  ', 'id with space', 'id\nnewline', 'a'.repeat(256)]) {
      expect(() => validateAzureClientId(bad)).toThrow(NexusWIFNotConfiguredError);
    }
  });
});
