import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

describe('dashboard layout scroll container', () => {
  // <main> is the only scroller in the h-screen shell. If it is not a containing
  // block, any position:absolute descendant without a positioned ancestor (every
  // `sr-only` label) resolves against the viewport, so one below the fold makes the
  // document taller than the window: the whole shell, sidebar included, scrolls
  // and the bottom of the page is cut off.
  it('makes <main> the containing block for absolutely positioned content', () => {
    const source = readFileSync(join(process.cwd(), 'src/layouts/DashboardLayout.astro'), 'utf8');
    const main = source.match(/<main class="([^"]*)"/);

    expect(main).not.toBeNull();
    expect(main![1].split(/\s+/)).toEqual(expect.arrayContaining(['relative', 'overflow-y-auto']));
  });

  // #14038: the frame and the content column hide their overflow, but script
  // could still scroll them (scrollIntoView does, on every ancestor). Clipped,
  // they are not scroll containers and nothing can shift them. Browsers
  // without `overflow: clip` keep `overflow: hidden`.
  it('clips the app frame and the content column so script cannot scroll them (#14038)', () => {
    const source = readFileSync(join(process.cwd(), 'src/layouts/DashboardLayout.astro'), 'utf8');
    const frame = source.match(/<div class="([^"]*\bh-screen\b[^"]*)"/);
    const column = source.match(/<div class="([^"]*\bflex-col\b[^"]*)"[^>]*>\s*<div[^>]*><Header/);

    expect(frame).not.toBeNull();
    expect(column).not.toBeNull();
    for (const classes of [frame![1], column![1]]) {
      expect(classes.split(/\s+/)).toEqual(expect.arrayContaining(['overflow-hidden', 'supports-[overflow:clip]:overflow-clip']));
    }
    // A clipped flex item is not a scroll container, so its automatic minimum
    // width becomes its content's: without min-w-0 a wide table in <main>
    // would widen the column past the viewport.
    expect(column![1].split(/\s+/)).toContain('min-w-0');
  });
});
