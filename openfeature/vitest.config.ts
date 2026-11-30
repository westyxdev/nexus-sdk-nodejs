import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts'],
      // A ratchet, not a target: the measured floor, raised whenever coverage grows.
      thresholds: { statements: 98, branches: 92, functions: 100, lines: 99 },
      reporter: ['text', 'lcov'],
    },
  },
});
