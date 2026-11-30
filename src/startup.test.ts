import { NexusClient } from './client.js';
import { LOG_STARTUP_ENV, STARTUP_NAMES_LIMIT, startupLine, startupNames } from './logger.js';
import { capturingLogger, startMockServer, syncPayload, type MockServer } from './test-helpers.js';

const SECRET_VALUE = 'hunter2-plaintext';

async function server(): Promise<MockServer> {
  return startMockServer((req, res) => {
    if (req.url !== '/v1/sync') {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify(
        syncPayload({
          configs: { 'b.config': { value: 'x', source: 's' }, 'a.config': { value: 'y', source: 's' } },
          secrets: { DB_PASSWORD: { value: SECRET_VALUE, version: 1, type: 'text', source: 's' } },
          flags: { 'new.checkout': { is_active: true, source: 's' } },
        }),
      ),
    );
  });
}

describe('the startup summary', () => {
  let stderr: string[];
  let restore: () => void;

  beforeEach(() => {
    stderr = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      stderr.push(String(chunk));
      return true;
    });
    restore = () => {
      spy.mockRestore();
    };
  });

  afterEach(() => {
    restore();
    vi.unstubAllEnvs();
  });

  it('names what the first sync delivered through the logger, never a value', async () => {
    const srv = await server();
    const logger = capturingLogger();
    const client = await NexusClient.create({ endpoint: srv.endpoint, apiKey: 'wxs_test', logger });
    try {
      const record = logger.records.find((r) => r.message === 'nexus: client loaded');
      expect(record?.level).toBe('info');
      expect(record?.fields).toMatchObject({
        configs: ['a.config', 'b.config'],
        secrets: ['DB_PASSWORD'],
        flags: ['new.checkout'],
      });
      expect(logger.dump()).not.toContain(SECRET_VALUE);
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it('writes one line to standard error when the variable is set and no logger is given', async () => {
    vi.stubEnv(LOG_STARTUP_ENV, '1');
    const srv = await server();
    const client = await NexusClient.create({ endpoint: srv.endpoint, apiKey: 'wxs_test' });
    try {
      expect(stderr).toEqual([
        'westyx-nexus: client loaded configs=[a.config, b.config] secrets=[DB_PASSWORD] flags=[new.checkout]\n',
      ]);
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it('stays silent without the variable, or when a logger is given', async () => {
    const srv = await server();
    const silent = await NexusClient.create({ endpoint: srv.endpoint, apiKey: 'wxs_test' });
    await silent.close();
    vi.stubEnv(LOG_STARTUP_ENV, '1');
    const withLogger = await NexusClient.create({
      endpoint: srv.endpoint,
      apiKey: 'wxs_test',
      logger: capturingLogger(),
    });
    await withLogger.close();
    await srv.close();
    expect(stderr.filter((l) => l.includes('client loaded'))).toEqual([]);
  });
});

describe('startupNames', () => {
  it('sorts, and caps a long list with a count', () => {
    const keys = Array.from({ length: STARTUP_NAMES_LIMIT + 3 }, (_, i) => `k${String(i).padStart(3, '0')}`);
    const names = startupNames([...keys].reverse());
    expect(names).toHaveLength(STARTUP_NAMES_LIMIT + 1);
    expect(names[0]).toBe('k000');
    expect(names.at(-1)).toBe('+3 more');
  });

  it('keeps the line to one line whatever a key holds', () => {
    const line = startupLine({ configs: ['a\nforged record'], secrets: [], flags: [] });
    expect(line.split('\n')).toEqual(['westyx-nexus: client loaded configs=[a forged record] secrets=[] flags=[]', '']);
  });
});
