import type { LoggerService } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { NexusConfigError } from '@westyx-nexus/sdk-nodejs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { describe, expect, it } from 'vitest';
import * as nestPackage from './index';
import { nestNexusLogger } from './nexus-logger';
import { NexusModule } from './nexus.module';

const SYNC_BODY = JSON.stringify({ synced_at: '2026-11-26T10:00:00Z', key_type: 'sk', service_kind: 'backend' });

async function startServer(): Promise<{ endpoint: string; close(): Promise<void> }> {
  const server = http.createServer((req, res) => {
    req.resume();
    if (req.url === '/v1/sync') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(SYNC_BODY);
      return;
    }
    res.writeHead(503).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    endpoint: `http://127.0.0.1:${String(port)}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

describe('nestNexusLogger', () => {
  it('never lets a field named message replace the SDK message', () => {
    const seen: unknown[] = [];
    const target: LoggerService = { log: (m) => seen.push(m), warn: (m) => seen.push(m), error: (m) => seen.push(m) };
    nestNexusLogger(target).warn('nexus: the real message', { message: 'forged', detail: 1 });
    expect(seen).toEqual([{ message: 'nexus: the real message', detail: 1 }]);
  });
});

describe('the package surface', () => {
  it('does not export the options token, which carries the API key', () => {
    expect(Object.keys(nestPackage)).not.toContain('NEXUS_MODULE_OPTIONS');
  });
});

describe('forRootAsync', () => {
  it('rejects a factory that resolves to nothing with a configuration error', async () => {
    const compiling = Test.createTestingModule({
      imports: [NexusModule.forRootAsync({ useFactory: () => null as never })],
    }).compile();
    await expect(compiling).rejects.toBeInstanceOf(NexusConfigError);
  });
});

describe('a factory that resolves to a string', () => {
  it('is reported without echoing the string, which may be a key', async () => {
    const compiling = Test.createTestingModule({
      imports: [NexusModule.forRootAsync({ useFactory: () => 'wxs_leaked_key_value' as never })],
    }).compile();
    const err: unknown = await compiling.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NexusConfigError);
    expect((err as Error).message).not.toContain('leaked_key_value');
  });
});

describe('a second registration', () => {
  it('is reported, because each forRoot opens its own client and stream', async () => {
    const warnings: unknown[] = [];
    const capture: LoggerService = {
      log: () => undefined,
      error: () => undefined,
      warn: (message: unknown) => warnings.push(message),
      debug: () => undefined,
      verbose: () => undefined,
    };
    const server = await startServer();
    const first = await Test.createTestingModule({
      imports: [NexusModule.forRoot({ endpoint: server.endpoint, apiKey: 'wxs_one' })],
    })
      .setLogger(capture)
      .compile();
    const second = await Test.createTestingModule({
      imports: [NexusModule.forRoot({ endpoint: server.endpoint, apiKey: 'wxs_two' })],
    })
      .setLogger(capture)
      .compile();
    try {
      expect(warnings.some((w) => JSON.stringify(w).includes('NexusModule'))).toBe(true);
    } finally {
      await second.close();
      await first.close();
      await server.close();
    }
  });
});
