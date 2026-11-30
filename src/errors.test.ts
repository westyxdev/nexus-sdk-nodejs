import { describe, expect, it } from 'vitest';
import {
  NexusBillingError,
  NexusConfigError,
  NexusError,
  NexusInitError,
  NexusQuarantinedError,
  NexusSecretNotFoundError,
  redactKey,
} from './errors.js';

describe('the error hierarchy', () => {
  it('sets an own name on every class', () => {
    expect(new NexusError('x').name).toBe('NexusError');
    expect(new NexusBillingError().name).toBe('NexusBillingError');
    expect(new NexusSecretNotFoundError('K').name).toBe('NexusSecretNotFoundError');
  });

  it('answers instanceof for the class and its base', () => {
    const err = new NexusBillingError();
    expect(err).toBeInstanceOf(NexusBillingError);
    expect(err).toBeInstanceOf(NexusError);
    expect(err).toBeInstanceOf(Error);
  });

  it('answers false for a sibling class, a plain Error and a non-object', () => {
    const err = new NexusBillingError();
    expect(err).not.toBeInstanceOf(NexusInitError);
    expect(new Error('x')).not.toBeInstanceOf(NexusError);
    expect({}).not.toBeInstanceOf(NexusError);
    expect(null).not.toBeInstanceOf(NexusError);
    expect('text').not.toBeInstanceOf(NexusError);
  });

  it('keeps ordinary semantics for a consumer subclass, which declares no errorName', () => {
    class ConsumerError extends NexusBillingError {}
    const mine = new ConsumerError();
    const theirs = new NexusBillingError();

    expect(mine).toBeInstanceOf(ConsumerError);
    expect(mine).toBeInstanceOf(NexusBillingError);
    expect(mine).toBeInstanceOf(NexusError);
    // The parent is not an instance of the consumer's subclass.
    expect(theirs).not.toBeInstanceOf(ConsumerError);
  });

  it('narrows to the subclass, so a member declared only there is reachable', () => {
    const err: unknown = new NexusSecretNotFoundError('DB_PASSWORD');
    if (!(err instanceof NexusSecretNotFoundError)) throw new Error('expected narrowing');
    // Compiles only if `instanceof` narrowed: `key` exists on the subclass alone.
    const key: string = err.key;
    expect(key).toBe('DB_PASSWORD');
  });

  it('carries the brand as a non-enumerable property', () => {
    const err = new NexusBillingError();
    const [brand, ...rest] = Object.getOwnPropertySymbols(err);
    expect(rest).toHaveLength(0);
    if (brand === undefined) throw new Error('expected a brand symbol');
    expect(Object.getOwnPropertyDescriptor(err, brand)?.enumerable).toBe(false);
    // Only `name` reaches the serialised form; the brand and the cause do not.
    expect(JSON.stringify(err)).toBe('{"name":"NexusBillingError"}');
  });

  it('resolves the brand through the global registry, so a second copy agrees', () => {
    // What makes the ESM and CommonJS builds recognise each other: both resolve
    // the same symbol, and neither holds a reference to the other's classes.
    expect(Object.getOwnPropertySymbols(new NexusError('x'))[0]).toBe(
      Symbol.for('westyx-nexus.error.chain'),
    );
  });

  it('keeps cause off the serialised form while leaving it readable', () => {
    const inner = new Error('inner');
    const err = new NexusInitError(inner);
    expect(err.cause).toBe(inner);
    // A cause chain in a serialised log line would carry whatever the inner error
    // holds, so it stays off the enumerable surface.
    expect(JSON.parse(JSON.stringify(err))).toEqual({ name: 'NexusInitError' });
  });

  it('omits cause entirely when none was supplied', () => {
    expect('cause' in new NexusInitError()).toBe(false);
  });
});

describe('error messages', () => {
  it('names the option and renders the offending value', () => {
    const err = new NexusConfigError('ttl', 0, 'must be at least 1000 ms');
    expect(err.message).toContain('"ttl"');
    expect(err.message).toContain('must be at least 1000 ms');
    expect(err.message).toContain('0');
  });

  it('truncates an over-long secret key rather than echoing it whole', () => {
    const err = new NexusSecretNotFoundError('K'.repeat(500));
    expect(err.message.length).toBeLessThan(200);
  });

  it('states the quarantine expiry and reason', () => {
    const until = new Date('2026-01-01T00:00:00.000Z');
    const err = new NexusQuarantinedError('abuse', until);
    expect(err.reason).toBe('abuse');
    expect(err.expiresAt).toBe(until);
    expect(err.message).toContain('2026-01-01T00:00:00.000Z');
    expect(err.message).toContain('abuse');
  });

  it('reduces a key to its prefix, and leaves a non-key unchanged', () => {
    expect(redactKey('wxs_abcdef123456')).toBe('wxs_...');
    expect(redactKey('nounderscore')).toBe('...');
    expect(redactKey('')).toBe('');
    expect(redactKey(undefined)).toBeUndefined();
  });
});
