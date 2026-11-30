import * as http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { NexusClient } from './client';
import {
  NexusApiError,
  NexusError,
  NexusServiceLockedError,
  SERVICE_LOCKED_CODE,
} from './errors';
import { mapErrorResponse, type HttpResponse } from './http';
import { FALLBACK_REASON_SERVICE_LOCKED } from './observer';
import { startMockServer, syncPayload } from './test-helpers';

/** Narrows to an error class, failing the test when the value is not one. */
function narrow<T>(value: unknown, type: abstract new (...args: never[]) => T): T {
  if (!(value instanceof type)) throw new Error(`expected an instance of ${type.name}`);
  return value;
}

const LOCKED = '{"error":"service_locked"}';

function res(statusCode: number, body = ''): HttpResponse {
  return { statusCode, headers: {}, body };
}

describe('423 service_locked error mapping', () => {
  it('maps 423 service_locked to NexusServiceLockedError on every operation', () => {
    for (const op of ['sync', 'setSecret', 'token-exchange', 'evaluateAB']) {
      const err = mapErrorResponse(op, res(423, LOCKED), { abAddon: op === 'evaluateAB' });
      expect(err).toBeInstanceOf(NexusServiceLockedError);
      expect(err).toBeInstanceOf(NexusApiError);
      expect(err).toBeInstanceOf(NexusError);
      expect(narrow(err, NexusApiError).status).toBe(423);
      expect(narrow(err, NexusApiError).code).toBe(SERVICE_LOCKED_CODE);
    }
  });

  it('keeps a 423 with another code as a plain NexusApiError', () => {
    const err = narrow(mapErrorResponse('sync', res(423, '{"error":"other"}')), NexusApiError);
    expect(err).toBeInstanceOf(NexusApiError);
    expect(err).not.toBeInstanceOf(NexusServiceLockedError);
    expect(err.status).toBe(423);
    expect(err.code).toBe('other');
  });
});

describe('423 service_locked runtime behaviour', () => {
  const closers: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()!();
    }
  });

  it('stops SSE stream reconnects on 423 service_locked and fires onFallback(service-locked)', async () => {
    let streamCalls = 0;
    const fallbacks: string[] = [];
    const reconnects: number[] = [];

    const srv = await startMockServer((req: http.IncomingMessage, resp: http.ServerResponse) => {
      if (req.url === '/v1/stream') {
        streamCalls += 1;
        resp.writeHead(423, { 'Content-Type': 'application/json' }).end(LOCKED);
        return;
      }
      resp
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify(syncPayload({ flags: { a: { is_active: true, source: 'env' } } })));
    });
    closers.push(() => srv.close());

    const client = await NexusClient.create({
      endpoint: srv.endpoint,
      apiKey: 'wxs_test_key_1234567890',
      sseReconnectCooldown: 1,
      streamObserver: {
        onFallback: (r) => fallbacks.push(r),
        onReconnectAttempt: (a) => reconnects.push(a),
      },
    });
    closers.push(() => client.close());

    await new Promise((r) => setTimeout(r, 150));
    expect(streamCalls).toBe(1);
    expect(reconnects).toEqual([]);
    expect(fallbacks).toEqual([FALLBACK_REASON_SERVICE_LOCKED]);
  });

  it('throws NexusServiceLockedError on explicit refresh and halts background sync', async () => {
    let locked = false;
    let syncCalls = 0;
    const srv = await startMockServer((req: http.IncomingMessage, resp: http.ServerResponse) => {
      if (req.url === '/v1/stream') {
        resp.writeHead(423, { 'Content-Type': 'application/json' }).end(LOCKED);
        return;
      }
      syncCalls += 1;
      if (locked) {
        resp.writeHead(423, { 'Content-Type': 'application/json' }).end(LOCKED);
        return;
      }
      resp
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify(syncPayload({ flags: { a: { is_active: true, source: 'env' } } })));
    });
    closers.push(() => srv.close());

    const client = await NexusClient.create({
      endpoint: srv.endpoint,
      apiKey: 'wxs_test_key_1234567890',
      ttl: 1_000,
    });
    closers.push(() => client.close());

    locked = true;
    await expect(client.refresh()).rejects.toBeInstanceOf(NexusServiceLockedError);
    const afterLock = syncCalls;
    await new Promise((r) => setTimeout(r, 1_100));
    client.getFlag('a');
    await new Promise((r) => setTimeout(r, 60));
    expect(syncCalls).toBe(afterLock);
  });
});
