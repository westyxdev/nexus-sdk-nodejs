/**
 * Cloud metadata requests must never travel through an HTTP proxy: a proxy would
 * see the identity token in clear. Node's env proxy (`NODE_USE_ENV_PROXY=1`) routes
 * every request on `http.globalAgent`, so this runs the built package in a child
 * process with it switched on and counts what reached the proxy.
 */
import { execFile } from 'node:child_process';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const entry = pathToFileURL(path.join(here, '..', 'dist', 'index.js')).href;

describe('metadata requests under NODE_USE_ENV_PROXY=1', () => {
  it('never reach the proxy', async () => {
    const proxied: string[] = [];
    const proxy = http.createServer((req, res) => {
      proxied.push(req.url ?? '');
      res.writeHead(200, { 'Metadata-Flavor': 'Google' }).end('proxied-token');
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const { port } = proxy.address() as AddressInfo;
    // The child reports why create() failed: it must be the GCP metadata request itself,
    // or the test would pass without a metadata request ever being made.
    const script = `
      const { NexusClient } = await import(${JSON.stringify(entry)});
      try {
        await NexusClient.create({ endpoint: 'http://127.0.0.1:9', wif: { enabled: true, provider: 'gcp' } });
      } catch (err) {
        console.log(String(err?.cause?.message ?? err?.message));
      }
    `;
    try {
      const outcome = await new Promise<{ err: Error | null; stdout: string }>((resolve) => {
        execFile(
          process.execPath,
          ['--input-type=module', '-e', script],
          {
            env: { ...process.env, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: `http://127.0.0.1:${String(port)}`, NO_PROXY: '' },
            timeout: 15_000,
          },
          (err, stdout) => {
            resolve({ err, stdout });
          },
        );
      });
      expect(outcome.err).toBeNull();
      expect(outcome.stdout).toContain('GCP metadata request');
      expect(proxied).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  }, 20_000);
});
