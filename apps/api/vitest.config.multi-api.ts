import { defineConfig } from 'vitest/config';

/**
 * Two real API processes (#13656 W5a0, W5a). Drives the running stack of the
 * shipped multi-API override under docker/docker-compose.multi-api.test.yml
 * over HTTP and WebSocket, and kills one of its containers. Run by
 * .github/workflows/multi-api.yml, or by hand: the commands are in the
 * overlay's header. Excluded from vitest.config.ts; it never skips itself, so
 * without the stack it fails.
 */
export default defineConfig({
  test: {
    // explicit: vitest 5 flips the default to true; flip per package in a follow-up
    clearMocks: false,
    globals: true,
    environment: 'node',
    include: ['src/__tests__/multiApi/**/*.test.ts'],
    // One stack, and a test that kills part of it.
    fileParallelism: false,
    sequence: { concurrent: false },
    testTimeout: 60_000,
    hookTimeout: 180_000,
  },
});
