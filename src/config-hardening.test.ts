import { NexusClient } from './client.js';
import { resolveConfig } from './config.js';
import { NexusConfigError, redactKey } from './errors.js';
import { resolveLogger } from './logger.js';
import { startMockServer, syncPayload, waitFor } from './test-helpers.js';

const env = {};
const base = { apiKey: 'wxs_test' };

describe('redactKey', () => {
  it('keeps only a known Nexus prefix', () => {
    expect(redactKey('wxs_abc')).toBe('wxs_...');
    expect(redactKey('wxp_abc')).toBe('wxp_...');
    expect(redactKey('wxm_abc')).toBe('wxm_...');
    expect(redactKey('mysecret_prod')).toBe('...');
    expect(redactKey('eyJhbGciOi_rest')).toBe('...');
  });
});

describe('NexusConfigError', () => {
  it('caps how much of a rejected value it renders', () => {
    const err = new NexusConfigError('ttl', 'x'.repeat(10_000), 'must be a number');
    expect(err.message.length).toBeLessThan(400);
  });
});

describe('endpoint validation', () => {
  it.each([
    'ftp://localhost',
    'ws://localhost:8080',
    'file://localhost/etc',
    'https://user:pass@svc.westyx.dev',
    'https://svc.westyx.dev/?a=1',
    'https://svc.westyx.dev/#frag',
  ])('rejects %s', (endpoint) => {
    expect(() => resolveConfig({ ...base, endpoint }, env)).toThrow(NexusConfigError);
  });

  it('never echoes credentials embedded in the URL', () => {
    let thrown: unknown = null;
    try {
      resolveConfig({ ...base, endpoint: 'https://user:hunter2@svc.westyx.dev' }, env);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(NexusConfigError);
    expect((thrown as Error).message).not.toContain('hunter2');
    expect(String((thrown as NexusConfigError).value)).not.toContain('hunter2');
  });

  it.each(['https://svc.westyx.dev/?token=s3cret', 'https://svc.westyx.dev/#s3cret'])(
    'never echoes a query string or fragment, which may carry a token (%s)',
    (endpoint) => {
      let thrown: unknown = null;
      try {
        resolveConfig({ ...base, endpoint }, env);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(NexusConfigError);
      expect((thrown as Error).message).not.toContain('s3cret');
    },
  );

  it('never echoes an endpoint it cannot parse', () => {
    let thrown: unknown = null;
    try {
      resolveConfig({ ...base, endpoint: 'https://us er:s3cret/x@[bad?token=s3cret' }, env);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(NexusConfigError);
    expect((thrown as Error).message).toMatch(/is not a valid URL/);
    expect((thrown as Error).message).not.toContain('s3cret');
  });

  it('strips every trailing slash', () => {
    expect(resolveConfig({ ...base, endpoint: 'https://svc.westyx.dev///' }, env).endpoint).toBe(
      'https://svc.westyx.dev',
    );
  });

  it('trims trailing slashes in linear time', () => {
    const endpoint = `https://svc.westyx.dev${'/'.repeat(50_000)}x`;
    const started = performance.now();
    expect(resolveConfig({ ...base, endpoint }, env).endpoint).toBe(endpoint);
    expect(performance.now() - started).toBeLessThan(200);
  });

  it('accepts http on IPv6 loopback', () => {
    expect(resolveConfig({ ...base, endpoint: 'http://[::1]:8080' }, env).endpoint).toBe('http://[::1]:8080');
  });
});

describe('apiKey validation', () => {
  it.each([
    ['a non-string', 5],
    ['a newline', 'wxs_a\nb'],
    ['a space', 'wxs_a b'],
  ])('rejects %s', (_label, apiKey) => {
    expect(() =>
      resolveConfig({ endpoint: 'https://svc.westyx.dev', apiKey: apiKey as unknown as string }, env),
    ).toThrow(NexusConfigError);
  });

  it('rejects an API key together with WIF', () => {
    expect(() =>
      resolveConfig({ endpoint: 'https://svc.westyx.dev', apiKey: 'wxp_x', wif: { enabled: true } }, env),
    ).toThrow(/wif/);
  });
});

describe('durations past what a timer can hold', () => {
  it('are rejected', () => {
    const endpoint = 'https://svc.westyx.dev';
    expect(() => resolveConfig({ ...base, endpoint, ttl: 2 ** 31 }, env)).toThrow(NexusConfigError);
    expect(() => resolveConfig({ ...base, endpoint, requestTimeout: 2 ** 31 }, env)).toThrow(NexusConfigError);
    expect(() => resolveConfig({ ...base, endpoint, sseReconnectCooldown: 35_792 }, env)).toThrow(NexusConfigError);
    expect(() => resolveConfig({ ...base, endpoint, sseReconnectCooldown: [5, 40_000] }, env)).toThrow(/\[1\]/);
  });
});

describe('cancellation', () => {
  it('rejects evaluateAB with the caller signal reason', async () => {
    const srv = await startMockServer((req, res) => {
      if (req.url === '/v1/sync') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(syncPayload()));
        return;
      }
      if (req.url === '/v1/stream') {
        res.writeHead(503).end();
      }
      // evaluate-ab hangs
    });
    const c = await NexusClient.create({ endpoint: srv.endpoint, apiKey: 'wxs_signal' });
    try {
      const controller = new AbortController();
      const reason = new Error('request cancelled by caller');
      const pending = c.evaluateAB(['f'], 'u', undefined, { signal: controller.signal });
      await waitFor(() => srv.requestsTo('/v1/flags/evaluate-ab').length === 1);
      controller.abort(reason);
      await expect(pending).rejects.toBe(reason);
    } finally {
      await c.close();
      await srv.close();
    }
  });

  it('create() with an aborted signal sends nothing', async () => {
    const srv = await startMockServer((_req, res) => res.end('{}'));
    try {
      const reason = new Error('startup cancelled');
      await expect(
        NexusClient.create({ endpoint: srv.endpoint, apiKey: 'wxs_signal' }, { signal: AbortSignal.abort(reason) }),
      ).rejects.toBe(reason);
      expect(srv.requests).toHaveLength(0);
    } finally {
      await srv.close();
    }
  });
});

describe('default logger rendering', () => {
  it('strips terminal escapes and other control characters, and renders the cause', () => {
    const lines: string[] = [];
    const spy = vi.spyOn(process, 'emitWarning').mockImplementation((warning: string | Error) => {
      lines.push(String(warning));
    });
    try {
      const logger = resolveLogger(undefined);
      logger.warn('nexus: x \u001b[31mred\u0007', {
        err: new Error('outer', { cause: new Error('inner reason') }),
      });
    } finally {
      spy.mockRestore();
    }
    expect(lines).toHaveLength(1);
    // eslint-disable-next-line no-control-regex -- asserting control characters are gone
    expect(lines[0]).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    expect(lines[0]).toContain('inner reason');
  });
});
