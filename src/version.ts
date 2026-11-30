// Replaced at build time (tsup, vitest `define`) by the root package.json version, so
// the published bundle carries a literal and never reads the manifest at runtime.
declare const __NEXUS_SDK_VERSION__: string;

/** This package's version. */
export const SDK_VERSION: string = __NEXUS_SDK_VERSION__;

/** Identifies the SDK and its version on every Nexus request. */
export const SDK_HEADER = 'X-Nexus-SDK';

export const SDK_HEADER_VALUE = `nodejs/${SDK_VERSION}`;
