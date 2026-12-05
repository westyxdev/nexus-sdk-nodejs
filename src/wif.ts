import * as fs from 'node:fs';
import { readBoundedFile } from './bounded-file';
import { devCredentialsPath } from './devcreds';
import {
  developerMessage,
  developerSessionSource,
  findDeveloperEntry,
  hasDevTokenEnv,
} from './developer';
import {
  NexusWIFNotConfiguredError,
} from './errors';
import type { NexusLogger } from './logger';
import type { IssuedSession } from './session';
import { MetadataTimeoutError, metadataHttpRequest, type MetadataResponse } from './metadata';
import {
  AZURE_AUDIENCE_PREFIX,
  AZURE_AUTHORITY_HOST_ENV,
  AZURE_CLIENT_ID_ENV,
  AZURE_TENANT_ID_ENV,
  azureEntraTokenSource,
  isValidAzureAPIAudience,
  validateAzureAuthorityHost,
  validateAzureClientId,
  validateAzureTenantId,
  type AzureEntraOptions,
} from './wif-azure-entra';

export { metadataHttpRequest, type MetadataResponse } from './metadata';

/**
 * Configures Workload Identity Federation. When `enabled` is true the SDK
 * exchanges a workload credential for a Nexus session JWT at
 * `POST /v1/auth/token-exchange` and uses Bearer auth instead of
 * `X-Nexus-API-Key`.
 *
 * When `WIFConfig` is undefined or `enabled` is false the SDK falls back to
 * the static API-key flow.
 */
export interface WIFConfig {
  /** Master switch. Default `false`. */
  readonly enabled: boolean;

  /**
   * Workload-identity provider name. One of:
   *
   * - `'kubernetes'` - read the projected service-account token from
   *   `/var/run/secrets/kubernetes.io/serviceaccount/token`.
   * - `'aws'` - read the IRSA token file at `$AWS_WEB_IDENTITY_TOKEN_FILE`.
   * - `'aws_iam'` - SigV4-sign an STS GetCallerIdentity request with the
   *   workload's AWS credentials and let Nexus replay it. This is the path
   *   for non-EKS AWS compute (ECS/Fargate, Lambda, plain EC2) which has IAM
   *   credentials but no OIDC token. The request is bound to the service by
   *   signing the endpoint host into `X-Nexus-Server-ID` - nothing to
   *   configure. Must be selected explicitly (never auto-detected:
   *   resolvable AWS credentials alone - e.g. a developer laptop with
   *   `~/.aws/credentials` - are too weak a signal).
   * - `'gcp'` - fetch an instance identity token from the GCE metadata server.
   * - `'azure'` - when `$AZURE_FEDERATED_TOKEN_FILE` is set (AKS Workload
   *   Identity), exchanges the projected token at Entra ID's v2.0 token
   *   endpoint for an Entra ID access token when `audience` starts with
   *   `"api://"` (using `$AZURE_CLIENT_ID`, `$AZURE_TENANT_ID` and
   *   `$AZURE_AUTHORITY_HOST`), or sends the projected token directly when
   *   `audience` is not an `api://` URI. Otherwise fetches a managed-identity
   *   token from the Azure IMDS endpoint, which requires an explicit
   *   `"api://<client-id>"` `audience`.
   * - `'developer'` - a session already issued by `westyx dev setup` and stored
   *   in `dev-credentials.json` (or supplied through `$WESTYX_DEV_TOKEN`). Used
   *   as the Bearer directly - there is no token exchange on this path. Probed
   *   last, after every cloud provider, so a real workload credential always
   *   wins.
   * - `'auto'` (default) - probe the environment in the order above and pick
   *   the first provider whose credential material is actually present:
   *   kubernetes, aws, azure, gcp, azure IMDS, developer.
   */
  readonly provider?: WIFProvider;

  /**
   * Optional override that returns an OIDC token. When set, takes precedence
   * over `provider`. Called once per session refresh, not per API call.
   */
  readonly tokenSource?: TokenSourceFunc;

  /**
   * Optional override that builds the entire token-exchange request body. Takes
   * precedence over both `tokenSource` and `provider`, and is the extension point
   * for credential types that are not a bearer OIDC token.
   *
   * The `aws_iam` provider is delivered this way, by the separate
   * `@westyx-nexus/wif-aws-nodejs` package:
   *
   * ```ts
   * import { awsIamExchangePayload } from '@westyx-nexus/wif-aws-nodejs';
   *
   * const client = await NexusClient.create({
   *   endpoint,
   *   wif: { enabled: true, exchangePayload: awsIamExchangePayload() },
   * });
   * ```
   *
   * The function receives the endpoint's host as `serverId`, so a provider that
   * needs to bind its credential to this one service - as `aws_iam` does, by
   * signing the host into `X-Nexus-Server-ID` - gets it without the caller
   * repeating the endpoint.
   */
  readonly exchangePayload?: ExchangePayloadFunc;

  /**
   * Audience claim requested from the workload-identity provider. Required
   * by the GCP metadata endpoint (defaults to `"westyx-nexus"` there). For
   * the Azure IMDS path this MUST be set explicitly to your app
   * registration's Application ID URI (`"api://<client-id>"`) - Azure AD
   * rejects the generic default, so the SDK refuses to send it. Kubernetes
   * and AWS projected tokens carry the audience configured in the pod spec -
   * this field is informational there.
   */
  readonly audience?: string;
}

/**
 * Every provider a `WIFConfig` may select. This object is the single definition:
 * the union type, the named constants and the runtime list of valid names all
 * derive from it, so a new member cannot leave one of them behind.
 */
export const WIF_PROVIDERS = {
  kubernetes: 'kubernetes',
  aws: 'aws',
  /**
   * @deprecated Ships as `@westyx-nexus/wif-aws-nodejs`. Install it and pass
   * `wif.exchangePayload: awsIamExchangePayload()` instead of `provider: 'aws_iam'`.
   */
  aws_iam: 'aws_iam',
  gcp: 'gcp',
  azure: 'azure',
  developer: 'developer',
  auto: 'auto',
} as const;

/** A provider a caller may select. `'custom'` is reported, never selected. */
export type WIFProvider = (typeof WIF_PROVIDERS)[keyof typeof WIF_PROVIDERS];

/** The label the resolver reports when the caller supplied their own credential. */
export const WIF_PROVIDER_CUSTOM = 'custom';

/**
 * The provider name the SDK reports - on the session and from the resolver. Wider
 * than `WIFProvider` on purpose: `'custom'` is reportable but not selectable, and
 * the value may come from the server's `wif_provider` field, which a pinned SDK
 * cannot enumerate. The `(string & {})` arm keeps the literals in autocomplete
 * where a bare `| string` would collapse the union.
 */
export type WIFProviderReported =
  | Exclude<WIFProvider, typeof WIF_PROVIDERS.auto>
  | typeof WIF_PROVIDER_CUSTOM
  | (string & {});

/**
 * The deprecated selector. Written as a literal rather than read off
 * `WIF_PROVIDERS`, so referencing it is not itself a deprecated access;
 * `satisfies` keeps it tied to the union, so removing the member breaks the
 * build. The resolver must still answer for it - that throw is the migration
 * signpost.
 */
const AWS_IAM_PROVIDER = 'aws_iam' as const satisfies WIFProvider;

export type TokenSourceFunc = () => Promise<string>;

export const WIFProviderKubernetes = WIF_PROVIDERS.kubernetes;
export const WIFProviderAWS = WIF_PROVIDERS.aws;
/**
 * @deprecated Ships as `@westyx-nexus/wif-aws-nodejs`. Install it and pass
 * `wif.exchangePayload: awsIamExchangePayload()` instead of `provider: 'aws_iam'`.
 */
export const WIFProviderAWSIAM = AWS_IAM_PROVIDER;
export const WIFProviderGCP = WIF_PROVIDERS.gcp;
export const WIFProviderAzure = WIF_PROVIDERS.azure;
export const WIFProviderDeveloper = WIF_PROVIDERS.developer;
export const WIFProviderAuto = WIF_PROVIDERS.auto;

export const DEFAULT_AUDIENCE = 'westyx-nexus';
const K8S_TOKEN_PATH          = '/var/run/secrets/kubernetes.io/serviceaccount/token';
const AWS_TOKEN_ENV           = 'AWS_WEB_IDENTITY_TOKEN_FILE';
const AZURE_FEDERATED_TOKEN_ENV = 'AZURE_FEDERATED_TOKEN_FILE';
const IMDS_TIMEOUT_MS         = 2_000;
const PROBE_TIMEOUT_MS        = 1_000;
/** A projected token is a JWT of a few KiB. */
const TOKEN_FILE_MAX_BYTES    = 65_536;

const GCP_IDENTITY_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity';
const GCP_PROBE_URL    =
  'http://metadata.google.internal/computeMetadata/v1/';
const AZURE_IDENTITY_URL =
  'http://169.254.169.254/metadata/identity/oauth2/token';
const AZURE_PROBE_URL    =
  'http://169.254.169.254/metadata/instance?api-version=2018-02-01';

/** Internal - response body from /v1/auth/token-exchange. */
export interface TokenExchangeResponse {
  session_token: string;
  token_type: string;
  expires_in: number;
  service_kind?: string;
  wif_provider?: string;
}

/**
 * What the SDK tells an exchange-payload producer about the request it is building
 * a credential for.
 */
export interface ExchangeContext {
  /**
   * The endpoint's host, including a non-default port - the same value the
   * request's `Host` header holds, which is what the backend matches against.
   */
  readonly serverId: string;
}

/**
 * What a workload proves its identity with at `POST /v1/auth/token-exchange`. The
 * SDK writes the request body from it, so a producer returns data, never JSON.
 */
export type ExchangeCredential =
  | {
      /** A workload OIDC token (Kubernetes, GitHub Actions, GitLab CI, Azure, GCP). */
      readonly kind: 'oidc';
      readonly token: string;
    }
  | {
      /** A SigV4-signed STS `GetCallerIdentity` request, which Nexus replays. */
      readonly kind: 'aws_iam';
      readonly headers: Readonly<Record<string, string>>;
      readonly body: string;
    };

/**
 * Produces the credential for one token exchange. Invoked once per session refresh,
 * so a signature-based credential is always freshly minted.
 */
export type ExchangePayloadFunc = (ctx: ExchangeContext) => Promise<ExchangeCredential>;

/**
 * The token-exchange request body for a credential. A value that is not one of the
 * `ExchangeCredential` shapes - possible from JavaScript, which has no types - is
 * rejected here rather than sent for the server to refuse with an opaque 400.
 */
export function exchangeRequestBody(credential: unknown): string {
  const c = credential as Partial<Record<string, unknown>> | null | undefined;
  if (c?.kind === 'oidc') {
    if (typeof c.token !== 'string' || c.token === '') {
      throw new NexusWIFNotConfiguredError('nexus: the WIF token source returned an empty token');
    }
    assertHeaderSafe(c.token, 'wif.exchangePayload returned a token');
    return JSON.stringify({ oidc_token: c.token });
  }
  if (c?.kind === 'aws_iam' && typeof c.body === 'string' && isStringRecord(c.headers)) {
    return JSON.stringify({
      provider: AWS_IAM_PROVIDER,
      aws_sts_request: { headers: c.headers, body: c.body },
    });
  }
  throw new NexusWIFNotConfiguredError(
    "nexus: wif.exchangePayload must resolve to { kind: 'oidc', token } or " +
      "{ kind: 'aws_iam', headers, body }",
  );
}

function isStringRecord(value: unknown): value is Record<string, string> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.values(value).every((v) => typeof v === 'string');
}

/**
 * Produces an already-issued Nexus session. Invoked once per session refresh,
 * exactly where `ExchangePayloadFunc` would be, so a source backed by a file picks
 * up a renewed credential without the process restarting.
 */
export type SessionSourceFunc = (ctx: ExchangeContext) => Promise<IssuedSession>;

/** A credential that must be exchanged at `POST /v1/auth/token-exchange`. */
export interface WIFExchangeCredential {
  readonly kind: 'exchange';
  readonly payload: ExchangePayloadFunc;
}

/** A credential that is already a Nexus session - no exchange takes place. */
export interface WIFSessionCredential {
  readonly kind: 'session';
  readonly session: SessionSourceFunc;
}

export type WIFCredential = WIFExchangeCredential | WIFSessionCredential;

function exchangeCredential(payload: ExchangePayloadFunc): WIFExchangeCredential {
  return { kind: 'exchange', payload };
}

function sessionCredential(session: SessionSourceFunc): WIFSessionCredential {
  return { kind: 'session', session };
}

/**
 * Adapts a `TokenSourceFunc` (which yields a raw OIDC token) into an
 * `ExchangePayloadFunc` that wraps it in the standard exchange body.
 */
export function oidcPayload(src: TokenSourceFunc): ExchangePayloadFunc {
  return async () => {
    const token = (await src()).trim();
    if (!token) {
      throw new NexusWIFNotConfiguredError('nexus: the WIF token source returned an empty token');
    }
    assertHeaderSafe(token, 'the WIF token source returned a token');
    return { kind: 'oidc', token };
  };
}

/**
 * Message for `provider: 'aws_iam'`, which now lives in its own package.
 *
 * Signing an STS request requires the AWS SDK, and while the signer lived in this
 * package every consumer installed and loaded the whole AWS credential chain -
 * seven packages - including services running nowhere near AWS. It moved out, and
 * is selected through `wif.exchangePayload` instead of `wif.provider`.
 */
const AWS_IAM_MOVED_MESSAGE =
  'nexus: the aws_iam provider now ships as @westyx-nexus/wif-aws-nodejs. ' +
  'Install it (npm i @westyx-nexus/wif-aws-nodejs) and pass its payload producer ' +
  'instead of provider: "aws_iam":\n' +
  "  import { awsIamExchangePayload } from '@westyx-nexus/wif-aws-nodejs';\n" +
  '  wif: { enabled: true, exchangePayload: awsIamExchangePayload() }';

/**
 * Compile-time exhaustiveness. A new `WIF_PROVIDERS` member with no matching
 * `case` fails the build here rather than reaching a caller as a runtime error.
 */
function assertNever(value: never): never {
  throw new NexusWIFNotConfiguredError(
    `nexus: unhandled WIF provider "${String(value)}" (valid: ${Object.values(WIF_PROVIDERS).join(', ')})`,
  );
}

/** Everything the resolver needs beyond the WIF config itself. */
export interface WIFResolveOptions {
  /** The endpoint's host. Selects the `developer` entry and reaches every producer. */
  readonly serverId: string;
  /** The endpoint's origin; a `developer` entry must match it, scheme included. */
  readonly endpointOrigin?: string;
  readonly logger: NexusLogger;
  readonly probes?: WIFProbeOptions;
}

/**
 * Resolves a `WIFConfig` to a concrete credential. Returns `[null, '']` when WIF
 * is not enabled. Throws `NexusWIFNotConfiguredError` when auto-detect finds no
 * usable provider.
 *
 * Called once at client construction; the returned credential is reused for every
 * session refresh.
 *
 * The reported label is `'custom'` on both override paths, because that is what
 * the caller supplied: `aws_iam` has its own branch here, so an override is never
 * a stand-in for a named provider, and reporting the named one would claim a
 * credential source the SDK did not use.
 */
export async function resolveWIFCredential(
  cfg: WIFConfig | undefined,
  opts: WIFResolveOptions,
): Promise<[WIFCredential | null, WIFProviderReported]> {
  if (cfg?.enabled !== true) return [null, ''];
  if (cfg.exchangePayload !== undefined) {
    return [exchangeCredential(cfg.exchangePayload), WIF_PROVIDER_CUSTOM];
  }
  // `aws_iam` answers before the token-source shortcut: it is a real selector
  // whose throw names the package that now provides it, and taking the bearer
  // path here would authenticate with a credential the caller did not choose.
  if (cfg.tokenSource !== undefined && cfg.provider !== AWS_IAM_PROVIDER) {
    return [exchangeCredential(oidcPayload(cfg.tokenSource)), WIF_PROVIDER_CUSTOM];
  }

  // An explicitly empty audience means "unset", not "request an empty audience".
  const audience =
    cfg.audience !== undefined && cfg.audience !== '' ? cfg.audience : DEFAULT_AUDIENCE;
  const provider = cfg.provider ?? WIF_PROVIDERS.auto;

  switch (provider) {
    case WIF_PROVIDERS.kubernetes:
      return [
        exchangeCredential(oidcPayload(kubernetesTokenSource())),
        WIF_PROVIDERS.kubernetes,
      ];
    case WIF_PROVIDERS.aws:
      return [exchangeCredential(oidcPayload(awsTokenSource())), WIF_PROVIDERS.aws];
    case AWS_IAM_PROVIDER:
      throw new NexusWIFNotConfiguredError(AWS_IAM_MOVED_MESSAGE);
    case WIF_PROVIDERS.gcp:
      return [exchangeCredential(oidcPayload(gcpTokenSource(audience))), WIF_PROVIDERS.gcp];
    case WIF_PROVIDERS.azure:
      return [
        exchangeCredential(azureExchangeSource(cfg, opts.probes?.azureEntra)),
        WIF_PROVIDERS.azure,
      ];
    case WIF_PROVIDERS.developer:
      // Explicitly selected: no probe. `NexusClient.create` refreshes the session
      // before the first sync, so a missing or stale credential still surfaces
      // from `create()` with the actionable message.
      return [
        sessionCredential(developerSessionSource(resolveDevPath(opts), opts.logger, opts.endpointOrigin)),
        WIF_PROVIDERS.developer,
      ];
    case WIF_PROVIDERS.auto:
      return autoDetectCredential(cfg, audience, opts);
    default:
      return assertNever(provider);
  }
}

/**
 * Probe-target overrides for auto-detection. Internal - tests point the
 * probes at local mock servers; production always uses the defaults.
 */
export interface WIFProbeOptions {
  k8sTokenPath?: string;
  gcpProbeUrl?: string;
  azureProbeUrl?: string;
  /** `null` models a machine with no resolvable user config directory. */
  devCredentialsPath?: string | null;
  /** Internal options for testing the AKS Entra ID token exchange path. */
  azureEntra?: AzureEntraOptions;
}

function resolveDevPath(opts: WIFResolveOptions): string | null {
  const override = opts.probes?.devCredentialsPath;
  return override === undefined ? devCredentialsPath() : override;
}

/**
 * Probes the environment and picks the first provider whose credential
 * material is actually present:
 *
 *  1. Kubernetes projected service-account token file
 *  2. AWS IRSA web-identity token file (`$AWS_WEB_IDENTITY_TOKEN_FILE` - the
 *     file must exist, a stale env var alone does not select AWS)
 *  3. Azure Workload Identity projected token file (`$AZURE_FEDERATED_TOKEN_FILE`)
 *  4. GCE metadata server (live probe, ~1 s timeout)
 *  5. Azure IMDS (live probe, ~1 s timeout; requires an explicit
 *     `api://<client-id>` audience)
 *  6. Developer credentials - `$WESTYX_DEV_TOKEN`, or an unexpired
 *     `dev-credentials.json` entry for this endpoint
 *
 * aws_iam is deliberately NOT auto-detected: resolvable AWS credentials
 * alone (e.g. a developer laptop with `~/.aws/credentials`) are too weak a
 * signal. Select `provider: 'aws_iam'` explicitly.
 */
export async function autoDetectCredential(
  cfg: WIFConfig,
  audience: string,
  opts: WIFResolveOptions,
): Promise<[WIFCredential, WIFProviderReported]> {
  const probes = opts.probes ?? {};
  const k8sPath = probes.k8sTokenPath ?? K8S_TOKEN_PATH;
  if (await fileExists(k8sPath)) {
    return [
      exchangeCredential(oidcPayload(kubernetesTokenSource(k8sPath))),
      WIF_PROVIDERS.kubernetes,
    ];
  }
  const awsPath = process.env[AWS_TOKEN_ENV];
  if (awsPath && await fileExists(awsPath)) {
    return [exchangeCredential(oidcPayload(awsTokenSource())), WIF_PROVIDERS.aws];
  }
  const azurePath = process.env[AZURE_FEDERATED_TOKEN_ENV];
  if (azurePath && await fileExists(azurePath)) {
    return [exchangeCredential(azureExchangeSource(cfg, probes.azureEntra)), WIF_PROVIDERS.azure];
  }
  if (await probeMetadata(probes.gcpProbeUrl ?? GCP_PROBE_URL, { 'Metadata-Flavor': 'Google' }, 'GCP', opts.logger)) {
    return [exchangeCredential(oidcPayload(gcpTokenSource(audience))), WIF_PROVIDERS.gcp];
  }
  if (await probeMetadata(probes.azureProbeUrl ?? AZURE_PROBE_URL, { 'Metadata': 'true' }, 'Azure', opts.logger)) {
    return [exchangeCredential(azureExchangeSource(cfg)), WIF_PROVIDERS.azure];
  }

  // Last, after every cloud provider: a session a developer issued for this
  // endpoint with `westyx dev setup`. Last on purpose - in a real cloud
  // environment the workload's own credential must always win over a credential
  // that happens to be on the machine.
  const devPath = resolveDevPath(opts);
  if (hasDevTokenEnv()) {
    return [
      sessionCredential(developerSessionSource(devPath, opts.logger, opts.endpointOrigin)),
      WIF_PROVIDERS.developer,
    ];
  }
  const lookup = await findDeveloperEntry(devPath, opts.serverId, opts.endpointOrigin);
  if (lookup.usable !== null) {
    return [
      sessionCredential(developerSessionSource(devPath, opts.logger, opts.endpointOrigin)),
      WIF_PROVIDERS.developer,
    ];
  }
  if (lookup.stale !== null) {
    // One entry matches this endpoint and is out of date. Naming it beats
    // reporting that no provider matched, which would send the developer looking
    // in the wrong place.
    throw new NexusWIFNotConfiguredError(developerMessage(lookup, opts.serverId, devPath));
  }
  throw new NexusWIFNotConfiguredError(
    'nexus: WIF auto-detect found no matching provider ' +
    '(checked: kubernetes service-account file, AWS_WEB_IDENTITY_TOKEN_FILE file, ' +
    'AZURE_FEDERATED_TOKEN_FILE file, GCP metadata probe, Azure IMDS probe, ' +
    'developer credentials). ' +
    'Supply an explicit tokenSource or set provider.',
  );
}

/**
 * Picks the Azure credential path:
 * - AKS Workload Identity (`$AZURE_FEDERATED_TOKEN_FILE`) with an Entra ID
 *   `api://<client-id>` audience: exchange the projected federated JWT at
 *   Entra ID's v2.0 token endpoint for an Entra ID access token.
 * - AKS Workload Identity without an `api://` audience: send the projected
 *   federated JWT directly (backward-compatible path for a Nexus kubernetes
 *   trust policy).
 * - Otherwise: fetch a managed-identity token from Azure IMDS (requires an
 *   explicit `api://<client-id>` audience).
 */
export function azureExchangeSource(
  cfg: WIFConfig,
  opts?: AzureEntraOptions,
): ExchangePayloadFunc {
  if (process.env[AZURE_FEDERATED_TOKEN_ENV]) {
    const rawAudience = cfg.audience ?? '';
    if (rawAudience.trim().startsWith(AZURE_AUDIENCE_PREFIX)) {
      if (!isValidAzureAPIAudience(rawAudience)) {
        throw new NexusWIFNotConfiguredError(
          "nexus: the AKS Entra ID path requires wif.audience set to your app registration's " +
            `Application ID URI, in the form api://<client-id> (got ${JSON.stringify(rawAudience.slice(0, 64))})`,
        );
      }
      const clientId = validateAzureClientId(process.env[AZURE_CLIENT_ID_ENV]);
      const tenantId = validateAzureTenantId(process.env[AZURE_TENANT_ID_ENV]);
      const authorityHost = validateAzureAuthorityHost(
        process.env[AZURE_AUTHORITY_HOST_ENV],
        opts?.allowLoopbackHttp ?? false,
      );
      return oidcPayload(
        azureEntraTokenSource(
          authorityHost,
          tenantId,
          clientId,
          rawAudience,
          azureFederatedTokenSource(),
          opts,
        ),
      );
    }
    return oidcPayload(azureFederatedTokenSource());
  }
  const audience = cfg.audience ?? '';
  // Not trimmed: a stray space is a configuration mistake to report, not to repair.
  // Anything but api://<client-id> - https://management.azure.com above all - makes
  // IMDS mint a token for another resource, which the SDK would then hand to Nexus.
  if (!isValidAzureAPIAudience(audience)) {
    throw new NexusWIFNotConfiguredError(
      "nexus: the Azure IMDS path requires wif.audience set to your app registration's " +
        `Application ID URI, in the form api://<client-id> (got ${JSON.stringify(audience.slice(0, 64))})`,
    );
  }
  return oidcPayload(azureTokenSource(audience));
}

/**
 * Reads the projected service-account token from disk on every call. The
 * file is rotated by kubelet, so re-reading is the correct way to pick up a
 * refreshed token.
 */
export function kubernetesTokenSource(path: string = K8S_TOKEN_PATH): TokenSourceFunc {
  return async () => {
    try {
      return await readTokenFile(path);
    } catch (err) {
      throw new NexusWIFNotConfiguredError(
        `nexus: reading kubernetes service-account token: ${(err as Error).message}`,
      );
    }
  };
}

/**
 * Reads the IRSA web-identity token from the path configured in
 * `$AWS_WEB_IDENTITY_TOKEN_FILE`. AWS rotates this file on a schedule; the
 * SDK reads it fresh on every refresh.
 */
export function awsTokenSource(): TokenSourceFunc {
  return async () => {
    const path = process.env[AWS_TOKEN_ENV];
    if (!path) {
      throw new NexusWIFNotConfiguredError(`nexus: ${AWS_TOKEN_ENV} is not set`);
    }
    try {
      return await readTokenFile(path);
    } catch (err) {
      throw new NexusWIFNotConfiguredError(
        `nexus: reading AWS web-identity token at ${path}: ${(err as Error).message}`,
      );
    }
  };
}

/**
 * Reads the AKS Workload Identity projected token from the path configured
 * in `$AZURE_FEDERATED_TOKEN_FILE`. Kubelet rotates the file; the SDK reads
 * it fresh on every refresh. The token's audience is fixed by the federated
 * credential on the Azure side - no IMDS call and no SDK-side resource
 * string involved.
 */
export function azureFederatedTokenSource(): TokenSourceFunc {
  return async () => {
    const path = process.env[AZURE_FEDERATED_TOKEN_ENV];
    if (!path) {
      throw new NexusWIFNotConfiguredError(`nexus: ${AZURE_FEDERATED_TOKEN_ENV} is not set`);
    }
    try {
      return await readTokenFile(path);
    } catch (err) {
      throw new NexusWIFNotConfiguredError(
        `nexus: reading Azure federated token: ${(err as Error).message}`,
      );
    }
  };
}

/** Fetches an identity token from the GCE metadata server. */
export function gcpTokenSource(audience: string): TokenSourceFunc {
  return gcpTokenSourceAt(GCP_IDENTITY_URL, audience);
}

/**
 * Endpoint-injectable implementation behind `gcpTokenSource`, split out so
 * tests can point it at a local mock server.
 */
export function gcpTokenSourceAt(baseUrl: string, audience: string): TokenSourceFunc {
  const url = `${baseUrl}?audience=${encodeURIComponent(audience)}`;
  return async () => {
    // GCP returns the token as a plain string body.
    return imdsRequest(url, { 'Metadata-Flavor': 'Google' }, 'GCP');
  };
}

/**
 * Fetches an OAuth token from the Azure IMDS endpoint. The audience must be
 * the app registration's Application ID URI (`api://<client-id>`) - callers
 * validate that before constructing this.
 */
export function azureTokenSource(audience: string): TokenSourceFunc {
  return azureTokenSourceAt(AZURE_IDENTITY_URL, audience);
}

/**
 * Endpoint-injectable implementation behind `azureTokenSource`, split out so
 * tests can point it at a local mock server.
 */
export function azureTokenSourceAt(baseUrl: string, audience: string): TokenSourceFunc {
  const url = `${baseUrl}?api-version=2018-02-01&resource=${encodeURIComponent(audience)}`;
  return async () => {
    const body = await imdsRequest(url, { 'Metadata': 'true' }, 'Azure');
    let accessToken: string | undefined;
    try {
      accessToken = (JSON.parse(body) as { access_token?: string }).access_token;
    } catch {
      throw new NexusWIFNotConfiguredError('nexus: decoding the Azure IMDS response failed');
    }
    if (!accessToken) {
      throw new NexusWIFNotConfiguredError('nexus: Azure IMDS returned an empty access_token');
    }
    return accessToken;
  };
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await fs.promises.access(path, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Returns `true` when the metadata endpoint answers 200 within the probe
 * timeout. Used by auto-detection as the authoritative cloud signal - does
 * not consume a token.
 */
async function probeMetadata(
  url: string,
  headers: Record<string, string>,
  label: string,
  logger: NexusLogger,
): Promise<boolean> {
  try {
    const res = await metadataHttpRequest(url, { headers, timeoutMs: PROBE_TIMEOUT_MS });
    return res.statusCode === 200;
  } catch (err) {
    // A refused connection means "not this cloud"; a timeout may be a slow metadata
    // server, and falling through to the next provider is then worth saying out loud.
    if (err instanceof MetadataTimeoutError) {
      logger.warn(`nexus: the ${label} metadata probe timed out, trying the next provider`, {
        timeoutMs: PROBE_TIMEOUT_MS,
      });
    }
    return false;
  }
}

async function imdsRequest(
  url: string,
  headers: Record<string, string>,
  providerLabel: string,
): Promise<string> {
  let res: MetadataResponse;
  try {
    res = await metadataHttpRequest(url, { headers, timeoutMs: IMDS_TIMEOUT_MS });
  } catch (err) {
    throw new NexusWIFNotConfiguredError(
      `nexus: ${providerLabel} metadata request: ${(err as Error).message}`,
    );
  }
  if (res.statusCode !== 200) {
    throw new NexusWIFNotConfiguredError(
      `nexus: ${providerLabel} metadata endpoint returned HTTP ${res.statusCode}`,
    );
  }
  return res.body;
}

/** A projected token file, read through one handle and bounded. Follows symlinks: kubelet rotates through them. */
async function readTokenFile(path: string): Promise<string> {
  const { text } = await readBoundedFile(path, { maxBytes: TOKEN_FILE_MAX_BYTES, noFollow: false });
  return text.trim();
}

/** A credential travels in a header: visible ASCII only, so it cannot split or forge one. */
export function assertHeaderSafe(token: string, what: string): void {
  if (!/^[\x21-\x7e]+$/.test(token)) {
    throw new NexusWIFNotConfiguredError(`nexus: ${what} with characters an HTTP header cannot carry`);
  }
}
