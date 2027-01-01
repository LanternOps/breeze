import { fileURLToPath } from 'node:url';

const src = fileURLToPath(new URL('./src/', import.meta.url)).replaceAll('\\', '/');
const shim = `${src}zodJitlessShim.ts`;
// The only modules here that change something outside themselves when imported.
export const SIDE_EFFECT_MODULES = [shim, `${src}validators/topologyZod.ts`];

// Vite plugin for the web and portal Astro configs: lets the browser build drop
// the parts of this package a page does not use, and fails the build if zod's
// jitless setting is dropped with them. Without it zod probes eval, which the CSP blocks.
export const sharedTreeShaking = () => ({
  name: 'breeze:shared-tree-shaking',
  apply: 'build',
  applyToEnvironment: (environment) => environment.name === 'client',
  transform(_code, id) {
    const file = id.split('?')[0];
    if (file.startsWith(src) && !SIDE_EFFECT_MODULES.includes(file)) return { moduleSideEffects: false };
  },
  generateBundle(_options, bundle) {
    if (!Object.values(bundle).some((chunk) => /jitless: ?(true|!0)/.test(chunk.modules?.[shim]?.code))) {
      this.error(`The jitless setting in ${shim} is missing from the browser build, so zod would probe eval and the CSP would block it.`);
    }
  }
});
