import { Sha256 } from '@aws-crypto/sha256-js';
import { defaultProvider } from '@aws-sdk/credential-provider-node';
import {
  NODE_REGION_CONFIG_FILE_OPTIONS,
  NODE_REGION_CONFIG_OPTIONS,
} from '@smithy/config-resolver';
import { loadConfig } from '@smithy/node-config-provider';
import { HttpRequest } from '@smithy/protocol-http';
import { SignatureV4 } from '@smithy/signature-v4';
import type { AwsCredentialIdentity, AwsCredentialIdentityProvider } from '@smithy/types';
import {
  NexusWIFNotConfiguredError,
  NexusWIFTokenExchangeFailedError,
  type ExchangeCredential,
  type ExchangePayloadFunc,
} from '@westyx-nexus/sdk-nodejs';
import { metadataHttpRequest } from './metadata';

/**
 * The aws_iam provider implements the STS GetCallerIdentity "signed request"
 * pattern: the SDK builds and SigV4-signs a GetCallerIdentity request with
 * the workload's IAM credentials but never sends it to AWS. The signed
 * headers + body are posted to Nexus, which replays them against a pinned
 * AWS STS endpoint; a valid signature proves the caller's IAM role, which
 * Nexus matches against an aws_iam trust policy. This is the WIF path for
 * AWS compute that has IAM credentials but no OIDC token (ECS/Fargate,
 * Lambda, plain EC2).
 *
 * It lives in its own package because signing needs the AWS SDK: seven packages
 * that every consumer of the core SDK would otherwise install and load at
 * require-time, including services running nowhere near AWS.
 */

const STS_BODY = 'Action=GetCallerIdentity&Version=2011-06-15';
const SERVER_ID_HEADER = 'x-nexus-server-id';

const EC2_IMDS_BASE_URL = 'http://169.254.169.254';
const IMDS_REGION_TIMEOUT = 1_000;

/**
 * A commercial or GovCloud/ISO region name: `us-east-1`, `us-gov-west-1`. Checked
 * before it is interpolated into the STS host the request is signed for.
 */
const AWS_REGION_PATTERN = /^[a-z]{2}(?:-gov|-iso[a-z]?)?-[a-z]+-\d{1,2}$/;

/**
 * Refuses a region the SDK must not sign for: anything that is not a region name,
 * and the China partition, whose STS host (`.amazonaws.com.cn`) Nexus does not accept.
 */
function assertRegion(region: string): void {
  if (region.startsWith('cn-')) {
    throw new NexusWIFNotConfiguredError(
      `nexus: the AWS China partition (${JSON.stringify(region.slice(0, 32))}) is not supported by Nexus; ` +
        'use a region of the aws or aws-us-gov partition',
    );
  }
  if (!AWS_REGION_PATTERN.test(region)) {
    throw new NexusWIFNotConfiguredError(
      `nexus: ${JSON.stringify(region.slice(0, 32))} is not a valid AWS region`,
    );
  }
}

export interface AwsIamOptions {
  /**
   * Pins the AWS region for the STS endpoint. When absent the region comes from
   * the standard AWS configuration chain (`AWS_REGION` / `AWS_DEFAULT_REGION`,
   * then the shared config file) with an EC2 IMDS fallback.
   */
  readonly region?: string;
}

/**
 * Builds the `wif.exchangePayload` producer for the aws_iam provider:
 *
 * ```ts
 * const client = await NexusClient.create({
 *   endpoint: 'https://my-service.westyx.dev',
 *   wif: { enabled: true, exchangePayload: awsIamExchangePayload() },
 * });
 * ```
 *
 * The SDK passes the endpoint's host as `serverId`, and this signs it into
 * `X-Nexus-Server-ID` **before** computing the signature, so the header is covered
 * by it and a captured request cannot be replayed against a different Nexus
 * deployment - or a different service. Nothing to configure.
 *
 * The region and the credential provider are resolved once, on first use, and
 * memoised; the credential provider refreshes rotating credentials itself. Each
 * session refresh signs a fresh request so the SigV4 timestamp stays inside STS's
 * ~15-minute validity window.
 */
export function awsIamExchangePayload(opts: AwsIamOptions = {}): ExchangePayloadFunc {
  return createAwsIamExchangePayload(opts, EC2_IMDS_BASE_URL);
}

/** Internal: the producer with the IMDS base URL injectable, which tests point at a mock. Not exported from the package. */
export function createAwsIamExchangePayload(opts: AwsIamOptions, imdsBaseUrl: string): ExchangePayloadFunc {
  let prepared: Promise<PreparedSigner> | null = null;
  return async (ctx) => {
    const serverId = ctx.serverId.trim();
    if (serverId === '') {
      throw new NexusWIFNotConfiguredError(
        'nexus: the aws_iam provider could not derive the server-id from the endpoint host',
      );
    }
    // A failed preparation must not stay memoised, or one transient IMDS blip
    // would disable the provider for the life of the process.
    prepared ??= prepare(opts, imdsBaseUrl).catch((err: unknown) => {
      prepared = null;
      throw err;
    });
    const { region, credentials } = await prepared;
    return signAwsIamPayload(credentials, region, serverId);
  };
}

interface PreparedSigner {
  readonly region: string;
  readonly credentials: AwsCredentialIdentityProvider;
}

async function prepare(opts: AwsIamOptions, imdsBaseUrl: string): Promise<PreparedSigner> {
  const pinned = (opts.region ?? '').trim();
  const region = pinned === '' ? await resolveAwsRegion(imdsBaseUrl) : pinned;
  if (region === '') {
    throw new NexusWIFNotConfiguredError(
      'nexus: no AWS region configured - set the region option or the standard AWS region ' +
        'configuration (AWS_REGION / shared config)',
    );
  }
  assertRegion(region);
  return { region, credentials: defaultProvider() };
}

/**
 * Resolves the AWS region via the standard chain (env AWS_REGION /
 * AWS_DEFAULT_REGION, then the shared config file), then falls back to the
 * EC2 IMDS placement region - plain EC2 (a primary aws_iam use case) does
 * not export AWS_REGION, unlike ECS/Lambda. The JS AWS SDK v3 has no public
 * IMDS region provider, so the fallback is a minimal bounded IMDSv2 lookup.
 * Returns '' when no region can be determined.
 */
async function resolveAwsRegion(imdsBaseUrl: string): Promise<string> {
  try {
    const region = await loadConfig(NODE_REGION_CONFIG_OPTIONS, NODE_REGION_CONFIG_FILE_OPTIONS)();
    if (region) return region;
  } catch {
    // loadConfig throws when no region is configured anywhere - fall through.
  }
  return imdsRegion(imdsBaseUrl);
}

/**
 * Fetches the instance's own region from the EC2 IMDSv2 endpoint (token PUT,
 * then the placement/region document). Bounded read, no redirects, ~1 s
 * timeout per call; any failure resolves to '' so the caller can produce an
 * actionable "no region configured" error instead.
 */
async function imdsRegion(baseUrl: string): Promise<string> {
  try {
    const tokenRes = await metadataHttpRequest(`${baseUrl}/latest/api/token`, {
      method: 'PUT',
      headers: { 'x-aws-ec2-metadata-token-ttl-seconds': '60' },
      timeoutMs: IMDS_REGION_TIMEOUT,
    });
    if (tokenRes.statusCode !== 200 || tokenRes.body === '') return '';
    const regionRes = await metadataHttpRequest(`${baseUrl}/latest/meta-data/placement/region`, {
      headers: { 'x-aws-ec2-metadata-token': tokenRes.body.trim() },
      timeoutMs: IMDS_REGION_TIMEOUT,
    });
    return regionRes.statusCode === 200 ? regionRes.body.trim() : '';
  } catch {
    return '';
  }
}

/**
 * The STS host a region's request is signed for. The China partition is refused:
 * its host (`.amazonaws.com.cn`) is not one Nexus replays to.
 */
export function stsHost(region: string): string {
  assertRegion(region);
  return `sts.${region}.amazonaws.com`;
}

/**
 * Retrieves the current AWS credentials, SigV4-signs a GetCallerIdentity
 * request bound to the Nexus server-id, and returns the signed headers and
 * body as the exchange credential. The request is never sent to AWS from
 * here - Nexus replays it.
 *
 * Exported for the known-answer test, which pins static credentials and the
 * signing date to reproduce the reference vectors exactly.
 */
export async function signAwsIamPayload(
  credentials: AwsCredentialIdentityProvider | AwsCredentialIdentity,
  region: string,
  serverId: string,
  signingDate?: Date,
): Promise<Extract<ExchangeCredential, { kind: 'aws_iam' }>> {
  assertRegion(region);
  let resolved: AwsCredentialIdentity;
  try {
    resolved = typeof credentials === 'function' ? await credentials() : credentials;
  } catch (err) {
    throw new NexusWIFNotConfiguredError(
      `nexus: resolving AWS credentials: ${(err as Error).message}`,
      err,
    );
  }

  const host = stsHost(region);
  const request = new HttpRequest({
    method: 'POST',
    protocol: 'https:',
    hostname: host,
    path: '/',
    headers: {
      host,
      'content-type': 'application/x-www-form-urlencoded',
      'content-length': String(Buffer.byteLength(STS_BODY)),
      // The server-id header is set BEFORE signing so it becomes part of the
      // SigV4 signature - a captured request cannot be replayed against a
      // different Nexus deployment. Nexus verifies it matches its own value.
      [SERVER_ID_HEADER]: serverId,
    },
    body: STS_BODY,
  });

  // applyChecksum: false keeps the signed header set at
  // content-length;content-type;host;x-amz-date;x-nexus-server-id
  // (+ x-amz-security-token with temporary credentials) - the exact set the
  // reference vectors were generated with. The payload hash is still part of
  // the string-to-sign, so the body remains tamper-proof.
  const signer = new SignatureV4({
    service: 'sts',
    region,
    credentials: resolved,
    sha256: Sha256,
    applyChecksum: false,
  });

  let signed;
  try {
    signed = await signer.sign(request, { signingDate: signingDate ?? new Date() });
  } catch (err) {
    throw new NexusWIFTokenExchangeFailedError(
      'nexus: signing the STS GetCallerIdentity request failed',
      err,
    );
  }

  // The 'host' key is always present in the map (set explicitly above) - the
  // backend requires it among the signed headers it replays.
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(signed.headers)) {
    headers[name] = value;
  }

  return { kind: 'aws_iam', headers, body: STS_BODY };
}
