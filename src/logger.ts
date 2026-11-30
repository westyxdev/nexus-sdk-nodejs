/**
 * Structured logging for the SDK.
 *
 * Node has no `log/slog` equivalent in its standard library, and the two most
 * widely used loggers disagree on argument order - pino takes `(fields, message)`
 * while winston takes `(message, meta)` - so no single third-party signature can
 * be adopted without forcing that library on every consumer. The SDK therefore
 * owns this minimal interface and depends on nothing; a five-line adapter wires
 * it to pino, winston, bunyan, or `console`.
 *
 * Values are passed as `fields` rather than interpolated into `message`, so a log
 * aggregator can group and query on them. The message stays a stable literal.
 */

import { debuglog } from 'node:util';

/** Structured key/value pairs attached to a log record. */
export type NexusLogFields = Readonly<Record<string, unknown>>;

/**
 * The logger the SDK writes to. Set `NexusConfig.logger` to an implementation to
 * receive the SDK's diagnostics; leave it unset and warnings and errors surface
 * as Node process warnings, debug and info records through `NODE_DEBUG=westyx-nexus`
 * (see `defaultLogger`).
 *
 * Every method should return promptly. A method that throws is caught and dropped.
 */
export interface NexusLogger {
  debug(message: string, fields?: NexusLogFields): void;
  info(message: string, fields?: NexusLogFields): void;
  warn(message: string, fields?: NexusLogFields): void;
  error(message: string, fields?: NexusLogFields): void;
}

/** Field key carrying the SDK subsystem that produced the record. */
export const LOG_FIELD_COMPONENT = 'component';

export const LOG_COMPONENT_CLIENT = 'client';
export const LOG_COMPONENT_STREAM = 'stream';
export const LOG_COMPONENT_WIF = 'wif';

/** Discards every record. Used when diagnostics are explicitly not wanted. */
export const NOOP_LOGGER: NexusLogger = {
  debug() {
    // Intentionally empty - this is the do-nothing logger.
  },
  info() {
    // Intentionally empty - this is the do-nothing logger.
  },
  warn() {
    // Intentionally empty - this is the do-nothing logger.
  },
  error() {
    // Intentionally empty - this is the do-nothing logger.
  },
};

/** The `NODE_DEBUG` section that shows the SDK's `debug` and `info` records. */
export const DEBUG_SECTION = 'westyx-nexus';

const debugOutput = debuglog(DEBUG_SECTION);

/**
 * The logger used when `NexusConfig.logger` is unset.
 *
 * `debug` and `info` go to `util.debuglog`, Node's own switch for library
 * diagnostics: silent unless `NODE_DEBUG=westyx-nexus` is set. `warn` and `error`
 * become Node process warnings so that a failing background sync is discoverable
 * without configuration.
 */
export const defaultLogger: NexusLogger = {
  debug(message, fields) {
    debugOutput('%s', formatFallback(message, fields));
  },
  info(message, fields) {
    debugOutput('%s', formatFallback(message, fields));
  },
  warn(message, fields) {
    process.emitWarning(formatFallback(message, fields), { type: 'NexusSDK' });
  },
  error(message, fields) {
    process.emitWarning(formatFallback(message, fields), { type: 'NexusSDK' });
  },
};

/**
 * Renders a record as one line for the process-warning fallback. Only used when
 * the consumer supplied no logger - a real logger receives the fields intact.
 *
 * Newlines are collapsed so a multi-line value cannot forge additional log
 * records.
 */
function formatFallback(message: string, fields?: NexusLogFields): string {
  const parts: string[] = [oneLine(message)];
  for (const [key, value] of Object.entries(fields ?? {})) {
    parts.push(`${key}=${oneLine(describe(value))}`);
  }
  return parts.join(' ');
}

/** One line, and no control characters: an ESC sequence could rewrite the terminal it lands on. */
function oneLine(value: string): string {
  // eslint-disable-next-line no-control-regex -- matching control characters is the point
  return value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ');
}

/** An error and up to three causes beneath it. */
function describeError(err: Error, depth: number): string {
  const own = `${err.name}: ${err.message}`;
  const cause: unknown = err.cause;
  if (depth >= 3 || cause === undefined) return own;
  return `${own} (cause: ${cause instanceof Error ? describeError(cause, depth + 1) : describe(cause)})`;
}

function describe(value: unknown): string {
  if (value instanceof Error) return describeError(value, 0);
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'bigint') return value.toString();
  try {
    // A value JSON cannot represent (a function, a symbol) yields undefined here,
    // which the lib signature does not admit.
    const text = JSON.stringify(value) as string | undefined;
    return text ?? Object.prototype.toString.call(value);
  } catch {
    // Circular, or a throwing toJSON.
    return Object.prototype.toString.call(value);
  }
}

/**
 * Binds a component name onto every record a subsystem writes, so
 * `component: "stream"` can be filtered on without each call site repeating it.
 *
 * Returns `NOOP_LOGGER` unchanged when there is nothing to bind, so an unset
 * logger costs one property read per call and no allocation.
 */
export function componentLogger(base: NexusLogger, component: string): NexusLogger {
  if (base === NOOP_LOGGER) return NOOP_LOGGER;
  const bind = (fields?: NexusLogFields): NexusLogFields => ({
    [LOG_FIELD_COMPONENT]: component,
    ...fields,
  });
  return {
    debug: (message, fields) => base.debug(message, bind(fields)),
    info: (message, fields) => base.info(message, bind(fields)),
    warn: (message, fields) => base.warn(message, bind(fields)),
    error: (message, fields) => base.error(message, bind(fields)),
  };
}

/** Resolves the configured logger, falling back to the process-warning logger. */
export function resolveLogger(logger: NexusLogger | undefined): NexusLogger {
  return containedLogger(logger ?? defaultLogger);
}

/** Contains a logger so a throwing method cannot fail the SDK operation that logged. */
export function containedLogger(base: NexusLogger): NexusLogger {
  if (base === NOOP_LOGGER) return NOOP_LOGGER;
  return {
    debug: (message, fields) => swallow(() => base.debug(message, fields)),
    info: (message, fields) => swallow(() => base.info(message, fields)),
    warn: (message, fields) => swallow(() => base.warn(message, fields)),
    error: (message, fields) => swallow(() => base.error(message, fields)),
  };
}

function swallow(run: () => void): void {
  try {
    run();
  } catch {
    // A failing sink has nowhere to report; drop it.
  }
}

/**
 * Set to `1` on a client created without a `logger`, writes the startup summary to
 * standard error. The same variable in every Nexus backend SDK.
 */
export const LOG_STARTUP_ENV = 'WESTYX_NEXUS_LOG_STARTUP';

/** Caps each list so a large service stays one readable record. */
export const STARTUP_NAMES_LIMIT = 50;

/** Sorted, capped at `STARTUP_NAMES_LIMIT` with a `+N more` entry. */
export function startupNames(keys: readonly string[]): string[] {
  const sorted = [...keys].sort(compareCodeUnits);
  if (sorted.length <= STARTUP_NAMES_LIMIT) return sorted;
  return [
    ...sorted.slice(0, STARTUP_NAMES_LIMIT),
    `+${String(sorted.length - STARTUP_NAMES_LIMIT)} more`,
  ];
}

/** The standard-error line: names only, one line whatever a key contains. */
export function startupLine(names: {
  readonly configs: readonly string[];
  readonly secrets: readonly string[];
  readonly flags: readonly string[];
}): string {
  const list = (items: readonly string[]): string => oneLine(items.join(', '));
  return (
    `westyx-nexus: client loaded configs=[${list(names.configs)}] ` +
    `secrets=[${list(names.secrets)}] flags=[${list(names.flags)}]\n`
  );
}

/** Ordinal order, the same on every machine - `localeCompare` depends on the locale. */
function compareCodeUnits(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}
