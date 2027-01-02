import { readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';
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
  'the reply tool of the dock': /^components\/tickets\/TicketReplyTool$/,
  'the style of the code editor': /editor\.main\.css$/,
  'the filter of the alerts page': /^components\/alerts\/alertFilterQuery$/,
  'the devices of an application': /^components\/software\/softwareDeviceList$/,
  'the panel of a web page of a network device': /^components\/devices\/networkDevice\/ProxyConnectPopover$/,
  'the text editor': /^(@tiptap\/.*|components\/.*\/RichTextEditor)$/,
} as const;
type Heavy = keyof typeof HEAVY;
const ALL = Object.keys(HEAVY) as Heavy[];

const ASSET = /\.(css|scss|svg|png|jpe?g|gif|webp|ico|woff2?|json)(\?.*)?$/;
const isType = (names: readonly { isTypeOnly: boolean }[]) => names.length > 0 && names.every((name) => name.isTypeOnly);

/** What a file imports with a plain `import` or `export … from`; an import of types alone loads nothing. */
function plainImports(source: string): string[] {
  return ts.createSourceFile('file.tsx', source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX).statements.flatMap((node) => {
    if (ts.isImportDeclaration(node)) {
      const { importClause: clause, moduleSpecifier } = node;
      const names = clause?.namedBindings;
      if (clause?.isTypeOnly || (clause && !clause.name && names && ts.isNamedImports(names) && isType(names.elements))) return [];
      return [(moduleSpecifier as ts.StringLiteral).text];
    }
    if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      const names = node.exportClause;
      if (node.isTypeOnly || (names && ts.isNamedExports(names) && isType(names.elements))) return [];
      return [(node.moduleSpecifier as ts.StringLiteral).text];
    }
    return [];
  });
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
    // Only the dock has it, and loads it when it is needed.
    expect(nameOf(fileOf(LAYOUT, '@/components/tickets/TicketReplyTool')!)).toMatch(HEAVY['the reply tool of the dock']);
    // Nothing imports it any more; this is how it was written.
    expect('monaco-editor/min/vs/editor/editor.main.css').toMatch(HEAVY['the style of the code editor']);
  });

  it('the walk reads each way to write an import, and not what is only a type or a comment', () => {
    expect(plainImports(`// from Africa/* on
      import a from 'a'; import{b}from'b'; import 'c';
      import {
        d, // four
        type D,
      } from 'd';
      export * from 'e'; export { f } from 'f';
      import type { G } from 'g'; import { type H } from 'h'; export type { I } from 'i';
      /* import j from 'j' */ const k = () => import('k');`)).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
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
