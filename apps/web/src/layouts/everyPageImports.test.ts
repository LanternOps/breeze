import { readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// What the frame of every page imports with a plain `import` is loaded on every
// page. Heavy parts that only a few people open on a page are loaded when they
// are opened (`import('…')`, `lib/useLoadedCode.ts`): this test follows the plain
// imports and fails with the chain of files when one of them is back.
const SRC = resolve(__dirname, '..');
const LAYOUT = join(SRC, 'layouts/DashboardLayout.astro');

/** What must not come along, by package or by file in `src`. */
const HEAVY = {
  'the chat (react-markdown)': /^react-markdown$/,
  'the style of the code editor': /editor\.main\.css$/,
  'the filter of the alerts page': /^components\/alerts\/alertFilterQuery$/,
  'the devices of an application': /^components\/software\/softwareDeviceList$/,
  'the panel of a web page of a network device': /^components\/devices\/networkDevice\/ProxyConnectPopover$/,
  'the text editor': /^(@tiptap\/.*|components\/.*\/RichTextEditor)$/,
} as const;
type Heavy = keyof typeof HEAVY;
const ALL = Object.keys(HEAVY) as Heavy[];

const ASSET = /\.(css|scss|svg|png|jpe?g|gif|webp|ico|woff2?|json)(\?.*)?$/;
const PLAIN_IMPORT = /\b(?:import|export)\s([^'"`;()]*?)\bfrom\s*['"]([^'"]+)['"]|\bimport\s*['"]([^'"]+)['"]/g;

const stripComments = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\w])\/\/.*$/gm, '$1');

/** `import type { A }` and `import { type A, type B }` load nothing. */
function onlyTypes(names: string): boolean {
  if (/^type\s/.test(names.trim())) return true;
  const list = /^\{([\s\S]*)\}$/.exec(names.trim())?.[1]?.split(',').map((name) => name.trim()).filter(Boolean);
  return list !== undefined && list.length > 0 && list.every((name) => name.startsWith('type '));
}

function plainImports(source: string): string[] {
  return [...stripComments(source).matchAll(PLAIN_IMPORT)]
    .filter(([, names]) => names === undefined || !onlyTypes(names))
    .map(([, , from, bare]) => (from ?? bare)!);
}

function fileOf(fromFile: string, spec: string): string | null {
  if (!spec.startsWith('.') && !spec.startsWith('@/')) return null;
  const base = spec.startsWith('@/') ? join(SRC, spec.slice(2)) : resolve(dirname(fromFile), spec);
  const found = [base, ...['.ts', '.tsx', '.mjs', '.js', '/index.ts', '/index.tsx'].map((end) => base + end)]
    .find((path) => statSync(path, { throwIfNoEntry: false })?.isFile());
  if (!found && !ASSET.test(spec)) throw new Error(`${relative(SRC, fromFile)}: cannot follow the import '${spec}'`);
  return found ?? base;
}

const nameOf = (file: string): string => relative(SRC, file).replace(/\.(tsx?|m?js)$/, '');

/** The shortest chain of files from `entry` to each heavy part that it loads. */
function heavyChains(entry: string): Partial<Record<Heavy, string>> {
  const chains = new Map([[entry, nameOf(entry)]]);
  const found: Partial<Record<Heavy, string>> = {};
  const note = (name: string, chain: string) => {
    for (const heavy of ALL) if (HEAVY[heavy].test(name)) found[heavy] ??= chain;
  };
  for (const [file, chain] of chains) {
    if (ASSET.test(file)) continue;
    for (const spec of plainImports(readFileSync(file, 'utf8'))) {
      const target = fileOf(file, spec);
      const name = target ? nameOf(target) : spec;
      note(name, `${chain} -> ${name}`);
      if (target && !chains.has(target)) chains.set(target, `${chain} -> ${name}`);
    }
  }
  return found;
}

const file = (name: string) => join(SRC, name);
const islands = plainImports(readFileSync(LAYOUT, 'utf8').split('---')[1]!)
  .map((spec) => fileOf(LAYOUT, spec)!)
  .filter((path) => path.endsWith('.tsx'));

describe('what every page loads', () => {
  it('the walk sees each heavy part where it is used, so no check below passes for nothing', () => {
    expect(heavyChains(file('components/ai/AiChatSidebar.tsx'))['the chat (react-markdown)'])
      .toBe('components/ai/AiChatSidebar -> components/ai/AiChatMessages -> react-markdown');
    expect(heavyChains(file('components/alerts/AlertsPage.tsx'))).toHaveProperty('the filter of the alerts page');
    expect(heavyChains(file('components/software/SoftwareInventory.tsx'))).toHaveProperty('the devices of an application');
    expect(heavyChains(file('components/devices/networkDevice/OpenPortsSection.tsx'))).toHaveProperty('the panel of a web page of a network device');
    expect(heavyChains(file('components/trustCenter/TrustCenterTab.tsx'))).toHaveProperty('the text editor');
  });

  it('the parts of the frame are read from the layout', () => {
    expect(islands.map(nameOf)).toEqual(expect.arrayContaining([
      'components/layout/DockShell', 'components/layout/Sidebar', 'components/layout/Header',
    ]));
  });

  it.each(islands.map(nameOf))('%s', (name) => {
    expect(heavyChains(file(`${name}.tsx`))).toEqual({});
  });

  it.each([
    'components/layout/NavCountLink.tsx',
    'components/layout/orgSwitcherDestinations.ts',
    'lib/orgLinks.ts',
    'lib/siteLinks.ts',
  ])('the link %s does not bring its page along', (name) => {
    expect(heavyChains(file(name))).toEqual({});
  });
});

describe('what a page loads before somebody opens it', () => {
  it('the row of a network device does not bring the panel of its web page', () => {
    expect(heavyChains(file('components/devices/networkDevice/NetworkAssetRowActions.tsx'))['the panel of a web page of a network device']).toBeUndefined();
  });

  it('the record of an organization does not bring the text editor of its trust center', () => {
    expect(heavyChains(file('components/organizations/record/OrganizationRecordPage.tsx'))['the text editor']).toBeUndefined();
  });
});
