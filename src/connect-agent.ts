import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import type { Duplex } from 'node:stream';
import * as tls from 'node:tls';
import { NexusError, NexusTimeoutError } from './errors';
import { clampTimerDelay } from './timers';

/** Options for `ConnectProxyAgent`. */
export interface ConnectProxyAgentOptions extends Omit<https.AgentOptions, 'ca'> {
  /** Validated `http://` proxy URL (no userinfo, query, fragment, or path). */
  readonly proxyUrl: URL;
  /** Deadline covering proxy TCP connect, `CONNECT` handshake, and TLS upgrade. */
  readonly connectTimeoutMs: number;
  /** Optional root CA bundle (already augmented with default roots). */
  readonly ca?: readonly string[] | undefined;
}

type CreateConnectionCallback = (err: Error | null, stream: Duplex) => void;

function stripIpv6Brackets(host: string): string {
  return host.replace(/^\[/, '').replace(/\]$/, '');
}

function normalizeTargetHost(options: https.RequestOptions): string {
  const raw = options.hostname ?? options.host ?? '';
  const unbracketed = stripIpv6Brackets(raw);
  if (net.isIPv6(unbracketed)) return unbracketed;
  if (options.hostname === undefined && unbracketed.includes(':')) {
    const colon = unbracketed.lastIndexOf(':');
    const maybePort = unbracketed.slice(colon + 1);
    if (/^\d+$/.test(maybePort)) return unbracketed.slice(0, colon);
  }
  return unbracketed;
}

function normalizeTargetPort(options: https.RequestOptions): number {
  const raw = options.port;
  if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0 && raw <= 65_535) return raw;
  if (typeof raw === 'string' && /^\d+$/.test(raw)) {
    const parsed = Number(raw);
    if (parsed > 0 && parsed <= 65_535) return parsed;
  }
  return 443;
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new NexusError('nexus: proxy CONNECT was aborted');
}

/**
 * Zero-dependency HTTPS agent that tunnels every connection through an `http://`
 * proxy using HTTP/1.1 `CONNECT`, then upgrades the tunneled socket with TLS 1.2+.
 *
 * Works identically across Node 22.0+ without relying on `proxyEnv` (which Node
 * 22.0-22.20 silently ignores).
 */
export class ConnectProxyAgent extends https.Agent {
  private readonly proxyHost: string;
  private readonly proxyPort: number;
  private readonly connectTimeoutMs: number;
  private readonly caList: readonly string[] | undefined;
  /** Dedicated non-proxied agent for the loopback `CONNECT` request itself. */
  private readonly proxyConnectAgent: http.Agent;

  constructor(options: ConnectProxyAgentOptions) {
    const { proxyUrl, connectTimeoutMs, ca, ...agentOptions } = options;
    const superOptions = {
      ...agentOptions,
      minVersion: 'TLSv1.2',
      ...(ca !== undefined ? { ca: [...ca] } : {}),
      proxyEnv: {},
    } as https.AgentOptions;
    super(superOptions);

    this.proxyHost = stripIpv6Brackets(proxyUrl.hostname);
    this.proxyPort = proxyUrl.port === '' ? 80 : Number(proxyUrl.port);
    this.connectTimeoutMs = connectTimeoutMs;
    this.caList = ca;
    // `proxyEnv: {}` ensures Node >= 22.21 cannot double-proxy or bypass the CONNECT hop.
    this.proxyConnectAgent = new http.Agent({ keepAlive: false, proxyEnv: {} } as http.AgentOptions);
  }

  override destroy(): void {
    this.proxyConnectAgent.destroy();
    super.destroy();
  }

  // Node's `http.Agent.addRequest` drops `signal` before calling `createConnection`, and
  // `req.destroy()` emits no event while no socket is assigned. Wrap `req.destroy` for the
  // duration of the CONNECT/TLS handshake so aborts tear down the proxy socket immediately.
  createSocket(
    req: http.ClientRequest,
    options: https.RequestOptions,
    cb: (err: Error | null, socket?: Duplex) => void,
  ): void {
    const abort = new AbortController();
    const cancel = (): void => {
      if (!abort.signal.aborted) {
        abort.abort(new NexusError('nexus: request destroyed during proxy CONNECT'));
      }
    };
    const origDesc = Object.getOwnPropertyDescriptor(req, 'destroy');
    const origDestroy = req.destroy.bind(req);
    let restored = false;
    const wrappedDestroy = (err?: Error): http.ClientRequest => {
      cancel();
      return origDestroy(err);
    };
    const restore = (): void => {
      if (restored) return;
      restored = true;
      if (req.destroy !== wrappedDestroy) return;
      if (origDesc !== undefined) {
        Object.defineProperty(req, 'destroy', origDesc);
      } else {
        delete (req as Partial<Pick<http.ClientRequest, 'destroy'>>).destroy;
      }
    };
    if (req.destroyed) {
      cancel();
    } else {
      req.destroy = wrappedDestroy;
    }
    const signal =
      options.signal === undefined
        ? abort.signal
        : AbortSignal.any([options.signal, abort.signal]);
    const superCreateSocket = (
      https.Agent.prototype as unknown as {
        createSocket: (
          this: ConnectProxyAgent,
          r: http.ClientRequest,
          o: https.RequestOptions,
          c: (err: Error | null, socket?: Duplex) => void,
        ) => void;
      }
    ).createSocket;
    superCreateSocket.call(this, req, { ...options, signal }, (err, socket) => {
      restore();
      cb(err, socket);
    });
  }

  override createConnection(
    options: https.RequestOptions,
    callback?: CreateConnectionCallback,
  ): Duplex | null | undefined {
    const onCreate = callback;
    if (onCreate === undefined) {
      throw new NexusError('nexus: ConnectProxyAgent requires a createConnection callback');
    }

    const host = normalizeTargetHost(options);
    const port = normalizeTargetPort(options);
    const authority = net.isIPv6(host) ? `[${host}]:${String(port)}` : `${host}:${String(port)}`;
    // Preserve SNI for hostnames; omit IP literals to avoid RFC 6066 SNI warnings.
    const servername = options.servername ?? (net.isIP(host) === 0 ? host : undefined);
    const signal = options.signal;

    if (signal?.aborted === true) {
      queueMicrotask(() => onCreate(abortError(signal), null as unknown as Duplex));
      return undefined;
    }

    let settled = false;
    let rawSocket: Duplex | undefined;
    let tlsSocket: tls.TLSSocket | undefined;

    const cleanupListeners = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };

    const onTlsClose = (): void => {
      if (!settled) {
        fail(new NexusError(`nexus: TLS handshake to ${authority} closed before completing`));
      }
    };

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      rawSocket?.removeListener('error', fail);
      tlsSocket?.removeListener('error', fail);
      tlsSocket?.removeListener('close', onTlsClose);
      tlsSocket?.destroy();
      rawSocket?.destroy();
      connectReq.destroy();
      onCreate(err, null as unknown as Duplex);
    };

    const onAbort = (): void => {
      if (signal !== undefined) fail(abortError(signal));
    };

    const timer = setTimeout(() => {
      fail(
        new NexusTimeoutError(
          `nexus: proxy CONNECT to ${authority} timed out after ${String(this.connectTimeoutMs)}ms`,
        ),
      );
    }, clampTimerDelay(this.connectTimeoutMs));
    timer.unref();
    signal?.addEventListener('abort', onAbort, { once: true });

    const connectReq = http.request({
      host: this.proxyHost,
      port: this.proxyPort,
      method: 'CONNECT',
      path: authority,
      headers: { Host: authority },
      agent: this.proxyConnectAgent,
    });

    connectReq.once('error', fail);

    connectReq.once('response', (res) => {
      res.resume();
      fail(
        new NexusError(
          `nexus: proxy CONNECT to ${authority} failed with HTTP ${String(res.statusCode ?? 0)}`,
        ),
      );
    });

    connectReq.once('close', () => {
      if (!settled && rawSocket === undefined) {
        fail(new NexusError(`nexus: proxy connection closed before CONNECT to ${authority}`));
      }
    });

    connectReq.once('connect', (res, socket, head) => {
      if (settled) {
        socket.destroy();
        return;
      }
      const status = res.statusCode ?? 0;
      if (status !== 200) {
        socket.destroy();
        fail(new NexusError(`nexus: proxy CONNECT to ${authority} failed with HTTP ${String(status)}`));
        return;
      }

      rawSocket = socket;
      socket.once('error', fail);
      if (head.length > 0) socket.unshift(head);

      let upgraded: tls.TLSSocket;
      try {
        // Always pass target `host` so IP-literal endpoints verify against the target IP,
        // never against the proxy socket's hostname (Node ignores `host` for dialing when `socket` is set).
        upgraded = tls.connect({
          socket,
          host,
          ...(servername !== undefined ? { servername } : {}),
          ...(this.caList !== undefined ? { ca: [...this.caList] } : {}),
          minVersion: 'TLSv1.2',
          rejectUnauthorized: true,
        });
      } catch (err) {
        fail(err instanceof Error ? err : new NexusError(String(err)));
        return;
      }
      tlsSocket = upgraded;

      upgraded.once('error', fail);
      upgraded.once('close', onTlsClose);
      upgraded.once('secureConnect', () => {
        if (settled) {
          upgraded.destroy();
          return;
        }
        settled = true;
        cleanupListeners();
        socket.removeListener('error', fail);
        upgraded.removeListener('error', fail);
        upgraded.removeListener('close', onTlsClose);
        onCreate(null, upgraded);
      });
    });

    connectReq.end();
    return undefined;
  }
}
