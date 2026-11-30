import { createAgents, destroyAgents } from './http.js';
import { ObserverDispatcher, type StreamObserver } from './observer.js';
import { HaltState } from './halt.js';
import { StreamManager, parseRetryAfterMs } from './stream.js';
import { DEFAULT_TIMING } from './timing.js';
import { capturingLogger, startMockServer, waitFor, type MockServer } from './test-helpers.js';

const agents = createAgents();

afterAll(() => {
  destroyAgents(agents);
});

interface Harness {
  readonly stream: StreamManager;
  readonly events: string[];
  readonly syncs: { count: number };
  readonly logger: ReturnType<typeof capturingLogger>;
  stop(): void;
}

function harness(
  server: MockServer,
  observer: StreamObserver,
  { idleTimeoutMs = 200, pollingScheduleMs = [60_000] } = {},
): Harness {
  const events: string[] = [];
  const syncs = { count: 0 };
  const logger = capturingLogger();
  const stream = new StreamManager({
    endpoint: server.endpoint,
    observer: new ObserverDispatcher(observer, logger),
    logger,
    authHeaders: () => Promise.resolve({ 'X-Nexus-API-Key': 'wxs_test' }),
    onSync: () => {
      syncs.count++;
    },
    onAuthExpiring: () => {
      events.push('auth_expiring');
    },
    agents: agents.stream,
    pollingScheduleMs,
    idleTimeoutMs,
    connectTimeoutMs: 1_000,
    halt: new HaltState({ haltRetryMs: 300_000 }),
    // Upper end of the jitter range, so the delays these tests measure are the full backoff.
    timing: { ...DEFAULT_TIMING, random: () => 0.999_999 },
  });
  return {
    stream,
    events,
    syncs,
    logger,
    stop: () => {
      stream.disconnect();
    },
  };
}

/** An SSE response that stays open; `write` pushes raw frames into it. */
function sseServer(onOpen: (write: (chunk: string) => void) => void) {
  return async (): Promise<MockServer> =>
    startMockServer((req, res) => {
      if (req.url !== '/v1/stream') {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      // Headers must reach the client for the response callback to fire.
      res.flushHeaders();
      onOpen((chunk) => {
        res.write(chunk);
      });
    });
}

describe('SSE idle detection', () => {
  /**
   * The defect: no deadline of any kind on the read, stated in the class
   * documentation as intent. A connection reaped by a load balancer, or held open by
   * a wedged server, is indistinguishable from a healthy one at the socket level - so
   * the SDK reported `connected` and delivered nothing, indefinitely.
   */
  it('reconnects when the connection stops delivering', async () => {
    const server = await sseServer(() => {
      // Accept the connection, then send nothing. Ever.
    })();
    const h = harness(server, {}, { idleTimeoutMs: 150 });
    try {
      h.stream.connect();
      await waitFor(() => h.stream.connected);

      // The idle deadline must notice and retry rather than trusting the socket.
      await waitFor(() => server.requestsTo('/v1/stream').length >= 2, { timeoutMs: 3_000 });
      expect(h.logger.dump()).toMatch(/idle deadline exceeded/);
    } finally {
      h.stop();
      await server.close();
    }
  });

  /**
   * The backend sends a keepalive comment every 30 s and the SDK used to read those
   * and discard them - which is exactly the signal an idle deadline needs. So the
   * deadline resets on any byte, not only on a recognised event.
   */
  it('treats a keepalive comment as liveness', async () => {
    let stop = false;
    const server = await sseServer((write) => {
      const tick = (): void => {
        if (stop) return;
        write(':\n');
        setTimeout(tick, 40);
      };
      tick();
    })();
    // A wide margin between the keepalive and the deadline: a loaded runner can stall
    // a timer for a few hundred milliseconds.
    const h = harness(server, {}, { idleTimeoutMs: 500 });
    try {
      h.stream.connect();
      await waitFor(() => h.stream.connected);
      // Several idle windows' worth of keepalives, and no reconnect.
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(server.requestsTo('/v1/stream')).toHaveLength(1);
      expect(h.stream.connected).toBe(true);
    } finally {
      stop = true;
      h.stop();
      await server.close();
    }
  });
});

describe('SSE framing', () => {
  it('dispatches an event terminated with LF', async () => {
    const server = await sseServer((write) => {
      write('event: flag.toggled\n\n');
    })();
    const h = harness(server, {});
    try {
      h.stream.connect();
      await waitFor(() => h.syncs.count > 0);
    } finally {
      h.stop();
      await server.close();
    }
  });

  /**
   * The SSE grammar allows LF, CR, or CRLF. Splitting on LF alone left a trailing CR
   * on the line, so the blank line that ends an event block never compared equal to
   * '' - against a CRLF server, no event would ever have dispatched.
   */
  it('dispatches an event terminated with CRLF', async () => {
    const seen: string[] = [];
    const server = await sseServer((write) => {
      write('event: config.updated\r\n\r\n');
    })();
    const h = harness(server, { onEvent: (name) => seen.push(name) });
    try {
      h.stream.connect();
      await waitFor(() => h.syncs.count > 0);
      expect(seen).toEqual(['config.updated']);
    } finally {
      h.stop();
      await server.close();
    }
  });

  it('ignores an unrecognised event name', async () => {
    const seen: string[] = [];
    const server = await sseServer((write) => {
      write('event: something.else\n\n');
      write('event: resync\n\n');
    })();
    const h = harness(server, { onEvent: (name) => seen.push(name) });
    try {
      h.stream.connect();
      await waitFor(() => h.syncs.count > 0);
      expect(seen).toEqual(['resync']);
    } finally {
      h.stop();
      await server.close();
    }
  });

  it('routes auth_expiring to the session refresh hook, not to a sync', async () => {
    const server = await sseServer((write) => {
      write('event: auth_expiring\n\n');
    })();
    const h = harness(server, {});
    try {
      h.stream.connect();
      await waitFor(() => h.events.includes('auth_expiring'));
      expect(h.syncs.count).toBe(0);
    } finally {
      h.stop();
      await server.close();
    }
  });
});

describe('observer containment on the stream path', () => {
  /**
   * This is where an unguarded observer call was fatal rather than merely untidy.
   * The call happens inside the response's `data` handler, so a throw leaves an
   * `EventEmitter` `emit` with nothing on the stack to catch it: an uncaught
   * exception, which Node answers by terminating the process. A consumer's bug in a
   * telemetry callback took the application down with it.
   */
  it('a throwing onEvent neither propagates nor stops the stream', async () => {
    let thrown = 0;
    const server = await sseServer((write) => {
      write('event: resync\n\n');
      setTimeout(() => {
        write('event: flag.toggled\n\n');
      }, 30);
    })();
    const h = harness(server, {
      onEvent: () => {
        thrown++;
        throw new Error('consumer bug in onEvent');
      },
    });
    try {
      h.stream.connect();
      // Both events are delivered, both hooks throw, and both syncs still run.
      await waitFor(() => thrown >= 2 && h.syncs.count >= 2, { timeoutMs: 3_000 });
      expect(h.stream.connected).toBe(true);
      const errors = h.logger.records.filter((r) => r.level === 'error');
      expect(errors.length).toBeGreaterThanOrEqual(2);
      expect(errors[0]!.fields?.hook).toBe('onEvent');
    } finally {
      h.stop();
      await server.close();
    }
  });

  it('a throwing onConnected does not prevent the stream from working', async () => {
    const server = await sseServer((write) => {
      write('event: resync\n\n');
    })();
    const h = harness(server, {
      onConnected: () => {
        throw new Error('consumer bug in onConnected');
      },
    });
    try {
      h.stream.connect();
      await waitFor(() => h.syncs.count > 0);
      expect(h.stream.connected).toBe(true);
    } finally {
      h.stop();
      await server.close();
    }
  });
});

describe('stream failure handling', () => {
  it('retries a non-200 response and reports the attempt', async () => {
    const attempts: number[] = [];
    const server = await startMockServer((_req, res) => {
      res.writeHead(503).end('unavailable');
    });
    const h = harness(server, { onReconnectAttempt: (n) => attempts.push(n) });
    try {
      h.stream.connect();
      await waitFor(() => attempts.length >= 2, { timeoutMs: 5_000 });
      expect(attempts).toEqual([1, 2]);
    } finally {
      h.stop();
      await server.close();
    }
  });

  it('falls back to polling after the failure budget is spent', async () => {
    const reasons: string[] = [];
    const server = await startMockServer((_req, res) => {
      res.writeHead(503).end();
    });
    const h = harness(server, { onFallback: (reason) => reasons.push(reason) });
    try {
      h.stream.connect();
      await waitFor(() => reasons.length > 0, { timeoutMs: 8_000 });
      expect(reasons).toEqual(['max-errors']);
      expect(h.stream.status).toBe('fallback');
      expect(h.stream.connected).toBe(false);
    } finally {
      h.stop();
      await server.close();
    }
  });

  it('starts the backoff over after the cooldown', async () => {
    const at: number[] = [];
    const server = await startMockServer((_req, res) => {
      at.push(Date.now());
      res.writeHead(503).end();
    });
    // Three failures (1 s, then 2 s apart), the 50 ms cooldown, then the first retry
    // after it. Carrying the backoff over would make that retry wait 4 s.
    const h = harness(server, {}, { pollingScheduleMs: [50] });
    try {
      h.stream.connect();
      await waitFor(() => at.length >= 5, { timeoutMs: 9_000 });
      const afterCooldown = (at[4] ?? 0) - (at[3] ?? 0);
      expect(afterCooldown).toBeGreaterThanOrEqual(900);
      expect(afterCooldown).toBeLessThan(2_500);
    } finally {
      h.stop();
      await server.close();
    }
  }, 12_000);

  it('reports disconnected as soon as a connected stream ends', async () => {
    let opened = 0;
    const server = await startMockServer((_req, res) => {
      opened++;
      if (opened > 1) {
        res.writeHead(503).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.flushHeaders();
      setTimeout(() => res.end(), 50);
    });
    const h = harness(server, {});
    try {
      h.stream.connect();
      await waitFor(() => h.stream.connected);
      await waitFor(() => opened >= 1 && !h.stream.connected, { timeoutMs: 800 });
      expect(h.stream.status).toBe('disconnected');
    } finally {
      h.stop();
      await server.close();
    }
  });

  it('disconnect() reports a clean disconnect exactly once', async () => {
    const causes: unknown[] = [];
    const server = await sseServer(() => {
      /* stay open */
    })();
    const h = harness(server, { onDisconnected: (cause) => causes.push(cause) });
    try {
      h.stream.connect();
      await waitFor(() => h.stream.connected);
      h.stream.disconnect();
      h.stream.disconnect();
      expect(causes).toEqual([null]);
      expect(h.stream.status).toBe('disconnected');
    } finally {
      await server.close();
    }
  });
});

describe('parseRetryAfterMs', () => {
  it('clamps into the accepted window', () => {
    expect(parseRetryAfterMs('1')).toBe(5_000);
    expect(parseRetryAfterMs('60')).toBe(60_000);
    expect(parseRetryAfterMs('100000')).toBe(300_000);
  });

  it('takes the first value of a repeated header', () => {
    expect(parseRetryAfterMs(['60', '120'])).toBe(60_000);
  });

  it.each([undefined, '', 'soon', '0', '-5'])('returns null for %s', (header) => {
    expect(parseRetryAfterMs(header)).toBeNull();
  });
});
