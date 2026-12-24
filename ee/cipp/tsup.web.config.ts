import { defineConfig } from 'tsup';

export default defineConfig({
  entry: { index: 'src/web/index.ts' },
  outDir: 'dist/web',
  format: ['esm'],
  platform: 'browser',
  target: 'es2022',
  dts: false,
  sourcemap: false,
  minify: false,
  splitting: false,
  clean: true,
  noExternal: [/.*/],
});
