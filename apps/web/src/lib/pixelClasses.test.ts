import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { minHeightPxClass } from './utils';

// The class is put together at run time, so nothing else tells when the style sheet lacks one:
// the element just has no height.
const css = readFileSync(resolve(__dirname, '../styles/globals.css'), 'utf8');

it('every class that minHeightPxClass can return is in the style sheet, with its height', () => {
  expect(minHeightPxClass(-1)).toBe('u-min-h-px-0');
  const highest = Number(minHeightPxClass(Number.MAX_SAFE_INTEGER).replace('u-min-h-px-', ''));
  expect(highest).toBe(1200);
  const inCss = new Map([...css.matchAll(/@utility (u-min-h-px-\d+) \{\s*min-height: ([^;]+);\s*\}/g)].map((m) => [m[1], m[2]]));
  const missing = Array.from({ length: highest + 1 }, (_, px) => px)
    .filter((px) => parseFloat(inCss.get(minHeightPxClass(px)) ?? '-1') !== px);
  expect(missing).toEqual([]);
});
