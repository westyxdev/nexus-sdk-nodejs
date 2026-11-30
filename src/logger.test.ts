import { containedLogger, NOOP_LOGGER, type NexusLogger, type NexusLogFields } from './logger.js';

function throwingLogger(): NexusLogger {
  const boom = (): never => {
    throw new Error('logger sink down');
  };
  return { debug: boom, info: boom, warn: boom, error: boom };
}

describe('containedLogger', () => {
  it('swallows a throw from every method', () => {
    const contained = containedLogger(throwingLogger());
    expect(() => contained.debug('m')).not.toThrow();
    expect(() => contained.info('m')).not.toThrow();
    expect(() => contained.warn('m')).not.toThrow();
    expect(() => contained.error('m')).not.toThrow();
  });

  it('forwards message and fields to the base when it does not throw', () => {
    const seen: { message: string; fields: NexusLogFields | undefined }[] = [];
    const base: NexusLogger = {
      debug: (message, fields) => seen.push({ message, fields }),
      info: (message, fields) => seen.push({ message, fields }),
      warn: (message, fields) => seen.push({ message, fields }),
      error: (message, fields) => seen.push({ message, fields }),
    };
    const contained = containedLogger(base);
    contained.warn('hello', { a: 1 });
    expect(seen).toEqual([{ message: 'hello', fields: { a: 1 } }]);
  });

  it('returns NOOP_LOGGER unchanged', () => {
    expect(containedLogger(NOOP_LOGGER)).toBe(NOOP_LOGGER);
  });
});
