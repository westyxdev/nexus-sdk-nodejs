export {};

const debugCalls: { section: string; args: unknown[] }[] = [];

vi.mock('node:util', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:util')>();
  return {
    ...actual,
    debuglog: (section: string) => (...args: unknown[]) => {
      debugCalls.push({ section, args });
    },
  };
});

const { DEBUG_SECTION, defaultLogger } = await import('./logger.js');

describe('the default logger', () => {
  beforeEach(() => {
    debugCalls.length = 0;
  });

  it('sends debug and info to util.debuglog under the westyx-nexus section', () => {
    defaultLogger.debug('nexus: sync applied', { configs: 3 });
    defaultLogger.info('nexus: client loaded', { flags: ['a'] });
    expect(DEBUG_SECTION).toBe('westyx-nexus');
    expect(debugCalls).toEqual([
      { section: 'westyx-nexus', args: ['%s', 'nexus: sync applied configs=3'] },
      { section: 'westyx-nexus', args: ['%s', 'nexus: client loaded flags=["a"]'] },
    ]);
  });

  it('keeps warnings and errors as process warnings', () => {
    const emit = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    try {
      defaultLogger.warn('nexus: w');
      defaultLogger.error('nexus: e');
      expect(emit).toHaveBeenCalledTimes(2);
      expect(debugCalls).toEqual([]);
    } finally {
      emit.mockRestore();
    }
  });
});
