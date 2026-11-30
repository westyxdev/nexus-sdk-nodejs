import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { SERVICE_ENDPOINT_ENV, resolveConfig } from './config.js';
import { findDeveloperEntry } from './developer.js';
import { NexusConfigError } from './errors.js';

const KEY = { apiKey: 'wxs_test' } as const;
const env = (value: string): Record<string, string> => ({ [SERVICE_ENDPOINT_ENV]: value });

describe(`the service endpoint from ${SERVICE_ENDPOINT_ENV}`, () => {
  it('lets the config field win when both are set', () => {
    const r = resolveConfig(
      { ...KEY, endpoint: 'https://from-config.westyx.dev' },
      env('https://from-env.westyx.dev'),
    );
    expect(r.endpoint).toBe('https://from-config.westyx.dev');
  });

  it('uses the variable when the field is absent', () => {
    expect(resolveConfig({ ...KEY }, env('https://from-env.westyx.dev')).endpoint).toBe(
      'https://from-env.westyx.dev',
    );
  });

  it('names both sources when neither is set', () => {
    expect(() => resolveConfig({ ...KEY }, {})).toThrow(NexusConfigError);
    expect(() => resolveConfig({ ...KEY }, {})).toThrow(
      new RegExp(`pass it in the config or set ${SERVICE_ENDPOINT_ENV}`),
    );
  });

  it.each(['', '   ', '\t\n'])('treats a blank variable (%j) as unset', (blank) => {
    expect(() => resolveConfig({ ...KEY }, env(blank))).toThrow(/is required/);
  });

  it('trims surrounding whitespace from the variable', () => {
    expect(resolveConfig({ ...KEY }, env('  https://from-env.westyx.dev  ')).endpoint).toBe(
      'https://from-env.westyx.dev',
    );
  });

  it('names the variable when its value is not a URL', () => {
    expect(() => resolveConfig({ ...KEY }, env('not a url'))).toThrow(
      new RegExp(`"${SERVICE_ENDPOINT_ENV}" is not a valid URL`),
    );
  });

  it('applies the same https rule to a value from the variable', () => {
    expect(() => resolveConfig({ ...KEY }, env('http://svc.westyx.dev'))).toThrow(
      new RegExp(`"${SERVICE_ENDPOINT_ENV}" must use https`),
    );
  });

  it('refuses a non-string config field instead of falling back', () => {
    expect(() =>
      resolveConfig({ ...KEY, endpoint: 42 as unknown as string }, env('https://x.westyx.dev')),
    ).toThrow(/"endpoint" must be a string/);
  });

  // The point of the variable: a Developer WIF credential written by
  // 'westyx dev setup' is found for an endpoint the code never names.
  it('finds the developer credential for an endpoint that came from the variable', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-endpoint-env-'));
    const file = path.join(dir, 'dev-credentials.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        credentials: [
          { token: 'dev-session', endpoint: 'https://neon-ocean.westyx.dev', expires_at: '2099-01-01T00:00:00Z' },
        ],
      }),
      { mode: 0o600 },
    );
    try {
      const r = resolveConfig({ wif: { enabled: true } }, env('https://neon-ocean.westyx.dev'));
      const found = await findDeveloperEntry(file, r.endpointUrl.host);
      expect(found.usable?.token).toBe('dev-session');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
