import type { DevCredentialEntry } from './devcreds';
import { readDevCredentials } from './devcreds';
import { NexusWIFNotConfiguredError } from './errors';
import type { NexusLogger } from './logger';
import type { IssuedSession } from './session';
import { SESSION_REFRESH_WINDOW_MS } from './session';
import type { ExchangeContext, SessionSourceFunc } from './wif';

export const DEV_TOKEN_ENV = 'WESTYX_DEV_TOKEN';

/** Nominal lifetime for an env-supplied token whose `exp` claim cannot be read. */
const DEV_ENV_TOKEN_LIFETIME_MS = 3_600_000;

/** What discovery found for one endpoint: a usable entry, or the one to name. */
export interface DeveloperLookup {
  readonly usable: DevCredentialEntry | null;
  /** Matches the endpoint but is expired, or expires inside the refresh window. */
  readonly stale: DevCredentialEntry | null;
  /** The credentials file is group- or world-readable. */
  readonly permissive: boolean;
}

/**
 * Finds the entry for this endpoint. Selection is by host and port, so a trailing
 * slash or a scheme difference between the CLI's stored endpoint and the SDK's
 * configured one does not hide a valid credential, while two local services on
 * different ports stay distinct.
 *
 * An entry is usable only when it outlives the session refresh window: the client
 * refreshes that far ahead of expiry, so accepting one inside it would install a
 * session that is immediately due for refresh, re-read the file, and select the
 * same entry again - a filesystem read per request with no message to the
 * developer until it truly expired.
 */
export async function findDeveloperEntry(
  filePath: string | null,
  serverId: string,
  /** The endpoint's scheme, host and port: an entry for http:// is not one for https://. */
  endpointOrigin?: string,
): Promise<DeveloperLookup> {
  if (filePath === null) return { usable: null, stale: null, permissive: false };
  const file = await readDevCredentials(filePath);
  if (file === null) return { usable: null, stale: null, permissive: false };
  const host = serverId.trim().toLowerCase();
  const cutoff = Date.now() + SESSION_REFRESH_WINDOW_MS;
  let stale: DevCredentialEntry | null = null;
  for (const entry of file.entries) {
    if (entry.token === '' || endpointHost(entry.endpoint) !== host) continue;
    if (endpointOrigin !== undefined && entryOrigin(entry.endpoint) !== endpointOrigin.toLowerCase()) continue;
    if (!Number.isFinite(entry.expiresAt) || entry.expiresAt <= cutoff) {
      stale ??= entry;
      continue;
    }
    return { usable: entry, stale: null, permissive: file.permissive };
  }
  return { usable: null, stale, permissive: file.permissive };
}

/**
 * The session source for the `developer` provider. Re-reads its input on every
 * session refresh, so re-running `westyx dev setup` in another terminal repairs a
 * process that is already running, at its next refresh, without a restart.
 */
export function developerSessionSource(
  filePath: string | null,
  logger: NexusLogger,
  endpointOrigin?: string,
): SessionSourceFunc {
  // The file mode is reported once per client: the source runs on every refresh,
  // and a warning repeated per refresh is a warning nobody reads.
  let modeReported = false;

  return async (ctx: ExchangeContext): Promise<IssuedSession> => {
    const envToken = (process.env[DEV_TOKEN_ENV] ?? '').trim();
    if (envToken !== '') return envSession(envToken);

    const lookup = await findDeveloperEntry(filePath, ctx.serverId, endpointOrigin);
    if (lookup.permissive && !modeReported) {
      modeReported = true;
      logger.warn('nexus: the developer credentials file is readable by other users', {
        path: filePath,
        expectedMode: '0600',
      });
    }
    const entry = lookup.usable;
    if (entry === null) {
      throw new NexusWIFNotConfiguredError(developerMessage(lookup, ctx.serverId, filePath));
    }
    return { token: entry.token, expiresAt: entry.expiresAt, serviceKind: '' };
  };
}

/** Reports whether the environment supplies a developer session token. */
export function hasDevTokenEnv(): boolean {
  return (process.env[DEV_TOKEN_ENV] ?? '').trim() !== '';
}

/**
 * Turns the environment-supplied token into a session, applying the same refresh
 * window the file entries are selected against.
 */
function envSession(token: string): IssuedSession {
  if (!/^[\x21-\x7e]+$/.test(token)) {
    throw new NexusWIFNotConfiguredError(
      `nexus: ${DEV_TOKEN_ENV} contains characters an HTTP header cannot carry`,
    );
  }
  const exp = jwtExpiry(token);
  if (exp !== null && exp <= Date.now() + SESSION_REFRESH_WINDOW_MS) {
    throw new NexusWIFNotConfiguredError(
      `nexus: the session token in ${DEV_TOKEN_ENV} expires at ${new Date(exp).toISOString()}, ` +
      'which leaves no room for a refresh. Set it to a freshly issued token, or unset it to ' +
      'use the credentials `westyx dev setup` writes.',
    );
  }
  return {
    token,
    expiresAt: exp ?? Date.now() + DEV_ENV_TOKEN_LIFETIME_MS,
    serviceKind: '',
  };
}

/** The actionable error text for a missing or stale developer credential. */
export function developerMessage(
  lookup: DeveloperLookup,
  serverId: string,
  filePath: string | null,
): string {
  const stale = lookup.stale;
  if (stale !== null) {
    const service = stale.serviceName === '' ? stale.serviceId : stale.serviceName;
    return (
      `nexus: the developer credential for "${service}" ${describeExpiry(stale.expiresAt)}. ` +
      `Run \`westyx dev setup --service=${service}\` to issue a new one.`
    );
  }
  return (
    `nexus: no developer credential for ${serverId}` +
    (filePath === null ? '' : ` in ${filePath}`) +
    '. Run `westyx dev setup --service=<name>` to create one, or set ' +
    `${DEV_TOKEN_ENV} to a session token.`
  );
}

function describeExpiry(expiresAt: number): string {
  if (!Number.isFinite(expiresAt)) return 'carries an unreadable expires_at';
  const at = new Date(expiresAt).toISOString();
  return expiresAt <= Date.now() ? `expired at ${at}` : `expires at ${at}, too soon to be used`;
}

function entryOrigin(endpoint: string): string {
  try {
    return new URL(endpoint).origin.toLowerCase();
  } catch {
    return '';
  }
}

function endpointHost(endpoint: string): string {
  try {
    // `.host`, not `.hostname`: the parser drops a default port and keeps a
    // non-default one, so two local services stay distinct.
    return new URL(endpoint).host.toLowerCase();
  } catch {
    return endpoint.trim().toLowerCase();
  }
}

/**
 * Reads `exp` from an unverified JWT. Scheduling only - the server decides whether
 * a token is valid, so a wrong or absent claim costs a rejected request, not trust.
 */
function jwtExpiry(token: string): number | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const payload = parts[1] ?? '';
  if (payload === '' || payload.length > 8_192) return null;
  try {
    const decoded: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (typeof decoded !== 'object' || decoded === null) return null;
    const exp: unknown = (decoded as { exp?: unknown }).exp;
    return typeof exp === 'number' && Number.isFinite(exp) ? exp * 1_000 : null;
  } catch {
    return null;
  }
}
