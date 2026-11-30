import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { devCredentialsPath, parseDevCredentials, readDevCredentials } from './devcreds.js';

/**
 * The bytes the Westyx CLI's own `devcreds.Save` produced. This package cannot
 * import the CLI's Go package, so its entry shape is a hand-maintained copy of a
 * cross-repo contract and this fixture is the only thing that catches a renamed
 * key. The token values are obvious placeholders, not JWT-shaped: a realistic
 * `eyJ...` string trips every secret scanner, and nothing reads the file's token
 * as a JWT.
 */
const GOLDEN_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'testdata',
  'dev-credentials.golden.json',
);
const GOLDEN = fs.readFileSync(GOLDEN_PATH, 'utf8');

let tmpDir: string;
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = ['HOME', 'APPDATA', 'XDG_CONFIG_HOME'];
const realPlatform = process.platform;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-devcreds-test-'));
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    Reflect.deleteProperty(process.env, key);
  }
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = savedEnv[key];
  }
  setPlatform(realPlatform);
});

function setPlatform(value: string): void {
  Object.defineProperty(process, 'platform', { value, configurable: true });
}

function writeFile(name: string, content: string, mode = 0o600): string {
  // Test-only: tmpDir is a per-test mkdtempSync directory and `name` is a literal
  // from the test bodies - no external input.
  const p = path.join(tmpDir, name); // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal
  fs.writeFileSync(p, content, { mode });
  return p;
}

describe('parseDevCredentials - the document the CLI writes', () => {
  it('reads the golden fixture the CLI produced, field for field', () => {
    const entries = parseDevCredentials(GOLDEN);
    expect(entries).not.toBeNull();
    expect(entries).toHaveLength(2);
    expect(entries?.[0]).toEqual({
      serviceId: 'c3d4e5f6-a7b8-9012-cdef-123456789012',
      serviceName: 'my-backend-api-1',
      endpoint: 'https://swift-ocean-a5rx7.westyx.dev',
      token: 'placeholder-header.placeholder-payload-1.placeholder-signature',
      expiresAt: Date.parse('2026-08-07T18:00:00+02:00'),
    });
    // `environments: null` is what the CLI writes for a Go nil slice, and the
    // second entry's empty tenant_id/project_id are valid, not an error.
    expect(entries?.[1]?.serviceName).toBe('payments-service');
    expect(entries?.[1]?.expiresAt).toBe(Date.parse('2026-08-06T22:00:00Z'));
  });

  it('ignores unknown keys at both levels, so a newer CLI can add fields', () => {
    // This is the guarantee that lets a newer CLI add a field without breaking an
    // older SDK. Do not "harden" the reader by rejecting unknown keys.
    const doc = JSON.stringify({
      version: 1,
      generator: 'westyx-cli/9.9.9',
      credentials: [
        {
          service_id: 's1',
          service_name: 'svc',
          endpoint: 'https://a.example.dev',
          token: 't',
          expires_at: '2030-01-01T00:00:00Z',
          region: 'eu-central-1',
        },
      ],
    });
    const entries = parseDevCredentials(doc);
    expect(entries).toHaveLength(1);
    expect(entries?.[0]?.token).toBe('t');
  });

  it('treats an empty credential list as a valid file with no credentials', () => {
    expect(parseDevCredentials(JSON.stringify({ version: 1, credentials: [] }))).toEqual([]);
  });

  it.each([
    ['a truncated file', '{"version":1,"credentials":['],
    ['a future version', JSON.stringify({ version: 2, credentials: [] })],
    ['a missing version', JSON.stringify({ credentials: [] })],
    ['credentials that is not an array', JSON.stringify({ version: 1, credentials: {} })],
    ['an entry that is not an object', JSON.stringify({ version: 1, credentials: ['x'] })],
    ['a top-level array', JSON.stringify([{ version: 1 }])],
  ])('returns null for %s', (_label, text) => {
    expect(parseDevCredentials(text)).toBeNull();
  });

  it('refuses a document carrying __proto__ and does not pollute Object.prototype', () => {
    // `JSON.parse` preserves `__proto__` as an own property, so this pins the
    // isRecord guard rather than trusting it.
    const doc =
      '{"version":1,"credentials":[{"__proto__":{"admin":true},"token":"t",' +
      '"endpoint":"https://a.example.dev","expires_at":"2030-01-01T00:00:00Z"}]}';
    expect(parseDevCredentials(doc)).toBeNull();
    expect(({} as Record<string, unknown>).admin).toBeUndefined();
  });
});

describe('parseDevCredentials - expires_at', () => {
  function docWith(expiresAt: string): string {
    return JSON.stringify({
      version: 1,
      credentials: [
        {
          service_id: 's',
          service_name: 's',
          endpoint: 'https://a.example.dev',
          token: 't',
          expires_at: expiresAt,
        },
      ],
    });
  }

  it('reads the same instant from the Z form and from a numeric offset', () => {
    // The assertion that catches a reader rewritten to compare strings.
    const utc = parseDevCredentials(docWith('2026-08-07T18:04:05Z'))?.[0]?.expiresAt;
    const offset = parseDevCredentials(docWith('2026-08-07T20:04:05+02:00'))?.[0]?.expiresAt;
    expect(utc).toBe(offset);
    expect(Number.isFinite(utc)).toBe(true);
  });

  it('truncates nanosecond fractional seconds to milliseconds', () => {
    const at = parseDevCredentials(docWith('2030-06-01T12:30:45.123456789+02:00'))?.[0]?.expiresAt;
    expect(at).toBe(Date.parse('2030-06-01T12:30:45.123+02:00'));
  });

  it('yields NaN for an unreadable timestamp, which every bound compares false against', () => {
    const at = parseDevCredentials(docWith('not-a-date'))?.[0]?.expiresAt;
    expect(Number.isNaN(at)).toBe(true);
  });
});

describe('readDevCredentials', () => {
  it('reads a file from disk and reports a 0600 file as not permissive', async () => {
    const p = writeFile('dev-credentials.json', GOLDEN, 0o600);
    const file = await readDevCredentials(p);
    expect(file?.entries).toHaveLength(2);
    expect(file?.permissive).toBe(false);
  });

  it('reports a group- or world-readable file as permissive', async () => {
    const p = writeFile('loose.json', GOLDEN, 0o644);
    const file = await readDevCredentials(p);
    expect(file?.permissive).toBe(true);
    expect(file?.entries).toHaveLength(2);
  });

  it('returns null for a missing path, a directory, and an oversized file', async () => {
    await expect(readDevCredentials(path.join(tmpDir, 'absent.json'))).resolves.toBeNull();
    await expect(readDevCredentials(tmpDir)).resolves.toBeNull();
    const big = writeFile('big.json', 'x'.repeat(1_048_577));
    await expect(readDevCredentials(big)).resolves.toBeNull();
  });
});

describe('devCredentialsPath - parity with Go os.UserConfigDir', () => {
  it('uses $XDG_CONFIG_HOME on linux when it is absolute', () => {
    setPlatform('linux');
    process.env.HOME = '/home/dev';
    process.env.XDG_CONFIG_HOME = '/xdg';
    expect(devCredentialsPath()).toBe('/xdg/westyx/dev-credentials.json');
  });

  it('refuses a relative $XDG_CONFIG_HOME, exactly as Go does', () => {
    setPlatform('linux');
    process.env.HOME = '/home/dev';
    process.env.XDG_CONFIG_HOME = 'relative/config';
    expect(devCredentialsPath()).toBeNull();
  });

  it('falls back to $HOME/.config on linux', () => {
    setPlatform('linux');
    process.env.HOME = '/home/dev';
    expect(devCredentialsPath()).toBe('/home/dev/.config/westyx/dev-credentials.json');
  });

  it('uses Library/Application Support on darwin', () => {
    setPlatform('darwin');
    process.env.HOME = '/Users/dev';
    expect(devCredentialsPath()).toBe(
      '/Users/dev/Library/Application Support/westyx/dev-credentials.json',
    );
  });

  it('uses %AppData% on win32', () => {
    setPlatform('win32');
    process.env.APPDATA = 'C:\\Users\\dev\\AppData\\Roaming';
    expect(devCredentialsPath()).toBe(
      path.join('C:\\Users\\dev\\AppData\\Roaming', 'westyx', 'dev-credentials.json'),
    );
  });

  it('returns null when the platform has no home to resolve', () => {
    setPlatform('linux');
    expect(devCredentialsPath()).toBeNull();
    setPlatform('win32');
    expect(devCredentialsPath()).toBeNull();
  });
});
