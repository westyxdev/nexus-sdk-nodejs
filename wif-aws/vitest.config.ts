import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    include: ['src/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts'],
      // A ratchet, not a target: the measured floor, raised whenever coverage grows.
      thresholds: { statements: 91, branches: 80, functions: 100, lines: 91 },
      reporter: ['text', 'lcov'],
    },
  },
});
