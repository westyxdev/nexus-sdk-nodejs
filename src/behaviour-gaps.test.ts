import * as fs from 'node:fs';
import { NexusClientClosedError, NexusResponseMalformedError } from './errors.js';
import { FileSecretManager } from './file-secrets.js';
import { HaltState } from './halt.js';
import { createAgents, destroyAgents } from './http.js';
import { ObserverDispatcher } from './observer.js';
import { StreamManager } from './stream.js';
import { parseEvaluateAB, parseEvaluateFlags, parseSyncResponse } from './sync-schema.js';
import { capturingLogger, startMockServer, waitFor, type MockServer } from './test-helpers.js';

describe('evaluation bodies', () => {
  it.each(['not json', '[]', '{"flags":[]}', '{"flags":{"a":1}}'])('evaluate rejects %j', (body) => {
    expect(() => parseEvaluateFlags(body)).toThrow(NexusResponseMalformedError);
  });

  it('evaluate-ab keeps the results and reads only string entries of missing', () => {
    expect(parseEvaluateAB('{"results":{"a":true},"missing":["b",1,null]}')).toEqual({
      results: { a: true },
      missing: ['b'],
    });
    expect(() => parseEvaluateAB('{"results":{"a":"yes"}}')).toThrow(NexusResponseMalformedError);
  });

  it.each([
    ['not JSON', 'nope'],
    ['a non-string service_kind', '{"synced_at":"t","key_type":"sk","service_kind":1}'],
    ['secrets as an array', '{"synced_at":"t","key_type":"sk","secrets":[]}'],
    ['a config without a value', '{"synced_at":"t","key_type":"sk","configs":{"c":{"source":"s"}}}'],
    ['a secret of an unknown type', '{"synced_at":"t","key_type":"sk","secrets":{"s":{"value":"v","type":"blob"}}}'],
  ])('sync rejects %s', (_label, body) => {
    expect(() => parseSyncResponse(body)).toThrow(NexusResponseMalformedError);
  });

  it('a sync entry without a source or version still decodes', () => {
    const { snapshot } = parseSyncResponse(
      '{"synced_at":"t","key_type":"sk","configs":{"c":{"value":1}},"secrets":{"s":{"value":"v","type":"text"}}}',
    );
    expect(snapshot.configs.c).toEqual({ value: 1, source: '' });
    expect(snapshot.secrets?.s).toEqual({ value: 'v', version: 0, type: 'text', source: '' });
  });
});

describe('FileSecretManager failure paths', () => {
  it('removes the staging file when the rename fails, and publishes nothing', async () => {
    const manager = new FileSecretManager(capturingLogger(), {
      ...fs.promises,
      rename: () => Promise.reject(Object.assign(new Error('EXDEV: cross-device link'), { code: 'EXDEV' })),
    });
    try {
      await expect(manager.write('K', 'v')).rejects.toThrow(/EXDEV/);
      expect(fs.readdirSync(manager.directory)).toEqual([]);
      expect(manager.getPath('K')).toBeUndefined();
    } finally {
      manager.cleanup();
    }
  });

  it('logs a failed removal other than a missing file, and keeps going', async () => {
    const logger = capturingLogger();
    const manager = new FileSecretManager(logger, {
      ...fs.promises,
      unlink: () => Promise.reject(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })),
    });
    try {
      await manager.write('K', 'v1');
      await expect(manager.write('K', 'v2')).resolves.toBeDefined();
      expect(logger.records.some((r) => r.message === 'nexus: removing a secret file failed')).toBe(true);
    } finally {
      manager.cleanup();
    }
  });

  it('forgets a removed key and unlinks its file', async () => {
    const manager = new FileSecretManager(capturingLogger());
    try {
      const file = await manager.write('K', 'v');
      await manager.remove('K');
      expect(manager.getPath('K')).toBeUndefined();
      expect(fs.existsSync(file)).toBe(false);
      expect(manager.getTrackedKeys().size).toBe(0);
    } finally {
      manager.cleanup();
    }
  });

  it('does not publish a file written while it was being cleaned up', async () => {
    let renaming = false;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const manager = new FileSecretManager(capturingLogger(), {
      ...fs.promises,
      rename: async (from: fs.PathLike, to: fs.PathLike) => {
        renaming = true;
        await gate;
        return fs.promises.rename(from, to);
      },
    });
    const writing = manager.write('K', 'v');
    await waitFor(() => renaming);
    manager.cleanup();
    release();
    await expect(writing).rejects.toBeInstanceOf(NexusClientClosedError);
    expect(manager.getPath('K')).toBeUndefined();
    expect(fs.existsSync(manager.directory)).toBe(false);
  });
});

describe('stream statuses that are plain failures', () => {
  const agents = createAgents();
  afterAll(() => {
    destroyAgents(agents);
  });

  function manager(srv: MockServer, attempts: number[]): StreamManager {
    const logger = capturingLogger();
    return new StreamManager({
      endpoint: srv.endpoint,
      observer: new ObserverDispatcher({ onReconnectAttempt: (n) => attempts.push(n) }, logger),
      logger,
      authHeaders: () => Promise.resolve({ 'X-Nexus-API-Key': 'wxs_test' }),
      onSync: () => undefined,
      onAuthExpiring: () => undefined,
      agents: agents.stream,
      pollingScheduleMs: [60_000],
      idleTimeoutMs: 5_000,
      connectTimeoutMs: 1_000,
      halt: new HaltState({ haltRetryMs: 300_000 }),
      timing: { haltRetryMs: 300_000, backoffInitialMs: 20, streamStableMs: 30_000, random: () => 0.999 },
    });
  }

  it.each([
    ['a 503 without Retry-After', 503, '{"error":"shutting_down"}'],
    ['a 423 with another code', 423, '{"error":"other"}'],
    ['a 403 with another code', 403, '{"error":"forbidden"}'],
  ])('%s is retried as a transport failure', async (_label, status, body) => {
    const srv = await startMockServer((_req, res) => res.writeHead(status).end(body));
    const attempts: number[] = [];
    const stream = manager(srv, attempts);
    try {
      stream.connect();
      await waitFor(() => attempts.length >= 1);
      expect(stream.status).not.toBe('fallback');
    } finally {
      stream.disconnect();
      await srv.close();
    }
  });
});
