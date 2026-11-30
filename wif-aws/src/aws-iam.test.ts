import { NexusWIFNotConfiguredError, type ExchangeCredential } from '@westyx-nexus/sdk-nodejs';
import {
  awsIamExchangePayload,
  createAwsIamExchangePayload,
  signAwsIamPayload,
  stsHost,
} from './aws-iam.js';

/** What NexusClient passes to an exchange-payload producer. */
const CTX = { serverId: 'ultra-mountain-sisrp.westyx.dev' } as const;

const SERVER_ID = 'ultra-mountain-sisrp.westyx.dev';
const STS_BODY  = 'Action=GetCallerIdentity&Version=2011-06-15';

/**
 * AWS's own published SigV4 test-suite credentials. They are documentation vectors -
 * the exact pair every AWS SDK's known-answer tests use - so the expected signatures
 * below are only reproducible with them. They grant nothing.
 */
const AWS_TEST_SECRET_ACCESS_KEY = 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY';

/** A dead IMDS base URL so the region fallback fails fast and deterministically. */
const DEAD_IMDS = 'http://127.0.0.1:1';

type AwsIamCredential = Extract<ExchangeCredential, { kind: 'aws_iam' }>;

/** The producer's credential, asserted to be the aws_iam shape. */
async function awsIam(pending: Promise<ExchangeCredential>): Promise<AwsIamCredential> {
  const credential = await pending;
  if (credential.kind !== 'aws_iam') throw new Error(`expected aws_iam, got ${credential.kind}`);
  return credential;
}

/** Case-insensitive header lookup - the backend matches names the same way. */
function header(headers: Record<string, string>, name: string): string {
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === name.toLowerCase()) return v;
  }
  return '';
}

function signedHeaders(authorization: string): string[] {
  const match = /SignedHeaders=([^,]+)/.exec(authorization);
  return match?.[1]?.split(';') ?? [];
}

const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = [
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_REGION',
  'AWS_DEFAULT_REGION',
  'AWS_PROFILE',
  'AWS_CONFIG_FILE',
  'AWS_SHARED_CREDENTIALS_FILE',
  'AWS_WEB_IDENTITY_TOKEN_FILE',
];

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    Reflect.deleteProperty(process.env, key);
  }
  // Keep the credential/region chain away from any real ~/.aws files.
  process.env.AWS_CONFIG_FILE = '/dev/null';
  process.env.AWS_SHARED_CREDENTIALS_FILE = '/dev/null';
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = savedEnv[key];
  }
});

// ── signed payload shape ──────────────────────────────────────────────────────

describe('awsIamExchangePayload', () => {
  it('produces the signed GetCallerIdentity exchange payload (temporary credentials)', async () => {
    process.env.AWS_ACCESS_KEY_ID = 'AKIAEXAMPLE';
    process.env.AWS_SECRET_ACCESS_KEY = 'test-secret-key';
    process.env.AWS_SESSION_TOKEN = 'FAKESESSIONTOKEN==';
    process.env.AWS_REGION = 'eu-central-1';

    const src = awsIamExchangePayload();
    const payload = await awsIam(src(CTX));

    expect(payload.kind).toBe('aws_iam');
    expect(payload.body).toBe(STS_BODY);

    const h = payload.headers;
    expect(header(h, 'Host')).toBe('sts.eu-central-1.amazonaws.com');
    expect(header(h, 'X-Nexus-Server-ID')).toBe(SERVER_ID);
    expect(header(h, 'X-Amz-Date')).toMatch(/^\d{8}T\d{6}Z$/);
    expect(header(h, 'X-Amz-Security-Token')).toBe('FAKESESSIONTOKEN==');
    expect(header(h, 'Content-Type')).toBe('application/x-www-form-urlencoded');

    const auth = header(h, 'Authorization');
    expect(auth).toMatch(/^AWS4-HMAC-SHA256 /);
    expect(auth).toContain('/eu-central-1/sts/aws4_request');
    const signed = signedHeaders(auth);
    // The backend replay guard requires these inside SignedHeaders.
    expect(signed).toContain('host');
    expect(signed).toContain('x-amz-date');
    expect(signed).toContain('x-nexus-server-id');
    expect(signed).toContain('x-amz-security-token');
  });

  it('signs a FRESH request on every call (new date, new signature possible)', async () => {
    process.env.AWS_ACCESS_KEY_ID = 'AKIAEXAMPLE';
    process.env.AWS_SECRET_ACCESS_KEY = 'test-secret-key';
    process.env.AWS_REGION = 'eu-central-1';

    const src = awsIamExchangePayload();
    const first = await awsIam(src(CTX));
    const second = await awsIam(src(CTX));
    // Both are complete signed payloads produced independently.
    expect(header(first.headers, 'Authorization')).toMatch(/^AWS4-HMAC-SHA256 /);
    expect(header(second.headers, 'Authorization')).toMatch(/^AWS4-HMAC-SHA256 /);
    expect(header(second.headers, 'X-Amz-Date')).toMatch(/^\d{8}T\d{6}Z$/);
  });

  it('an explicit region overrides the environment region', async () => {
    process.env.AWS_ACCESS_KEY_ID = 'AKIAEXAMPLE';
    process.env.AWS_SECRET_ACCESS_KEY = 'test-secret-key';
    process.env.AWS_REGION = 'us-east-1';

    const src = awsIamExchangePayload({ region: 'eu-west-1' });
    const payload = await awsIam(src(CTX));
    expect(header(payload.headers, 'Host')).toBe('sts.eu-west-1.amazonaws.com');
    expect(header(payload.headers, 'Authorization'))
      .toContain('/eu-west-1/sts/aws4_request');
  });

  it('throws an actionable error when no region can be resolved anywhere', async () => {
    process.env.AWS_ACCESS_KEY_ID = 'AKIAEXAMPLE';
    process.env.AWS_SECRET_ACCESS_KEY = 'test-secret-key';
    const src = createAwsIamExchangePayload({}, DEAD_IMDS);
    await expect(src(CTX)).rejects.toThrow(/no AWS region configured/);
  });

  it('throws when the server id is empty', async () => {
    const src = awsIamExchangePayload({ region: 'eu-central-1' });
    await expect(src({ serverId: '  ' })).rejects.toThrow(NexusWIFNotConfiguredError);
  });

  /**
   * A transient failure must not be memoised. The first call has no region anywhere and
   * fails; once the environment supplies one, the next call has to succeed rather than
   * replaying the cached rejection for the life of the process.
   */
  it('does not memoise a failed preparation', async () => {
    process.env.AWS_ACCESS_KEY_ID = 'AKIAEXAMPLE';
    process.env.AWS_SECRET_ACCESS_KEY = 'test-secret-key';
    const src = createAwsIamExchangePayload({}, DEAD_IMDS);
    await expect(src(CTX)).rejects.toThrow(/no AWS region configured/);

    process.env.AWS_REGION = 'eu-central-1';
    const payload = await awsIam(src(CTX));
    expect(header(payload.headers, 'Host')).toBe('sts.eu-central-1.amazonaws.com');
  });
});

describe('stsHost', () => {
  it.each(['eu-central-1', 'us-east-1', 'us-gov-west-1', 'ap-southeast-2'])(
    'uses the commercial suffix for %s',
    (region) => {
      expect(stsHost(region)).toBe(`sts.${region}.amazonaws.com`);
    },
  );
});

// ── SigV4 known-answer test (spec vectors, full equality) ─────────────────────

describe('SigV4 known-answer vectors', () => {
  const SIGNING_DATE = new Date('2026-07-03T12:00:00Z');
  const REGION = 'eu-central-1';

  it('vector 1 - static credentials', async () => {
    const payload = (await signAwsIamPayload(
      // nosemgrep: javascript.lang.hardcoded.tokens.hardcoded-aws-secretaccesskey.hardcoded-aws-secretaccesskey -- AWS's published SigV4 test-suite vector, not a credential
      { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: AWS_TEST_SECRET_ACCESS_KEY },
      REGION,
      SERVER_ID,
      SIGNING_DATE,
    ));

    const h = payload.headers;
    expect(header(h, 'Authorization')).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20260703/eu-central-1/sts/aws4_request, ' +
      'SignedHeaders=content-length;content-type;host;x-amz-date;x-nexus-server-id, ' +
      'Signature=898a19dcc7c2529cd29fd1cc4434b6c2c94858c2783aa761cc5e23df257db719',
    );
    expect(header(h, 'X-Amz-Date')).toBe('20260703T120000Z');
    expect(header(h, 'Host')).toBe('sts.eu-central-1.amazonaws.com');
    expect(payload.body).toBe(STS_BODY);
  });

  it('vector 2 - temporary credentials (session token signed in)', async () => {
    const payload = (await signAwsIamPayload(
      {
        accessKeyId:     'ASIAEXAMPLE',
        // nosemgrep: javascript.lang.hardcoded.tokens.hardcoded-aws-secretaccesskey.hardcoded-aws-secretaccesskey -- AWS's published SigV4 test-suite vector, not a credential
        secretAccessKey: AWS_TEST_SECRET_ACCESS_KEY,
        sessionToken:    'IQoJb3JpZ2luX2VjEXAMPLETOKEN',
      },
      REGION,
      SERVER_ID,
      SIGNING_DATE,
    ));

    const h = payload.headers;
    expect(header(h, 'Authorization')).toBe(
      'AWS4-HMAC-SHA256 Credential=ASIAEXAMPLE/20260703/eu-central-1/sts/aws4_request, ' +
      'SignedHeaders=content-length;content-type;host;x-amz-date;x-amz-security-token;x-nexus-server-id, ' +
      'Signature=5f908f741d88ec6f5c732ebe2c68a6b6096c505b2e348a3a3f23119c1003390d',
    );
    expect(header(h, 'X-Amz-Security-Token')).toBe('IQoJb3JpZ2luX2VjEXAMPLETOKEN');
    expect(header(h, 'X-Amz-Date')).toBe('20260703T120000Z');
  });
});
