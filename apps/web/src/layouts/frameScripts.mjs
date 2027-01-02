import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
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
  return [...source.matchAll(/^import (\w+)(?:, \{[^}]*\})? from ['"](?:(?:\.\.\/)+|@\/)(components\/[^'"]+)['"];?$/gm)]
    .filter(([, name]) => new RegExp(`<${name}\\b[^>]*\\sclient:`).test(source))
    .map(([, , path]) => path.replace(/\.tsx$/, ''));
}

/** An .astro file and the .astro files that it uses, its layout among them. */
export function filesOf(file, found = new Set()) {
  if (found.has(file) || !existsSync(file)) return found;
  found.add(file);
  for (const [, path] of readFileSync(file, 'utf8').matchAll(/^import \w+ from ['"](\.[^'"]+\.astro)['"]/gm)) filesOf(resolve(dirname(file), path), found);
  return found;
}

/** The islands of a page, with those of its layout. */
export const islandsOfPage = (file) => [...new Set([...filesOf(file)].flatMap((one) => islandsOf(readFileSync(one, 'utf8'))))];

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
 * Vite plugin for the browser build: what every page with a frame needs becomes a few fixed scripts. The sign-in page
 * gets only what it needs of it (`start`), and the other pages without the frame little more (`alone`). Packages stand apart, since they change less often than our own code.
 * The scripts of the single pages stay as the builder makes them: put together, they were fewer, but a page then loaded
 * parts of others, and was ready no sooner.
 *
 * @param src the folder `src/` of the application
 * @param frame the layout whose islands stand on every page after the sign-in
 * @param entrance the sign-in page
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
      const renderer = entries.filter((id) => /\/@astrojs\/react\/dist\/client/.test(pathOf(id)));
      const router = entries.filter((id) => /\/ClientRouter\.astro$/.test(pathOf(id)));
      if (renderer.length === 0 || router.length === 0) this.error('The build does not know what draws the islands, or what changes the page.');
      const needed = (files) => {
        const paths = [...new Set(files.flatMap((file) => islandsOfPage(file)))];
        const found = entries.filter((id) => paths.some((path) => pathOf(id) === `${src}${path}.tsx`));
        if (paths.length === 0 || found.length !== paths.length) {
          this.error(`${files.length > 1 ? 'The pages without a frame' : files[0].slice(src.length)}: the build knows ${found.length} of ${paths.length} islands.`);
        }
        return neededBy([...renderer, ...found]);
      };

      const layout = resolve(src, frame);
      const pages = readdirSync(`${src}pages`, { recursive: true }).filter((name) => name.endsWith('.astro')).map((name) => join(src, 'pages', name));
      const alone = pages.filter((page) => !filesOf(page).has(layout) && islandsOfPage(page).length > 0);
      const byEntrance = needed([resolve(src, entrance)]), byAlone = needed(alone);
      // The router works as soon as it is loaded, and the error page leaves it out. So it stands apart from what the
      // renderer needs, and the script that starts it stays as it is.
      const byRenderer = neededBy(renderer);
      for (const id of neededBy(router)) if (isScript(id) && !byRenderer.has(id) && !router.includes(id)) scriptOf.set(id, 'router');
      for (const id of needed([layout])) {
        if (!isScript(id) || scriptOf.has(id)) continue;
        if (isReact(id)) scriptOf.set(id, 'react');
        else if (/\/src\/locales\//.test(pathOf(id))) scriptOf.set(id, 'words');
        else scriptOf.set(id, `${byEntrance.has(id) ? 'start' : byAlone.has(id) ? 'alone' : 'frame'}${isPackage(id) ? '-packages' : ''}`);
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
