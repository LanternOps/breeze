import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compile } from '@tailwindcss/node';
import { describe, expect, it } from 'vitest';
import { printCss as css, printedStyle } from './printRules.testUtil';

/*
 * On paper the page stands without its frame. The layout marks each part of the
 * frame (`data-frame`), and styles/print.css says what becomes of it.
 */
const read = (path: string) => readFileSync(join(import.meta.dirname, path), 'utf8');
const body = read('DashboardLayout.astro').split('\n---\n')[1]!.replaceAll(/\{\/\*[\s\S]*?\*\/\}/g, '');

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

describe('the content of a page on paper', () => {
  const printed = (html: string, property: string) => {
    document.body.innerHTML = html.includes('<main') ? html : `<main data-frame="page">${html}</main>`;
    return printedStyle(document.querySelector('[data-target]')!, property);
  };
  const row = (cell: string) => `<table><tbody><tr><td>a</td>${cell}</tr></tbody></table>`;

  it('a box that scrolls shows all it holds, and a folded one stays folded', () => {
    expect(printed(`<div class="overflow-hidden" data-target>${row('')}</div>`, 'overflow')).toBe('visible');
    expect(printed(`<div inert aria-hidden="true"><div class="overflow-hidden" data-target>${row('')}</div></div>`, 'overflow')).toBeUndefined();
    // A strip of tabs or filters would run over what stands beside it.
    expect(printed('<div class="overflow-x-auto" data-target><button>a</button></div>', 'overflow')).toBeUndefined();
  });

  it.each(['sticky right-0', 'sm:sticky sm:right-0'])('the buttons of a row go (%s), a switch that says how the row stands does not', (pinned) => {
    expect(printed(row(`<td class="${pinned}" data-target><button>Edit</button></td>`), 'display')).toBe('none');
    expect(printed(row(`<td class="${pinned}" data-target><button role="switch" aria-checked="false"></button></td>`), 'display')).toBeUndefined();
  });

  it('the foot of a table stands once, below the last row, and not at the end of every sheet', () => {
    const table = '<table><tbody><tr><td>a</td></tr></tbody><tfoot data-target><tr><td>Subtotal</td></tr></tfoot></table>';
    expect(printed(table, 'display')).toBe('table-row-group');
    expect(printed(`<div data-print-alone><div data-document-root>${table}</div></div>`, 'display')).toBe('table-row-group');
  });

  it('the card of a chart is as high as the chart that was drawn, and no figure of its axis is cut', () => {
    const chart = (box: string, inner: string, drawing: string) => `<div class="recharts-responsive-container" style="height: 100%" ${box}><div style="height: 0px" ${inner}><div class="recharts-wrapper"><svg class="recharts-surface" ${drawing}></svg></div></div></div>`;
    expect(printed(chart('data-target', '', ''), 'height')).toBe('auto !important');
    expect(printed(chart('', 'data-target', ''), 'height')).toBe('auto !important');
    expect(printed(chart('', '', 'data-target'), 'overflow')).toBe('visible');
  });

  it('beside a document that is printed alone nothing is left', () => {
    const page = (title: string, paper: string) => `<h1 ${title}>Q-1</h1><div><button>PDF</button><div data-print-alone><header ${paper}>A</header></div></div>`;
    expect(printed(page('data-target', ''), 'display')).toBe('none');
    expect(printed(page('', 'data-target'), 'display')).toBeUndefined();
  });

  it('the boxes of a page that shares the height of the window are as high as what they hold', () => {
    const ticket = (thread: string, details: string) => `<div data-print="whole" class="h-full" style="height: 600px"><div class="min-h-0"><div class="min-h-60 basis-0 overflow-y-auto" ${thread}>all comments</div><aside class="min-h-60 contain-size" ${details}></aside></div></div>`;
    expect(printed(ticket('data-target', ''), 'display')).toBe('block');
    expect(printed(ticket('data-target', ''), 'height')).toBe('auto !important');
    expect(printed(ticket('data-target', ''), 'min-height')).toBe('0');
    expect(printed(ticket('', 'data-target'), 'contain')).toBe('none');
    // The part that is not open stays closed, and so does what is not for paper.
    expect(printed(ticket('', 'hidden data-target'), 'display')).toBeUndefined();
    expect(printed('<div data-print="whole"><div class="min-h-0 print:hidden" data-target></div></div>', 'display')).toBeUndefined();
  });

  it('an open window is printed alone, and of two the upper one', () => {
    const open = (page: string, first: string, second: string) => `<div data-frame="window" ${page}><main data-frame="page">a</main></div><div class="dialog-backdrop" ${first}><div class="drawer-panel"><div class="overflow-y-auto"></div></div></div>${second && `<div class="dialog-backdrop" ${second}><button>Close</button></div>`}`;
    expect(printed(open('data-target', '', ''), 'display')).toBe('none');
    expect(printed(open('', 'data-target', ''), 'display')).toBe('block');
    expect(printed(open('', 'data-target', ''), 'position')).toBe('static');
    expect(printed(open('', 'data-target', 'id="upper"'), 'display')).toBe('none');
    expect(printed(open('', '', 'data-target'), 'display')).toBe('block');
    expect(printed('<div data-frame="window"><main data-frame="page" data-target></main></div>', 'display')).toBe('block');
  });

  it.each([
    ['a button', '<button data-target>Edit</button>', 'none'],
    ['a button with an icon in a table', row('<td><button data-target><svg></svg></button></td>'), 'none'],
    ['the head of a table', '<table><thead><tr><th><button data-target>Name</button></th></tr></thead></table>', 'contents'],
    ['a name in a table', row('<td><button data-target>harbour-03</button></td>'), undefined],
    ['a tile', '<button data-target><p>Stale</p><p>10</p></button>', undefined],
    ['a line of text', '<button class="w-full text-left" data-target>Disk is full</button>', undefined],
    ['what says so itself', '<button data-print="keep" data-target>10</button>', undefined],
    ['a switch', '<button role="switch" data-target></button>', undefined],
    ['a choice that is made', '<button aria-pressed="true" data-target>30d</button>', undefined],
    ['a choice that is not made', '<button aria-pressed="false" data-target>7d</button>', 'none'],
    ['a document', '<div data-document-root><button data-target>Terms</button></div>', undefined],
    ['the open tab', '<nav role="tablist"><button role="tab" aria-selected="true" data-target>Detail</button></nav>', undefined],
    ['another tab', '<nav role="tablist"><button role="tab" aria-selected="false" data-target>Preview</button></nav>', 'none'],
    ['"More" with the name of the open tab', '<div><nav role="tablist"></nav><div><button id="tab" data-target>Alerts</button></div></div>', 'block'],
    ['"More"', '<div><nav role="tablist"></nav><div><button data-target>More</button></div></div>', 'none'],
    ['an empty field', '<textarea placeholder="Reply" data-target></textarea>', 'none'],
    ['a field with a value', '<input placeholder="Name" value="Harbour" data-target>', undefined],
  ])('%s', (_what, html, display) => {
    expect(printed(html, 'display')).toBe(display);
  });

  it('the buttons of a window go too', () => {
    expect(printed('<main></main><div class="dialog-backdrop"><button data-target>Done</button></div>', 'display')).toBe('none');
  });

  it('a table in a window follows the rules of a table on a page', () => {
    const open = (table: string) => printed(`<main></main><div class="dialog-backdrop"><div class="overflow-x-auto" id="box">${table}</div></div>`, 'display');
    expect(open('<table><thead><tr><th><button data-target>Name</button></th></tr></thead></table>')).toBe('contents');
    expect(open(row('<td class="sticky right-0" data-target><button>Edit</button></td>'))).toBe('none');
    const wide = (property: string, mark: string, cell = '') => printed(`<main></main><div class="dialog-backdrop"><div class="overflow-x-auto" ${mark}><table class="min-w-[40rem]" ${cell}><tbody><tr><td>a</td></tr></tbody></table></div></div>`, property);
    expect(wide('overflow', 'data-target')).toBe('visible');
    expect(wide('min-width', '', 'data-target')).toBe('0');
    expect(printed('<main></main><div class="dialog-backdrop"><table><tbody><tr><td class="whitespace-nowrap" data-target>a</td></tr></tbody></table></div>', 'white-space')).toBe('normal');
    expect(printed('<main></main><div class="dialog-backdrop"><div inert><div class="overflow-hidden" data-target><table></table></div></div></div>', 'overflow')).toBeUndefined();
  });

  it.each([
    ['a menu', '<div role="menu" data-target>Edit</div>', 'none'],
    ['a hint', '<span role="tooltip" data-target>Why</span>', 'none'],
    ['a list of choices', '<ul role="listbox" data-target></ul>', 'none'],
    ['a small window of its own', '<div class="bg-popover" data-target>12 devices</div>', 'none'],
    ['a window', '<div class="dialog-backdrop" data-target></div>', 'block'],
  ])('%s that hangs at the end of the body', (_what, html, display) => {
    expect(printed(`<div data-frame="window"><main data-frame="page">a</main></div>${html}`, 'display')).toBe(display);
  });

  it('the open tab is a heading', () => {
    expect(printed('<nav role="tablist"><button role="tab" aria-selected="true" data-target>Detail</button></nav>', 'font-weight')).toBe('600');
  });

  it('a time stands in one line, also in the cell of a table', () => {
    expect(printed(row('<td><p data-print="one-line" data-target>10/13/2026, 8:15:00 AM</p></td>'), 'white-space')).toBe('nowrap !important');
    expect(printed(row('<td><p data-target>a</p></td>'), 'white-space')).toBe('normal');
  });

  it('a compact or dense page has the same distances, which its rules would force with !important', () => {
    const source = read('../styles/globals.css').replaceAll(/\/\*[\s\S]*?\*\//g, '');
    const start = source.indexOf('@media not print {\n\n');
    let depth = 0;
    let end = source.indexOf('{', start);
    do { if (source[end] === '{') depth++; if (source[end] === '}') depth--; end++; } while (depth > 0);
    expect(source.slice(start, end)).toContain("[data-density='dense'] main");
    expect(source.slice(0, start) + source.slice(end)).not.toContain('[data-density=');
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
