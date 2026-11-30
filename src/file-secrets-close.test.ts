import * as fs from 'node:fs';
import * as path from 'node:path';
import { NexusClient } from './client.js';
import { NexusClientClosedError } from './errors.js';
import { FileSecretManager } from './file-secrets.js';
import { capturingLogger, delay, startMockServer, syncPayload, waitFor } from './test-helpers.js';

const json = (res: import('node:http').ServerResponse, status: number, body: string): void => {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(body);
};

function fileSync(value: string): string {
  return JSON.stringify(
    syncPayload({ secrets: { CERT: { value, version: 1, type: 'file', source: 'service' } } }),
  );
}

/** The client's own secret directory - never a listing of the shared temp folder. */
function directoryOf(client: NexusClient): string {
  return (client as unknown as { fileSecrets: { directory: string } }).fileSecrets.directory;
}

describe('FileSecretManager rotation', () => {
  it('never hands out a path that was already unlinked', async () => {
    const manager = new FileSecretManager(capturingLogger());
    try {
      await manager.write('K', 'v0');
      let missing = 0;
      let stop = false;
      const probe = (): void => {
        if (stop) return;
        const p = manager.getPath('K');
        if (p !== undefined && !fs.existsSync(p)) missing++;
        setImmediate(probe);
      };
      probe();
      for (let i = 1; i <= 50; i++) await manager.write('K', `v${String(i)}`);
      stop = true;
      expect(missing).toBe(0);
    } finally {
      manager.cleanup();
    }
  });

  it('leaves no partial file behind when the write fails', async () => {
    const manager = new FileSecretManager(capturingLogger(), {
      ...fs.promises,
      open: async (p: fs.PathLike, flags?: string | number, mode?: fs.Mode) => {
        const handle = await fs.promises.open(p, flags, mode);
        return Object.assign(Object.create(Object.getPrototypeOf(handle) as object) as fs.promises.FileHandle, handle, {
          writeFile: async (data: string) => {
            await handle.write(data.slice(0, 3));
            throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
          },
          close: () => handle.close(),
        });
      },
    });
    try {
      await expect(manager.write('K', 'secret-value')).rejects.toThrow(/ENOSPC/);
      expect(fs.readdirSync(manager.directory)).toEqual([]);
      expect(manager.getPath('K')).toBeUndefined();
    } finally {
      manager.cleanup();
    }
  });

  it('names files independently of the value', async () => {
    const a = new FileSecretManager(capturingLogger());
    const b = new FileSecretManager(capturingLogger());
    try {
      const pa = await a.write('K', 'same-value');
      const pb = await b.write('K', 'same-value');
      expect(path.basename(pa)).not.toBe(path.basename(pb));
    } finally {
      a.cleanup();
      b.cleanup();
    }
  });

  it('writes nothing once cleaned up', async () => {
    const manager = new FileSecretManager(capturingLogger());
    manager.cleanup();
    await expect(manager.write('K', 'v')).rejects.toBeInstanceOf(NexusClientClosedError);
    expect(fs.existsSync(manager.directory)).toBe(false);
  });
});

describe('NexusClient.close()', () => {
  it('lets every concurrent caller resume only after the files are gone', async () => {
    let release: () => void = () => undefined;
    let syncs = 0;
    const srv = await startMockServer((req, res) => {
      if (req.url === '/v1/stream') {
        res.writeHead(503).end();
        return;
      }
      syncs++;
      if (syncs === 1) {
        json(res, 200, fileSync('v1'));
        return;
      }
      release = () => json(res, 200, fileSync('v2'));
    });
    const c = await NexusClient.create({ endpoint: srv.endpoint, apiKey: 'wxs_close' });
    const dir = directoryOf(c);
    try {
      expect(fs.existsSync(dir)).toBe(true);
      const refreshing = c.refresh().catch(() => undefined);
      await waitFor(() => syncs === 2);
      const closes = [c.close(), c.close(), c.close()];
      release();
      for (const closing of closes) {
        await closing;
        expect(fs.existsSync(dir)).toBe(false);
      }
      await refreshing;
      await delay(50);
      expect(fs.existsSync(dir)).toBe(false);
    } finally {
      await srv.close();
    }
  });

  it('does not report a background sync it aborted itself as a failure', async () => {
    let syncs = 0;
    const logger = capturingLogger();
    const srv = await startMockServer((req, res) => {
      if (req.url === '/v1/stream') {
        res.writeHead(503).end();
        return;
      }
      syncs++;
      if (syncs === 1) json(res, 200, JSON.stringify(syncPayload()));
      // later syncs hang until the client closes
    });
    const c = await NexusClient.create({ endpoint: srv.endpoint, apiKey: 'wxs_close', logger });
    try {
      void (c as unknown as { backgroundSync(): Promise<void> }).backgroundSync();
      await waitFor(() => syncs === 2);
      await c.close();
      await delay(20);
      expect(logger.records.filter((r) => r.level === 'error')).toEqual([]);
    } finally {
      await srv.close();
    }
  });

  it('rejects an explicit call still in flight with NexusClientClosedError', async () => {
    const srv = await startMockServer((req, res) => {
      if (req.url === '/v1/sync') {
        json(res, 200, JSON.stringify(syncPayload()));
        return;
      }
      if (req.url === '/v1/stream') {
        res.writeHead(503).end();
        return;
      }
      // evaluate: never answers
    });
    const c = await NexusClient.create({ endpoint: srv.endpoint, apiKey: 'wxs_close' });
    try {
      const pending = c.evaluateFlags(['f']);
      await waitFor(() => srv.requestsTo('/v1/flags/evaluate').length === 1);
      const started = performance.now();
      await c.close();
      await expect(pending).rejects.toBeInstanceOf(NexusClientClosedError);
      expect(performance.now() - started).toBeLessThan(1_000);
    } finally {
      await srv.close();
    }
  });

  it('aborts a session refresh in flight and resolves promptly', async () => {
    let exchanges = 0;
    const srv = await startMockServer((req, res) => {
      if (req.url === '/v1/auth/token-exchange') {
        exchanges++;
        // The second exchange never answers.
        if (exchanges === 1) json(res, 200, '{"session_token":"s1","token_type":"Bearer","expires_in":61}');
        return;
      }
      if (req.url === '/v1/stream') {
        res.writeHead(503).end();
        return;
      }
      json(res, 200, JSON.stringify(syncPayload({ key_type: 'wif' })));
    });
    const c = await NexusClient.create({
      endpoint: srv.endpoint,
      wif: { enabled: true, exchangePayload: () => Promise.resolve({ kind: 'oidc', token: 't' }) },
    });
    try {
      await delay(1_100); // inside the 60 s refresh window now
      const pending = c.evaluateFlags(['f']);
      await waitFor(() => exchanges === 2);
      const started = performance.now();
      await c.close();
      expect(performance.now() - started).toBeLessThan(1_000);
      await expect(pending).rejects.toBeInstanceOf(NexusClientClosedError);
    } finally {
      await srv.close();
    }
  });

  it('is what Symbol.asyncDispose does', async () => {
    const srv = await startMockServer((req, res) => {
      if (req.url === '/v1/stream') {
        res.writeHead(503).end();
        return;
      }
      json(res, 200, fileSync('v1'));
    });
    try {
      const c = await NexusClient.create({ endpoint: srv.endpoint, apiKey: 'wxs_close' });
      const dir = directoryOf(c);
      const dispose = (c as unknown as Record<symbol, (() => Promise<void>) | undefined>)[Symbol.asyncDispose];
      expect(typeof dispose).toBe('function');
      await dispose?.call(c);
      expect(fs.existsSync(dir)).toBe(false);
      const inspect = (c as unknown as Record<symbol, () => string>)[Symbol.for('nodejs.util.inspect.custom')];
      expect(inspect?.call(c)).toContain('closed=true');
    } finally {
      await srv.close();
    }
  });
});
