import * as path from 'node:path';
import { readBoundedFile, type BoundedFile } from './bounded-file';

const CRED_FILE_NAME = 'dev-credentials.json';
const CRED_DIR_NAME = 'westyx';

/** The only file version this reader understands. */
const SUPPORTED_VERSION = 1;

/** Refuse a file larger than this rather than reading it into memory. */
const MAX_FILE_BYTES = 1_048_576;

/**
 * One credential entry from the file the Westyx CLI writes. The field set mirrors
 * the CLI's `devcreds.Entry`; only the keys the SDK uses are kept.
 */
export interface DevCredentialEntry {
  readonly serviceId: string;
  readonly serviceName: string;
  readonly endpoint: string;
  readonly token: string;
  /** Epoch milliseconds; `NaN` when `expires_at` could not be parsed. */
  readonly expiresAt: number;
}

/** What `readDevCredentials` found, including the mode the file carries. */
export interface DevCredentialsFile {
  readonly entries: DevCredentialEntry[];
  /**
   * `true` when the file is group- or world-readable on a POSIX platform. The
   * caller warns; refusing to read would not un-expose an already exposed token.
   */
  readonly permissive: boolean;
}

/**
 * The path the Westyx CLI writes, resolved the way Go's `os.UserConfigDir`
 * resolves it - the SDK and the CLI must agree, so `$HOME` is read directly
 * rather than through `os.homedir()`, whose passwd fallback would name a
 * directory the CLI never writes to.
 */
export function devCredentialsPath(): string | null {
  const home = process.env.HOME ?? '';
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA ?? '';
    return appData === '' ? null : path.join(appData, CRED_DIR_NAME, CRED_FILE_NAME);
  }
  if (process.platform === 'darwin') {
    return home === ''
      ? null
      : path.join(home, 'Library', 'Application Support', CRED_DIR_NAME, CRED_FILE_NAME);
  }
  const xdg = process.env.XDG_CONFIG_HOME ?? '';
  if (xdg !== '') {
    // Go refuses a relative XDG_CONFIG_HOME; so does the CLI, so there is no file.
    return path.isAbsolute(xdg) ? path.join(xdg, CRED_DIR_NAME, CRED_FILE_NAME) : null;
  }
  return home === '' ? null : path.join(home, '.config', CRED_DIR_NAME, CRED_FILE_NAME);
}

/**
 * Reads and parses the file. `null` means "no usable credentials here".
 *
 * The promises API throughout: a synchronous read on the resolution path would
 * block the event loop for the whole process.
 */
export async function readDevCredentials(filePath: string): Promise<DevCredentialsFile | null> {
  let file: BoundedFile;
  try {
    // One handle for the checks and the read, and never through a symlink: the CLI
    // writes a regular file, so a link at this path is not one it wrote.
    file = await readBoundedFile(filePath, { maxBytes: MAX_FILE_BYTES, noFollow: true });
  } catch {
    return null;
  }
  const permissive = process.platform !== 'win32' && (file.mode & 0o077) !== 0;
  const entries = parseDevCredentials(file.text);
  return entries === null ? null : { entries, permissive };
}

/**
 * Reads the document the CLI emits: a `version` and a `credentials` array of flat
 * objects. Anything else makes the whole file unusable and returns `null` - a
 * credentials file is never partially salvaged. Unknown keys are ignored so a
 * newer CLI can add fields without breaking an older SDK.
 */
export function parseDevCredentials(text: string): DevCredentialEntry[] | null {
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(root) || root.version !== SUPPORTED_VERSION) return null;
  const raw = root.credentials;
  if (!Array.isArray(raw)) return null;

  const entries: DevCredentialEntry[] = [];
  for (const item of raw) {
    if (!isRecord(item)) return null;
    entries.push({
      serviceId: str(item.service_id),
      serviceName: str(item.service_name),
      endpoint: str(item.endpoint),
      token: str(item.token),
      expiresAt: Date.parse(str(item.expires_at)),
    });
  }
  return entries;
}

/**
 * A plain JSON object. The `__proto__` guard matters because `JSON.parse`
 * preserves that key: it is inert on the fields read above, but this predicate is
 * the boundary where a locally writable file stops being `any`, so it refuses the
 * key rather than relying on every future caller not to spread the object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !Object.hasOwn(value, '__proto__')
  );
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
