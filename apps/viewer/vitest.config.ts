import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    execArgv: ['--no-experimental-webstorage'], // Node 25+ has its own localStorage, which hides the DOM one
    // explicit: vitest 5 flips the default to true; flip per package in a follow-up
    clearMocks: false,
    environment: 'jsdom',
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
  },
});

