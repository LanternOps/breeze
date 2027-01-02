import { readFileSync } from 'node:fs';
import { moduleWalker } from './neededModules.mjs';

const SCRIPT = /\.(?:[cm]?[jt]sx?|json|astro)$/;
const pathOf = (id) => id.split('?')[0].replaceAll('\\', '/');
/** The builder's own small modules, some of which stand in for what a package asks for. */
const isBuilders = (id) => /^\0|^__vite/.test(id);
// A stylesheet has a plan of its own in Astro. Of an .astro file only its script is a browser module.
const isScript = (id) => isBuilders(id) || SCRIPT.test(pathOf(id));
const isPackage = (id) => isBuilders(id) || /\/node_modules\//.test(pathOf(id));
const isReact = (id) => /\/node_modules\/(?:react|react-dom|scheduler)\//.test(pathOf(id));

/** The components that an .astro file puts on the page as islands, as paths below `src/`. */
export function islandsOf(source) {
  return [...source.matchAll(/^import (\w+) from ['"](?:(?:\.\.\/)+|@\/)(components\/[^'"]+)['"];?$/gm)]
    .filter(([, name]) => new RegExp(`<${name}\\b[^>]*\\sclient:`).test(source))
    .map(([, , path]) => path.replace(/\.tsx$/, ''));
}

/** Scripts that need each other, if there are any: a part could run before what it needs is there. */
export function importCircle(chunks) {
  const imports = new Map(chunks.map((chunk) => [chunk.fileName, chunk.imports]));
  const open = [], done = new Set();
  const walk = (name) => {
    if (open.includes(name)) return [...open.slice(open.indexOf(name)), name];
    if (done.has(name)) return undefined;
    open.push(name);
    for (const next of imports.get(name) ?? []) {
      const found = walk(next);
      if (found) return found;
    }
    open.pop();
    done.add(name);
  };
  for (const name of imports.keys()) {
    const found = walk(name);
    if (found) return found;
  }
}

/**
 * Vite plugin for the browser build: what every page with a frame needs becomes a few fixed scripts. The pages before
 * the sign-in get only what they need of it. Packages stand apart, since they change less often than our own code.
 * The scripts of the single pages stay as the builder makes them: put together, they were fewer, but a page then loaded
 * parts of others, and was ready no sooner.
 *
 * @param src the folder `src/` of the application
 * @param frame the layout whose islands stand on every page after the sign-in
 * @param entrance the files that draw the sign-in page
 */
export const frameScripts = ({ src, frame, entrance }) => {
  const scriptOf = new Map();
  return {
    name: 'breeze:frame-scripts',
    apply: 'build',
    applyToEnvironment: (environment) => environment.name === 'client',
    // The group below names each module itself. Left alone, the builder takes everything that a module lists
    // into its group, needed or not, and it lets that go only when the script of an island may export more than the island.
    options: (options) => ({ ...options, preserveEntrySignatures: 'allow-extension' }),
    buildEnd(error) {
      if (error) return;
      scriptOf.clear();
      const infos = new Map();
      const infoOf = (id) => {
        if (!infos.has(id)) infos.set(id, this.getModuleInfo(id));
        return infos.get(id);
      };
      const neededBy = moduleWalker(infoOf, (code) => this.parse(code));
      const ids = [...this.getModuleIds()];
      const entries = ids.filter((id) => infoOf(id)?.isEntry);
      // What draws the islands and what changes the page stand on every page.
      const always = entries.filter((id) => /\/@astrojs\/react\/dist\/client|\/ClientRouter\.astro$/.test(pathOf(id)));
      const islands = (files) => {
        const paths = [...new Set(files.flatMap((file) => islandsOf(readFileSync(src + file, 'utf8'))))];
        const found = entries.filter((id) => paths.some((path) => pathOf(id) === `${src}${path}.tsx`));
        if (paths.length === 0 || found.length !== paths.length || always.length < 2) {
          this.error(`${files.join(', ')}: the build knows ${found.length} of ${paths.length} islands, and ${always.length} of the 2 scripts of every page.`);
        }
        return [...always, ...found];
      };

      const early = neededBy(islands(entrance));
      for (const id of neededBy(islands([frame]))) {
        if (!isScript(id)) continue;
        if (isReact(id)) scriptOf.set(id, 'react');
        else if (/\/src\/locales\//.test(pathOf(id))) scriptOf.set(id, 'words');
        else scriptOf.set(id, `${early.has(id) ? 'start' : 'frame'}${isPackage(id) ? '-packages' : ''}`);
      }
    },
    outputOptions: (options) => ({
      ...options,
      codeSplitting: {
        includeDependenciesRecursively: false,
        groups: [{ name: (id) => scriptOf.get(id) ?? null }],
      },
    }),
    generateBundle(_options, bundle) {
      const circle = importCircle(Object.values(bundle).filter((chunk) => chunk.type === 'chunk'));
      if (circle) this.error(`These browser scripts import each other, so a part can run before what it needs: ${circle.join(' -> ')}`);
    },
  };
};
