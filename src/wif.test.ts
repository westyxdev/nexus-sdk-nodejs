import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { NexusClient, isLoopbackHost } from './client.js';
import {
  NexusInitError,
  NexusSessionExpiredError,
  NexusWIFNotConfiguredError,
  NexusWIFTokenExchangeFailedError,
} from './errors.js';
import { NOOP_LOGGER } from './logger.js';
import { capturingLogger } from './test-helpers.js';
import type { ExchangeContext, WIFConfig, WIFCredential, WIFResolveOptions } from './wif.js';
import {
  autoDetectCredential,
  azureExchangeSource,
  azureTokenSourceAt,
  awsTokenSource,
  azureFederatedTokenSource,
  exchangeRequestBody,
  gcpTokenSourceAt,
  kubernetesTokenSource,
  resolveWIFCredential,
} from './wif.js';

const AWS_TOKEN_ENV   = 'AWS_WEB_IDENTITY_TOKEN_FILE';
/** What NexusClient passes to an exchange-payload producer. */
const CTX: ExchangeContext = { serverId: 'svc.example.dev' };

const AZURE_TOKEN_ENV = 'AZURE_FEDERATED_TOKEN_FILE';
const DEV_TOKEN_ENV   = 'WESTYX_DEV_TOKEN';

/** A probe/metadata URL that refuses connections immediately (reserved port 1). */
const DEAD_URL = 'http://127.0.0.1:1/';

/**
 * Resolver options for a test. `devCredentialsPath: null` is the default so a
 * real credentials file on the machine running the suite can never select the
 * developer provider; the tests that want one point it at a temporary file.
 */
function opts(overrides: Partial<WIFResolveOptions> = {}): WIFResolveOptions {
  return {
    serverId: 'svc.example.dev',
    logger: NOOP_LOGGER,
    ...overrides,
    probes: { devCredentialsPath: null, ...overrides.probes },
  };
}

/** The exchange body a credential produces, or a marker when it is not one. */
async function payloadOf(credential: WIFCredential | null, ctx = CTX): Promise<string> {
  if (credential === null) return 'NO CREDENTIAL';
  if (credential.kind !== 'exchange') return 'NOT AN EXCHANGE CREDENTIAL';
  return exchangeRequestBody(await credential.payload(ctx));
}

let tmpDir: string;
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = [
  AWS_TOKEN_ENV,
  AZURE_TOKEN_ENV,
  'AZURE_CLIENT_ID',
  'AZURE_TENANT_ID',
  'AZURE_AUTHORITY_HOST',
  DEV_TOKEN_ENV,
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_REGION',
  'AWS_DEFAULT_REGION',
  'HOME',
  'APPDATA',
  'XDG_CONFIG_HOME',
];

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-wif-test-'));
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

function writeTempToken(name: string, content: string, mode = 0o600): string {
  // Test-only helper: tmpDir is a per-test mkdtempSync directory and `name` is a
  // hard-coded literal from the test bodies - no external/user input.
  const p = path.join(tmpDir, name); // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal
  fs.writeFileSync(p, content, { mode });
  return p;
}

/**
 * Starts a minimal local metadata mock. `handler` gets the request and must
 * respond. Returns the base URL and a close function.
 */
function startMetadataServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ url: string; close: () => void }> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ url: `http://127.0.0.1:${port}`, close: () => server.close() });
    });
  });
}

// ── provider token sources ────────────────────────────────────────────────────

describe('kubernetesTokenSource', () => {
  it('reads and trims the projected token file', async () => {
    const p = writeTempToken('k8s-token', 'k8s-oidc-token\n');
    await expect(kubernetesTokenSource(p)()).resolves.toBe('k8s-oidc-token');
  });

  it('throws NexusWIFNotConfiguredError when the file is missing', async () => {
    await expect(kubernetesTokenSource(path.join(tmpDir, 'nope'))()).rejects.toThrow(
      NexusWIFNotConfiguredError,
    );
  });
});

describe('awsTokenSource', () => {
  it('reads the IRSA token from $AWS_WEB_IDENTITY_TOKEN_FILE', async () => {
    process.env[AWS_TOKEN_ENV] = writeTempToken('irsa-token', 'aws-oidc-token');
    await expect(awsTokenSource()()).resolves.toBe('aws-oidc-token');
  });

  it('throws when the env var is unset or the file is missing', async () => {
    await expect(awsTokenSource()()).rejects.toThrow(NexusWIFNotConfiguredError);
    process.env[AWS_TOKEN_ENV] = path.join(tmpDir, 'does-not-exist');
    await expect(awsTokenSource()()).rejects.toThrow(NexusWIFNotConfiguredError);
  });
});

describe('azureFederatedTokenSource', () => {
  it('reads the projected token from $AZURE_FEDERATED_TOKEN_FILE', async () => {
    process.env[AZURE_TOKEN_ENV] = writeTempToken('federated-token', 'azure-federated-jwt\n');
    await expect(azureFederatedTokenSource()()).resolves.toBe('azure-federated-jwt');
  });
});

describe('gcpTokenSource', () => {
  it('sends the Metadata-Flavor header and audience query', async () => {
    let gotHeader = '';
    let gotAudience = '';
    const srv = await startMetadataServer((req, res) => {
      gotHeader = String(req.headers['metadata-flavor'] ?? '');
      gotAudience = new URL(req.url ?? '', 'http://x').searchParams.get('audience') ?? '';
      res.writeHead(200);
      res.end('gcp-identity-jwt');
    });
    try {
      await expect(gcpTokenSourceAt(srv.url, 'westyx-nexus')()).resolves.toBe('gcp-identity-jwt');
      expect(gotHeader).toBe('Google');
      expect(gotAudience).toBe('westyx-nexus');
    } finally {
      srv.close();
    }
  });

  it('throws on a non-200 metadata response', async () => {
    const srv = await startMetadataServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    try {
      await expect(gcpTokenSourceAt(srv.url, 'westyx-nexus')()).rejects.toThrow(
        NexusWIFNotConfiguredError,
      );
    } finally {
      srv.close();
    }
  });
});

describe('azureTokenSource (IMDS)', () => {
  it('sends the Metadata header and resource query, decodes access_token', async () => {
    let gotHeader = '';
    let gotResource = '';
    const srv = await startMetadataServer((req, res) => {
      gotHeader = String(req.headers.metadata ?? '');
      gotResource = new URL(req.url ?? '', 'http://x').searchParams.get('resource') ?? '';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'azure-imds-jwt' }));
    });
    try {
      const audience = 'api://11111111-2222-3333-4444-555555555555';
      await expect(azureTokenSourceAt(srv.url, audience)()).resolves.toBe('azure-imds-jwt');
      expect(gotHeader).toBe('true');
      expect(gotResource).toBe(audience);
    } finally {
      srv.close();
    }
  });

  it('throws on an empty access_token', async () => {
    const srv = await startMetadataServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ access_token: '' }));
    });
    try {
      await expect(azureTokenSourceAt(srv.url, 'api://x')()).rejects.toThrow(
        NexusWIFNotConfiguredError,
      );
    } finally {
      srv.close();
    }
  });
});

// ── F-1A: the Azure IMDS path refuses the generic default audience ────────────

describe('azureExchangeSource', () => {
  it.each([[''], ['westyx-nexus']])(
    'refuses the IMDS path with audience %j and points at api://<client-id>',
    (audience) => {
      const cfg: WIFConfig = { enabled: true, provider: 'azure', audience };
      expect(() => azureExchangeSource(cfg)).toThrow(NexusWIFNotConfiguredError);
      expect(() => azureExchangeSource(cfg)).toThrow(/api:\/\//);
    },
  );

  it('prefers the federated token file - no audience required there', async () => {
    process.env[AZURE_TOKEN_ENV] = writeTempToken('federated', 'federated-jwt');
    const src = azureExchangeSource({ enabled: true, provider: 'azure' });
    const payload = JSON.parse(exchangeRequestBody(await src(CTX)));
    expect(payload).toEqual({ oidc_token: 'federated-jwt' });
  });
});

// ── resolveWIFExchangeSource dispatch ─────────────────────────────────────────

describe('resolveWIFCredential', () => {

  it('returns [null, ""] when WIF is disabled or absent', async () => {
    await expect(resolveWIFCredential(undefined, opts())).resolves.toEqual([null, '']);
    await expect(resolveWIFCredential({ enabled: false }, opts())).resolves.toEqual([null, '']);
  });

  it('wraps a custom tokenSource into the standard oidc_token body', async () => {
    const [cred, provider] = await resolveWIFCredential(
      { enabled: true, tokenSource: async () => 'custom-token' },
      opts(),
    );
    expect(provider).toBe('custom');
    expect(JSON.parse(await payloadOf(cred))).toEqual({ oidc_token: 'custom-token' });
  });

  it('rejects an empty token from a custom tokenSource', async () => {
    const [cred] = await resolveWIFCredential(
      { enabled: true, tokenSource: async () => '' },
      opts(),
    );
    await expect(payloadOf(cred)).rejects.toThrow(NexusWIFNotConfiguredError);
  });

  it('throws on an unknown provider', async () => {
    await expect(
      resolveWIFCredential({ enabled: true, provider: 'okta' as never }, opts()),
    ).rejects.toThrow(NexusWIFNotConfiguredError);
  });

  it('aws_iam names the package that now provides it', async () => {
    await expect(
      resolveWIFCredential({ enabled: true, provider: 'aws_iam' }, opts()),
    ).rejects.toThrow(/@westyx-nexus\/wif-aws-nodejs/);
  });

  it('aws_iam still names that package when a tokenSource is also configured', async () => {
    // The combination must not resolve to a bearer body: it would authenticate
    // with a credential the caller did not choose, and report a provider that
    // never signed anything.
    await expect(
      resolveWIFCredential(
        { enabled: true, provider: 'aws_iam', tokenSource: async () => 'oidc-token' },
        opts(),
      ),
    ).rejects.toThrow(/@westyx-nexus\/wif-aws-nodejs/);
  });

  it('prefers an explicit exchangePayload over tokenSource and provider', async () => {
    const [cred, provider] = await resolveWIFCredential(
      {
        enabled: true,
        provider: 'kubernetes',
        tokenSource: async () => 'ignored',
        exchangePayload: async (ctx) => ({ kind: 'oidc', token: `custom-for-${ctx.serverId}` }),
      },
      opts(),
    );
    // `'custom'` is the truth here: the caller supplied the credential producer,
    // and reporting `'kubernetes'` would claim a source the SDK never read.
    expect(provider).toBe('custom');
    expect(JSON.parse(await payloadOf(cred))).toEqual({
      oidc_token: 'custom-for-svc.example.dev',
    });
  });
});

// ── auto-detect precedence (probe-based) ──────────────────────────────────────

describe('autoDetectCredential', () => {
  const cfg: WIFConfig = { enabled: true };
  const deadProbes = { gcpProbeUrl: DEAD_URL, azureProbeUrl: DEAD_URL };

  it('prefers AWS IRSA over the kubernetes token file', async () => {
    const k8sTokenPath = writeTempToken('k8s', 'k8s-token');
    process.env[AWS_TOKEN_ENV] = writeTempToken('irsa', 'aws-token');
    process.env[AZURE_TOKEN_ENV] = writeTempToken('federated', 'azure-token');
    const [cred, provider] = await autoDetectCredential(
      cfg,
      'westyx-nexus',
      opts({ probes: { k8sTokenPath, ...deadProbes } }),
    );
    expect(provider).toBe('aws');
    if (cred.kind !== 'exchange') throw new Error('expected exchange credential');
    await expect(cred.payload(CTX)).resolves.toEqual({ kind: 'oidc', token: 'aws-token' });
  });

  it('prefers the Azure federated token file over the kubernetes token file', async () => {
    const k8sTokenPath = writeTempToken('k8s', 'k8s-token');
    process.env[AZURE_TOKEN_ENV] = writeTempToken('federated', 'azure-token');
    const [cred, provider] = await autoDetectCredential(
      cfg,
      'westyx-nexus',
      opts({ probes: { k8sTokenPath, ...deadProbes } }),
    );
    expect(provider).toBe('azure');
    if (cred.kind !== 'exchange') throw new Error('expected exchange credential');
    await expect(cred.payload(CTX)).resolves.toEqual({ kind: 'oidc', token: 'azure-token' });
  });

  it('prefers Azure federated file with api:// audience over kubernetes and routes to Entra', async () => {
    const k8sTokenPath = writeTempToken('k8s', 'k8s-token');
    process.env[AZURE_TOKEN_ENV] = writeTempToken('federated', 'azure-aks-jwt');
    delete process.env.AZURE_CLIENT_ID;
    process.env.AZURE_TENANT_ID = 'tenant-1';
    process.env.AZURE_AUTHORITY_HOST = 'https://login.microsoftonline.com';
    await expect(
      autoDetectCredential(
        { enabled: true, audience: 'api://app-1' },
        'api://app-1',
        opts({ probes: { k8sTokenPath, ...deadProbes } }),
      ),
    ).rejects.toThrow(/AZURE_CLIENT_ID/);
  });

  it('falls back to kubernetes when AWS and Azure env vars are missing or stale', async () => {
    const k8sTokenPath = writeTempToken('k8s', 'k8s-token');
    process.env[AWS_TOKEN_ENV] = path.join(tmpDir, 'stale-missing-aws');
    process.env[AZURE_TOKEN_ENV] = path.join(tmpDir, 'stale-missing-azure');
    const [cred, provider] = await autoDetectCredential(
      cfg,
      'westyx-nexus',
      opts({ probes: { k8sTokenPath, ...deadProbes } }),
    );
    expect(provider).toBe('kubernetes');
    if (cred.kind !== 'exchange') throw new Error('expected exchange credential');
    await expect(cred.payload(CTX)).resolves.toEqual({ kind: 'oidc', token: 'k8s-token' });
  });

  it('selects AWS IRSA when the env var is set AND the file exists', async () => {
    process.env[AWS_TOKEN_ENV] = writeTempToken('irsa', 'aws-token');
    const [, provider] = await autoDetectCredential(
      cfg,
      'westyx-nexus',
      opts({ probes: { k8sTokenPath: path.join(tmpDir, 'no-k8s'), ...deadProbes } }),
    );
    expect(provider).toBe('aws');
  });

  it('does NOT select AWS on a stale env var pointing at a missing file', async () => {
    process.env[AWS_TOKEN_ENV] = path.join(tmpDir, 'stale-missing-file');
    await expect(
      autoDetectCredential(
        cfg,
        'westyx-nexus',
        opts({ probes: { k8sTokenPath: path.join(tmpDir, 'no-k8s'), ...deadProbes } }),
      ),
    ).rejects.toThrow(NexusWIFNotConfiguredError);
  });

  it('selects the Azure federated token file before the metadata probes', async () => {
    process.env[AZURE_TOKEN_ENV] = writeTempToken('federated', 'azure-token');
    const [, provider] = await autoDetectCredential(
      cfg,
      'westyx-nexus',
      opts({ probes: { k8sTokenPath: path.join(tmpDir, 'no-k8s'), ...deadProbes } }),
    );
    expect(provider).toBe('azure');
  });

  it('selects GCP when the metadata probe answers 200', async () => {
    const srv = await startMetadataServer((_req, res) => {
      res.writeHead(200);
      res.end('ok');
    });
    try {
      const [, provider] = await autoDetectCredential(
        cfg,
        'westyx-nexus',
        opts({
          probes: {
            k8sTokenPath: path.join(tmpDir, 'no-k8s'),
            gcpProbeUrl: srv.url,
            azureProbeUrl: DEAD_URL,
          },
        }),
      );
      expect(provider).toBe('gcp');
    } finally {
      srv.close();
    }
  });

  it('selects Azure IMDS when only its probe answers - with an explicit audience', async () => {
    const srv = await startMetadataServer((_req, res) => {
      res.writeHead(200);
      res.end('ok');
    });
    try {
      const [, provider] = await autoDetectCredential(
        { enabled: true, audience: 'api://11111111-2222-3333-4444-555555555555' },
        'api://11111111-2222-3333-4444-555555555555',
        opts({
          probes: {
            k8sTokenPath: path.join(tmpDir, 'no-k8s'),
            gcpProbeUrl: DEAD_URL,
            azureProbeUrl: srv.url,
          },
        }),
      );
      expect(provider).toBe('azure');
    } finally {
      srv.close();
    }
  });

  it('Azure IMDS via auto-detect still enforces the audience guard', async () => {
    const srv = await startMetadataServer((_req, res) => {
      res.writeHead(200);
      res.end('ok');
    });
    try {
      await expect(
        autoDetectCredential(
          cfg,
          'westyx-nexus',
          opts({
            probes: {
              k8sTokenPath: path.join(tmpDir, 'no-k8s'),
              gcpProbeUrl: DEAD_URL,
              azureProbeUrl: srv.url,
            },
          }),
        ),
      ).rejects.toThrow(/api:\/\//);
    } finally {
      srv.close();
    }
  });

  it('never selects aws_iam - resolvable AWS credentials alone are too weak a signal', async () => {
    process.env.AWS_ACCESS_KEY_ID = 'AKIAEXAMPLE';
    process.env.AWS_SECRET_ACCESS_KEY = 'test-secret-key';
    process.env.AWS_REGION = 'eu-central-1';
    await expect(
      autoDetectCredential(
        cfg,
        'westyx-nexus',
        opts({ probes: { k8sTokenPath: path.join(tmpDir, 'no-k8s'), ...deadProbes } }),
      ),
    ).rejects.toThrow(NexusWIFNotConfiguredError);
  });
});

// ── session expiry / refresh through the client ───────────────────────────────

const SYNC_PAYLOAD = JSON.stringify({
  configs: {},
  flags: {},
  secrets: {},
  service_kind: 'backend',
  synced_at: new Date().toISOString(),
  key_type: 'wif',
});

interface WIFServer {
  endpoint: string;
  exchanges: number;
  /** Authorization header of every non-exchange API request, in order. */
  apiAuth: { path: string; auth: string }[];
  /** Set to make the NEXT exchanges fail with this status. */
  exchangeStatus: number;
  expiresIn: number;
  close: () => void;
}

/**
 * Mock backend for WIF session tests: token-exchange mints jwt-1, jwt-2, ...
 * with a configurable expires_in; sync/evaluate answer 200; the SSE stream
 * answers 503 so StreamManager stays out of the way.
 */
function startWIFServer(expiresIn = 3600): Promise<WIFServer> {
  return new Promise((resolve) => {
    const state: WIFServer = {
      endpoint: '',
      exchanges: 0,
      apiAuth: [],
      exchangeStatus: 200,
      expiresIn,
      close: () => undefined,
    };
    const server = http.createServer((req, res) => {
      req.resume(); // drain; this handler never inspects the body
      req.on('end', () => {
        const url = req.url ?? '';
        if (req.method === 'POST' && url === '/v1/auth/token-exchange') {
          if (state.exchangeStatus !== 200) {
            res.writeHead(state.exchangeStatus);
            res.end();
            return;
          }
          state.exchanges += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            session_token: `jwt-${state.exchanges}`,
            token_type: 'Bearer',
            expires_in: state.expiresIn,
            service_kind: 'backend',
            wif_provider: 'custom',
          }));
          return;
        }
        if (req.method === 'GET' && url === '/v1/stream') {
          res.writeHead(503);
          res.end();
          return;
        }
        state.apiAuth.push({ path: url, auth: req.headers.authorization ?? '' });
        if (req.method === 'GET' && url === '/v1/sync') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(SYNC_PAYLOAD);
          return;
        }
        if (req.method === 'POST' && url === '/v1/flags/evaluate') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ flags: {} }));
          return;
        }
        if (req.method === 'POST' && url === '/v1/secrets') {
          res.writeHead(201);
          res.end();
          return;
        }
        res.writeHead(500);
        res.end();
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      state.endpoint = `http://127.0.0.1:${port}`;
      state.close = () => server.close();
      resolve(state);
    });
  });
}

const WIF_CUSTOM: WIFConfig = { enabled: true, tokenSource: async () => 'oidc-token' };

describe('WIF session expiry and refresh', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('re-exchanges before an API call once the session is expired', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const srv = await startWIFServer(3600);
    try {
      const client = await NexusClient.create({ endpoint: srv.endpoint, wif: WIF_CUSTOM });
      try {
        expect(srv.exchanges).toBe(1);
        expect(srv.apiAuth[0]).toEqual({ path: '/v1/sync', auth: 'Bearer jwt-1' });

        vi.setSystemTime(new Date(Date.now() + 7_200_000)); // well past expiry
        await client.evaluateFlags(['x']);

        expect(srv.exchanges).toBe(2);
        const evaluate = srv.apiAuth.find((r) => r.path === '/v1/flags/evaluate');
        expect(evaluate?.auth).toBe('Bearer jwt-2');
      } finally {
        await client.close();
      }
    } finally {
      srv.close();
    }
  });

  it('de-duplicates concurrent refreshes into a single exchange', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const srv = await startWIFServer(3600);
    try {
      const client = await NexusClient.create({ endpoint: srv.endpoint, wif: WIF_CUSTOM });
      try {
        vi.setSystemTime(new Date(Date.now() + 7_200_000));
        await Promise.all([client.evaluateFlags(['a']), client.evaluateFlags(['b'])]);
        expect(srv.exchanges).toBe(2); // 1 initial + exactly 1 shared refresh
        for (const r of srv.apiAuth.filter((x) => x.path === '/v1/flags/evaluate')) {
          expect(r.auth).toBe('Bearer jwt-2');
        }
      } finally {
        await client.close();
      }
    } finally {
      srv.close();
    }
  });

  it('refreshes an expired session on the write path too', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const srv = await startWIFServer(3600);
    try {
      const client = await NexusClient.create({ endpoint: srv.endpoint, wif: WIF_CUSTOM });
      try {
        vi.setSystemTime(new Date(Date.now() + 7_200_000));
        await client.setSecret('KEY', 'value');
        expect(srv.exchanges).toBe(2);
        const write = srv.apiAuth.find((r) => r.path === '/v1/secrets');
        expect(write?.auth).toBe('Bearer jwt-2');
      } finally {
        await client.close();
      }
    } finally {
      srv.close();
    }
  });

  it('applies a sane floor when the exchange reports expires_in <= 0 (no refresh storm)', async () => {
    const srv = await startWIFServer(0);
    try {
      const client = await NexusClient.create({ endpoint: srv.endpoint, wif: WIF_CUSTOM });
      try {
        await client.evaluateFlags(['x']);
        await client.evaluateFlags(['y']);
        expect(srv.exchanges).toBe(1); // the floor keeps the session valid
      } finally {
        await client.close();
      }
    } finally {
      srv.close();
    }
  });

  it('fails closed when WIF-only refresh fails - no empty API-key fallback', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const srv = await startWIFServer(3600);
    try {
      const client = await NexusClient.create({ endpoint: srv.endpoint, wif: WIF_CUSTOM });
      try {
        vi.setSystemTime(new Date(Date.now() + 7_200_000));
        srv.exchangeStatus = 500;
        const err: unknown = await client.evaluateFlags(['x']).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(NexusSessionExpiredError);
        expect((err as Error).cause).toBeInstanceOf(NexusWIFTokenExchangeFailedError);
        // No API request went out with an empty bearer or an API-key header.
        expect(srv.apiAuth.filter((r) => r.path === '/v1/flags/evaluate')).toHaveLength(0);
      } finally {
        await client.close();
      }
    } finally {
      srv.close();
    }
  });
});

describe('a refresh that fails while the session is still valid', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps using the session until it expires, and says so once per attempt', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const srv = await startWIFServer(3600);
    const logger = capturingLogger();
    try {
      const client = await NexusClient.create({ endpoint: srv.endpoint, wif: WIF_CUSTOM, logger });
      try {
        // Inside the 60 s refresh window, but not yet expired.
        vi.setSystemTime(new Date(Date.now() + 3_570_000));
        srv.exchangeStatus = 500;
        await client.evaluateFlags(['x']);
        const evaluate = srv.apiAuth.find((r) => r.path === '/v1/flags/evaluate');
        expect(evaluate?.auth).toBe('Bearer jwt-1');
        expect(
          logger.records.filter((r) => r.level === 'warn' && r.message.includes('refresh failed')),
        ).toHaveLength(1);
      } finally {
        await client.close();
      }
    } finally {
      srv.close();
    }
  });
});

describe('the server identity handed to an exchange-payload producer', () => {
  it('carries the port, matching the Host the request is sent with', async () => {
    const srv = await startWIFServer();
    try {
      const seen: { serverId: string; host: string }[] = [];
      const client = await NexusClient.create({
        endpoint: srv.endpoint,
        wif: {
          enabled: true,
          exchangePayload: async (ctx) => {
            seen.push({ serverId: ctx.serverId, host: new URL(srv.endpoint).host });
            return { kind: 'oidc', token: 'oidc-token' };
          },
        },
      });
      try {
        // The backend matches the signed X-Nexus-Server-ID against the request's
        // Host, so anything narrower than the full host cannot authenticate on a
        // deployment that does not listen on the scheme's default port.
        expect(seen).toHaveLength(1);
        expect(seen[0]?.serverId).toBe(seen[0]?.host);
        expect(seen[0]?.serverId).toMatch(/^127\.0\.0\.1:\d+$/);
      } finally {
        await client.close();
      }
    } finally {
      srv.close();
    }
  });
});

// ── the developer provider ────────────────────────────────────────────────────

/** A credentials document with one entry, expiring `msFromNow` from now. */
function devDoc(
  endpoint: string,
  token: string,
  msFromNow: number,
  serviceName = 'my-backend-api-1',
): string {
  return JSON.stringify({
    version: 1,
    credentials: [
      {
        service_id: 'c3d4e5f6-a7b8-9012-cdef-123456789012',
        service_name: serviceName,
        tenant_id: '',
        project_id: '',
        endpoint,
        token,
        expires_at: new Date(Date.now() + msFromNow).toISOString(),
        environments: null,
      },
    ],
  });
}

/** Writes a credentials file and returns its path. */
function writeDevCreds(content: string, mode = 0o600): string {
  return writeTempToken('dev-credentials.json', content, mode);
}

/**
 * Points `devCredentialsPath()` at a file inside the test's temp directory, so a
 * client built through the public `NexusClient.create` reaches it without any
 * internal seam. `$XDG_CONFIG_HOME` is what Go's `os.UserConfigDir` reads, and it
 * is what the CLI writes under.
 */
function installDevCredsUnderXdg(content: string): string {
  process.env.XDG_CONFIG_HOME = tmpDir;
  const dir = path.join(tmpDir, 'westyx');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const p = path.join(dir, 'dev-credentials.json');
  fs.writeFileSync(p, content, { mode: 0o600 });
  return p;
}

const HOUR = 3_600_000;

describe('developer provider - discovery', () => {
  it('selects an unexpired entry matching the endpoint host', async () => {
    const devCredentialsPath = writeDevCreds(
      devDoc('https://svc.example.dev', 'dev-session-token', HOUR),
    );
    const [cred, provider] = await autoDetectCredential(
      { enabled: true },
      'westyx-nexus',
      opts({
        probes: {
          k8sTokenPath: path.join(tmpDir, 'no-k8s'),
          gcpProbeUrl: DEAD_URL,
          azureProbeUrl: DEAD_URL,
          devCredentialsPath,
        },
      }),
    );
    expect(provider).toBe('developer');
    expect(cred.kind).toBe('session');
    if (cred.kind !== 'session') throw new Error('expected a session credential');
    await expect(cred.session(CTX)).resolves.toMatchObject({ token: 'dev-session-token' });
  });

  it.each([
    ['a trailing slash', 'https://svc.example.dev/'],
    ['a different scheme', 'http://svc.example.dev'],
    ['upper case', 'https://SVC.EXAMPLE.DEV'],
    ["the scheme's default port", 'https://svc.example.dev:443'],
  ])('matches by host, so %s still selects the entry', async (_label, stored) => {
    const devCredentialsPath = writeDevCreds(devDoc(stored, 'dev-session-token', HOUR));
    const [, provider] = await autoDetectCredential(
      { enabled: true },
      'westyx-nexus',
      opts({
        probes: {
          k8sTokenPath: path.join(tmpDir, 'no-k8s'),
          gcpProbeUrl: DEAD_URL,
          azureProbeUrl: DEAD_URL,
          devCredentialsPath,
        },
      }),
    );
    expect(provider).toBe('developer');
  });

  it('does not select an entry stored for a different host', async () => {
    const devCredentialsPath = writeDevCreds(
      devDoc('https://other.example.dev', 'dev-session-token', HOUR),
    );
    await expect(
      autoDetectCredential(
        { enabled: true },
        'westyx-nexus',
        opts({
          probes: {
            k8sTokenPath: path.join(tmpDir, 'no-k8s'),
            gcpProbeUrl: DEAD_URL,
            azureProbeUrl: DEAD_URL,
            devCredentialsPath,
          },
        }),
      ),
    ).rejects.toThrow(/auto-detect found no matching provider/);
  });

  it('selects the entry stored for this host and port', async () => {
    const devCredentialsPath = writeDevCreds(
      devDoc('http://127.0.0.1:8443', 'dev-session-token', HOUR),
    );
    const [, provider] = await autoDetectCredential(
      { enabled: true },
      'westyx-nexus',
      opts({
        serverId: '127.0.0.1:8443',
        probes: {
          k8sTokenPath: path.join(tmpDir, 'no-k8s'),
          gcpProbeUrl: DEAD_URL,
          azureProbeUrl: DEAD_URL,
          devCredentialsPath,
        },
      }),
    );
    expect(provider).toBe('developer');
  });

  it('names the service and the renew command when the entry has expired', async () => {
    const devCredentialsPath = writeDevCreds(
      devDoc('https://svc.example.dev', 'dev-session-token', -HOUR, 'payments-service'),
    );
    await expect(
      resolveWIFCredential(
        { enabled: true, provider: 'developer' },
        opts({ probes: { devCredentialsPath } }),
      ).then(([cred]) => (cred?.kind === 'session' ? cred.session(CTX) : null)),
    ).rejects.toThrow(/payments-service.*westyx dev setup --service=payments-service/s);
  });

  it('refuses an entry that expires inside the session refresh window', async () => {
    // 30 s from expiry passes a bare `> now` check, and the client would then see
    // it as expiring-soon on the very next request, force a refresh, re-read the
    // file, select the same entry, and repeat - one filesystem read per request
    // with no message to the developer until it truly expired.
    const devCredentialsPath = writeDevCreds(
      devDoc('https://svc.example.dev', 'dev-session-token', 30_000),
    );
    const [cred] = await resolveWIFCredential(
      { enabled: true, provider: 'developer' },
      opts({ probes: { devCredentialsPath } }),
    );
    if (cred?.kind !== 'session') throw new Error('expected a session credential');
    await expect(cred.session(CTX)).rejects.toThrow(/westyx dev setup/);
  });

  it('accepts an entry that outlives the refresh window', async () => {
    const devCredentialsPath = writeDevCreds(
      devDoc('https://svc.example.dev', 'dev-session-token', 120_000),
    );
    const [cred] = await resolveWIFCredential(
      { enabled: true, provider: 'developer' },
      opts({ probes: { devCredentialsPath } }),
    );
    if (cred?.kind !== 'session') throw new Error('expected a session credential');
    await expect(cred.session(CTX)).resolves.toMatchObject({ token: 'dev-session-token' });
  });

  it('warns once when the credentials file is readable by other users', async () => {
    const devCredentialsPath = writeDevCreds(
      devDoc('https://svc.example.dev', 'dev-session-token', HOUR),
      0o644,
    );
    const warnings: string[] = [];
    const logger = { ...NOOP_LOGGER, warn: (message: string) => warnings.push(message) };
    const [cred] = await resolveWIFCredential(
      { enabled: true, provider: 'developer' },
      opts({ logger, probes: { devCredentialsPath } }),
    );
    if (cred?.kind !== 'session') throw new Error('expected a session credential');
    await cred.session(CTX);
    await cred.session(CTX);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/readable by other users/);
  });
});

describe('developer provider - last in the auto-detect chain', () => {
  /** Every cloud signal must outrank a developer credential that is present. */
  function devProbes(extra: Record<string, unknown>): WIFResolveOptions {
    const devCredentialsPath = writeDevCreds(
      devDoc('https://svc.example.dev', 'dev-session-token', HOUR),
    );
    return opts({
      probes: {
        k8sTokenPath: path.join(tmpDir, 'no-k8s'),
        gcpProbeUrl: DEAD_URL,
        azureProbeUrl: DEAD_URL,
        devCredentialsPath,
        ...extra,
      },
    });
  }

  it('kubernetes wins', async () => {
    const k8sTokenPath = writeTempToken('k8s', 'k8s-token');
    const [, provider] = await autoDetectCredential(
      { enabled: true },
      'westyx-nexus',
      devProbes({ k8sTokenPath }),
    );
    expect(provider).toBe('kubernetes');
  });

  it('AWS IRSA wins', async () => {
    process.env[AWS_TOKEN_ENV] = writeTempToken('irsa', 'aws-token');
    const [, provider] = await autoDetectCredential(
      { enabled: true },
      'westyx-nexus',
      devProbes({}),
    );
    expect(provider).toBe('aws');
  });

  it('the Azure federated token file wins', async () => {
    process.env[AZURE_TOKEN_ENV] = writeTempToken('federated', 'azure-token');
    const [, provider] = await autoDetectCredential(
      { enabled: true },
      'westyx-nexus',
      devProbes({}),
    );
    expect(provider).toBe('azure');
  });

  it('a live GCE metadata server wins', async () => {
    // The security-relevant direction: on a real cloud host the workload's own
    // credential must beat a credential that merely happens to be on the machine.
    const srv = await startMetadataServer((_req, res) => {
      res.writeHead(200);
      res.end('ok');
    });
    try {
      const [, provider] = await autoDetectCredential(
        { enabled: true },
        'westyx-nexus',
        devProbes({ gcpProbeUrl: srv.url }),
      );
      expect(provider).toBe('gcp');
    } finally {
      srv.close();
    }
  });

  it('a live Azure IMDS wins', async () => {
    const srv = await startMetadataServer((_req, res) => {
      res.writeHead(200);
      res.end('ok');
    });
    try {
      const audience = 'api://11111111-2222-3333-4444-555555555555';
      const [, provider] = await autoDetectCredential(
        { enabled: true, audience },
        audience,
        devProbes({ azureProbeUrl: srv.url }),
      );
      expect(provider).toBe('azure');
    } finally {
      srv.close();
    }
  });
});

describe('developer provider - WESTYX_DEV_TOKEN', () => {
  it('selects developer with no credentials file present at all', async () => {
    process.env[DEV_TOKEN_ENV] = 'env-session-token';
    const [cred, provider] = await autoDetectCredential(
      { enabled: true },
      'westyx-nexus',
      opts({
        probes: {
          k8sTokenPath: path.join(tmpDir, 'no-k8s'),
          gcpProbeUrl: DEAD_URL,
          azureProbeUrl: DEAD_URL,
          devCredentialsPath: null,
        },
      }),
    );
    expect(provider).toBe('developer');
    if (cred.kind !== 'session') throw new Error('expected a session credential');
    await expect(cred.session(CTX)).resolves.toMatchObject({ token: 'env-session-token' });
  });

  it('takes precedence over a file entry for the same endpoint', async () => {
    process.env[DEV_TOKEN_ENV] = 'env-session-token';
    const devCredentialsPath = writeDevCreds(
      devDoc('https://svc.example.dev', 'file-session-token', HOUR),
    );
    const [cred] = await resolveWIFCredential(
      { enabled: true, provider: 'developer' },
      opts({ probes: { devCredentialsPath } }),
    );
    if (cred?.kind !== 'session') throw new Error('expected a session credential');
    await expect(cred.session(CTX)).resolves.toMatchObject({ token: 'env-session-token' });
  });

  it('refuses a JWT whose exp leaves no room for a refresh', async () => {
    const exp = Math.floor((Date.now() + 30_000) / 1_000);
    const payload = Buffer.from(JSON.stringify({ exp }), 'utf8').toString('base64url');
    process.env[DEV_TOKEN_ENV] = `header.${payload}.signature`;
    const [cred] = await resolveWIFCredential(
      { enabled: true, provider: 'developer' },
      opts({ probes: { devCredentialsPath: null } }),
    );
    if (cred?.kind !== 'session') throw new Error('expected a session credential');
    await expect(cred.session(CTX)).rejects.toThrow(/WESTYX_DEV_TOKEN/);
  });
});

describe('developer provider - end to end through NexusClient.create', () => {
  it('performs NO token exchange and sends the file token as the Bearer', async () => {
    // The developer path consumes a session the CLI already obtained, so the SDK
    // must never post to /v1/auth/token-exchange.
    const srv = await startWIFServer();
    try {
      const host = new URL(srv.endpoint).host;
      installDevCredsUnderXdg(devDoc(`http://${host}`, 'file-session-token', HOUR));
      const client = await NexusClient.create({
        endpoint: srv.endpoint,
        wif: { enabled: true, provider: 'developer' },
      });
      try {
        expect(srv.exchanges).toBe(0);
        expect(srv.apiAuth[0]).toEqual({
          path: '/v1/sync',
          auth: 'Bearer file-session-token',
        });
      } finally {
        await client.close();
      }
    } finally {
      srv.close();
    }
  });

  it('refuses a credential issued for another service on the same host', async () => {
    // Two local services differ only by port, which is the ordinary shape of local
    // work - so a selector that discards the port hands one service's session to
    // the other.
    const srv = await startWIFServer();
    try {
      const { hostname, port } = new URL(srv.endpoint);
      const otherPort = Number(port) === 65_535 ? 65_534 : Number(port) + 1;
      installDevCredsUnderXdg(
        devDoc(`http://${hostname}:${String(otherPort)}`, 'other-service-token', HOUR),
      );
      const failure = await NexusClient.create({
        endpoint: srv.endpoint,
        wif: { enabled: true, provider: 'developer' },
      }).catch((err: unknown) => err);

      expect(failure).toBeInstanceOf(NexusInitError);
      expect((failure as NexusInitError).cause).toBeInstanceOf(NexusWIFNotConfiguredError);
      expect(((failure as NexusInitError).cause as Error).message).toMatch(
        /no developer credential for/,
      );
      expect(srv.apiAuth).toHaveLength(0);
      expect(srv.exchanges).toBe(0);
    } finally {
      srv.close();
    }
  });

  it('picks up a re-issued credential without a restart', async () => {
    const srv = await startWIFServer();
    try {
      const host = new URL(srv.endpoint).host;
      // A real future expiry, not a fake-timer one: the client checks expiry
      // against the wall clock, so a pinned fixture would pass in the morning and
      // fail in the afternoon.
      installDevCredsUnderXdg(devDoc(`http://${host}`, 'first-token', 90_000));
      const client = await NexusClient.create({
        endpoint: srv.endpoint,
        wif: { enabled: true, provider: 'developer' },
      });
      try {
        installDevCredsUnderXdg(devDoc(`http://${host}`, 'second-token', 4 * HOUR));
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date(Date.now() + 60_000));
        await client.evaluateFlags(['x']);

        const evaluate = srv.apiAuth.find((r) => r.path === '/v1/flags/evaluate');
        expect(evaluate?.auth).toBe('Bearer second-token');
        expect(srv.exchanges).toBe(0);
      } finally {
        vi.useRealTimers();
        await client.close();
      }
    } finally {
      srv.close();
    }
  });

  it('fails closed when the credential is gone - no empty bearer, no API-key header', async () => {
    const srv = await startWIFServer();
    try {
      const host = new URL(srv.endpoint).host;
      const credsPath = installDevCredsUnderXdg(devDoc(`http://${host}`, 'first-token', 90_000));
      const client = await NexusClient.create({
        endpoint: srv.endpoint,
        wif: { enabled: true, provider: 'developer' },
      });
      try {
        fs.rmSync(credsPath);
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date(Date.now() + 60_000));
        await expect(client.evaluateFlags(['x'])).rejects.toThrow(NexusWIFNotConfiguredError);
        expect(srv.apiAuth.filter((r) => r.path === '/v1/flags/evaluate')).toHaveLength(0);
        expect(srv.exchanges).toBe(0);
      } finally {
        vi.useRealTimers();
        await client.close();
      }
    } finally {
      srv.close();
    }
  });
});

// ── endpoint https enforcement ────────────────────────────────────────────────

describe('endpoint https enforcement', () => {
  it('rejects a plain-http non-loopback endpoint at construction', async () => {
    await expect(
      NexusClient.create({ endpoint: 'http://svc.example.com', apiKey: 'wxs_x' }),
    ).rejects.toThrow(/must use https/);
  });

  it('rejects an unparseable endpoint', async () => {
    await expect(
      NexusClient.create({ endpoint: 'not a url', apiKey: 'wxs_x' }),
    ).rejects.toThrow(/is not a valid URL/);
  });

  // Plain-http loopback endpoints stay allowed for dev/tests - every mock
  // server test in this suite (http://127.0.0.1:<port>) relies on it.
});

describe('isLoopbackHost', () => {
  it.each([
    ['localhost', true],
    ['127.0.0.1', true],
    ['127.255.255.255', true],
    ['[::1]', true],
    ['::1', true],
    ['svc.example.com', false],
    ['10.0.0.5', false],
    ['169.254.169.254', false],
    ['127.0.0.999', false],
    ['localhost.example.com', false],
  ])('%s -> %s', (host, want) => {
    expect(isLoopbackHost(host)).toBe(want);
  });
});

describe('exchangeRequestBody', () => {
  it('writes the oidc body', () => {
    expect(JSON.parse(exchangeRequestBody({ kind: 'oidc', token: 't' }))).toEqual({
      oidc_token: 't',
    });
  });

  it('writes the aws_iam body', () => {
    const body = exchangeRequestBody({
      kind: 'aws_iam',
      headers: { host: 'sts.eu-west-1.amazonaws.com' },
      body: 'Action=GetCallerIdentity',
    });
    expect(JSON.parse(body)).toEqual({
      provider: 'aws_iam',
      aws_sts_request: {
        headers: { host: 'sts.eu-west-1.amazonaws.com' },
        body: 'Action=GetCallerIdentity',
      },
    });
  });

  it.each([
    ['an empty token', { kind: 'oidc', token: '' }],
    ['a missing token', { kind: 'oidc' }],
    ['a JSON string, the old contract', '{"oidc_token":"t"}'],
    ['an unknown kind', { kind: 'saml', token: 't' }],
    ['non-string headers', { kind: 'aws_iam', headers: { a: 1 }, body: 'b' }],
    ['a missing body', { kind: 'aws_iam', headers: {} }],
    ['null', null],
  ])('rejects %s before anything is sent', (_name, credential) => {
    expect(() => exchangeRequestBody(credential)).toThrow(NexusWIFNotConfiguredError);
  });
});
