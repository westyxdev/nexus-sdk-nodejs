import type { WIFConfig, WIFProvider, WIFProviderReported } from './wif.js';
import { WIF_PROVIDERS } from './wif.js';

/** Fails to compile when the two sides diverge. */
type Exact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

// Adding a member to WIF_PROVIDERS without extending this literal fails here, and
// adding one without a matching `case` fails at the resolver's `assertNever`.
const unionIsClosed: Exact<
  WIFProvider,
  'kubernetes' | 'aws' | 'aws_iam' | 'gcp' | 'azure' | 'developer' | 'auto'
> = true;

// The reported type admits 'custom', which the selectable type must not.
const reported: WIFProviderReported = 'custom';
// @ts-expect-error - 'custom' is reported, never selected.
const notSelectable: WIFProvider = 'custom';

// A value a newer server knows and this SDK does not still types as reported.
const unknownFromServer: WIFProviderReported = 'a-provider-shipped-after-this-sdk';

// `provider: 'custom'` was a member of the old union: it type-checked and then
// threw from the resolver. It is now rejected at compile time.
// @ts-expect-error - 'custom' is not a selectable provider.
const badConfig: WIFConfig = { enabled: true, provider: 'custom' };

describe('the provider vocabulary is closed and exhaustively handled', () => {
  it('derives the union, the constants and the runtime list from one object', () => {
    expect(Object.values(WIF_PROVIDERS)).toHaveLength(7);
    expect(unionIsClosed).toBe(true);
    expect(reported).toBe('custom');
    expect(notSelectable).toBeDefined();
    expect(unknownFromServer).toBeTruthy();
    expect(badConfig.enabled).toBe(true);
  });

  it('lists the providers in probe order, with auto last', () => {
    expect(Object.values(WIF_PROVIDERS)).toEqual([
      'kubernetes',
      'aws',
      'aws_iam',
      'gcp',
      'azure',
      'developer',
      'auto',
    ]);
  });
});
