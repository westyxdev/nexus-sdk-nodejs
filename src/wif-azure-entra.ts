import * as http from 'node:http';
import * as https from 'node:https';
import { isLoopbackHost, redactedEndpoint, trimTrailingSlashes } from './config';
import { NexusWIFNotConfiguredError, NexusWIFTokenExchangeFailedError } from './errors';
import { envProxyEnabled } from './http';
import { METADATA_BODY_CAP } from './metadata';

export const AZURE_AUDIENCE_PREFIX = 'api://';
export const AZURE_CLIENT_ID_ENV = 'AZURE_CLIENT_ID';
export const AZURE_TENANT_ID_ENV = 'AZURE_TENANT_ID';
export const AZURE_AUTHORITY_HOST_ENV = 'AZURE_AUTHORITY_HOST';

export const ENTRA_CLIENT_ASSERTION_TYPE =
  'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
const ENTRA_TOKEN_TIMEOUT_MS = 10_000;
const VISIBLE_ASCII_RE = /^[\x21-\x7e]+$/;
const TENANT_ID_RE = /^[A-Za-z0-9.-]+$/;

/** Internal options for testing the Entra ID token exchange path. */
export interface AzureEntraOptions {
  /** Test-only seam: permits plain http:// on loopback for local mock servers. */
  readonly allowLoopbackHttp?: boolean;
  /** Test-only seam: custom agent (for self-signed TLS mock servers). */
  readonly agent?: http.Agent | https.Agent;
  /** Test-only seam: overrides the 10 s timeout. */
  readonly timeoutMs?: number;
}

/**
 * Reports whether `audience` is a well-formed Entra ID Application ID URI of
 * the form `api://<client-id>` without whitespace, control characters, query
 * strings or fragments.
 */
export function isValidAzureAPIAudience(audience: string): boolean {
  if (!audience.startsWith(AZURE_AUDIENCE_PREFIX)) return false;
  if (!VISIBLE_ASCII_RE.test(audience)) return false;
  if (audience.includes('?') || audience.includes('#')) return false;
  const id = trimTrailingSlashes(audience.slice(AZURE_AUDIENCE_PREFIX.length));
  return id.length > 0;
}

/** Validates `AZURE_CLIENT_ID`: non-empty after trim, max 255 chars, printable ASCII. */
export function validateAzureClientId(raw: string | undefined): string {
  const clientId = (raw ?? '').trim();
  if (clientId === '') {
    throw new NexusWIFNotConfiguredError(`nexus: ${AZURE_CLIENT_ID_ENV} is not set`);
  }
  if (clientId.length > 255 || !VISIBLE_ASCII_RE.test(clientId)) {
    throw new NexusWIFNotConfiguredError(`nexus: invalid ${AZURE_CLIENT_ID_ENV}`);
  }
  return clientId;
}

/**
 * Validates `AZURE_TENANT_ID` to prevent path traversal or URL injection into
 * the Entra ID token endpoint.
 */
export function validateAzureTenantId(raw: string | undefined): string {
  const tenantId = (raw ?? '').trim();
  if (tenantId === '') {
    throw new NexusWIFNotConfiguredError(`nexus: ${AZURE_TENANT_ID_ENV} is not set`);
  }
  if (
    tenantId.length > 255 ||
    tenantId.startsWith('.') ||
    tenantId.endsWith('.') ||
    tenantId.includes('..') ||
    !TENANT_ID_RE.test(tenantId)
  ) {
    throw new NexusWIFNotConfiguredError(`nexus: invalid ${AZURE_TENANT_ID_ENV}`);
  }
  return tenantId;
}

function assertCleanAuthorityUrl(parsed: URL, raw: string, shown: string): void {
  if (parsed.username !== '' || parsed.password !== '' || raw.includes('@')) {
    throw new NexusWIFNotConfiguredError(
      `nexus: invalid ${AZURE_AUTHORITY_HOST_ENV} "${shown}": credentials in the URL are not allowed`,
    );
  }
  if (parsed.search !== '' || raw.includes('?')) {
    throw new NexusWIFNotConfiguredError(
      `nexus: invalid ${AZURE_AUTHORITY_HOST_ENV} "${shown}": a query string is not allowed`,
    );
  }
  if (parsed.hash !== '' || raw.includes('#')) {
    throw new NexusWIFNotConfiguredError(
      `nexus: invalid ${AZURE_AUTHORITY_HOST_ENV} "${shown}": a fragment is not allowed`,
    );
  }
  if (parsed.host === '' || parsed.hostname === '') {
    throw new NexusWIFNotConfiguredError(
      `nexus: invalid ${AZURE_AUTHORITY_HOST_ENV} "${shown}": missing host`,
    );
  }
  if (parsed.pathname !== '' && parsed.pathname !== '/') {
    throw new NexusWIFNotConfiguredError(
      `nexus: invalid ${AZURE_AUTHORITY_HOST_ENV} "${shown}": a path is not allowed`,
    );
  }
}

/**
 * Validates `AZURE_AUTHORITY_HOST`. HTTPS is required in production;
 * `allowLoopbackHttp` is an internal test seam for local mock servers.
 */
export function validateAzureAuthorityHost(
  raw: string | undefined,
  allowLoopbackHttp = false,
): string {
  const trimmed = (raw ?? '').trim();
  if (trimmed === '') {
    throw new NexusWIFNotConfiguredError(`nexus: ${AZURE_AUTHORITY_HOST_ENV} is not set`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new NexusWIFNotConfiguredError(
      `nexus: invalid ${AZURE_AUTHORITY_HOST_ENV}: it does not parse as a URL`,
    );
  }
  const shown = redactedEndpoint(parsed);
  assertCleanAuthorityUrl(parsed, trimmed, shown);

  const scheme = parsed.protocol.toLowerCase();
  const isHttps = scheme === 'https:';
  const isAllowedLoopback =
    scheme === 'http:' && allowLoopbackHttp && isLoopbackHost(parsed.hostname);
  if (!isHttps && !isAllowedLoopback) {
    throw new NexusWIFNotConfiguredError(
      `nexus: ${AZURE_AUTHORITY_HOST_ENV} must use https (got "${shown}")`,
    );
  }
  return `${scheme}//${parsed.host}`;
}

function defaultEntraAgent(protocol: string): http.Agent | https.Agent {
  if (protocol === 'https:') {
    const proxy = envProxyEnabled() ? { proxyEnv: process.env } : {};
    return new https.Agent({ keepAlive: false, minVersion: 'TLSv1.2', ...proxy });
  }
  return new http.Agent({ keepAlive: false, proxyEnv: {} } as http.AgentOptions);
}

function readEntraResponse(
  res: http.IncomingMessage,
  signal: AbortSignal,
  timeoutMs: number,
  succeed: (body: string) => void,
  fail: (err: Error) => void,
): void {
  const status = res.statusCode ?? 0;
  if (status >= 300 && status < 400) {
    fail(
      new NexusWIFTokenExchangeFailedError(
        'nexus: Azure Entra ID token endpoint does not redirect - refusing to follow',
      ),
    );
    return;
  }
  if (status !== 200) {
    fail(
      new NexusWIFTokenExchangeFailedError(
        `nexus: Azure Entra ID token endpoint returned HTTP ${String(status)}`,
      ),
    );
    return;
  }

  const chunks: Buffer[] = [];
  let total = 0;
  res.on('data', (chunk: Buffer) => {
    total += chunk.length;
    if (total > METADATA_BODY_CAP) {
      fail(
        new NexusWIFTokenExchangeFailedError(
          `nexus: Azure Entra ID token response exceeded ${String(METADATA_BODY_CAP)} bytes`,
        ),
      );
      return;
    }
    chunks.push(chunk);
  });
  res.on('end', () => succeed(Buffer.concat(chunks).toString('utf8')));
  res.on('error', () => {
    const msg = signal.aborted
      ? `nexus: Azure Entra ID token exchange timed out after ${String(timeoutMs)}ms`
      : 'nexus: reading Azure Entra ID token response failed';
    fail(new NexusWIFTokenExchangeFailedError(msg));
  });
  res.on('close', () => {
    if (!res.complete) {
      const msg = signal.aborted
        ? `nexus: Azure Entra ID token exchange timed out after ${String(timeoutMs)}ms`
        : 'nexus: Azure Entra ID token response was cut off';
      fail(new NexusWIFTokenExchangeFailedError(msg));
    }
  });
}

/**
 * Hardened POST request to Entra ID's v2.0 token endpoint: refuses redirects so
 * `client_assertion` is never forwarded, carries no cookies, bounds the request
 * to `timeoutMs`, caps the response body at 64 KiB, and never echoes response
 * bodies or request payloads into thrown errors.
 */
function entraHttpPost(
  endpoint: URL,
  formBody: string,
  opts?: AzureEntraOptions,
): Promise<string> {
  const timeoutMs = opts?.timeoutMs ?? ENTRA_TOKEN_TIMEOUT_MS;
  const agent = opts?.agent ?? defaultEntraAgent(endpoint.protocol);
  const transport = endpoint.protocol === 'https:' ? https : http;

  return new Promise((resolve, reject) => {
    let settled = false;
    const succeed = (body: string): void => {
      if (settled) return;
      settled = true;
      resolve(body);
    };
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      req.destroy();
      reject(err);
    };

    const signal = AbortSignal.timeout(timeoutMs);
    const req = transport.request(
      endpoint,
      {
        method: 'POST',
        agent,
        signal,
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
          'Content-Length': String(Buffer.byteLength(formBody, 'utf8')),
        },
      },
      (res) => readEntraResponse(res, signal, timeoutMs, succeed, fail),
    );

    req.on('error', () => {
      const msg = signal.aborted
        ? `nexus: Azure Entra ID token exchange timed out after ${String(timeoutMs)}ms`
        : 'nexus: Azure Entra ID token exchange request failed';
      fail(new NexusWIFTokenExchangeFailedError(msg));
    });

    req.end(formBody);
  });
}

/**
 * Exchanges the AKS Workload Identity projected JWT from
 * `$AZURE_FEDERATED_TOKEN_FILE` at Entra ID's v2.0 token endpoint for an
 * Entra ID access token scoped to `<audience>/.default`.
 */
export function azureEntraTokenSource(
  authorityHost: string,
  tenantId: string,
  clientId: string,
  audience: string,
  readFederated: () => Promise<string>,
  opts?: AzureEntraOptions,
): () => Promise<string> {
  const endpoint = new URL(`${authorityHost}/${tenantId}/oauth2/v2.0/token`);
  const scope = `${trimTrailingSlashes(audience)}/.default`;

  return async () => {
    const assertion = (await readFederated()).trim();
    if (assertion === '') {
      throw new NexusWIFNotConfiguredError('nexus: the Azure federated token file is empty');
    }
    if (!VISIBLE_ASCII_RE.test(assertion)) {
      throw new NexusWIFNotConfiguredError(
        'nexus: the Azure federated token file returned a token with characters an HTTP header cannot carry',
      );
    }

    const formBody = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_assertion_type: ENTRA_CLIENT_ASSERTION_TYPE,
      client_assertion: assertion,
      scope,
    }).toString();

    const body = await entraHttpPost(endpoint, formBody, opts);
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      throw new NexusWIFTokenExchangeFailedError(
        'nexus: decoding Azure Entra ID token response failed',
      );
    }
    const accessToken =
      parsed !== null && typeof parsed === 'object'
        ? (parsed as { access_token?: unknown }).access_token
        : undefined;
    if (typeof accessToken !== 'string' || accessToken.trim() === '') {
      throw new NexusWIFTokenExchangeFailedError(
        'nexus: Azure Entra ID returned empty access_token',
      );
    }
    return accessToken;
  };
}
