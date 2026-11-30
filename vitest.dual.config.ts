import { readFileSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

const { version } = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string };

/** Runs against `dist/`, so it needs a build first - `npm test` must not. */
export default defineConfig({
  define: { __NEXUS_SDK_VERSION__: JSON.stringify(version) },
  test: {
    globals: true,
    include: ['test/**/*.test.ts'],
  },
});
