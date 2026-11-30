import {
  NexusBillingError,
  NexusEnvironmentDisabledError,
  NexusNotFoundError,
  NexusQuarantinedError,
  NexusServiceLockedError,
  NexusUnauthorizedError,
  NexusWIFTokenExchangeFailedError,
} from './errors.js';
import { HaltState, type HaltReason } from './halt.js';

const RETRY = 300_000;

describe('HaltState', () => {
  it.each<[string, Error, HaltReason]>([
    ['401', new NexusUnauthorizedError(), 'unauthorized'],
    ['404', new NexusNotFoundError(), 'not_found'],
    ['402', new NexusBillingError(), 'billing_overdue'],
    ['403 environment_disabled', new NexusEnvironmentDisabledError('sync'), 'environment_disabled'],
    ['423 service_locked', new NexusServiceLockedError('sync'), 'service_locked'],
  ])('records %s as %s', (_label, err, reason) => {
    const halt = new HaltState({ haltRetryMs: RETRY });
    expect(halt.record(err, 1_000)).toBe(reason);
    expect(halt.blocking(1_001)).toBe(reason);
  });

  it('recognises a refusal wrapped by a token exchange', () => {
    const halt = new HaltState({ haltRetryMs: RETRY });
    const wrapped = new NexusWIFTokenExchangeFailedError('exchange refused', new NexusServiceLockedError('token-exchange'));
    expect(halt.record(wrapped, 0)).toBe('service_locked');
  });

  it('ignores an error that is not a refusal', () => {
    const halt = new HaltState({ haltRetryMs: RETRY });
    expect(halt.record(new Error('ECONNRESET'), 0)).toBeNull();
    expect(halt.blocking(0)).toBeNull();
  });

  it('lets a timed hold lapse after its window, unjittered', () => {
    const halt = new HaltState({ haltRetryMs: RETRY });
    halt.record(new NexusUnauthorizedError(), 0);
    expect(halt.blocking(RETRY - 1)).toBe('unauthorized');
    expect(halt.blocking(RETRY)).toBeNull();
    expect(halt.retryAt()).toBeNull();
  });

  it('keeps a lockdown until it is cleared', () => {
    const halt = new HaltState({ haltRetryMs: RETRY });
    halt.record(new NexusServiceLockedError('sync'), 0);
    expect(halt.blocking(Number.MAX_SAFE_INTEGER)).toBe('service_locked');
    expect(halt.retryAt()).toBeNull();
    halt.clear();
    expect(halt.blocking(0)).toBeNull();
  });

  it('clamps a quarantine to [5 s, 24 h]', () => {
    const halt = new HaltState({ haltRetryMs: RETRY });
    halt.record(new NexusQuarantinedError('abuse', new Date(1)), 0);
    expect(halt.quarantinedUntil(0)?.getTime()).toBe(5_000);
    halt.record(new NexusQuarantinedError('abuse', new Date(8.64e15)), 0);
    expect(halt.quarantinedUntil(0)?.getTime()).toBe(86_400_000);
  });

  it('reports every transition to its listener', () => {
    const halt = new HaltState({ haltRetryMs: RETRY });
    const seen: (HaltReason | null)[] = [];
    halt.onChange((reason) => seen.push(reason));
    halt.record(new NexusBillingError(), 0);
    halt.record(new NexusBillingError(), 1);
    halt.clear();
    expect(seen).toEqual(['billing_overdue', null]);
  });
});
