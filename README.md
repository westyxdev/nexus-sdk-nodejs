# @westyx-nexus/sdk-nodejs

Official Node.js SDK for the [Westyx Nexus](https://westyx.dev) secrets, configs, and feature flags
platform. Reads are served from an in-memory cache, so `getConfig` / `getFlag` / `getSecret` never
make a network call; a background refresh and a live stream keep the cache current within
milliseconds of a change.

**Documentation: [docs.westyx.dev/sdks/nodejs](https://docs.westyx.dev/sdks/nodejs)** - start with
[Installation](https://docs.westyx.dev/sdks/nodejs/installation).

## Packages

| Package | For |
|---|---|
| `@westyx-nexus/sdk-nodejs` | the SDK itself - no runtime dependencies |
| `@westyx-nexus/sdk-nestjs` | NestJS applications - `NexusClient` as an injectable singleton |
| `@westyx-nexus/openfeature-provider-nodejs` | OpenFeature Server SDK integration |
| `@westyx-nexus/wif-aws-nodejs` | the `aws_iam` Workload Identity provider |

The four release together and share one version number. Node.js 22 or newer; every release is
tested on Node 22, 24 and 26. Latest release: **v0.22.1** - see the
[version history](https://docs.westyx.dev/sdks/nodejs/version-history).

## Install

```sh
npm install @westyx-nexus/sdk-nodejs
```

## Quick start

```ts
import { NexusClient } from '@westyx-nexus/sdk-nodejs';

const client = await NexusClient.create({
  endpoint: 'https://blue-ocean-a5rx7.westyx.dev',
  apiKey: process.env.NEXUS_API_KEY,
});

const pageSize = client.getConfig('pagination.page_size');
const isNewCheckout = client.getFlag('new-checkout', false);
const dbPassword = client.getSecret('DB_PASSWORD'); // secret key only

process.on('SIGTERM', async () => {
  await client.close();
  process.exit(0);
});
```

`create()` performs the first sync and opens the live stream; `close()` releases the stream, the
timers and the file-type secrets on disk.

## Closed-network proxy and custom Root CA

For self-hosted deployments reachable through an HTTP/1.1 `CONNECT` proxy (such as `wxnet-sidecar`)
or signed by an internal Root CA, configure the SDK via `NexusConfig` or environment variables
(explicit config fields take precedence per field):

| Config field | Environment variable | Default | Notes |
|---|---|---|---|
| `closedNetwork` | `WESTYX_CLOSED_NETWORK` | `false` | Routes Nexus HTTPS/SSE traffic via `http://127.0.0.1:<proxyPort>` unless `proxyUrl` / `WESTYX_PROXY_URL` resolves. Explicit `false` disables the proxy even if env vars are set. |
| `proxyPort` | `WESTYX_PROXY_PORT` | `24790` | Loopback proxy port (`1..65535`). Validated even when proxy mode is disabled. |
| `proxyUrl` | `WESTYX_PROXY_URL` | unset | Explicit `http://` proxy URL (no `https://`, userinfo, query, fragment, or path). Implicitly enables proxy mode. |
| `caCertFile` | `WESTYX_CA_CERT` | unset | Path to a PEM bundle augmenting default root CAs. Usable standalone without a proxy. |

Proxy mode requires an `https://` Nexus `endpoint` and disables Node's ambient env proxy
(`proxyEnv: {}`) on Nexus clients so `NO_PROXY` cannot bypass the tunnel. Cloud metadata/IMDS and
Azure Entra ID token requests never inherit the Nexus proxy or custom CA.

## Building from source

```sh
npm ci
npm run build          # dist/index.js (ESM), dist/index.cjs (CommonJS), .d.ts + .d.cts
npm test
npm run typecheck
npm run lint
npm run check:exports  # attw + publint
```

Each sub-package builds and tests the same way from its own directory, after the core has been
built.

## License

MIT - see [LICENSE](LICENSE).
