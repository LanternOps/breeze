import { readFileSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A page change builds <head> from the page that comes, so a style that page does
// not name goes, and Monaco adds its own only once. An editor without it is
// mangled (no gutter, text offset, stray scrollbars): the approvals script-proposal
// card was, while ScriptForm had the style bundled. Bundled, it came with every
// page, editor or not. So lib/monacoLoader.ts adds it with the first editor and
// takes it along on every page change, and every editor goes through that module.
const SRC = join(__dirname, '..');
const STYLE = 'link[rel="stylesheet"][href="/monaco/vs/editor/editor.main.css"]';

vi.mock('@monaco-editor/react', () => ({ loader: { config: vi.fn() } }));

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry)) out.push(full);
  }
  return out;
}

describe('Monaco structural CSS', () => {
  /** A page change as Astro makes it: what the new head does not name goes, and of two equal styles the old one stays. */
  function changePage(): Document {
    const newDocument = document.implementation.createHTMLDocument('');
    document.dispatchEvent(Object.assign(new Event('astro:before-swap'), { newDocument }));
    for (const el of [...document.head.children]) {
      const same = el.matches('link[rel="stylesheet"]') && newDocument.head.querySelector(`link[href="${el.getAttribute('href')}"]`);
      if (same) same.remove();
      else el.remove();
    }
    document.head.append(...newDocument.head.children);
    return newDocument;
  }

  beforeEach(() => {
    vi.resetModules();
    document.head.replaceChildren();
  });
  afterEach(() => document.head.replaceChildren());

  it('is not on a page that only has the module', async () => {
    await import('./monacoLoader');
    expect(document.querySelector(STYLE)).toBeNull();
    changePage();
    expect(document.querySelector(STYLE)).toBeNull();
  });

  it('comes with the first editor, once', async () => {
    const { configureMonacoLoader } = await import('./monacoLoader');
    await Promise.all([configureMonacoLoader(), configureMonacoLoader()]);
    await configureMonacoLoader();
    expect(document.querySelectorAll(STYLE)).toHaveLength(1);
  });

  it('stays, as the same element, over each page change, also over a page without an editor', async () => {
    const { configureMonacoLoader } = await import('./monacoLoader');
    await configureMonacoLoader();
    const style = document.querySelector(STYLE);
    changePage();
    changePage();
    expect(document.querySelector(STYLE)).toBe(style);
    await configureMonacoLoader();
    expect(document.querySelectorAll(STYLE)).toHaveLength(1);
  });

  it('is a file that Monaco has', () => {
    // scripts/copy-monaco-assets.ts copies this folder to /monaco/vs.
    const vs = dirname(createRequire(import.meta.url).resolve('monaco-editor'));
    expect(statSync(join(vs, 'editor/editor.main.css')).size).toBeGreaterThan(100_000);
  });

  it('every runtime @monaco-editor/react consumer goes through lib/monacoLoader', () => {
    // `import type { EditorProps } from '@monaco-editor/react'` is erased at
    // build time and never mounts an editor, so only runtime imports count.
    const runtimeImport = /^\s*import\s+(?!type\b)[^;]*from\s+['"]@monaco-editor\/react['"]|import\(\s*['"]@monaco-editor\/react['"]\s*\)/m;
    const offenders = walk(SRC)
      .filter((f) => !f.endsWith('lib/monacoLoader.ts'))
      .filter((f) => runtimeImport.test(readFileSync(f, 'utf8')))
      .filter((f) => !/^\s*import\s+\{[^}]*configureMonacoLoader[^}]*\}\s+from\s+['"]@\/lib\/monacoLoader['"]/m.test(readFileSync(f, 'utf8')))
      .map((f) => relative(SRC, f));
    expect(offenders).toEqual([]);
  });
});
