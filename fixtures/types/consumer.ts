// Type-checks the published declarations under the oldest TypeScript the README
// promises. `skipLibCheck` is off on purpose: the point is the .d.ts itself. The
// declarations use Node's globals (AbortSignal, Symbol.asyncDispose), so the fixture
// type-checks with the oldest @types/node the SDK supports, as a consumer would.
import {
  NexusClient,
  NexusError,
  NexusBillingError,
  NexusSecretNotFoundError,
  NexusApiError,
  NexusEnvironmentDisabledError,
  type NexusConfig,
  type ExchangeContext,
  type ExchangeCredential,
  type StreamStatus,
} from '@westyx-nexus/sdk-nodejs';

const config: NexusConfig = {
  endpoint: 'https://svc.westyx.dev',
  apiKey: 'wxs_example',
  wif: {
    enabled: true,
    exchangePayload: (ctx: ExchangeContext): Promise<ExchangeCredential> =>
      Promise.resolve({ kind: 'oidc', token: ctx.serverId }),
  },
};

export async function use(): Promise<void> {
  const client = await NexusClient.create(config);
  const flag: boolean = client.getFlag('FEATURE', false);
  const value: unknown = client.getConfig('KEY');
  const status: StreamStatus = client.streamStatus;
  void flag;
  void value;
  void status;

  try {
    client.getSecret('DB_PASSWORD');
  } catch (err) {
    // The README tells consumers to catch by type; narrowing must survive the
    // declarations as published.
    if (err instanceof NexusSecretNotFoundError) {
      const key: string = err.key;
      void key;
    } else if (err instanceof NexusError) {
      void err.message;
    }
    void (err instanceof NexusBillingError);
    if (err instanceof NexusEnvironmentDisabledError) {
      const code: string | undefined = err.code;
      void code;
    } else if (err instanceof NexusApiError) {
      const status: number = err.status;
      void status;
    }
  }
  await client.close();
}

// Cancellation and explicit resource management are part of the declared surface.
async function lifecycle(): Promise<void> {
  const controller = new AbortController();
  const client = await NexusClient.create(config, { signal: controller.signal });
  await client.evaluateFlags(['f'], { signal: controller.signal });
  await client[Symbol.asyncDispose]();
}
void lifecycle;
