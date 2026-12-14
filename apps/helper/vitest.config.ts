import { defineConfig } from 'vitest/config';

import { promptCatalogAliases } from './promptCatalogAlias';

export default defineConfig({
  resolve: {
    // The same whitelist as vite.config.ts (#10190).
    alias: promptCatalogAliases,
  },
  test: {
    execArgv: ['--no-experimental-webstorage'], // Node 25+ has its own localStorage, which hides the DOM one
    // explicit: vitest 5 flips the default to true; flip per package in a follow-up
    clearMocks: false,
    environment: 'node',
    // Source tests read stylesheets as text (`?raw`); vitest empties CSS it
    // does not include here.
    css: { include: [/\.css(\?|$)/] },
    globals: true,
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    setupFiles: ['./vitest.setup.ts'],
  },
});
