# Changelog

## Unreleased

### Added

- **Closed-network HTTP/1.1 `CONNECT` proxy and custom Root CA support:**
  - Added `closedNetwork` (`WESTYX_CLOSED_NETWORK`), `proxyPort` (`WESTYX_PROXY_PORT`, default
    `24790`), `proxyUrl` (`WESTYX_PROXY_URL`), and `caCertFile` (`WESTYX_CA_CERT`) to `NexusConfig`
    with per-field precedence (explicit config over environment variables, trimmed whitespace,
    empty-after-trim treated as unset).
  - Added zero-dependency `ConnectProxyAgent` tunneling Nexus API, SSE stream, and WIF
    `/v1/auth/token-exchange` HTTPS connections over HTTP/1.1 `CONNECT` with TLS 1.2+ upgrade,
    connect timeout and abort socket cleanup, and `proxyEnv: {}` isolation so `NO_PROXY` cannot
    bypass the configured proxy on Node 22.21+.
  - Enforces fail-closed validation: rejects `https://` proxy URLs, URL userinfo (redacted in all
    error messages), query/fragment/non-root path, invalid `proxyPort` even when disabled,
    `closedNetwork: false` combined with explicit `proxyUrl`, non-`https://` Nexus endpoints in
    proxy mode, and missing/unreadable/empty/invalid PEM CA files.
  - Custom Root CA augments default roots (`tls.getCACertificates('default')` with fallback to
    `tls.rootCertificates` on Node 22.0-22.14) and can be used standalone without proxy mode.
  - Cloud metadata/IMDS (`METADATA_AGENT`) and Azure Entra ID (`defaultEntraAgent`) clients remain
    strictly isolated from the Nexus proxy and custom CA settings.

## v0.22.1 - 2026-12-06

All four packages: `@westyx-nexus/sdk-nodejs`, `@westyx-nexus/openfeature-provider-nodejs`,
`@westyx-nexus/sdk-nestjs` and `@westyx-nexus/wif-aws-nodejs`. The three companion packages require
the SDK `>=0.22.1`.

### Fixed

- **WIF `auto` detection order:** check `$AWS_WEB_IDENTITY_TOKEN_FILE` and
  `$AZURE_FEDERATED_TOKEN_FILE` before `/var/run/secrets/kubernetes.io/serviceaccount/token`, so
  EKS IRSA and AKS Workload Identity pods using `provider: 'auto'` select `aws` or `azure`
  (including Entra ID `client_assertion` exchange when `wif.audience` is `api://<client-id>`)
  instead of the mounted Kubernetes ServiceAccount token.

### Changed

- **Upgrade note (`provider: 'auto'` on EKS IRSA / AKS pods):** pods that mount both the default
  Kubernetes ServiceAccount token and `$AWS_WEB_IDENTITY_TOKEN_FILE` or
  `$AZURE_FEDERATED_TOKEN_FILE` now send the cloud-projected token (or Entra ID access token when
  `wif.audience` is `api://...`) instead of the ServiceAccount token. Deployments relying on a
  `kubernetes` trust policy matched to the ServiceAccount token should either update the trust
  policy or set `provider: 'kubernetes'` explicitly.

## v0.22.0 - 2026-12-05

All four packages: `@westyx-nexus/sdk-nodejs`, `@westyx-nexus/openfeature-provider-nodejs`,
`@westyx-nexus/sdk-nestjs` and `@westyx-nexus/wif-aws-nodejs`. The three companion packages require
the SDK `>=0.22.0`.

### Added

- **Azure AKS Workload Identity Entra ID `client_assertion` exchange:** when
  `AZURE_FEDERATED_TOKEN_FILE` is set and `wif.audience` starts with `api://`, `provider: 'azure'`
  (and `provider: 'auto'`) now exchanges the projected federated JWT at Entra ID's v2.0 token
  endpoint (`POST ${AZURE_AUTHORITY_HOST}/${AZURE_TENANT_ID}/oauth2/v2.0/token`) for an Entra ID
  access token scoped to `<audience>/.default`. Validates `audience`, `AZURE_CLIENT_ID`,
  `AZURE_TENANT_ID`, and `AZURE_AUTHORITY_HOST` (HTTPS-only, no credentials/query/fragment/path),
  refuses redirects, caps response bodies at 64 KiB, enforces a 10 s timeout, and redacts response
  bodies and `client_assertion` from errors.

### Changed

- AKS workloads with `AZURE_FEDERATED_TOKEN_FILE` set and `wif.audience` starting with `api://`
  now perform the Entra ID `client_assertion` exchange (requiring `AZURE_CLIENT_ID`,
  `AZURE_TENANT_ID`, and `AZURE_AUTHORITY_HOST`, which the AKS Workload Identity webhook injects;
  ensure the target app registration has `requestedAccessTokenVersion: 2` when matching an Entra
  v2 issuer). Non-`api://` audiences preserve the backward-compatible direct
  `$AZURE_FEDERATED_TOKEN_FILE` exchange.

## v0.21.2 - 2026-11-30

### Changed

- Migrated repository to GitHub (`westyxdev/nexus-sdk-nodejs`) and published all four packages (`@westyx-nexus/sdk-nodejs`, `@westyx-nexus/openfeature-provider-nodejs`, `@westyx-nexus/wif-aws-nodejs`, `@westyx-nexus/sdk-nestjs`) to npmjs.com.

## v0.21.1 - 2026-11-28

### Fixed

- `@westyx-nexus/sdk-nestjs`: close `NexusClient` cleanly in `OnApplicationShutdown` and sync sub-package lockfiles.

## v0.21.0 - 2026-11-26

All four packages: `@westyx-nexus/sdk-nodejs`, `@westyx-nexus/openfeature-provider-nodejs`,
`@westyx-nexus/sdk-nestjs` and `@westyx-nexus/wif-aws-nodejs`. The three companion packages require
the SDK `>=0.21.0`.

### Breaking

- `401`, `404` and `410 tenant_deleted` put background work (TTL refresh and the stream) on hold
  for five minutes between attempts; `client.haltReason` names the hold. Explicit calls still
  reach the server. A `410` throws the new `NexusTenantDeletedError`.
- During a quarantine or a lockdown, `evaluateFlags`, `evaluateAB` and the secret writes throw
  `NexusQuarantinedError` / `NexusServiceLockedError` without sending a request.
- `evaluateAB` throws `NexusAbAddonNotAvailableError` only for the backend's add-on code; any
  other `403` is a `NexusApiError`.
- A sync, evaluation or evaluate-ab body that is not the documented document - including an
  integer literal longer than 1000 digits - throws `NexusResponseMalformedError` and the last
  snapshot keeps serving.
- Values returned by `getConfig` and `getAllConfigs` are frozen; copy one before changing it.
- `close()` aborts requests in flight, which reject with `NexusClientClosedError`.
- Configuration is stricter: the endpoint may carry no credentials, query string or fragment,
  and plain `http` is accepted only on loopback; `apiKey` must be visible ASCII and cannot be
  combined with `wif.enabled`; durations above 2^31-1 ms are rejected.
- WIF: the Azure IMDS audience must be `api://<client-id>`; `expires_in` must be a number;
  tokens and session tokens must be visible ASCII; `dev-credentials.json` is not read through a
  symbolic link and its entries match the endpoint's scheme as well as host and port.
- `@westyx-nexus/wif-aws-nodejs`: the AWS China partition (`cn-*`) is refused - Nexus does not
  accept its STS host; `region` is validated; `imdsBaseUrl` is no longer an option.
- `@westyx-nexus/openfeature-provider-nodejs`: `@openfeature/server-sdk` (`^1.23.0`) is a peer
  dependency - install it beside the provider; an object resolution holding an integer beyond
  2^53 returns `TYPE_MISMATCH`; object values are returned as copies.
- `@westyx-nexus/sdk-nestjs`: requires NestJS `>=11`; `NEXUS_MODULE_OPTIONS` is no longer exported.
- File-type secrets have random file names.
- The type declarations rely on `@types/node`.

### Added

- `{ signal }` on `create`, `refresh`, `evaluateFlags`, `evaluateAB` and the secret writes;
  `Symbol.asyncDispose` (`await using`).
- `client.onChange(listener)`, returning its unsubscribe function.
- `client.haltReason`, `NexusTenantDeletedError`, `NexusResponseMalformedError`,
  `NexusRateLimitedError.retryAfterMs`.
- The `X-Nexus-SDK: nodejs/<version>` header on every request and on the stream handshake.
- OpenFeature: the provider emits `ConfigurationChanged` when the snapshot changes and
  implements `onClose`.
- Node's built-in env proxy (`NODE_USE_ENV_PROXY=1` / `--use-env-proxy`) is followed for
  requests to Nexus.

### Changed

- Every request has an end-to-end deadline; `http://[::1]` endpoints work; TLS 1.2 is the floor.
- The stream resets its backoff only after staying up 30 s, jitters its reconnects, honours a
  `503` `Retry-After`, and limits SSE size per line.
- `auth_expiring` replaces the WIF session and reopens the stream on it; a WIF `401` renews the
  session and retries once.
- Cloud metadata requests never use a proxy and have one deadline over connect and read.
- `close()` resolves for every caller only after the teardown, including file removal.
- OpenFeature: targeted results are memoised per targeting key and attribute set, cleared when the
  snapshot changes; quarantine and billing refusals start holds.

### Fixed

- A refresh requested during a background sync waits for a sync that starts after it.
- A file-type secret path is never handed out after it was removed; a failed write leaves no file.
- A refusal inside the token exchange (lockdown, deleted tenant, switched-off environment) is no
  longer hidden by the session the client still holds.
- A failure while opening the stream can no longer surface as an unhandled rejection.
- Error messages and the default logger strip control characters and never echo endpoint
  credentials, query strings or API-key material beyond the `wxs_`/`wxp_`/`wxm_` prefix.

## [0.20.1] - 2026-11-19

- **Stream observer on `423 service_locked`:** calls `onDisconnected(new NexusServiceLockedError('stream'))` after `onFallback(FALLBACK_REASON_SERVICE_LOCKED)` when the SSE stream exits on `423`.

## [0.20.0] - 2026-11-19

- **HTTP 423 `service_locked`:** adds `NexusServiceLockedError`, `SERVICE_LOCKED_CODE`, and `FALLBACK_REASON_SERVICE_LOCKED`; stops SSE reconnects immediately and halts background sync retries until an explicit sync succeeds.
- **OpenFeature provider:** suppresses repeated `evaluate-ab` requests while the service is locked down, serving the cached snapshot as `STALE`.

## v0.19.1 - 2026-11-12

### Fixed

- The OpenFeature provider stops calling `evaluateAB` while the environment is switched off: a
  `NexusEnvironmentDisabledError` serves the snapshot as `STALE`, logs one warning, and holds every
  further targeted request - for any identity - for the `addonSuppressionMs` window; a successful
  evaluation clears it. It sent a request for every new identity.

### Changed

- CI runs Node 22.23.5, 24.22.3 and 26.13.1, the 2026-11-10 security patches.
- The OpenFeature provider, `@westyx-nexus/sdk-nestjs` and `@westyx-nexus/wif-aws-nodejs` require the SDK `>=0.19.1`.

## v0.19.0 - 2026-11-11

### Breaking

- `wif.exchangePayload` resolves to an `ExchangeCredential` - `{ kind: 'oidc', token }` or
  `{ kind: 'aws_iam', headers, body }` - and the SDK writes the token-exchange body. A value of
  any other shape throws `NexusWIFNotConfiguredError` before a request is sent.
  `@westyx-nexus/wif-aws-nodejs`: `signAwsIamPayload` returns the `aws_iam` credential instead of
  a JSON string; `awsIamExchangePayload()` is used unchanged.
- A status no specific error describes throws `NexusApiError` (with `status`, `code` and
  `operation`) instead of a plain `NexusError`; the message reads `<operation>: HTTP <status>`.

### Added

- `NexusEnvironmentDisabledError` for `403 {"error":"environment_disabled"}`. The cache keeps
  serving; the background refresh waits five minutes between attempts and the stream falls back
  with `FALLBACK_REASON_ENVIRONMENT_DISABLED` without counting a transport failure. The first
  successful sync clears it.
- The startup summary: `nexus: client loaded` at `info`, naming the configs, secrets and flags the
  first sync delivered - never a value. `WESTYX_NEXUS_LOG_STARTUP=1` writes it to standard error
  on a client without a `logger`.
- Without a `logger`, `debug` and `info` records go to `util.debuglog('westyx-nexus')`
  (`NODE_DEBUG=westyx-nexus`).
- `LOG_STARTUP_ENV`, `DEBUG_SECTION`, `ExchangeCredential`.

### Fixed

- The safety-net poll returns to `ttl` when the stream disconnects or falls back; it stayed at
  60 seconds once the stream had connected.
- `streamStatus` / `streamConnected` report `disconnected` as soon as a connected stream ends.
- The first retry after the stream's cooldown waits 1 s, not the backoff left from before it.
- `NexusSessionExpiredError` is thrown when the WIF session has expired and its refresh fails,
  with the refresh error as `cause`. A failed refresh while the session is still valid no longer
  fails the request: the session is used until it expires. A credential that is gone fails
  closed at once.
- Dev tooling advisories: vitest 4.1.12 (GHSA-qxg6-89mg-rqv8, GHSA-xp26-3454-mjgp) and minimatch
  11 through an override (GHSA-g3hv-75wg-m249). The published packages are unaffected.

### Changed

- Every package is tested on Node 22, 24 and 26; the CI images are pinned to patch tags.
- The README is a landing page; the documentation lives on docs.westyx.dev and the wiki.
- `@westyx-nexus/openfeature-provider-nodejs`, `@westyx-nexus/wif-aws-nodejs` and
  `@westyx-nexus/sdk-nestjs` release `0.19.0` and require `@westyx-nexus/sdk-nodejs >=0.19.0`.

## v0.18.0 - 2026-10-04

### Added

- `client.getSyncErrors()` returns what the last sync reported it did not deliver
  (`secret_not_set`, `config_unresolved_secret`), as `SyncError` entries. Each
  omission is logged as a warning the first time it appears.
- `NexusConfig.logSyncErrors` (default `true`) turns those log lines off.

### Changed

- `@westyx-nexus/openfeature-provider-nodejs`, `@westyx-nexus/wif-aws-nodejs` and
  `@westyx-nexus/sdk-nestjs` release `0.18.0` and require
  `@westyx-nexus/sdk-nodejs >=0.18.0`.

## v0.17.0 - 2026-09-29

### Added

- `endpoint` is optional: when it is omitted, the client reads
  `WESTYX_SERVICE_ENDPOINT`. The config field still wins when both are set.

### Changed

- `@westyx-nexus/openfeature-provider-nodejs`, `@westyx-nexus/wif-aws-nodejs` and
  `@westyx-nexus/sdk-nestjs` release `0.17.0` and require
  `@westyx-nexus/sdk-nodejs >=0.17.0`.

## v0.16.1 - 2026-09-27

### Fixed

- **A service with no configs or no feature flags no longer throws.** `/v1/sync`
  omits `configs`, `secrets` and `flags` entirely when the service has none, and
  the client now normalises the payload before caching it, so reads return the
  absent-value result instead of failing. Affects `create()`, `getConfig`,
  `getConfigRaw`, `getFlag`, `hasFlag`, `getAllConfigs` and `getAllFlags`.

### Changed

- `@westyx-nexus/openfeature-provider-nodejs`, `@westyx-nexus/wif-aws-nodejs` and
  `@westyx-nexus/sdk-nestjs` release `0.16.1` and require
  `@westyx-nexus/sdk-nodejs >=0.16.1`, so none of them can resolve an SDK
  without the fix above.

## v0.16.0 - 2026-08-27

### Fixed

- **A consumer `logger` whose method throws no longer fails an SDK operation.**
  Every internal log call is contained, so a logging sink that raises - a full
  disk, a down syslog target - is dropped and the read, refresh, or `create()`
  that logged continues. The stream observer was already contained; this extends
  the same guarantee to the logger. The WIF credential source is deliberately not
  affected - it is on the auth path and still surfaces its error.

## v0.15.0 - 2026-08-12

Correctness fixes found by an audit of all four packages. No API removals; the two
behavioural changes are described below.

### Added

- **(type-only) `KeyType`** is exported - `'sk' | 'pk' | ''`, the type `client.keyType`
  already returned.

### Fixed

- **`instanceof` now holds across the package's ESM and CommonJS builds.** One
  process can hold both - an application importing the SDK and a dependency
  requiring it - and an error raised through one build is now recognised by the
  classes of the other, for `NexusError` and every subclass. If you have been
  matching on `err.name` or `err.constructor.name` to work around this, the
  documented `instanceof` form works. Consumer subclasses of an SDK error keep
  ordinary semantics.
- **The service identity the SDK signs now carries a non-default port.**
  `ExchangeContext.serverId` is the endpoint's `host` rather than its `hostname`,
  matching the `Host` header the request is sent with, which is what the backend
  validates `X-Nexus-Server-ID` against. This affects deployments not listening on
  the scheme's default port: `aws_iam` authentication via
  `@westyx-nexus/wif-aws-nodejs` works on them, and a `developer` credential issued
  for one local service is no longer selected for another on the same host. A
  default port (`:443` on https, `:80` on http) still matches an endpoint written
  without one.
- **File-type secrets are materialised without blocking the event loop.** The write
  runs on the asynchronous filesystem API; the process-exit cleanup remains
  synchronous, as an `exit` handler must be.
- **The public-key guard honours the backend's classification, not only the key's
  prefix.** `getSecret`, `getSecretFilePath` and the three write methods throw
  `NexusPublicKeyError` when the snapshot reports `key_type: 'pk'`, whatever prefix
  the key carries; previously only a `wxp_` prefix was recognised. A public key that
  does not carry that prefix - a legacy one, for instance - now fails locally with
  the actionable error instead of relying on the server to refuse. The
  `NexusPublicKeyError` message no longer names a prefix.

### Changed

- **The three sub-packages require `@westyx-nexus/sdk-nodejs >=0.15.0`.** All four
  packages publish from one tag; the floor now names that version, and CI asserts
  it. `@westyx-nexus/wif-aws-nodejs` in particular signs a value whose shape this
  release changes.
- **`@westyx-nexus/sdk-nestjs` declares `"sideEffects": false`**, matching the other
  three packages, so bundlers can drop unused exports.

## v0.14.0 - 2026-08-10

The `developer` workload-identity provider, and a provider vocabulary that narrows.
Almost everything here is type-only with no runtime change: if your build is green
after upgrading, there is nothing to do. Each entry below says which it is.

### Added

- **(runtime) The `developer` provider.** A session issued by `westyx dev setup` and
  stored in `dev-credentials.json` is used as the `Authorization: Bearer` value
  directly - there is **no token exchange** on this path, because the CLI already
  performed it. Select it with `provider: 'developer'`, or let auto-detection find it:
  it is probed last, after every cloud provider, so a workload's own credential always
  wins on a real cloud host.

  ```ts
  const client = await NexusClient.create({
    endpoint: 'https://your-service.nexus.westyx.cloud',
    wif: { enabled: true }, // auto-detect reaches `developer` on a laptop
  });
  ```

  The file lives at `$XDG_CONFIG_HOME/westyx/dev-credentials.json` (Linux, falling
  back to `~/.config`), `~/Library/Application Support/westyx/…` (macOS) and
  `%AppData%\westyx\…` (Windows). `$WESTYX_DEV_TOKEN` overrides the file. The source
  re-reads its input on every session refresh, so re-running `westyx dev setup` in
  another terminal repairs a running process without a restart. A credential that is
  gone, expired, or too close to expiry to be refreshed fails with a message naming
  the service and the command to run.
- **(type-only) `WIF_PROVIDERS`**, the single definition every provider name derives
  from, plus `WIFProviderDeveloper`. `Object.values(WIF_PROVIDERS)` is a runtime list
  of the valid names.
- **(type-only) `WIFProviderReported`, `WIFCredential`, `SessionSourceFunc` and
  `IssuedSession`** are exported.

### Changed

- **(type-only) The provider constants no longer widen.** Each was annotated
  `: WIFProvider`, which gave it the whole union rather than its own literal, so a
  `switch` over one narrowed nothing. They are now re-derived from `WIF_PROVIDERS`
  and carry their literal types, which makes the resolver exhaustiveness-checked: a
  provider added without a matching `case` fails the build. Runtime-identical - each
  constant still holds the same string, and
  `const p: WIFProvider = WIFProviderAuto` still compiles.
- **(type-only, breaking) `provider: 'custom'` is a compile error.** `'custom'` is the
  label the SDK *reports* when you supply `exchangePayload` or `tokenSource`; it was
  never a selector, and selecting it threw at runtime. Code that hits this error was
  already failing when it ran.
- **(type-only) `Session.wifProvider` and the resolver's reported provider are
  `WIFProviderReported`**, which admits `'custom'` and an open `(string & {})` arm,
  because the value can come from the server's `wif_provider` field and a pinned SDK
  cannot enumerate what a newer server knows.
- **(type-only) `provider: 'aws_iam'` is marked `@deprecated`**, as is
  `WIFProviderAWSIAM`. Both still resolve and still throw the message naming
  `@westyx-nexus/wif-aws-nodejs`; only the editor strikethrough is new.
- **(internal) `resolveWIFExchangeSource` is now `resolveWIFCredential`** and takes an
  options object. It was never exported from the package entry point, so no consumer
  can have been calling it; the line is here for anyone who greps the old name.

### Fixed

- **(runtime) `provider: 'aws_iam'` combined with a `tokenSource` no longer sends a
  bearer token.** The combination resolved to `{"oidc_token": …}`, authenticating with
  a credential the caller had not selected and signing no STS request. It now throws
  the same message that `provider: 'aws_iam'` alone throws, naming the package that
  provides that path. An `exchangePayload` still takes precedence over both, which is
  the documented migration.
- **(runtime) A client no longer prints its credentials.** `console.log(client)` and
  `util.inspect(client)` rendered the API key, and `util.inspect(client, { depth: null })`
  rendered every cached secret value as well, because TypeScript's `private` is erased
  at compile time and left the fields enumerable. The credential-bearing fields are now
  ECMAScript `#private`, which no formatter can reach, and the client renders a
  redacted summary - endpoint, key type, provider, and counts. If your logs may have
  captured a key this way, rotate it.

## Migrating to v0.14.0

- Replace `provider: 'custom'` with the override you actually meant:
  `tokenSource` for a bearer OIDC token, `exchangePayload` for anything else. The SDK
  reports `'custom'` for both.
- If a configuration names `provider: 'aws_iam'` **and** a `tokenSource`, it was taking
  the bearer path. Install `@westyx-nexus/wif-aws-nodejs` and pass
  `exchangePayload: awsIamExchangePayload()`, or drop whichever of the two you did not
  intend.
- Reading a provider constant into an explicitly `WIFProvider`-typed variable still
  works. Reading one into a variable annotated with a *narrower* literal type that is
  not its own will now fail, because the constant carries its literal rather than the
  union.

**Why a const object rather than a TypeScript `enum`**, since the question will come
up: an `enum` is not erasable syntax, so Node's own type stripping rejects it
(`ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`) and `tsc --erasableSyntaxOnly` reports `TS1294`;
a non-`const` enum is also a runtime value, which a zero-dependency core that ships
both ESM and CommonJS builds does not want to carry twice. `const enum` does not
rescue it either: an ambient one - what a consumer reading the published `.d.ts` gets -
is `TS2748` under `isolatedModules`, and a local one cannot be inlined by an isolated
transpiler, so it degrades back into a runtime enum. Enum members are also nominally
typed, which would reject the plain string literals this package's JavaScript
consumers pass.

## v0.13.0 - 2026-08-06

A numeric-exactness fix in the OpenFeature provider. The core SDK, the NestJS
module and the AWS IAM provider are unchanged apart from the version.

### Changed

- **An object or array evaluation carries an integer beyond `Number.MAX_SAFE_INTEGER`
  as its exact decimal string.** The client decodes such an integer losslessly as a
  `bigint`, and OpenFeature's `JsonValue` has no `bigint` member, so a resolved value
  holding one threw from `JSON.stringify`. Inside a composite resolution the field is
  now the string of its digits - at any depth, in objects and arrays alike; parse it
  with `BigInt(value)` where the magnitude matters. Everything else is untouched:
  ordinary numbers stay numbers, and a config without such an integer resolves to the
  identical object as before. The scalar number resolution still answers
  `TYPE_MISMATCH` for the same value, deliberately - there the caller asked for a
  `number` and cannot have one exactly, while the object exists and failing the whole
  structure over one field would lose the rest of it.

## v0.12.0 - 2026-07-31

Suite-wide aligned minor. The OpenFeature provider gains per-user targeting; the core
SDK, the NestJS module and the AWS IAM provider are unchanged apart from the version.

### Added

- **`@westyx-nexus/openfeature-provider-nodejs` resolves boolean flags per user.** An
  `EvaluationContext` carrying a `targetingKey` now selects an evaluation through the
  Nexus AB Testing add-on, so the flag's rollout percentage and cohort rules apply to
  that identity. A context without a targeting key resolves from the synced snapshot
  exactly as before.

  ```ts
  const enabled = await OpenFeature.getClient().getBooleanValue('dark-mode', false, {
    targetingKey: 'user-1234',
    plan: 'pro',
  });
  ```

  One request covers every flag the snapshot knows for that user, so reading five flags
  while handling a request costs one round trip. Results are memoised per user and flag
  for 30 seconds and concurrent evaluations for one user coalesce into a single request.
  New reasons: `TARGETING_MATCH` for a fresh evaluation, `CACHED` for a memo hit,
  `STALE` when a targeted request failed and the snapshot value was served instead.

  Non-boolean resolutions are unaffected - string, number and object values come from
  configs, which have no per-user dimension.
- **`NexusProvider` accepts options**: `targetingTtlMs` (default 30 000),
  `maxTargetingKeys` (default 10 000) and `addonSuppressionMs` (default 300 000). Each
  is validated at construction, naming the option and the value.
- The provider populates `variant` with the string form of the resolved value for
  boolean, string and number resolutions, matching the rest of the SDK suite.

### Changed

- A `targetingKey` in the evaluation context is no longer ignored. If you were passing
  one while expecting uniform evaluation, omit it. Non-string context fields are left
  out of the targeting attributes and reported through the OpenFeature logger at debug
  level, because the backend's cohort matcher compares string values only.

## v0.11.0 - 2026-07-28

Suite-wide aligned minor. Four packages now ship from this repository: the core SDK,
the OpenFeature provider, the new AWS IAM Workload Identity provider, and the new
NestJS module.

### Breaking

- **The `aws_iam` provider moved to `@westyx-nexus/wif-aws-nodejs`** and is selected
  through `wif.exchangePayload` rather than `wif.provider`. Signing an STS request
  requires the AWS SDK, so while the signer lived in the core package every consumer
  installed and loaded the whole AWS credential chain - 34 packages and 14 MB - even
  when running nowhere near AWS. A core-only consumer now installs one package and
  544 KB. Migration:

  ```sh
  npm install @westyx-nexus/wif-aws-nodejs
  ```

  ```ts
  import { awsIamExchangePayload } from '@westyx-nexus/wif-aws-nodejs';

  const client = await NexusClient.create({
    endpoint,
    wif: { enabled: true, exchangePayload: awsIamExchangePayload() },
  });
  ```

  `provider: 'aws_iam'` now throws an error naming the package and the replacement.
  `wif.awsRegion` moved to the new package's `awsIamExchangePayload({ region })`.
- **`NexusConfig.logger` is a structured, four-level interface** - `debug`, `info`,
  `warn`, `error`, each taking `(message, fields?)` - replacing the single
  `error(message, err?)`. Values travel as fields rather than interpolated into the
  message, so an aggregator can group and query on them. Adapters for pino, winston,
  and `console` are three lines each; see the README.
- **Config integers larger than 2^53 are returned as `bigint`.** `JSON.parse` decodes
  every JSON number into a double, whose 53-bit mantissa cannot hold them: an id, an
  amount in minor units, or a nanosecond timestamp came back as a different number.
  A value a `number` can hold exactly is still a `number`, so only the values that
  were previously inexact change type. New `getConfigRaw(key)` returns the exact JSON
  text. Check any code that does arithmetic on a config value known to exceed 2^53.
- **`ttl`, `sseReconnectCooldown`, `streamIdleTimeout`, `connectTimeout` and
  `requestTimeout` are validated in `NexusClient.create`** and rejected with
  `NexusConfigError` naming the option, the offending value, and for an array the
  index at fault. Values that were previously coerced now fail fast: `ttl` must be at
  least 1 000 ms, and every cooldown entry at least one minute.
- **The OpenFeature provider reports `TYPE_MISMATCH` instead of coercing.**
  `resolveNumberEvaluation` previously fell back to `Number(raw)`, and `Number(true)`
  is 1 while `Number("")` and `Number([])` are both 0 - so a boolean or an empty
  string resolved to a `STATIC` zero. A numeric string such as `'42'` is also
  rejected now; store numbers as JSON numbers.

### Added

- **`@westyx-nexus/sdk-nestjs`** - `NexusModule.forRoot(...)` and
  `NexusModule.forRootAsync(...)` register `NexusClient` as an injectable singleton.
  The provider factory performs the initial sync, so a module that has finished
  initialising cannot hand out a half-ready client; teardown closes the client, which
  disconnects the SSE stream and releases the secret files. NestJS's `Logger` is
  bridged into the SDK's logger by default.
- **Dual ESM + CommonJS output**, with an `exports` map carrying per-condition type
  declarations. `import` and `require` both work.
- `getConfigRaw(key)`, `hasFlag(key)` (distinguishes an absent flag from one that is
  off), `refresh()` (an explicit cache refresh), `streamConnected`, and the
  `streamIdleTimeout` / `connectTimeout` / `requestTimeout` options.
- New errors: `NexusConfigError`, `NexusResponseTooLargeError`, `NexusTimeoutError`,
  `NexusClientClosedError`.

### Fixed

- **A throwing observer callback terminated the process.** The observer is invoked
  from inside an `EventEmitter` data handler on the SSE response, where nothing on the
  stack catches a throw, so an uncaught exception ended the application rather than
  degrading the stream. Every call now routes through one guard that reports the hook
  name and the stack through the logger and carries on.
- **Non-ASCII secret and config values could be corrupted.** The response body was
  accumulated by appending each `Buffer` to a string, which decodes every chunk
  independently, so a UTF-8 sequence split across a TCP chunk boundary became
  replacement characters in a document that still parsed. If any of your secrets or
  config values contain non-ASCII characters, re-read them after upgrading.
- **A single HTTP 402 ended background refresh for the lifetime of the process.** The
  billing early-return skipped the only code path that could clear the flag, and no
  public method could re-attempt. Refresh is now throttled to one attempt every five
  minutes while overdue and clears on any success, so settling the invoice restores
  service without a restart.
- **A stalled SSE connection was reported as healthy indefinitely.** There was no
  read deadline of any kind, so a connection reaped by a load balancer or held open by
  a wedged server was indistinguishable from a working one. An idle deadline
  (`streamIdleTimeout`, default 90 s) now resets on every line, keepalive comments
  included, and firing it runs the reconnect path.
- **A connect to an unreachable address was bounded by nothing.** `request.setTimeout`
  is a socket-inactivity deadline armed only once the socket is connected;
  `connectTimeout` (default 10 s) covers DNS, TCP, and the TLS handshake.
- `sseReconnectCooldown: []` produced an undefined delay, which `setTimeout` treats as
  zero, turning the fallback path into a reconnect loop; a wrong type threw from inside
  an SSE response handler. `ttl: 0` passed the `??` default and produced a zero-delay
  poll loop. All are rejected at construction now.
- Syncs are serialised and coalesced: at most one runs at a time and at most one is
  queued behind it, so an event burst no longer starts one request per event, and two
  responses can no longer apply out of order.
- `close()` is final. An in-flight sync's `finally` used to re-arm the poll timer after
  the close, so the loop outlived it; a closed client now rejects work that needs the
  resources it has released, while reads keep serving the last snapshot.
- A failed `NexusClient.create()` no longer leaves its private temp directory behind.
- File-type secrets are created exclusively, with `O_NOFOLLOW` and the mode applied at
  creation. Node applies `mode` only when the call creates the file, so a leftover at
  the target path would otherwise have kept its own permissions; a symlink planted
  there is removed rather than followed. The containing directory was already
  per-instance and `0700`.
- One status-to-error mapping is shared by every endpoint. A quarantine 429 is
  recognised on the write and evaluation paths too, not only on sync.
- A response larger than the ceiling fails with `NexusResponseTooLargeError` instead of
  being truncated and handed to `JSON.parse` as a syntax error.
- The SDK owns its connection pools instead of using `http.globalAgent`, whose settings
  are whatever the application or an unrelated library set process-wide. Request
  sockets expire while idle so a DNS change is observed; the stream pool does not, since
  a healthy stream is idle by design.
- The explicit `Host` header, which dropped the port, is gone - Node derives it
  correctly, including the port when it is not the scheme's default.
- The SSE parser accepts CR, LF, and CRLF line terminators, as the grammar allows.
- Two overlapping stream errors no longer leave an orphaned reconnect timer.
- `sts.<region>.amazonaws.com` was assumed for every region, so the AWS China
  partition (`cn-north-1`, `cn-northwest-1`) never resolved. Now
  `sts.<region>.amazonaws.com.cn` there.
- `NexusError.cause` is set through the standard `Error` option, so it is absent rather
  than `undefined` when no cause was supplied.
- The OpenFeature provider no longer rebuilds the entire flag map on every boolean
  evaluation, and declares `runsOn: 'server'`.

### Tooling

- eslint 10 with `typescript-eslint` `strictTypeChecked`, and the type-checker now
  includes the test files. Neither existed before.
- CI runs a Node 22 / 24 / 26 matrix (the range `engines` advertises), coverage,
  `attw` and `publint` on every manifest, ESM and CommonJS consumption fixtures against
  the built output, a guard asserting the core declares zero runtime dependencies, and
  test jobs for all three sub-packages.
- 81 -> 262 tests. semgrep 0 findings, `trivy fs` 0, `npm audit` 0.

## v0.10.0 - 2026-07-05

### Changed
- Version alignment across the Westyx Nexus SDK suite.

## v0.9.0 - 2026-07-03

### Added
- `aws_iam` WIF provider (AWS IAM Caller Identity): authenticates non-EKS AWS compute (ECS/Fargate, Lambda, plain EC2) that has IAM credentials but no OIDC token. The SDK SigV4-signs an STS `GetCallerIdentity` request (never sent to AWS) and posts it to `/v1/auth/token-exchange`; Nexus replays it against a pinned STS endpoint to prove the IAM role. The signed `X-Nexus-Server-ID` header is the service's own endpoint host, so a captured request is valid for that one service only. Never auto-detected - select `provider: 'aws_iam'` explicitly. New exports: `WIFProviderAWSIAM`; new config field `wif.awsRegion` (optional - defaults to the standard AWS region chain with an EC2 IMDSv2 fallback). New dependencies: `@smithy/signature-v4`, `@smithy/protocol-http`, `@smithy/types`, `@smithy/node-config-provider`, `@smithy/config-resolver`, `@aws-crypto/sha256-js`, `@aws-sdk/credential-provider-node`.
- WIF test suite: per-provider token sources against local mock metadata servers, auto-detect precedence, the Azure IMDS audience guard, the `aws_iam` payload shape plus full-equality SigV4 known-answer vectors, https enforcement, and session expiry/refresh (fake clock).

### Security
- `NexusClient.create` now rejects non-`https` endpoints; plain `http` is allowed only for loopback (`localhost`, `127.0.0.0/8`, `::1`). A cleartext endpoint would leak the API key, OIDC token, and session JWT.
- Azure WIF now prefers the AKS Workload Identity projected token file (`$AZURE_FEDERATED_TOKEN_FILE`) before IMDS, and the IMDS path refuses the generic default audience with an actionable error naming the app registration's `api://<client-id>` Application ID URI (F-1A).
- WIF auto-detection probes real credential material instead of trusting env vars: it stats the Kubernetes / AWS IRSA / Azure federated token files (a stale `AWS_WEB_IDENTITY_TOKEN_FILE` no longer selects `aws`) and live-probes the GCP metadata server and Azure IMDS with a 1 s timeout (F-3D). Detection order: k8s file, AWS IRSA file, Azure federated file, GCP probe, Azure IMDS probe.

### Fixed
- `setSecret` / `deleteSecret` / `deleteSecretVersion` now transparently refresh an expired WIF session before the call (previously they sent a stale bearer token and got a 401; read and evaluate paths were already correct).

## v0.8.0 - 2026-06-16

### Fixed
- `getConfig()` return type changed from `string | undefined` to `unknown` to correctly reflect JSON-typed config values from the backend (numbers, booleans, objects, arrays were previously always typed as string).
- `getAllConfigs()` return type changed from `Record<string, string>` to `Record<string, unknown>` to match.
- `ConfigEntry.value` type changed from `string` to `unknown` in the exported `ConfigEntry` interface.

### Added
- `@westyx-nexus/openfeature-provider-nodejs` sub-package: OpenFeature Server SDK provider wrapping an existing NexusClient. Resolves boolean flags via `getAllFlags()`, string/number/object configs via `getConfig()`. Returns `FLAG_NOT_FOUND` for missing keys and `TYPE_MISMATCH` on type errors.

## [v0.5.1] - 2026-06-03

### Security
- Response body removed from all exception messages (sync errors, evaluateAB, WIF token exchange) to prevent credential leakage to telemetry.
- `NexusSecretNotFoundError` message truncates the secret key name to 128 characters.
- Temp file paths for `file`-type secrets now hash both the key name and value with SHA-256; the key name is no longer visible on the filesystem.
- IMDS and SSE stream response bodies capped at 64 KiB to prevent unbounded accumulation.
- WIF token file content is now trimmed before use, preventing trailing-newline mismatches.
- Quarantine body capped at 4 096 bytes before JSON parse.

### Added
- `NexusConfig.logger` - optional logger interface for SDK diagnostic output. When unset, unexpected background errors are emitted as Node.js process warnings via `process.emitWarning`.
- `getTrackedKeys()` and `remove()` methods on `FileSecretManager` for stale-file cleanup.

### Fixed
- Background sync (`_sync`) now logs unexpected errors instead of swallowing them silently. Billing and quarantine halts are suppressed as designed.
- `_triggerSessionRefresh` errors now logged (previously silently swallowed).
- Stale `file`-type secret temp files are removed on each sync when the key is no longer in the snapshot.
- `_rawRequest` response body accumulation capped at 1 MB to prevent excessive memory use from unexpectedly large error responses.
- `_rawRequest` now sets an explicit `Host` header (Double-Gate requirement; was auto-set by Node.js, now consistent with all other SDKs).
- `_rawRequest` 30-second request timeout added; requests that receive no response will now fail instead of hanging indefinitely.
- `FileSecretManager.cleanup()` now removes the per-instance temp directory recursively.
- Temp directory is per-instance (`mkdtempSync`) to prevent cleanup interference between multiple `NexusClient` instances on the same machine.
- SSE line buffer overflow now reconnects with backoff instead of silently dropping data.

### CI
- Test stage added; `vitest run` now executes on every MR push and `main` branch push.
- Trigger regex hardened with `$` end anchor.
- `publish:npm` restricted to semver tags on `origin/main` via `git merge-base` check.
- `.npmrc` credentials written to `/tmp` to prevent inclusion in CI artifacts.

### Changed
- Node.js minimum version bumped from `>=18` to `>=22` (Node 18 and 20 are EOL).
- `@types/node` devDependency bumped to `^22.0.0`.

### Breaking changes
- `engines.node` minimum is now `>=22`. Applications running Node.js 18 or 20 must upgrade.

## [v0.5.0] - 2026-06-01

### Added
- `setSecret(key, value)`: creates or updates a secret. Accepts SK keys only; throws `NexusPublicKeyError` for PK keys. `POST /v1/secrets` with `{key, value, type: "text"}`, responds 201.
- `deleteSecret(key)`: deletes all versions of a secret. SK key only. `DELETE /v1/secrets/:key`, responds 200.
- `deleteSecretVersion(key, version)`: deletes a specific version of a secret. SK key only. `DELETE /v1/secrets/:key?version=N`, responds 200.
- `NexusRateLimitedError`: thrown on 429 responses from write endpoints.
- vitest added as devDependency; `test` script wired to `vitest run` in package.json.

## [v0.4.0] - 2026-05-28

### Added
- `NexusQuarantinedError`: thrown when server returns 429 with quarantine body (`{"error":"quarantined"}`)
- `NexusAbAddonNotAvailableError`: thrown when `evaluateAB` returns 403 (A/B addon not available for current plan)
- `onQuarantined?: (reason: string, expiresAt: Date) => void` callback on stream observer

### Changed
- Path prefix updated from `/api/v1/` to `/v1/` for all endpoints (sync, stream, token-exchange, evaluate-ab)
- Stream: on quarantine 429, SDK sleeps until `expiresAt` then reconnects without incrementing failure counter
- Sync: quarantine guard prevents background refresh until `expiresAt` elapses

### Removed
- `is_public` field removed from `ConfigEntry` type (backend dropped this field)

## [v0.3.1] - 2026-05-13

### Added
- The SSE stream now honors the `Retry-After` header on 429 responses: when the header is present and parseable, the SDK waits the indicated duration (clamped to 5–300 seconds), emits `onFallback(FALLBACK_REASON_RATE_LIMITED)`, and reconnects automatically without incrementing the transport-failure counter.
- When the 429 response has no parseable `Retry-After` header, the historical terminate-on-429 + TTL-polling fallback behaviour is preserved.

### Note
- This release also rolls up the AB testing batch evaluation and file-type secret features that were already present in source since v0.1.0 but never tagged. The v0.3.0 tag was intentionally skipped; v0.3.1 brings the npm release in line with the other backend SDKs at the same minor version.

## [v0.2.0]

- Workload identity (WIF), observer hooks, 402 billing, service kind.

## [v0.1.0]

- Initial Node.js SDK release.
