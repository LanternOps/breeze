// @vitest-environment node
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error plain .mjs consumed by the astro config, no typings
import { namedScripts, wholeChain } from './namedScripts.mjs';
// @ts-expect-error plain .mjs consumed by the astro config, no typings
import { islandsOfPage } from './frameScripts.mjs';

const layouts = join(process.cwd(), 'src/layouts');
let root = '';
const put = (name: string, text: string) => { mkdirSync(join(root, name, '..'), { recursive: true }); writeFileSync(join(root, name), text); };
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'named-scripts-'));
  put('src/layouts/Frame.astro', `---\nimport Base from './Base.astro';\nimport Bar from '../components/Bar';\n---\n<Base><Bar client:load /><slot /></Base>`);
  put('src/layouts/Base.astro', `---\nimport '../styles.css';\n---\n<slot />`);
  put('src/pages/things/[id].astro', `---\nimport Frame from '../../layouts/Frame.astro';\nimport Thing from '../../components/Thing';\n---\n<Frame><Thing client:load /></Frame>`);
  put('src/pages/plain.astro', `---\nimport Base from '../layouts/Base.astro';\n---\n<Base />`);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

type Hooks = Record<string, (given: object) => void>;
type Plugin = { resolveId: (id: string) => string | undefined; load: (id: string) => string | undefined; generateBundle: (this: object, options: object, bundle: object) => void };
function start(command: 'build' | 'dev') {
  const { hooks } = namedScripts({ root }) as { hooks: Hooks };
  let plugin!: Plugin;
  hooks['astro:config:setup']!({ command, updateConfig: (config: { vite: { plugins: Plugin[] } }) => { plugin = config.vite.plugins[0]!; } });
  return { hooks, plugin, module: plugin.load(plugin.resolveId('virtual:breeze-named-scripts')!)! };
}
const listIn = (code: string) => new Function(code.replace('export default', 'return'))() as { scripts: string[]; routes: Record<string, number[]> };
const chunk = (fileName: string, imports: string[], facadeModuleId?: string) => ({ type: 'chunk', fileName, imports, facadeModuleId, isEntry: Boolean(facadeModuleId) });

function finish(server: string) {
  const { hooks, plugin, module } = start('build');
  put('server/chunks/list.mjs', server.replace('MODULE', module));
  hooks['astro:config:done']!({ config: { build: { server: pathToFileURL(`${root}/server/`) } } });
  hooks['astro:routes:resolved']!({ routes: [
    { type: 'page', pattern: '/things/[id]', entrypoint: 'src/pages/things/[id].astro' }, { type: 'page', pattern: '/plain', entrypoint: 'src/pages/plain.astro' },
    { type: 'endpoint', pattern: '/_image', entrypoint: 'astro/assets/endpoint/node' },
  ] });
  const bundle = Object.values({
    bar: chunk('_astro/Bar.js', ['_astro/frame.js'], '/x/src/components/Bar.tsx'), thing: chunk('_astro/Thing.js', ['_astro/deep.js'], '/x/src/components/Thing.tsx'),
    other: chunk('_astro/Other.js', [], '/x/src/components/Other.tsx'), client: chunk('_astro/client.js', ['_astro/react.js'], '/x/node_modules/@astrojs/react/dist/client.js'),
    frame: chunk('_astro/frame.js', ['_astro/react.js']), react: chunk('_astro/react.js', []), deep: chunk('_astro/deep.js', ['_astro/deeper.js']), deeper: chunk('_astro/deeper.js', []),
  });
  plugin.generateBundle.call({ environment: { name: 'client' } }, {}, bundle);
  // The server's own scripts are not the browser's.
  plugin.generateBundle.call({ environment: { name: 'ssr' } }, {}, { page: chunk('page.mjs', [], '/x/src/components/Thing.tsx') });
  hooks['astro:build:done']!({ logger: { info: () => {} } });
  return readFileSync(join(root, 'server/chunks/list.mjs'), 'utf8');
}

describe('the scripts that a page names', () => {
  it('are all that its islands and those of its layout bring along, and no others', () => {
    const { scripts, routes } = listIn(finish('MODULE'));
    expect(routes['/things/[id]']!.map((index) => scripts[index]).sort()).toEqual(['/_astro/Bar.js', '/_astro/Thing.js', '/_astro/client.js', '/_astro/deep.js', '/_astro/deeper.js', '/_astro/frame.js', '/_astro/react.js']);
    expect(Object.keys(routes)).toEqual(['/things/[id]']);
  });

  it('stand in the file whatever quotes the builder writes', () => {
    for (const quote of ["'", '`']) expect(Object.keys(listIn(finish('MODULE'.replace('MODULE', start('build').module.replaceAll('"', quote)))).routes)).toEqual(['/things/[id]']);
  });

  it('a build without a place for them fails', () => {
    expect(() => finish('nothing')).toThrow('The names of the scripts have no place (0 files, 1 pages)');
  });

  it('are none without a build', () => {
    expect(listIn(start('dev').module)).toEqual({ scripts: [], routes: {} });
  });

  it('a chain that goes in a circle ends', () => {
    const imports: Record<string, string[]> = { a: ['b'], b: ['a', 'c'] };
    expect(wholeChain(['a'], (name: string) => imports[name] ?? [])).toEqual(['a', 'b', 'c']);
  });

  it('every layout with a page of its own around it names them', () => {
    const heads = readdirSync(layouts).filter((name) => name.endsWith('.astro') && name !== 'NamedScripts.astro').filter((name) => readFileSync(join(layouts, name), 'utf8').includes('<ClientRouter'));
    expect(heads.length).toBeGreaterThan(3);
    for (const name of heads) expect(readFileSync(join(layouts, name), 'utf8'), name).toContain('<NamedScripts />');
  });

  it('the islands of the real frame are found', () => {
    expect(islandsOfPage(join(layouts, 'DashboardLayout.astro'))).toEqual(expect.arrayContaining(['components/layout/Sidebar', 'components/layout/DockShell', 'components/shared/Toast']));
  });
});
