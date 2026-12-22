import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as tls from 'node:tls';
import { NexusConfigError } from './errors.js';
import {
  CA_CERT_ENV,
  CLOSED_NETWORK_ENV,
  DEFAULT_PROXY_PORT,
  PROXY_PORT_ENV,
  PROXY_URL_ENV,
  resolveConfig,
  resolveDuration,
  resolvePollingScheduleMs,
} from './config.js';
import { capturingLogger } from './test-helpers.js';

const BASE = { endpoint: 'https://svc.example.dev', apiKey: 'wxs_test' } as const;

describe('resolvePollingScheduleMs', () => {
  it('defaults to [5,10,20,40,60] minutes in ms', () => {
    expect(resolvePollingScheduleMs(undefined)).toEqual([
      300_000, 600_000, 1_200_000, 2_400_000, 3_600_000,
    ]);
  });

  it('accepts a fixed interval as a single-entry schedule', () => {
    expect(resolvePollingScheduleMs(2)).toEqual([120_000]);
  });

  it('maps a custom schedule from minutes to ms', () => {
    expect(resolvePollingScheduleMs([1, 3, 10])).toEqual([60_000, 180_000, 600_000]);
  });

  // A cooldown of "0" (or negative/NaN/Infinity/sub-minute) is a mistake; rejecting it
  // beats silently coercing to a plausible-looking default that hides the bug.
  it.each([
    ['zero', 0],
    ['negative', -5],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['below one minute', 0.5],
  ])('rejects %s', (_label, value) => {
    expect(() => resolvePollingScheduleMs(value)).toThrow(NexusConfigError);
  });

  it('rejects an array entry that is out of range, naming its index', () => {
    expect(() => resolvePollingScheduleMs([5, 0, 10])).toThrow(/sseReconnectCooldown\[1\]/);
  });

  /**
   * The empty array is the one that mattered most: it produced a schedule of length
   * zero, so the fallback path indexed `schedule[-1]`, got `undefined`, and handed
   * that to `setTimeout` - which treats it as zero. The result was a reconnect loop
   * against the backend at whatever rate the event loop allowed.
   */
  it('rejects an empty array rather than producing a zero delay', () => {
    expect(() => resolvePollingScheduleMs([])).toThrow(/must not be an empty array/);
  });

  /**
   * TypeScript would refuse this, but the package is published as JavaScript and
   * plain-JS callers exist. The old code reached `raw.map` and threw a TypeError from
   * inside an SSE response handler, where nothing catches it: an uncaught exception,
   * i.e. process exit.
   */
  it.each([
    ['a string', '10'],
    ['a boolean', true],
    ['an object', { minutes: 5 }],
  ])('rejects %s at construction instead of failing inside the stream', (_label, value) => {
    expect(() => resolvePollingScheduleMs(value)).toThrow(NexusConfigError);
  });
});

describe('resolveDuration', () => {
  it('takes the default only for undefined and null', () => {
    expect(resolveDuration('ttl', undefined, 60_000, 1_000)).toBe(60_000);
    expect(resolveDuration('ttl', null, 60_000, 1_000)).toBe(60_000);
  });

  /**
   * `config.ttl ?? DEFAULT` let `0` through, and a zero poll interval is a
   * `setTimeout(…, 0)` loop hitting the backend as fast as the event loop turns.
   */
  it('rejects zero rather than treating it as unset', () => {
    expect(() => resolveDuration('ttl', 0, 60_000, 1_000)).toThrow(/at least 1000ms/);
  });

  it.each([
    ['negative', -1],
    ['fractional', 1_500.5],
    ['NaN', Number.NaN],
    ['a string', '5000'],
  ])('rejects %s', (_label, value) => {
    expect(() => resolveDuration('ttl', value, 60_000, 1_000)).toThrow(NexusConfigError);
  });

  it('names the option and the offending value', () => {
    expect(() => resolveDuration('streamIdleTimeout', 5, 90_000, 1_000)).toThrow(
      /"streamIdleTimeout".*at least 1000ms.*got 5/,
    );
  });
});

describe('resolveConfig', () => {
  it('rejects a missing endpoint', () => {
    expect(() => resolveConfig({ endpoint: '', apiKey: 'wxs_x' })).toThrow(/"endpoint" is required/);
  });

  it('rejects an unparseable endpoint', () => {
    expect(() => resolveConfig({ endpoint: 'not a url', apiKey: 'wxs_x' })).toThrow(
      /is not a valid URL/,
    );
  });

  it('rejects plain http on a non-loopback host', () => {
    expect(() => resolveConfig({ endpoint: 'http://svc.example.dev', apiKey: 'wxs_x' })).toThrow(
      /must use https/,
    );
  });

  it.each(['http://localhost:8080', 'http://127.0.0.1:3000', 'http://[::1]:9000'])(
    'allows plain http on %s',
    (endpoint) => {
      expect(() => resolveConfig({ endpoint, apiKey: 'wxs_x' })).not.toThrow();
    },
  );

  it('requires an apiKey unless WIF is enabled', () => {
    expect(() => resolveConfig({ endpoint: BASE.endpoint })).toThrow(/"apiKey" is required/);
    expect(() =>
      resolveConfig({ endpoint: BASE.endpoint, wif: { enabled: true } }),
    ).not.toThrow();
  });

  it('strips a trailing slash from the endpoint', () => {
    expect(resolveConfig({ ...BASE, endpoint: 'https://svc.example.dev/' }).endpoint).toBe(
      'https://svc.example.dev',
    );
  });

  it('applies every default', () => {
    const resolved = resolveConfig({ ...BASE });
    expect(resolved.ttlMs).toBe(60_000);
    expect(resolved.streamIdleTimeoutMs).toBe(90_000);
    expect(resolved.connectTimeoutMs).toBe(10_000);
    expect(resolved.requestTimeoutMs).toBe(30_000);
    expect(resolved.pollingScheduleMs).toHaveLength(5);
  });

  /**
   * An idle deadline shorter than the backend's keepalive interval would expire on a
   * perfectly healthy connection. It is accepted - it is the caller's knob - but not
   * silently.
   */
  it('warns when the idle timeout approaches the backend keepalive interval', () => {
    const logger = capturingLogger();
    resolveConfig({ ...BASE, streamIdleTimeout: 20_000, logger });
    expect(logger.dump()).toMatch(/close to the backend keepalive interval/);
  });

  it('does not warn for the default idle timeout', () => {
    const logger = capturingLogger();
    resolveConfig({ ...BASE, logger });
    expect(logger.records).toHaveLength(0);
  });
});

function derLength(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTlv(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
}

function derOid(oid: string): Buffer {
  const arcs = oid.split('.').map(Number);
  const out = [40 * arcs[0]! + arcs[1]!];
  for (const arc of arcs.slice(2)) {
    const enc: number[] = [arc & 0x7f];
    let v = arc >>> 7;
    while (v > 0) {
      enc.unshift((v & 0x7f) | 0x80);
      v >>>= 7;
    }
    out.push(...enc);
  }
  return derTlv(0x06, Buffer.from(out));
}

function generateSelfSignedCaPem(cn: string): string {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  const sigAlg = derTlv(0x30, derOid('1.2.840.10045.4.3.2'));
  const name = derTlv(
    0x30,
    derTlv(0x31, derTlv(0x30, derOid('2.5.4.3'), derTlv(0x0c, Buffer.from(cn, 'utf8')))),
  );
  const now = new Date(Date.now() - 60_000);
  const later = new Date(Date.now() + 86_400_000);
  const fmt = (d: Date): Buffer =>
    Buffer.from(
      `${String(d.getUTCFullYear()).slice(2)}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}${String(d.getUTCHours()).padStart(2, '0')}${String(d.getUTCMinutes()).padStart(2, '0')}${String(d.getUTCSeconds()).padStart(2, '0')}Z`,
      'ascii',
    );
  const validity = derTlv(0x30, derTlv(0x17, fmt(now)), derTlv(0x17, fmt(later)));
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const basicConstraints = derTlv(
    0x30,
    derOid('2.5.29.19'),
    derTlv(0x01, Buffer.from([0xff])),
    derTlv(0x04, derTlv(0x30, derTlv(0x01, Buffer.from([0xff])))),
  );
  const extensions = derTlv(0xa3, derTlv(0x30, basicConstraints));
  const tbs = derTlv(
    0x30,
    derTlv(0xa0, derTlv(0x02, Buffer.from([2]))),
    derTlv(0x02, Buffer.from([1])),
    sigAlg,
    name,
    validity,
    name,
    spki,
    extensions,
  );
  const sig = crypto.sign('sha256', tbs, privateKey);
  const cert = derTlv(0x30, tbs, sigAlg, derTlv(0x03, Buffer.from([0]), sig));
  const lines = cert.toString('base64').match(/.{1,64}/g) ?? [];
  return `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----\n`;
}

describe('resolveConfig closed-network proxy and CA', () => {
  it('defaults to no proxy and no custom CA when unset', () => {
    const resolved = resolveConfig({ ...BASE }, {});
    expect(resolved.proxyUrl).toBeUndefined();
    expect(resolved.ca).toBeUndefined();
    expect(resolved.useEnvProxy).toBe(false);
  });

  it('uses DEFAULT_PROXY_PORT (24790) when closedNetwork is true', () => {
    expect(DEFAULT_PROXY_PORT).toBe(24_790);
    const resolved = resolveConfig({ ...BASE, closedNetwork: true }, {});
    expect(resolved.proxyUrl?.href).toBe('http://127.0.0.1:24790/');
  });

  it('honors env vars with whitespace trimming and treats empty-after-trim as unset', () => {
    const r1 = resolveConfig({ ...BASE }, { [CLOSED_NETWORK_ENV]: '  TRUE  ', [PROXY_PORT_ENV]: ' 31280 ' });
    expect(r1.proxyUrl?.href).toBe('http://127.0.0.1:31280/');

    const r2 = resolveConfig({ ...BASE }, { [CLOSED_NETWORK_ENV]: '1' });
    expect(r2.proxyUrl?.href).toBe('http://127.0.0.1:24790/');

    const r3 = resolveConfig(
      { ...BASE, proxyUrl: '   ', closedNetwork: false },
      { [PROXY_URL_ENV]: 'http://wxnet-sidecar:24790' },
    );
    expect(r3.proxyUrl).toBeUndefined();

    const r4 = resolveConfig({ ...BASE }, { [CLOSED_NETWORK_ENV]: '   ', [PROXY_URL_ENV]: '   ', [PROXY_PORT_ENV]: '  ' });
    expect(r4.proxyUrl).toBeUndefined();
  });

  it('applies ADR 0010 per-field precedence', () => {
    // Explicit closedNetwork: false disables proxy even if env vars are set.
    const disabled = resolveConfig(
      { ...BASE, closedNetwork: false },
      {
        [CLOSED_NETWORK_ENV]: 'true',
        [PROXY_URL_ENV]: 'http://wxnet-sidecar:24790',
        NODE_USE_ENV_PROXY: '1',
      },
    );
    expect(disabled.proxyUrl).toBeUndefined();
    expect(disabled.useEnvProxy).toBe(true);

    // Explicit closedNetwork: true honors WESTYX_PROXY_URL over loopback default.
    const compose = resolveConfig(
      { ...BASE, closedNetwork: true, proxyPort: 25_000 },
      { [PROXY_URL_ENV]: 'http://wxnet-sidecar:24790' },
    );
    expect(compose.proxyUrl?.href).toBe('http://wxnet-sidecar:24790/');

    // Explicit proxyUrl overrides env WESTYX_PROXY_URL and implicitly enables proxy mode.
    const explicit = resolveConfig(
      { ...BASE, proxyUrl: 'http://override:18080' },
      { [PROXY_URL_ENV]: 'http://env-proxy:24790', NODE_USE_ENV_PROXY: '1' },
    );
    expect(explicit.proxyUrl?.href).toBe('http://override:18080/');
    expect(explicit.useEnvProxy).toBe(false);

    // Explicit proxyPort overrides env WESTYX_PROXY_PORT.
    const portOverride = resolveConfig(
      { ...BASE, proxyPort: 29_001 },
      { [CLOSED_NETWORK_ENV]: 'true', [PROXY_PORT_ENV]: '28001' },
    );
    expect(portOverride.proxyUrl?.href).toBe('http://127.0.0.1:29001/');

    // Explicit proxyUrl with closedNetwork: false fails closed and redacts userinfo.
    try {
      resolveConfig({
        ...BASE,
        closedNetwork: false,
        proxyUrl: 'http://alice:super-secret@proxy.internal:24790',
      }, {});
      expect.fail('expected NexusConfigError');
    } catch (err) {
      expect(err).toBeInstanceOf(NexusConfigError);
      expect((err as NexusConfigError).message).not.toContain('alice');
      expect((err as NexusConfigError).message).not.toContain('super-secret');
      expect(String((err as NexusConfigError).value)).not.toContain('super-secret');
    }
  });

  it('rejects https://, query, fragment, path, missing host, unparseable URL, and userinfo with redaction', () => {
    const cases = [
      'https://wxnet-sidecar:24790',
      'socks5://wxnet-sidecar:1080',
      'http://wxnet-sidecar:24790/path',
      'http://wxnet-sidecar:24790?foo=bar',
      'http://wxnet-sidecar:24790#frag',
    ];
    for (const url of cases) {
      expect(() => resolveConfig({ ...BASE, proxyUrl: url }, {})).toThrow(NexusConfigError);
    }

    // Userinfo must be rejected AND redacted in both message and value, including malformed forms.
    for (const url of [
      'http://secretuser:secretpass@wxnet-sidecar:24790',
      'http://secretuser:secretpass@wxnet-sidecar:notaport',
      'http://onlytoken@wxnet-sidecar:24790',
      'secretuser:secretpass@wxnet-sidecar:24790',
      'http://http://secretuser:secretpass@wxnet-sidecar:24790',
      'http://wxnet-sidecar:24790/secretuser:secretpass@x',
    ]) {
      for (const closedNetwork of [undefined, false] as const) {
        try {
          resolveConfig(
            { ...BASE, proxyUrl: url, ...(closedNetwork === undefined ? {} : { closedNetwork }) },
            {},
          );
          expect.fail(`expected rejection for ${url} (closedNetwork=${String(closedNetwork)})`);
        } catch (err) {
          expect(err).toBeInstanceOf(NexusConfigError);
          const configErr = err as NexusConfigError;
          expect(configErr.message).not.toContain('secretuser');
          expect(configErr.message).not.toContain('secretpass');
          expect(configErr.message).not.toContain('onlytoken');
          expect(String(configErr.value)).not.toContain('secretuser');
          expect(String(configErr.value)).not.toContain('secretpass');
          expect(String(configErr.value)).not.toContain('onlytoken');
        }
      }
    }
  });

  it('rejects invalid proxyPort even when proxy is disabled or proxyUrl is set', () => {
    for (const badPort of [0, -1, 65_536, 24_790.5, Number.NaN, '24790' as unknown as number]) {
      expect(() => resolveConfig({ ...BASE, closedNetwork: false, proxyPort: badPort }, {})).toThrow(
        NexusConfigError,
      );
      expect(() =>
        resolveConfig({ ...BASE, proxyUrl: 'http://wxnet:24790', proxyPort: badPort }, {}),
      ).toThrow(NexusConfigError);
    }
    for (const badEnvPort of ['0', '-5', '65536', '24790.5', 'abc', '99999999999999999999']) {
      expect(() =>
        resolveConfig({ ...BASE, closedNetwork: false }, { [PROXY_PORT_ENV]: badEnvPort }),
      ).toThrow(NexusConfigError);
    }
  });

  it('rejects invalid closedNetwork boolean values', () => {
    expect(() =>
      resolveConfig({ ...BASE, closedNetwork: 'yes' as unknown as boolean }, {}),
    ).toThrow(NexusConfigError);
    expect(() => resolveConfig({ ...BASE }, { [CLOSED_NETWORK_ENV]: 'maybe' })).toThrow(
      NexusConfigError,
    );
  });

  it('rejects non-https Nexus endpoint when proxy mode is active', () => {
    expect(() =>
      resolveConfig({ endpoint: 'http://localhost:8080', apiKey: 'wxs_x', closedNetwork: true }, {}),
    ).toThrow(/must use https/);
    expect(() =>
      resolveConfig(
        { endpoint: 'http://127.0.0.1:8080', apiKey: 'wxs_x' },
        { [PROXY_URL_ENV]: 'http://wxnet-sidecar:24790' },
      ),
    ).toThrow(/must use https/);
  });

  it('validates non-string proxyUrl and caCertFile options', () => {
    expect(() =>
      resolveConfig({ ...BASE, proxyUrl: 123 as unknown as string }, {}),
    ).toThrow(NexusConfigError);
    expect(() =>
      resolveConfig({ ...BASE, caCertFile: 123 as unknown as string }, {}),
    ).toThrow(NexusConfigError);
  });

  it('loads and validates custom CA PEM standalone and augments default root CAs', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-ca-test-'));
    try {
      const ca1 = generateSelfSignedCaPem('Test CA 1');
      const ca2 = generateSelfSignedCaPem('Test CA 2');
      const validFile = path.join(tmpDir, 'ca.pem');
      fs.writeFileSync(validFile, `# comment header\n${ca1}\n${ca2}`);

      const resolved = resolveConfig({ ...BASE }, { [CA_CERT_ENV]: validFile, NODE_USE_ENV_PROXY: '1' });
      expect(resolved.proxyUrl).toBeUndefined();
      // Standalone WESTYX_CA_CERT preserves ambient env proxy behavior.
      expect(resolved.useEnvProxy).toBe(true);
      expect(resolved.ca).toBeDefined();
      const defaultCount = (
        typeof tls.getCACertificates === 'function'
          ? tls.getCACertificates('default')
          : tls.rootCertificates
      ).length;
      expect(resolved.ca!.length).toBe(defaultCount + 2);
      expect(resolved.ca!.slice(-2)).toEqual([ca1.trim(), ca2.trim()]);

      // Missing file
      expect(() =>
        resolveConfig({ ...BASE, caCertFile: path.join(tmpDir, 'missing.pem') }, {}),
      ).toThrow(NexusConfigError);

      // Directory instead of regular file
      expect(() => resolveConfig({ ...BASE, caCertFile: tmpDir }, {})).toThrow(NexusConfigError);

      // Empty file
      const emptyFile = path.join(tmpDir, 'empty.pem');
      fs.writeFileSync(emptyFile, '');
      expect(() => resolveConfig({ ...BASE, caCertFile: emptyFile }, {})).toThrow(NexusConfigError);

      // Comment-only file
      const commentFile = path.join(tmpDir, 'comment.pem');
      fs.writeFileSync(commentFile, '# just a comment\n');
      expect(() => resolveConfig({ ...BASE, caCertFile: commentFile }, {})).toThrow(NexusConfigError);

      // Unclosed BEGIN block
      const unclosedFile = path.join(tmpDir, 'unclosed.pem');
      fs.writeFileSync(unclosedFile, '-----BEGIN CERTIFICATE-----\nAAAA\n');
      expect(() => resolveConfig({ ...BASE, caCertFile: unclosedFile }, {})).toThrow(NexusConfigError);

      // Nested/malformed BEGIN block
      const nestedFile = path.join(tmpDir, 'nested.pem');
      fs.writeFileSync(
        nestedFile,
        '-----BEGIN CERTIFICATE-----\n-----BEGIN CERTIFICATE-----\n-----END CERTIFICATE-----\n',
      );
      expect(() => resolveConfig({ ...BASE, caCertFile: nestedFile }, {})).toThrow(NexusConfigError);

      // Corrupt PEM content
      const corruptFile = path.join(tmpDir, 'corrupt.pem');
      fs.writeFileSync(
        corruptFile,
        '-----BEGIN CERTIFICATE-----\nbm90LWEtY2VydA==\n-----END CERTIFICATE-----\n',
      );
      expect(() => resolveConfig({ ...BASE, caCertFile: corruptFile }, {})).toThrow(NexusConfigError);

      // Oversized file (> 1 MiB)
      const hugeFile = path.join(tmpDir, 'huge.pem');
      fs.writeFileSync(hugeFile, 'A'.repeat(1_024 * 1_024 + 10));
      expect(() => resolveConfig({ ...BASE, caCertFile: hugeFile }, {})).toThrow(NexusConfigError);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
