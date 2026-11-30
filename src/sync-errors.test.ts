import { newSyncErrors, readSyncErrors, type SyncError } from './sync-errors.js';

describe('readSyncErrors', () => {
  it('reads the wire entries into the public shape', () => {
    expect(
      readSyncErrors([
        { code: 'secret_not_set', resource_type: 'secret', key: 'DB_PASSWORD', detail: 'no value yet' },
        { code: 'config_unresolved_secret', resource_type: 'config', key: 'DATABASE_URL', secret: 'DB_PASSWORD', detail: 'not delivered' },
      ]),
    ).toEqual([
      { code: 'secret_not_set', resourceType: 'secret', key: 'DB_PASSWORD', detail: 'no value yet' },
      { code: 'config_unresolved_secret', resourceType: 'config', key: 'DATABASE_URL', secret: 'DB_PASSWORD', detail: 'not delivered' },
    ]);
  });

  it.each([
    ['absent', undefined],
    ['null', null],
    ['an object', { code: 'x' }],
    ['a string', 'secret_not_set'],
  ])('is empty when the field is %s', (_name, raw) => {
    expect(readSyncErrors(raw)).toEqual([]);
  });

  it('skips entries that are not well formed and keeps the rest', () => {
    const read = readSyncErrors([
      null,
      'text',
      { code: 'secret_not_set', key: 'NO_TYPE' },
      { code: 7, resource_type: 'secret', key: 'BAD_CODE' },
      { code: 'secret_not_set', resource_type: 'secret', key: '' },
      { code: 'secret_not_set', resource_type: 'secret', key: 'OK' },
    ]);
    expect(read).toEqual([{ code: 'secret_not_set', resourceType: 'secret', key: 'OK', detail: '' }]);
  });

  it('keeps a code a newer server adds', () => {
    expect(readSyncErrors([{ code: 'flag_expired', resource_type: 'flag', key: 'beta', detail: 'd' }])[0]?.code).toBe('flag_expired');
  });

  it('bounds the list and the length of each field', () => {
    const many = Array.from({ length: 500 }, (_, i) => ({
      code: 'secret_not_set',
      resource_type: 'secret',
      key: `K${String(i)}`,
      detail: 'x'.repeat(5000),
    }));
    const read = readSyncErrors(many);
    expect(read).toHaveLength(200);
    expect(read[0]?.detail).toHaveLength(512);
  });
});

describe('newSyncErrors', () => {
  const a: SyncError = { code: 'secret_not_set', resourceType: 'secret', key: 'A', detail: '' };
  const b: SyncError = { code: 'secret_not_set', resourceType: 'secret', key: 'B', detail: '' };

  it('returns only what the previous sync did not report', () => {
    expect(newSyncErrors([a], [a, b])).toEqual([b]);
    expect(newSyncErrors([a, b], [a, b])).toEqual([]);
    expect(newSyncErrors([], [a])).toEqual([a]);
  });

  it('treats a changed detail as the same omission', () => {
    expect(newSyncErrors([a], [{ ...a, detail: 'reworded' }])).toEqual([]);
  });
});
