/**
 * Injection token for the resolved module options.
 *
 * A string token rather than a class, because the options are a plain object and
 * `forRootAsync` has to be able to provide them from a factory.
 */
export const NEXUS_MODULE_OPTIONS = 'NEXUS_MODULE_OPTIONS';
