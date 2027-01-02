// Vite plugin for the browser build: each file brings the English texts that it names.
//
// A file whose source names `tickets:list.empty` gets that text, in a call on its first line. So the texts are
// there before its first render, they arrive with the code and need no request of their own, and a part that
// loads later brings its own. A text that two files name is in both: that costs less than a file for each text.
//
// Without this plugin (`astro dev`, the tests, the web server) everything stays as it was: ./everyText.ts
// loads all of it.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { catalogues, namedTexts, pagesTexts, pickTexts } from './namedTexts.mjs';

const HERE = dirname(fileURLToPath(import.meta.url)).replaceAll('\\', '/');
const SRC = join(HERE, '../..').replaceAll('\\', '/');
/** The keys of a few lists stand in the package that the server shares. */
const SHARED = join(SRC, '../../../packages/shared/src').replaceAll('\\', '/');
const STORE = `${HERE}/loadedTexts.ts`;
const NO_TEXTS = '\0breeze-no-texts';

/** @param {string} file */
const readsTexts = (file) => (file.startsWith(`${SRC}/`) || file.startsWith(`${SHARED}/`)) && /\.tsx?$/.test(file) && !/\.(?:test|spec|d)\.tsx?$/.test(file);

/**
 * @param {{ everywhere?: boolean }} [options] `everywhere`: also outside the build of the browser, for a run of the tests.
 * @returns {import('vite').Plugin}
 */
export function textsForEachFile({ everywhere = false } = {}) {
  /** @type {import('./namedTexts.mjs').Catalogues} */ let all = {};
  /** @type {Record<string, string[]>} */ let fromPages = {};
  return {
    name: 'breeze:texts-for-each-file',
    enforce: 'pre',
    ...(everywhere ? {} : { apply: 'build', applyToEnvironment: (environment) => environment.name === 'client' }),
    buildStart() {
      all = catalogues();
      fromPages = pagesTexts(all);
    },
    resolveId(source, importer) {
      if (source === './everyText' && importer?.replace(/\?.*$/, '') === `${HERE}/index.ts`) return NO_TEXTS;
      return undefined;
    },
    load(id) {
      if (id === NO_TEXTS) return 'export {};';
      return undefined;
    },
    transform(code, id) {
      const file = id.split('?')[0].replaceAll('\\', '/');
      if (id.includes('?') || !readsTexts(file)) return undefined;
      const names = [...namedTexts(code, file, all), ...(fromPages[file.slice(SRC.length + 1).replace(/\.tsx?$/, '')] ?? [])];
      if (names.length === 0) return undefined;
      // On the first line, so that every line keeps its number.
      return { code: `import { addTexts as breezeAddTexts } from ${JSON.stringify(STORE)};breezeAddTexts(${JSON.stringify(pickTexts(names, all))});${code}`, map: null };
    },
  };
}
