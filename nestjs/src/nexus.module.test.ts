import { Inject, Injectable, Logger, Module, type OnModuleDestroy } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { NexusClient } from '@westyx-nexus/sdk-nodejs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { NexusModule } from './nexus.module';

interface MockServer {
  readonly endpoint: string;
  readonly paths: string[];
  close(): Promise<void>;
}

const SYNC_BODY = JSON.stringify({
  synced_at: '2026-07-28T10:00:00Z',
  key_type: 'sk',
  service_kind: 'backend',
  configs: { max_items: { value: 250, source: 'service' } },
  flags: { 'dark-mode': { is_active: true, source: 'service' } },
});

/**
 * A loopback Nexus stand-in. `close()` drops live connections first: an open SSE
 * request never ends on its own, so closing without that would hang the suite.
 */
async function startServer(): Promise<MockServer> {
  const paths: string[] = [];
  const server = http.createServer((req, res) => {
    paths.push(req.url ?? '');
    req.resume();
    if (req.url === '/v1/sync') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(SYNC_BODY);
      return;
    }
    if (req.url === '/v1/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.flushHeaders();
      return; // stays open, like the real stream
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    endpoint: `http://127.0.0.1:${String(port)}`,
    paths,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  };
}

@Injectable()
class PricingService {
  constructor(@Inject(NexusClient) readonly nexus: NexusClient) {}

  maxItems(): number {
    return Number(this.nexus.getConfig('max_items') ?? 0);
  }
}

describe('NexusModule.forRoot', () => {
  it('registers NexusClient as an injectable singleton with a populated cache', async () => {
    const server = await startServer();
    const moduleRef = await Test.createTestingModule({
      imports: [NexusModule.forRoot({ endpoint: server.endpoint, apiKey: 'wxs_test' })],
      providers: [PricingService],
    }).compile();
    try {
      const client = moduleRef.get(NexusClient);
      // The provider factory performs the initial blocking sync, so a module that has
      // finished initialising cannot hand out a half-ready client.
      expect(client.getConfig('max_items')).toBe(250);
      expect(client.getFlag('dark-mode')).toBe(true);

      const service = moduleRef.get(PricingService);
      expect(service.maxItems()).toBe(250);
      // Singleton: the injected client and the resolved one are the same object.
      expect(service.nexus).toBe(client);
    } finally {
      await moduleRef.close();
      await server.close();
    }
  });

  it("logs the startup summary through Nest's logger with nothing to configure", async () => {
    const server = await startServer();
    const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const moduleRef = await Test.createTestingModule({
      imports: [NexusModule.forRoot({ endpoint: server.endpoint, apiKey: 'wxs_test' })],
    }).compile();
    try {
      expect(log).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'nexus: client loaded',
          configs: ['max_items'],
          secrets: [],
          flags: ['dark-mode'],
        }),
        'Nexus',
      );
    } finally {
      log.mockRestore();
      await moduleRef.close();
      await server.close();
    }
  });

  it('exports the client to importing modules', async () => {
    const server = await startServer();

    @Module({
      imports: [NexusModule.forRoot({ endpoint: server.endpoint, apiKey: 'wxs_test' })],
      providers: [PricingService],
    })
    class FeatureModule {}

    const moduleRef = await Test.createTestingModule({ imports: [FeatureModule] }).compile();
    try {
      expect(moduleRef.get(PricingService, { strict: false }).maxItems()).toBe(250);
    } finally {
      await moduleRef.close();
      await server.close();
    }
  });

  it('fails application start-up when the initial sync fails', async () => {
    const server = await startServer();
    await expect(
      Test.createTestingModule({
        imports: [
          NexusModule.forRoot({ endpoint: server.endpoint + '/nope', apiKey: 'wxs_test' }),
        ],
      }).compile(),
    ).rejects.toThrow(/initial sync failed/);
    await server.close();
  });

  it('rejects a malformed option before any network call', async () => {
    await expect(
      Test.createTestingModule({
        imports: [
          NexusModule.forRoot({ endpoint: 'https://svc.example.dev', apiKey: 'wxs_x', ttl: 0 }),
        ],
      }).compile(),
    ).rejects.toThrow(/"ttl" must be at least 1000ms/);
  });
});

describe('NexusModule.forRootAsync', () => {
  /**
   * The form real applications use: the endpoint and key come from Nest's own
   * configuration, which is only available once the container is up.
   */
  it('resolves its options from an injected provider', async () => {
    const server = await startServer();
    const CONFIG = 'TEST_CONFIG';

    // The dependency has to be reachable from inside NexusModule's own injector, which
    // is what the `imports` option is for - the same way a real application passes
    // `ConfigModule` so `ConfigService` can be injected into the factory.
    @Module({
      providers: [{ provide: CONFIG, useValue: { endpoint: server.endpoint } }],
      exports: [CONFIG],
    })
    class ConfigStubModule {}

    const moduleRef = await Test.createTestingModule({
      imports: [
        NexusModule.forRootAsync({
          imports: [ConfigStubModule],
          useFactory: (config: { endpoint: string }) => ({
            endpoint: config.endpoint,
            apiKey: 'wxs_test',
          }),
          inject: [CONFIG],
        }),
      ],
    }).compile();
    try {
      expect(moduleRef.get(NexusClient).getConfig('max_items')).toBe(250);
    } finally {
      await moduleRef.close();
      await server.close();
    }
  });

  it('awaits an async factory', async () => {
    const server = await startServer();
    const moduleRef = await Test.createTestingModule({
      imports: [
        NexusModule.forRootAsync({
          useFactory: async () => {
            await Promise.resolve();
            return { endpoint: server.endpoint, apiKey: 'wxs_test' };
          },
        }),
      ],
    }).compile();
    try {
      expect(moduleRef.get(NexusClient).getConfig('max_items')).toBe(250);
    } finally {
      await moduleRef.close();
      await server.close();
    }
  });
});

describe('teardown', () => {
  /**
   * The failure mode worth a test of its own: an SSE connection that survives module
   * teardown keeps the process alive and holds a server-side stream slot open.
   */
  it('closes the client and disconnects the stream when the module is destroyed', async () => {
    const server = await startServer();
    const moduleRef = await Test.createTestingModule({
      imports: [NexusModule.forRoot({ endpoint: server.endpoint, apiKey: 'wxs_test' })],
    }).compile();
    const client = moduleRef.get(NexusClient);

    // The stream connects during initialisation.
    const deadline = Date.now() + 2_000;
    while (!client.streamConnected && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(client.streamConnected).toBe(true);

    await moduleRef.close();

    expect(client.streamConnected).toBe(false);
    expect(client.streamStatus).toBe('disconnected');
    // A closed client refuses work that would need the resources it has released.
    await expect(client.refresh()).rejects.toThrow(/client is closed/);

    const requestsAtClose = server.paths.length;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(server.paths.length).toBe(requestsAtClose);
    await server.close();
  });

  it('closing twice is harmless', async () => {
    const server = await startServer();
    const moduleRef = await Test.createTestingModule({
      imports: [NexusModule.forRoot({ endpoint: server.endpoint, apiKey: 'wxs_test' })],
    }).compile();
    const client = moduleRef.get(NexusClient);
    await moduleRef.close();
    await expect(client.close()).resolves.toBeUndefined();
    await server.close();
  });

  it('keeps the client open during onModuleDestroy and closes it in onApplicationShutdown', async () => {
    const server = await startServer();
    let configDuringDestroy: unknown;

    @Injectable()
    class DrainingService implements OnModuleDestroy {
      constructor(@Inject(NexusClient) private readonly nexus: NexusClient) {}

      async onModuleDestroy(): Promise<void> {
        // Simulates work running before HTTP server drain finishes; client must still be open.
        await this.nexus.refresh();
        configDuringDestroy = this.nexus.getConfig('max_items');
      }
    }

    const moduleRef = await Test.createTestingModule({
      imports: [NexusModule.forRoot({ endpoint: server.endpoint, apiKey: 'wxs_test' })],
      providers: [DrainingService],
    }).compile();
    const client = moduleRef.get(NexusClient);
    await moduleRef.close();
    expect(configDuringDestroy).toBe(250);
    await expect(client.refresh()).rejects.toThrow(/client is closed/);
    await server.close();
  });
});

describe('global registration', () => {
  it('is not global unless asked', async () => {
    const server = await startServer();

    @Module({
      imports: [NexusModule.forRoot({ endpoint: server.endpoint, apiKey: 'wxs_test' })],
    })
    class RootModule {}

    @Injectable()
    class Consumer {
      constructor(@Inject(NexusClient) readonly nexus: NexusClient) {}
    }

    @Module({ providers: [Consumer] })
    class UnrelatedModule {}

    await expect(
      Test.createTestingModule({ imports: [RootModule, UnrelatedModule] }).compile(),
    ).rejects.toThrow();
    await server.close();
  });

  it('is injectable anywhere when isGlobal is set', async () => {
    const server = await startServer();

    @Injectable()
    class Consumer {
      constructor(@Inject(NexusClient) readonly nexus: NexusClient) {}
    }

    @Module({ providers: [Consumer], exports: [Consumer] })
    class UnrelatedModule {}

    const moduleRef = await Test.createTestingModule({
      imports: [
        NexusModule.forRoot({
          endpoint: server.endpoint,
          apiKey: 'wxs_test',
          isGlobal: true,
        }),
        UnrelatedModule,
      ],
    }).compile();
    try {
      expect(moduleRef.get(Consumer, { strict: false }).nexus.getConfig('max_items')).toBe(250);
    } finally {
      await moduleRef.close();
      await server.close();
    }
  });
});
