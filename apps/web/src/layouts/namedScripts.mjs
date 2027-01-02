import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { islandsOf } from './frameScripts.mjs';

const MODULE = 'virtual:breeze-named-scripts';
// The pages are built before the browser scripts have their names, so the names are put in at the end, as Astro does it
// with its own list of files.
const TOKEN = '@@BREEZE_NAMED_SCRIPTS@@';
const ISLAND = /\/src\/(components\/.+)\.[jt]sx$/;

/** The islands of an .astro file and of the .astro files that it uses, its layout among them. */
export function islandsOfPage(file, seen = new Set()) {
  if (seen.has(file) || !existsSync(file)) return [];
  seen.add(file);
  const source = readFileSync(file, 'utf8');
  const others = [...source.matchAll(/^import \w+ from ['"](\.[^'"]+\.astro)['"]/gm)].flatMap(([, path]) => islandsOfPage(resolve(dirname(file), path), seen));
  return [...new Set([...islandsOf(source), ...others])];
}

/** Every script that the given ones bring along with a plain import, themselves first. */
export function wholeChain(names, importsOf) {
  const chain = new Set(names);
  for (const name of chain) for (const next of importsOf(name)) chain.add(next);
  return [...chain];
}

/**
 * Astro integration: a page names all scripts that it needs in its head (`modulepreload`), so the browser asks for them
 * at once. Otherwise it hears of a script only when the one that imports it has come, several times in a row.
 *
 * @param root the folder of the application
 */
export const namedScripts = ({ root }) => {
  /** @type {Map<string, { name: string, imports: string[], island?: string, always: boolean }>} */
  const scripts = new Map();
  let routes = [], serverDir;
  const scriptsOf = (route) => {
    const islands = new Set(islandsOfPage(join(root, route.entrypoint)));
    if (islands.size === 0) return [];
    const start = [...scripts.values()].filter((script) => script.always || islands.has(script.island)).map(({ name }) => name);
    return wholeChain(start, (name) => scripts.get(name)?.imports ?? []);
  };
  return {
    name: 'breeze:named-scripts',
    hooks: {
      'astro:config:setup': ({ command, updateConfig }) => {
        updateConfig({ vite: { plugins: [{
          name: 'breeze:named-scripts',
          resolveId: (id) => (id === MODULE ? `\0${MODULE}` : undefined),
          // Without a build there is nothing to name.
          load: (id) => (id === `\0${MODULE}` ? `export default JSON.parse(${JSON.stringify(command === 'build' ? TOKEN : '{"scripts":[],"routes":{}}')});` : undefined),
          generateBundle(_options, bundle) {
            if (this.environment.name !== 'client') return;
            for (const chunk of Object.values(bundle)) {
              if (chunk.type !== 'chunk') continue;
              const from = chunk.facadeModuleId?.split('?')[0].replaceAll('\\', '/') ?? '';
              scripts.set(chunk.fileName, {
                name: chunk.fileName, imports: chunk.imports, island: chunk.isEntry ? ISLAND.exec(from)?.[1] : undefined,
                always: chunk.isEntry && /\/@astrojs\/react\/dist\/client/.test(from),
              });
            }
          },
        }] } });
      },
      'astro:config:done': ({ config }) => { serverDir = fileURLToPath(config.build.server); },
      'astro:routes:resolved': (resolved) => { routes = resolved.routes; },
      'astro:build:done': ({ logger }) => {
        const names = [...scripts.keys()], at = new Map(names.map((name, index) => [name, index]));
        const list = { scripts: names.map((name) => `/${name}`), routes: {} };
        for (const route of routes) {
          if (route.type !== 'page' || !route.entrypoint.endsWith('.astro')) continue;
          const own = scriptsOf(route);
          if (own.length > 0) list.routes[route.pattern] = own.map((name) => at.get(name));
        }
        const files = readdirSync(serverDir, { recursive: true }).map((name) => join(serverDir, name)).filter((name) => name.endsWith('.mjs'));
        const waiting = files.filter((file) => readFileSync(file, 'utf8').includes(TOKEN));
        if (waiting.length === 0 || Object.keys(list.routes).length === 0) throw new Error(`The names of the scripts have no place (${waiting.length} files, ${Object.keys(list.routes).length} pages)`);
        // The token stands between quotes of any kind. A name of a script has none in it.
        for (const file of waiting) {
          writeFileSync(file, readFileSync(file, 'utf8').replace(new RegExp(`["'\`]${TOKEN}["'\`]`, 'g'), () => JSON.stringify(JSON.stringify(list))));
        }
        logger.info(`${Object.keys(list.routes).length} pages name their scripts`);
      },
    },
  };
};
