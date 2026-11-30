import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    include: ['src/**/*.test.ts'],
    // Nest's decorators need the metadata polyfill loaded before any module is
    // evaluated.
    setupFiles: ['./vitest.setup.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts'],
      // A ratchet, not a target: the measured floor, raised whenever coverage grows.
      thresholds: { statements: 96, branches: 91, functions: 92, lines: 96 },
      reporter: ['text', 'lcov'],
    },
  },
});
