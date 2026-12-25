import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    config: 'src/config.ts',
    'credentials/azureKeyVaultProvider': 'src/credentials/azureKeyVaultProvider.ts',
  },
  format: ['cjs'],
  dts: false,
  // postgres 4 is ESM-only: bundle it so esbuild's __toESM interop keeps `.default` callable
  noExternal: [/^@breeze\//, 'postgres'],
});
