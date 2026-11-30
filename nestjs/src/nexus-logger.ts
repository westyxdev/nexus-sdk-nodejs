import type { LoggerService } from '@nestjs/common';
import type { NexusLogFields, NexusLogger } from '@westyx-nexus/sdk-nodejs';

/** Context label the bridged records carry, so they are attributable in the log. */
export const NEXUS_LOG_CONTEXT = 'Nexus';

/**
 * Bridges the SDK's structured logger onto NestJS's `LoggerService`, so the SDK's
 * diagnostics land in the application's log with nothing for the consumer to
 * configure.
 *
 * The two interfaces do not have the same shape: `NexusLogger` takes a message plus
 * a fields object, while `LoggerService` takes `(message: any, ...optionalParams)`
 * and leaves the rendering to whichever logger is installed. The fields are
 * therefore folded into the message argument as one object. A structured logger -
 * `nestjs-pino`, `nestjs-winston` - receives them as real fields; the built-in
 * `ConsoleLogger` inspects the object. Passing them as an extra parameter instead
 * would look like a context string to the built-in logger and be dropped.
 */
export function nestNexusLogger(
  logger: LoggerService,
  context: string = NEXUS_LOG_CONTEXT,
): NexusLogger {
  const render = (message: string, fields?: NexusLogFields): Record<string, unknown> =>
    // The SDK's message is set last, so a field named `message` cannot replace it.
    fields === undefined ? { message } : { ...fields, message };

  return {
    debug: (message, fields) => {
      logger.debug?.(render(message, fields), context);
    },
    info: (message, fields) => {
      logger.log(render(message, fields), context);
    },
    warn: (message, fields) => {
      logger.warn(render(message, fields), context);
    },
    error: (message, fields) => {
      logger.error(render(message, fields), context);
    },
  };
}
