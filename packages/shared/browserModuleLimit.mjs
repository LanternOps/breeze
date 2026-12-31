// Vite plugin for the web and portal Astro configs: fails the production build
// when one source module puts more than this into a browser chunk. The barrel
// once shipped a 2 MB disposable-email list to every page this way. Per module,
// not per chunk: the web i18n chunk is legitimately larger than that list.
export const MAX_BROWSER_MODULE_BYTES = 1_500_000;

export const browserModuleLimit = () => ({
  name: 'breeze:browser-module-limit',
  apply: 'build',
  applyToEnvironment: (environment) => environment.name === 'client',
  generateBundle(_options, bundle) {
    for (const chunk of Object.values(bundle)) {
      for (const [id, { renderedLength }] of Object.entries(chunk.modules ?? {})) {
        if (renderedLength > MAX_BROWSER_MODULE_BYTES) {
          this.error(`${id} adds ${renderedLength} bytes to browser chunk ${chunk.fileName} (limit ${MAX_BROWSER_MODULE_BYTES}). Keep it on the server.`);
        }
      }
    }
  }
});
