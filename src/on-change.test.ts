import { NexusClient } from './client.js';
import { capturingLogger, startMockServer, syncPayload } from './test-helpers.js';

describe('NexusClient.onChange', () => {
  it('fires after an applied 200 sync, not after a 304, and stops after unsubscribing', async () => {
    let version = 1;
    const srv = await startMockServer((req, res) => {
      if (req.url === '/v1/stream') {
        res.writeHead(503).end();
        return;
      }
      const etag = `"v${String(version)}"`;
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json', ETag: etag });
      res.end(JSON.stringify(syncPayload({ flags: { f: { is_active: version % 2 === 0, source: 'service' } } })));
    });
    const c = await NexusClient.create({ endpoint: srv.endpoint, apiKey: 'wxs_change' });
    try {
      const seen: (string | null)[] = [];
      const onChange = (c as unknown as { onChange?: (l: (e: { etag: string | null }) => void) => () => void }).onChange;
      expect(typeof onChange).toBe('function');
      const off = onChange?.call(c, (e) => seen.push(e.etag)) ?? (() => undefined);
      await c.refresh(); // 304
      expect(seen).toEqual([]);
      version = 2;
      await c.refresh(); // 200
      expect(seen).toEqual(['"v2"']);
      off();
      version = 3;
      await c.refresh();
      expect(seen).toEqual(['"v2"']);
    } finally {
      await c.close();
      await srv.close();
    }
  });

  it('contains a throwing listener, logs it, and still calls the others', async () => {
    let version = 1;
    const srv = await startMockServer((req, res) => {
      if (req.url === '/v1/stream') {
        res.writeHead(503).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json', ETag: `"v${String(version)}"` });
      res.end(JSON.stringify(syncPayload()));
    });
    const logger = capturingLogger();
    const c = await NexusClient.create({ endpoint: srv.endpoint, apiKey: 'wxs_change', logger });
    try {
      const calls: string[] = [];
      const on = (c as unknown as { onChange: (l: () => void) => () => void }).onChange.bind(c);
      on(() => {
        throw new Error('listener broke');
      });
      on(() => calls.push('second'));
      version = 2;
      await expect(c.refresh()).resolves.toBeUndefined();
      expect(calls).toEqual(['second']);
      expect(logger.records.some((r) => r.level === 'error' && r.message.includes('change listener'))).toBe(true);
    } finally {
      await c.close();
      await srv.close();
    }
  });

  it('calls each listener once per change even when one re-subscribes during the call', async () => {
    let version = 1;
    const srv = await startMockServer((req, res) => {
      if (req.url === '/v1/stream') {
        res.writeHead(503).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json', ETag: `"v${String(version)}"` });
      res.end(JSON.stringify(syncPayload()));
    });
    const c = await NexusClient.create({ endpoint: srv.endpoint, apiKey: 'wxs_change' });
    try {
      let calls = 0;
      let off = (): void => undefined;
      const listener = (): void => {
        calls++;
        if (calls > 5) return; // a regression must fail the test, not hang it
        off();
        off = c.onChange(listener);
      };
      off = c.onChange(listener);
      version = 2;
      await c.refresh();
      expect(calls).toBe(1);
    } finally {
      await c.close();
      await srv.close();
    }
  });
});

