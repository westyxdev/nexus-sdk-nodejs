import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { NexusWIFNotConfiguredError } from '@westyx-nexus/sdk-nodejs';
import { awsIamExchangePayload, signAwsIamPayload, stsHost } from './aws-iam.js';
import { metadataHttpRequest } from './metadata.js';

const CREDS = { accessKeyId: 'AKIATESTONLY', secretAccessKey: 'test-secret-key' };

describe('AWS region validation', () => {
  it.each(['us-east-1', 'eu-central-1', 'us-gov-west-1', 'ap-southeast-5', 'il-central-1'])('accepts %s', (region) => {
    expect(stsHost(region)).toBe(`sts.${region}.amazonaws.com`);
  });

  it.each(['us-east-1.evil.com', 'US-EAST-1', 'us-east-1 ', '', 'us-east', 'evil.com/x', 'us-east-1#'])(
    'refuses %j in stsHost and when signing',
    async (region) => {
      expect(() => stsHost(region)).toThrow(NexusWIFNotConfiguredError);
      await expect(signAwsIamPayload(CREDS, region, 'svc.example')).rejects.toThrow(NexusWIFNotConfiguredError);
    },
  );

  it('refuses a pinned invalid region before resolving any credential', async () => {
    const src = awsIamExchangePayload({ region: 'us-east-1.evil.com' });
    await expect(src({ serverId: 'svc.example' })).rejects.toThrow(NexusWIFNotConfiguredError);
  });

  it.each(['cn-north-1', 'cn-northwest-1'])('refuses the China partition region %s, which Nexus does not accept', async (region) => {
    expect(() => stsHost(region)).toThrow(/China/);
    await expect(signAwsIamPayload(CREDS, region, 'svc.example')).rejects.toThrow(/China/);
  });
});

describe('AwsIamOptions', () => {
  it('has no imdsBaseUrl on its public shape', () => {
    // @ts-expect-error - the IMDS base URL is not a public option
    const opts: Parameters<typeof awsIamExchangePayload>[0] = { imdsBaseUrl: 'http://attacker.example' };
    expect(opts).toBeDefined();
  });
});

describe('wif-aws metadata client', () => {
  it('rejects a body over 64 KiB instead of truncating it', async () => {
    const server = http.createServer((_req, res) => res.end('r'.repeat(70 * 1_024)));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      await expect(metadataHttpRequest(`http://127.0.0.1:${String(port)}/`)).rejects.toThrow(/exceeded/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('bounds a response that drips below the inactivity deadline', async () => {
    const timers: NodeJS.Timeout[] = [];
    const server = http.createServer((_req, res) => {
      res.writeHead(200);
      timers.push(setInterval(() => res.write('r'), 100));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      await expect(metadataHttpRequest(`http://127.0.0.1:${String(port)}/`, { timeoutMs: 500 })).rejects.toThrow(/timed out/);
    } finally {
      for (const t of timers) clearInterval(t);
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
