import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import type * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { NexusClient } from './client.js';
import { DEV_TOKEN_ENV, findDeveloperEntry } from './developer.js';
import { NexusInitError, NexusWIFNotConfiguredError, NexusWIFTokenExchangeFailedError } from './errors.js';
import { capturingLogger, delay, startMockServer, syncPayload, waitFor } from './test-helpers.js';
import {
  autoDetectCredential,
  azureExchangeSource,
  gcpTokenSourceAt,
  kubernetesTokenSource,
} from './wif.js';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-wif-hardening-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const json = (res: http.ServerResponse, status: number, body: string): void => {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(body);
};

describe('metadata client', () => {
  it('rejects a body over 64 KiB instead of truncating it', async () => {
    const srv = await startMockServer((_req, res) => res.end('t'.repeat(70 * 1_024)));
    try {
      await expect(gcpTokenSourceAt(`${srv.endpoint}/identity`, 'aud')()).rejects.toThrow(/exceeded|64/);
    } finally {
      await srv.close();
    }
  });

  it('bounds a response that drips below the inactivity deadline', async () => {
    const timers: NodeJS.Timeout[] = [];
    const srv = await startMockServer((_req, res) => {
      res.writeHead(200);
      timers.push(setInterval(() => res.write('t'), 100));
    });
    const started = performance.now();
    try {
      await expect(gcpTokenSourceAt(`${srv.endpoint}/identity`, 'aud')()).rejects.toThrow(/timed out/);
      expect(performance.now() - started).toBeLessThan(4_000);
    } finally {
      for (const t of timers) clearInterval(t);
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
      await expect(gcpTokenSourceAt(`${srv.endpoint}/identity`, 'aud')()).rejects.toThrow(NexusWIFNotConfiguredError);
    } finally {
      await srv.close();
    }
  });
});

describe('token files', () => {
  it('reads a projected token through the ..data symlinks kubelet rotates', async () => {
    const stamped = path.join(dir, '..2026_11_26');
    fs.mkdirSync(stamped);
    fs.writeFileSync(path.join(stamped, 'token'), 'jwt.header.sig\n');
    fs.symlinkSync('..2026_11_26', path.join(dir, '..data'));
    fs.symlinkSync('..data/token', path.join(dir, 'token'));
    await expect(kubernetesTokenSource(path.join(dir, 'token'))()).resolves.toBe('jwt.header.sig');
  });

  it('refuses a token file over 64 KiB', async () => {
    const file = path.join(dir, 'token');
    fs.writeFileSync(file, 'a'.repeat(65 * 1_024));
    await expect(kubernetesTokenSource(file)()).rejects.toThrow(NexusWIFNotConfiguredError);
  });

  it.skipIf(process.platform === 'win32')('refuses a FIFO without blocking', async () => {
    const fifo = path.join(dir, 'token');
    execFileSync('mkfifo', [fifo]);
    const started = performance.now();
    await expect(kubernetesTokenSource(fifo)()).rejects.toThrow(NexusWIFNotConfiguredError);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it('refuses a token carrying characters a header cannot hold', async () => {
    const file = path.join(dir, 'token');
    fs.writeFileSync(file, 'jwt\r\nX-Injected: 1');
    const client = NexusClient.create({
      endpoint: 'http://127.0.0.1:9',
      wif: { enabled: true, provider: 'kubernetes', tokenSource: () => kubernetesTokenSource(file)() },
    });
    const err: unknown = await client.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NexusInitError);
    expect((err as Error).cause).toBeInstanceOf(NexusWIFNotConfiguredError);
  });
});

describe('token-exchange response', () => {
  async function createWith(exchangeBody: string): Promise<unknown> {
    const srv = await startMockServer((req, res) => {
      if (req.url === '/v1/auth/token-exchange') json(res, 200, exchangeBody);
      else json(res, 200, JSON.stringify(syncPayload({ key_type: 'wif' })));
    });
    try {
      const c = await NexusClient.create({
        endpoint: srv.endpoint,
        wif: { enabled: true, exchangePayload: () => Promise.resolve({ kind: 'oidc', token: 't' }) },
      });
      await c.close();
      return null;
    } catch (err) {
      return err;
    } finally {
      await srv.close();
    }
  }

  it.each([
    ['a string', '"60"'],
    ['an overflowing literal', '1e400'],
    ['an integer beyond 2^53', '99999999999999999999'],
  ])('rejects expires_in as %s', async (_label, value) => {
    const err = await createWith(`{"session_token":"s","token_type":"Bearer","expires_in":${value}}`);
    expect(err).toBeInstanceOf(NexusInitError);
    expect((err as Error).cause).toBeInstanceOf(NexusWIFTokenExchangeFailedError);
  });

  it('accepts a very large expires_in by capping it', async () => {
    expect(await createWith('{"session_token":"s","token_type":"Bearer","expires_in":1e20}')).toBeNull();
  });

  it('rejects a session_token a header cannot carry', async () => {
    const err = await createWith('{"session_token":"s\\nX-Injected: 1","token_type":"Bearer","expires_in":3600}');
    expect(err).toBeInstanceOf(NexusInitError);
    expect((err as Error).cause).toBeInstanceOf(NexusWIFTokenExchangeFailedError);
  });
});

describe('auth_expiring', () => {
  it('replaces the session and reopens the stream on the new one, at most once a minute', async () => {
    let exchanges = 0;
    const streams: string[] = [];
    let push: (s: string) => void = () => undefined;
    const srv = await startMockServer((req, res) => {
      if (req.url === '/v1/auth/token-exchange') {
        exchanges++;
        json(res, 200, JSON.stringify({ session_token: `s${String(exchanges)}`, token_type: 'Bearer', expires_in: 3600 }));
        return;
      }
      if (req.url === '/v1/stream') {
        streams.push(String(req.headers.authorization));
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.flushHeaders();
        push = (s) => res.write(s);
        return;
      }
      json(res, 200, JSON.stringify(syncPayload({ key_type: 'wif' })));
    });
    const c = await NexusClient.create({
      endpoint: srv.endpoint,
      wif: { enabled: true, exchangePayload: () => Promise.resolve({ kind: 'oidc', token: 't' }) },
    });
    try {
      await waitFor(() => c.streamConnected);
      push('event: auth_expiring\ndata: {}\n\n');
      await waitFor(() => streams.length === 2);
      expect(exchanges).toBe(2);
      expect(streams).toEqual(['Bearer s1', 'Bearer s2']);
      await waitFor(() => c.streamConnected);
      push('event: auth_expiring\ndata: {}\n\n');
      await delay(150);
      expect(exchanges).toBe(2);
    } finally {
      await c.close();
      await srv.close();
    }
  });
});

describe('Azure IMDS audience', () => {
  const saved = process.env.AZURE_FEDERATED_TOKEN_FILE;
  beforeEach(() => {
    Reflect.deleteProperty(process.env, 'AZURE_FEDERATED_TOKEN_FILE');
  });
  afterEach(() => {
    if (saved === undefined) Reflect.deleteProperty(process.env, 'AZURE_FEDERATED_TOKEN_FILE');
    else process.env.AZURE_FEDERATED_TOKEN_FILE = saved;
  });

  it.each(['https://management.azure.com', ' api://x', 'api://x ', 'api://x y', 'api://', 'API://x'])(
    'refuses %j',
    (audience) => {
      expect(() => azureExchangeSource({ enabled: true, provider: 'azure', audience })).toThrow(/api:\/\/<client-id>/);
    },
  );

  it('accepts api://<guid>', () => {
    expect(() =>
      azureExchangeSource({ enabled: true, provider: 'azure', audience: 'api://00000000-0000-0000-0000-000000000000' }),
    ).not.toThrow();
  });

  it('leaves the federated token file path alone', () => {
    process.env.AZURE_FEDERATED_TOKEN_FILE = path.join(dir, 'fed');
    expect(() =>
      azureExchangeSource({ enabled: true, provider: 'azure', audience: 'https://management.azure.com' }),
    ).not.toThrow();
  });
});

describe(DEV_TOKEN_ENV, () => {
  const saved = process.env[DEV_TOKEN_ENV];
  afterEach(() => {
    if (saved === undefined) Reflect.deleteProperty(process.env, DEV_TOKEN_ENV);
    else process.env[DEV_TOKEN_ENV] = saved;
  });

  it('is refused when it carries a control character', async () => {
    process.env[DEV_TOKEN_ENV] = 'tok\u0007en';
    const err: unknown = await NexusClient.create({
      endpoint: 'http://127.0.0.1:9',
      wif: { enabled: true, provider: 'developer' },
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NexusInitError);
    expect((err as Error).cause).toBeInstanceOf(NexusWIFNotConfiguredError);
  });
});

describe('auto-detect', () => {
  it('says so when a metadata probe timed out before it falls back to developer credentials', async () => {
    const hang = await startMockServer(() => undefined);
    const logger = capturingLogger();
    try {
      await expect(
        autoDetectCredential({ enabled: true }, 'aud', {
          serverId: 'svc.example',
          logger,
          probes: {
            k8sTokenPath: path.join(dir, 'none'),
            gcpProbeUrl: `${hang.endpoint}/`,
            azureProbeUrl: 'http://127.0.0.1:9/',
            devCredentialsPath: null,
          },
        }),
      ).rejects.toThrow(NexusWIFNotConfiguredError);
      expect(logger.records.some((r) => r.level === 'warn' && r.message.includes('GCP') && r.message.includes('timed out'))).toBe(true);
    } finally {
      await hang.close();
    }
  });
});

describe('developer credentials', () => {
  function credentialsFile(endpoint: string): string {
    const file = path.join(dir, 'dev-credentials.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        credentials: [
          {
            service_id: 'svc',
            service_name: 'svc',
            endpoint,
            token: 'dev.session.token',
            expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          },
        ],
      }),
      { mode: 0o600 },
    );
    return file;
  }

  it('match the endpoint by scheme as well as host and port', async () => {
    const file = credentialsFile('http://localhost:8080');
    const other = await findDeveloperEntry(file, 'localhost:8080', 'https://localhost:8080');
    expect(other.usable).toBeNull();
    const same = await findDeveloperEntry(file, 'localhost:8080', 'http://localhost:8080');
    expect(same.usable?.token).toBe('dev.session.token');
  });
});
