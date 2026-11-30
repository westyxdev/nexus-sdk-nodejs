import { readFileSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

const { version } = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string };

export default defineConfig({
  define: { __NEXUS_SDK_VERSION__: JSON.stringify(version) },
  test: {
    globals: true,
    // The sub-packages carry their own vitest configuration and their own CI job.
    // An `exclude` list only worked as long as nobody added a package, and it was
    // how the OpenFeature provider's suite came to never run anywhere.
    include: ['src/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts'],
      // A ratchet, not a target: the measured floor, raised whenever coverage grows.
      thresholds: { statements: 93, branches: 87, functions: 95, lines: 95 },
      reporter: ['text', 'lcov', 'cobertura'],
    },
  },
});
