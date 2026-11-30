import * as http from 'node:http';

/** 64 KiB - identity tokens are small. */
export const METADATA_BODY_CAP = 65_536;
const DEFAULT_TIMEOUT_MS = 2_000;

/**
 * The agent every metadata request uses. Never `http.globalAgent`: with Node's env
 * proxy on, that agent sends plain-HTTP requests - and the identity tokens they
 * return - through `HTTP_PROXY`. `proxyEnv: {}` opts out explicitly, so a future
 * default that lets custom agents inherit the environment cannot opt back in.
 */
const METADATA_AGENT = new http.Agent({ keepAlive: false, proxyEnv: {} } as http.AgentOptions);

/** A bounded metadata/IMDS HTTP response. */
export interface MetadataResponse {
  readonly statusCode?: number | undefined;
  readonly body: string;
}

/**
 * The core SDK carries the same helper for the GCP and Azure metadata endpoints; it
 * is duplicated rather than shared because sharing would put an internal HTTP
 * utility on the core's public API.
 *
 * Minimal hardened HTTP client for the cloud metadata endpoints: plain `http`
 * (metadata servers do not speak TLS), no redirects (`http.request` follows none),
 * no proxy, one deadline covering connect and read, and a body that fails rather
 * than truncates past `METADATA_BODY_CAP`.
 */
export function metadataHttpRequest(
  url: string,
  opts: { method?: string; headers?: Record<string, string>; timeoutMs?: number } = {},
): Promise<MetadataResponse> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      req.destroy();
      reject(err);
    };
    // AbortSignal.timeout's timer does not hold the process open.
    const signal = AbortSignal.timeout(timeoutMs);
    const req = http.request(
      url,
      { method: opts.method ?? 'GET', headers: opts.headers ?? {}, agent: METADATA_AGENT, signal },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > METADATA_BODY_CAP) {
            fail(new Error(`metadata response exceeded ${String(METADATA_BODY_CAP)} bytes`));
            return;
          }
          chunks.push(chunk);
        });
        // Decoded after concatenation: decoding each chunk on its own splits any
        // multi-byte character that straddles a chunk boundary.
        res.on('end', () => {
          if (settled) return;
          settled = true;
          resolve({ statusCode: res.statusCode, body: Buffer.concat(chunks).toString('utf8') });
        });
        res.on('error', fail);
        res.on('close', () => {
          if (!res.complete) fail(new Error('metadata response was cut off'));
        });
      },
    );
    req.on('error', (err) => {
      fail(signal.aborted ? new MetadataTimeoutError(timeoutMs) : err);
    });
    req.end();
  });
}

/** The metadata request did not complete within its deadline. */
export class MetadataTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`metadata request timed out after ${String(timeoutMs)}ms`);
    this.name = 'MetadataTimeoutError';
  }
}
