import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { NexusLogFields, NexusLogger } from './logger';
import type { SyncResponse } from './types';

/**
 * Test support. Not part of the package: `tsup` bundles from `src/index.ts`, which
 * never reaches this file, so it cannot end up in `dist/`.
 */

export interface CapturedRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: string;
}

export interface MockServer {
  readonly endpoint: string;
  readonly requests: CapturedRequest[];
  /** Requests to a given path, in arrival order. */
  requestsTo(path: string): CapturedRequest[];
  close(): Promise<void>;
}

export type MockHandler = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ctx: { body: string; requests: CapturedRequest[] },
) => void;

/**
 * Starts a loopback HTTP server and records every request.
 *
 * `close()` forcibly drops live connections before closing. Without that, closing
 * blocks until an open SSE request ends - which is never, for a stream test - and
 * the suite hangs instead of failing.
 */
export async function startMockServer(handler: MockHandler): Promise<MockServer> {
  const requests: CapturedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      requests.push({
        method: req.method ?? '',
        path: req.url ?? '',
        headers: req.headers,
        body,
      });
      handler(req, res, { body, requests });
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    endpoint: `http://127.0.0.1:${String(port)}`,
    requests,
    requestsTo: (path) => requests.filter((r) => r.path === path),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  };
}

/** A minimal but complete `/v1/sync` payload. */
export function syncPayload(overrides: Partial<SyncResponse> = {}): SyncResponse {
  return {
    synced_at: '2026-07-28T10:00:00Z',
    key_type: 'sk',
    service_kind: 'backend',
    configs: {},
    flags: {},
    ...overrides,
  };
}

/** Serves one `/v1/sync` body and 404s everything else. */
export function syncOnly(body: string | SyncResponse): MockHandler {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return (req, res) => {
    if (req.url === '/v1/sync') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(text);
      return;
    }
    res.writeHead(404).end();
  };
}

export interface RecordedLog {
  readonly level: 'debug' | 'info' | 'warn' | 'error';
  readonly message: string;
  readonly fields: NexusLogFields | undefined;
}

export interface CapturingLogger extends NexusLogger {
  readonly records: RecordedLog[];
  /** Every record rendered as one searchable string. */
  dump(): string;
}

/** A logger that keeps everything, for assertions about what the SDK logs. */
export function capturingLogger(): CapturingLogger {
  const records: RecordedLog[] = [];
  const record =
    (level: RecordedLog['level']) =>
    (message: string, fields?: NexusLogFields): void => {
      records.push({ level, message, fields });
    };
  return {
    records,
    debug: record('debug'),
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
    dump: () =>
      records
        .map((r) => `${r.level} ${r.message} ${safeStringify(r.fields)}`)
        .join('\n'),
  };
}

/**
 * Renders log fields for the leak assertions, following `Error` properties too - a
 * secret hidden inside an error's message or stack is still leaked.
 */
function safeStringify(value: unknown): string {
  if (value === undefined) return '';
  const seen = new WeakSet();
  return JSON.stringify(value, (_key, entry: unknown) => {
    if (entry instanceof Error) {
      return { name: entry.name, message: entry.message, stack: entry.stack };
    }
    if (typeof entry === 'bigint') return entry.toString();
    if (typeof entry === 'object' && entry !== null) {
      if (seen.has(entry)) return '[circular]';
      seen.add(entry);
    }
    return entry;
  });
}

/** Resolves after `ms`, for tests that need a real timer to elapse. */
export function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Polls `condition` until it holds or the deadline passes. Preferred over a fixed
 * sleep, which either flakes or wastes time.
 */
export async function waitFor(
  condition: () => boolean,
  { timeoutMs = 2_000, intervalMs = 10 }: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  if (condition()) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setInterval(() => {
      if (condition()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() >= deadline) {
        clearInterval(timer);
        reject(new Error(`waitFor: condition still false after ${String(timeoutMs)}ms`));
      }
    }, intervalMs);
  });
}
