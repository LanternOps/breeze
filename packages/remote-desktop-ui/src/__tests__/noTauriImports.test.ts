// @vitest-environment node
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { importProblems } from './importGraph';

// The needles are built from parts so this file does not match its own scan.
const TAURI_SCOPE = '@tauri-apps' + '/';
const DEEP_LINK_PARSER = 'parse' + 'DeepLink';

const srcDir = fileURLToPath(new URL('..', import.meta.url));
const files = readdirSync(srcDir, { recursive: true, encoding: 'utf8' })
  .map(name => join(srcDir, name))
  .filter(path => statSync(path).isFile());

const manifest = JSON.parse(readFileSync(join(srcDir, '..', 'package.json'), 'utf8')) as
  Partial<Record<'dependencies' | 'peerDependencies' | 'devDependencies', Record<string, string>>>;
// A workspace package is our own code, which could bring Tauri in, and this check
// does not look inside packages. Adding one needs a decision here first.
const runtimeDependencies = Object.entries({ ...manifest.dependencies, ...manifest.peerDependencies })
  .filter(([, version]) => !version.startsWith('workspace:'))
  .map(([name]) => name);
const testDependencies = [...runtimeDependencies, ...Object.keys(manifest.devDependencies ?? {})];
const isTestCode = (path: string) => /\.test\.tsx?$/.test(path) || path.includes('__tests__');

/** What package.json declares, and for tests its devDependencies and Node. Never Tauri. */
const allows = (name: string, importer: string) => {
  if (name.startsWith('@tauri-apps')) return false;
  if (!isTestCode(importer)) return runtimeDependencies.includes(name);
  return name.startsWith('node:') || testDependencies.includes(name);
};

const readOrNull = (path: string) =>
  statSync(path, { throwIfNoEntry: false })?.isFile() ? readFileSync(path, 'utf8') : null;

const filesContaining = (needle: string) =>
  files.filter(path => readFileSync(path, 'utf8').includes(needle)).map(path => relative(srcDir, path));

describe('remote-desktop-ui package boundary', () => {
  it('scans the whole source tree, subfolders included', () => {
    const scanned = files.map(path => relative(srcDir, path));
    expect(scanned).toContain('index.ts');
    expect(scanned).toContain('host.ts');
    expect(scanned).toContain(join('components', 'DesktopViewer.tsx'));
    expect(scanned).toContain(join('transports', 'webrtc.ts'));
  });

  it('has no file that references the Tauri runtime', () => {
    expect(filesContaining(TAURI_SCOPE)).toEqual([]);
  });

  it('has no file that references the deep link parser', () => {
    expect(filesContaining(DEEP_LINK_PARSER)).toEqual([]);
  });
});

// The text scan above sees only this package's own files. A local module can
// also bring Tauri in from outside, under any name, so the imports themselves
// are followed.
describe('remote-desktop-ui import graph', () => {
  it('stays inside the package and its declared dependencies', () => {
    expect(importProblems({ srcDir, roots: files, read: readOrNull, allows })).toEqual([]);
  });

  /** The same check on made-up files; paths are relative to `src`. */
  const problemsOf = (tree: Record<string, string>) => {
    const sources = new Map(Object.entries(tree).map(([name, text]) => [join(srcDir, name), text]));
    return importProblems({
      srcDir,
      roots: [join(srcDir, 'Component.tsx')],
      read: (path) => sources.get(path) ?? null,
      allows,
    });
  };
  const store = `import { load } from '${TAURI_SCOPE}plugin-store'; export const openStore = load;`;

  it('finds Tauri behind a local module that renames its export', () => {
    expect(problemsOf({
      'Component.tsx': "import { prefs } from './prefs'; export default () => <p>isn't {String(prefs)}</p>;",
      'prefs.ts': "export { openStore as prefs } from './store';",
      'store.ts': store,
    })).toEqual([`Component.tsx -> ./prefs -> ./store -> ${TAURI_SCOPE}plugin-store`]);
  });

  it('finds a module outside the package, and the Tauri import behind it', () => {
    expect(problemsOf({
      'Component.tsx': "import { prefs } from '../../../apps/viewer/src/lib/prefs';",
      '../../../apps/viewer/src/lib/prefs.ts': "export { openStore as prefs } from './store';",
      '../../../apps/viewer/src/lib/store.ts': store,
    })).toEqual([
      'Component.tsx -> ../../../apps/viewer/src/lib/prefs (outside the package)',
      'Component.tsx -> ../../../apps/viewer/src/lib/prefs -> ./store (outside the package)',
      `Component.tsx -> ../../../apps/viewer/src/lib/prefs -> ./store -> ${TAURI_SCOPE}plugin-store`,
    ]);
  });

  it('follows a module whatever its script extension', () => {
    expect(problemsOf({
      'Component.tsx': "import { prefs } from './prefs.mts';",
      'prefs.mts': "export { openStore as prefs } from '../../../apps/viewer/src/lib/store';",
      '../../../apps/viewer/src/lib/store.ts': store,
    })).toContain(`Component.tsx -> ./prefs.mts -> ../../../apps/viewer/src/lib/store -> ${TAURI_SCOPE}plugin-store`);
  });

  it.each([
    ['a dynamic import', `export const load = () => import('${TAURI_SCOPE}plugin-store');`, `${TAURI_SCOPE}plugin-store`],
    ['an undeclared package', "import 'left-pad';", 'left-pad'],
    ['a computed import', 'export const load = (name: string) => import(name);', 'a computed import'],
    ['import.meta.glob', "export const all = import.meta.glob('../../../apps/viewer/src/lib/*.ts');", 'a computed import'],
  ])('reports %s', (_what, text, problem) => {
    expect(problemsOf({ 'Component.tsx': text })).toEqual([`Component.tsx -> ${problem}`]);
  });
});
