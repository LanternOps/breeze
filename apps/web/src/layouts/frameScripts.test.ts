// @vitest-environment node
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// @ts-expect-error plain .mjs consumed by the astro config, no typings
import { frameScripts, importCircle, islandsOf } from './frameScripts.mjs';

// A small application, built with the builder that Astro uses.
const FILES: Record<string, string> = {
  'src/layouts/Frame.astro': `import Bar from '../components/Bar';\nimport Menu from '../components/Menu';\nimport { MAIN_ID } from '../lib/main';\n---\n<Bar client:load /><Menu client:load />`,
  'src/layouts/Entrance.astro': `import Brand from '../components/Brand';\n---\n<Brand client:load />`,
  'src/pages/login.astro': `import Entrance from '../layouts/Entrance.astro';\nimport Login from '../components/Login';\n---\n<Login client:load />`,
  'src/pages/verify.astro': `import Verify from '../components/Verify';\n---\n<Verify client:load />`,
  'src/pages/one.astro': `import Frame from '../layouts/Frame.astro';\nimport One from '../components/One';\n---\n<One client:load />`,
  'src/pages/plain.astro': `<p></p>`,
  'src/components/Bar.tsx': `import { icon } from '../lib/barrel'; import { store } from '../lib/store'; import { lib } from 'lib'; export default () => [icon, store, lib, 'BAR'];`,
  'src/components/Menu.tsx': `import { icon } from '../lib/barrel'; import * as all from '../lib/all'; import { store } from '../lib/store'; export default () => [icon, all.used, store, 'MENU'];`,
  'src/components/Brand.tsx': `import { store } from '../lib/store'; export default () => [store, 'BRAND'];`,
  'src/components/Login.tsx': `import { field } from '../lib/field'; export default () => [field, 'LOGIN'];`,
  'src/components/Verify.tsx': `import { store } from '../lib/store'; import { icon } from '../lib/barrel'; export default () => [store, icon, 'VERIFY'];`,
  'src/components/One.tsx': `import { small } from '../lib/small'; import { big } from '../lib/big'; import { unused } from '../lib/all'; import { other } from '../lib/barrel'; import { field } from '../lib/field'; export default () => [small, big, unused, other, field, 'ONE'];`,
  'src/components/Two.tsx': `import { small } from '../lib/small'; import { big } from '../lib/big'; import { icon } from '../lib/barrel'; import { field } from '../lib/field'; export default () => [small, big, icon, field, 'TWO'];`,
  'src/lib/barrel.ts': `export { icon } from './icon'; export * from './other';`,
  'src/lib/all.ts': `export { used } from './used'; export { unused } from './unused';`,
  'src/lib/used.ts': `export const used = ['USED'];`,
  'src/lib/unused.ts': `export const unused = ['UNUSED'];`,
  'src/lib/icon.ts': `export const icon = ['ICON'];`,
  'src/lib/other.ts': `export const other = ['OTHER'];`,
  'src/lib/store.ts': `export const store = ['STORE'];`,
  'src/lib/field.ts': `export const field = ['FIELD'];`,
  'src/lib/small.ts': `import { store } from './store'; import { smaller } from './smaller'; export const small = ['SMALL', store, smaller];`,
  'src/lib/smaller.ts': `export const smaller = ['SMALLER'];`,
  'src/lib/big.ts': `export const big = ['BIG', '${'x'.repeat(900)}'];`,
  'node_modules/lib/index.js': `export const lib = ['LIB'];`,
  'node_modules/lib/package.json': `{"name":"lib","main":"index.js","type":"module","sideEffects":false}`,
  'node_modules/@astrojs/react/dist/client.js': `export default () => ['CLIENT'];`,
  'node_modules/astro/components/ClientRouter.astro.js': `import { route } from './route.js'; globalThis.router = [route, 'ROUTER'];`,
  'node_modules/astro/components/route.js': `export const route = ['ROUTE'];`,
};

const builder = createRequire(realpathSync(join(process.cwd(), 'node_modules/vitest/package.json'))).resolve('vite');
let root = '';
type Chunk = { type: string; fileName: string; code: string; imports: string[] };

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'frame-scripts-')));
  for (const [name, text] of Object.entries(FILES)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function build(islands = ['Bar', 'Menu', 'Brand', 'Login', 'Verify', 'One', 'Two']): Promise<Chunk[]> {
  const vite = await import(pathToFileURL(builder.replace(/index\.cjs$/, 'dist/node/index.js')).href);
  const router = join(root, 'node_modules/astro/components/ClientRouter.astro');
  const made = await vite.build({
    root, configFile: false, logLevel: 'silent',
    plugins: [
      // Astro asks for the script of an .astro file by a question behind its name.
      { name: 'router', enforce: 'pre', resolveId: (id: string) => (id.startsWith(router) ? id : undefined), load: (id: string) => (id.startsWith(router) ? readFileSync(`${router}.js`, 'utf8') : undefined) },
      { name: 'no-effects', transform: (_code: string, id: string) => (id.includes('/src/lib/') ? { moduleSideEffects: false } : undefined) },
      frameScripts({ src: `${root}/src/`, frame: 'layouts/Frame.astro', entrance: 'pages/login.astro' }),
    ],
    build: {
      write: false, minify: false, modulePreload: false,
      rolldownOptions: { input: [`${router}?astro&type=script&index=0&lang.js`, join(root, 'node_modules/@astrojs/react/dist/client.js'), ...islands.map((name) => join(root, `src/components/${name}.tsx`))] },
    },
  });
  return made.output.filter((file: Chunk) => file.type === 'chunk');
}
const MARKS = ['BAR', 'MENU', 'USED', 'UNUSED', 'BRAND', 'LOGIN', 'VERIFY', 'ONE', 'TWO', 'ICON', 'OTHER', 'STORE', 'FIELD', 'SMALL', 'SMALLER', 'BIG', 'LIB', 'CLIENT', 'ROUTE'];
const holding = (chunks: Chunk[], mark: string) => chunks.find((chunk) => chunk.code.includes(`"${mark}"`))!;
const nameOf = (chunk: Chunk) => chunk.fileName.replace(/^assets\/(.+)-[\w-]{8}\.js$/, '$1');
const where = (chunks: Chunk[]) => Object.fromEntries(MARKS.map((mark) => [mark, nameOf(holding(chunks, mark))]));

describe('the scripts of the frame', () => {
  it('puts what every page needs into a few scripts, and not what an index lists beside it', async () => {
    expect(where(await build())).toMatchObject({
      BAR: 'frame', MENU: 'frame', USED: 'frame', LIB: 'frame-packages', STORE: 'start',
      OTHER: 'One', UNUSED: 'One', ONE: 'One', TWO: 'Two',
    });
  });

  it('leaves the router out of what draws the islands, as the error page does', async () => {
    const chunks = await build();
    expect(where(chunks).ROUTE).toBe('router');
    expect(holding(chunks, 'ROUTER').code).not.toContain('"CLIENT"');
    const brought = (chunk: Chunk): string[] => [chunk.code, ...chunk.imports.flatMap((name) => brought(chunks.find(({ fileName }) => fileName === name)!))];
    expect(brought(holding(chunks, 'CLIENT')).join()).not.toMatch(/"ROUTER?"/);
    expect(brought(holding(chunks, 'VERIFY')).join()).not.toMatch(/"ROUTER?"/);
  });

  it('keeps apart what a page without the frame needs of it', async () => {
    const chunks = await build();
    const from = (mark: string) => holding(chunks, mark).imports.map((name) => name.replace(/^assets\/(.+)-[\w-]{8}\.js$/, '$1'));
    expect(where(chunks).ICON).toBe('alone');
    expect(from('VERIFY')).toEqual(expect.arrayContaining(['alone', 'start']));
    expect(from('VERIFY')).not.toContain('frame');
    expect(from('LOGIN')).not.toContain('alone');
  });

  it('leaves the parts of single pages as they are', async () => {
    const at = where(await build());
    for (const mark of ['SMALL', 'BIG', 'FIELD', 'BRAND', 'LOGIN']) expect(at[mark], mark).not.toMatch(/^(start|frame)/);
  });

  it('stops the build when an island of the frame is not in it', async () => {
    await expect(build(['Bar', 'Brand', 'Login', 'Verify', 'One', 'Two'])).rejects.toThrow('layouts/Frame.astro: the build knows 1 of 2 islands');
  });
});

describe('what the plugin reads', () => {
  it('knows the islands of a page by where they stand, not by their import alone', () => {
    expect(islandsOf([
      `import A from '../components/a/A';`, `import B from '@/components/B';`, `import C from "../../components/C.tsx"`, `import { D } from '../components/D';`,
      `import E from '../lib/E';`, `import G, { g } from '../components/G';`, '<G client:load />', `import F from '../components/F';`, '---', '<A client:load />', '<B', '  title="x"', '  client:only="react" />', '<C client:idle />', '<F />',
    ].join('\n'))).toEqual(['components/a/A', 'components/B', 'components/C', 'components/G']);
  });

  it('finds scripts that import each other', () => {
    const chunk = (fileName: string, ...imports: string[]) => ({ fileName, imports });
    expect(importCircle([chunk('a', 'b', 'c'), chunk('b', 'c'), chunk('c', 'd'), chunk('d')])).toBeUndefined();
    expect(importCircle([chunk('a', 'b'), chunk('b', 'c'), chunk('c', 'b')])).toEqual(['b', 'c', 'b']);
  });

  it('stops the build for them', () => {
    const errors: string[] = [];
    frameScripts({ src: '', frame: '', entrance: '' }).generateBundle.call({ error: (message: string) => errors.push(message) }, {}, {
      a: { type: 'chunk', fileName: 'a.js', imports: ['b.js'] }, b: { type: 'chunk', fileName: 'b.js', imports: ['a.js'] }, c: { type: 'asset', fileName: 'c.css' },
    });
    expect(errors).toEqual([expect.stringContaining('a.js -> b.js -> a.js')]);
  });

  it('works on the browser build only', () => {
    const { applyToEnvironment } = frameScripts({ src: '', frame: '', entrance: '' });
    expect(['client', 'ssr', 'prerender'].filter((name) => applyToEnvironment({ name }))).toEqual(['client']);
  });
});
