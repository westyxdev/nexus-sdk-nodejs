import {
  Inject,
  Logger,
  Module,
  type DynamicModule,
  type LoggerService,
  type ModuleMetadata,
  type OnApplicationShutdown,
  type Provider,
} from '@nestjs/common';
import { NexusClient, NexusConfigError, type NexusConfig } from '@westyx-nexus/sdk-nodejs';
import { nestNexusLogger } from './nexus-logger';
import { NEXUS_MODULE_OPTIONS } from './nexus.constants';

/**
 * Options for `NexusModule.forRoot`.
 *
 * Everything `NexusConfig` accepts, plus how the module registers itself. `logger`
 * is inherited from Nest unless you set it explicitly.
 */
export interface NexusModuleOptions extends NexusConfig {
  /**
   * Registers the module globally, so `NexusClient` can be injected anywhere
   * without importing `NexusModule` in each feature module. Defaults to `false`,
   * matching `ConfigModule`; a single SDK client per application usually wants
   * `true`.
   */
  readonly isGlobal?: boolean;
}

/** Options for `NexusModule.forRootAsync`. */
export interface NexusModuleAsyncOptions extends Pick<ModuleMetadata, 'imports'> {
  /**
   * Produces the options, typically from Nest's own `ConfigService`. May be async.
   */
  readonly useFactory: (
    ...args: never[]
  ) => Promise<NexusModuleOptions> | NexusModuleOptions;
  /** Providers to inject into `useFactory`. */
  readonly inject?: readonly unknown[];
  /** See `NexusModuleOptions.isGlobal`. */
  readonly isGlobal?: boolean;
}

/**
 * Registers a single `NexusClient` in the Nest container.
 *
 * ```ts
 * @Module({
 *   imports: [
 *     NexusModule.forRoot({
 *       endpoint: 'https://my-service.westyx.dev',
 *       apiKey: process.env.NEXUS_API_KEY,
 *       isGlobal: true,
 *     }),
 *   ],
 * })
 * export class AppModule {}
 * ```
 *
 * ```ts
 * @Injectable()
 * export class PricingService {
 *   constructor(private readonly nexus: NexusClient) {}
 *
 *   maxItems(): number {
 *     return Number(this.nexus.getConfig('max_items') ?? 100);
 *   }
 * }
 * ```
 *
 * The client is a **singleton**, and the provider factory is what performs the
 * initial blocking sync and opens the SSE stream - `NexusClient.create()` does both.
 * There is deliberately no separate `OnModuleInit` step: a module that has finished
 * initialising is one whose client is already populated, so no service can observe a
 * half-ready client. A failing initial sync fails application start-up, which is the
 * behaviour a missing configuration source should have.
 *
 * Teardown closes the client, which disconnects the SSE stream, cancels the refresh
 * timer, releases the connection pools, and deletes any materialised secret files. A
 * leaked SSE connection surviving module teardown would keep the process alive and
 * hold a server-side stream slot.
 */
@Module({})
export class NexusModule implements OnApplicationShutdown {
  constructor(@Inject(NexusClient) private readonly client: NexusClient) {}

  static forRoot(options: NexusModuleOptions): DynamicModule {
    return {
      module: NexusModule,
      global: options.isGlobal ?? false,
      providers: [
        { provide: NEXUS_MODULE_OPTIONS, useValue: options },
        NexusModule.clientProvider(),
      ],
      exports: [NexusClient],
    };
  }

  static forRootAsync(options: NexusModuleAsyncOptions): DynamicModule {
    return {
      module: NexusModule,
      global: options.isGlobal ?? false,
      imports: options.imports ?? [],
      providers: [
        {
          provide: NEXUS_MODULE_OPTIONS,
          useFactory: options.useFactory,
          inject: (options.inject ?? []) as never[],
        },
        NexusModule.clientProvider(),
      ],
      exports: [NexusClient],
    };
  }

  /**
   * The client provider, shared by both registration forms.
   *
   * `NexusClient` itself is the token, so a service can declare
   * `constructor(private readonly nexus: NexusClient)` with no `@Inject`.
   */
  private static clientProvider(): Provider {
    return {
      provide: NexusClient,
      useFactory: async (options: unknown): Promise<NexusClient> => {
        // A forRootAsync factory can resolve to anything at runtime; the SDK would
        // otherwise fail on it with an unrelated TypeError.
        if (options === null || typeof options !== 'object') {
          // The type only: a string here may well be the API key itself.
          throw new NexusConfigError('NexusModule options', options === null ? null : typeof options, 'must be an object');
        }
        const { isGlobal: _isGlobal, ...config } = options as NexusModuleOptions;
        if (liveClients > 0) {
          defaultNestLogger().warn(
            'nexus: another NexusModule client is already running in this process; each forRoot ' +
              'opens its own connection and stream - import NexusModule once (isGlobal) instead',
          );
        }
        const client = await NexusClient.create({
          ...config,
          // Nest's logger is bridged in unless the application supplied its own, so
          // the SDK's diagnostics appear in the application log by default.
          logger: config.logger ?? nestNexusLogger(defaultNestLogger()),
        });
        liveClients++;
        return client;
      },
      inject: [NEXUS_MODULE_OPTIONS],
    };
  }

  // Close after HTTP server drain so in-flight requests never observe a closed client or unlinked secret files.
  async onApplicationShutdown(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      liveClients--;
    }
    await this.client.close();
  }

  private closed = false;
}

/**
 * A Nest `Logger` bound to the Nexus context. Created lazily so importing this
 * module does not instantiate a logger for an application that overrides it.
 */
/** Clients the module has created and not yet closed, in this process. */
let liveClients = 0;

function defaultNestLogger(): LoggerService {
  return new Logger('Nexus');
}
