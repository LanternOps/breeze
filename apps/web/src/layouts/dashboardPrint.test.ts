import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compile } from '@tailwindcss/node';
import { describe, expect, it } from 'vitest';

/*
 * On paper the page stands without its frame. The layout marks each part of the
 * frame (`data-frame`), and styles/print.css says what becomes of it.
 */
const read = (path: string) => readFileSync(join(import.meta.dirname, path), 'utf8');
const body = read('DashboardLayout.astro').split('\n---\n')[1]!.replaceAll(/\{\/\*[\s\S]*?\*\/\}/g, '');
const css = read('../styles/print.css').replaceAll(/\/\*[\s\S]*?\*\//g, '');

/** The declarations of every rule that names this part alone. */
const rulesFor = (part: string) =>
  [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(([, selector]) => selector!.split(/,(?![^(]*\))/).some((one) => one.trim() === `[data-frame='${part}']`))
    .map(([, , declarations]) => declarations).join('');

const STAYS = ['window', 'column', 'page', 'cover'];

describe('the frame of a page on paper', () => {
  const marked = [...body.matchAll(/data-frame="([^"]+)"/g)].map(([, part]) => part!);

  it('every part that the layout draws around the page has a mark', () => {
    const open: (string | null)[] = [];
    const bare: string[] = [];
    for (const [tag, closes, name, selfClosed] of body.matchAll(/<(\/?)([A-Za-z]+)(?:\{[^}]*\}|"[^"]*"|[^>"{])*?(\/?)>/g)) {
      if (name === 'Layout' || name === 'slot') continue;
      if (closes) { open.pop(); continue; }
      const mark = /data-frame="([^"]+)"/.exec(tag)?.[1] ?? null;
      // A part inside the window, the column or the page needs its own mark; inside another part it goes with it.
      if (!mark && !open.some((part) => part && !['window', 'column', 'page'].includes(part))) bare.push(name!);
      if (!selfClosed) open.push(mark);
    }
    expect(open).toEqual([]);
    expect(bare).toEqual([]);
    expect(marked).toEqual(expect.arrayContaining(['sidebar', 'top-bar', 'notices', 'dock', 'messages', 'tour', 'skip-link', ...STAYS]));
  });

  it('the print rules name every mark, and only marks that are there', () => {
    for (const part of marked) expect(rulesFor(part), part).not.toBe('');
    const named = [...css.matchAll(/^\s*\[data-frame='([^']+)'\],?(?: \{)?$/gm)].map(([, part]) => part!);
    expect(named.filter((part) => !marked.includes(part))).toEqual([]);
  });

  it('hides what is not the page, and nothing by its tag', () => {
    for (const part of marked.filter((name) => !STAYS.includes(name))) expect(rulesFor(part), part).toContain('display: none');
    for (const part of STAYS) expect(rulesFor(part), part).not.toContain('display: none');
    // The head of a document is a <header> too.
    expect(css).not.toMatch(/(^|[\s,>])(header|aside|nav|footer)\b[^{}]*\{/m);
  });

  it('is as high as its content and clips nothing', () => {
    for (const part of ['window', 'column', 'page']) {
      expect(rulesFor(part)).toContain('height: auto');
      expect(rulesFor(part)).toContain('overflow: visible');
    }
  });

  it('says all of it for paper alone', () => {
    expect(css.trim()).toMatch(/^@media print \{[\s\S]*\}$/);
    expect(css.match(/@media/g)).toHaveLength(1);
  });
});

describe('the dark theme on paper', () => {
  it('is left out: neither its colours nor a dark: class are printed', async () => {
    const built = (await compile(read('../styles/globals.css'), { base: join(import.meta.dirname, '../styles'), onDependency: () => {} })).build(['dark:bg-card']);
    const inside: string[] = [];
    const found: string[] = [];
    for (const line of built.split('\n')) {
      if (/^\s*\.dark( \{|\\:bg-card)/.test(line)) found.push(inside.some((rule) => rule.includes('@media not print')) ? 'screen' : line.trim());
      if (line.trimEnd().endsWith('{')) inside.push(line);
      if (/^\s*\}$/.test(line)) inside.pop();
    }
    expect(found).toEqual(['screen', 'screen']);
  }, 60_000);
});
