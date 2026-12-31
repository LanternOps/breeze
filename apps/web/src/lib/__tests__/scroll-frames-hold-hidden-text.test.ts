/**
 * Guard: a scroll frame is the containing block of what is absolute inside it.
 *
 * `sr-only` is `position: absolute`. In a scroll frame that has no position of
 * its own, such a text belongs to a box further out: the frame does not clip it
 * and does not scroll it, so a wide table makes the whole page scroll sideways
 * into an empty area. One rule in globals.css gives every scroll frame a
 * position. jsdom has no layout, so this reads the rule and what it matches.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WEB_SRC, listSourceFiles, stripComments } from './uiCoherenceGuard';

const css = stripComments(readFileSync(join(WEB_SRC, 'styles/globals.css'), 'utf8'));
/** The selector of the rule, and the cascade layer that holds it. */
const rule = /@layer\s+(\w+)\s*\{\s*(:where\([^{}]*\bscroll\b[^{}]*\))\s*\{\s*position:\s*relative;\s*\}/.exec(css);

const matches = (className: string): boolean => {
  const el = document.createElement('div');
  el.className = className;
  return el.matches(rule?.[2] ?? ':not(*)');
};

describe('scroll-frames-hold-hidden-text', () => {
  it('globals.css has the rule, in a layer that a position class overrides', () => {
    expect(rule?.[1]).toBe('base');
  });

  it('it matches every scroll class in the app, with and without a variant', () => {
    const classes = new Set(
      listSourceFiles(['.tsx', '.ts', '.astro']).flatMap((rel) =>
        [...readFileSync(join(WEB_SRC, rel), 'utf8').matchAll(/(?<=["'`\s])[\w:/\-[\]&>*.]*\boverflow-(?:[xy]-)?(?:auto|scroll)(?=["'`\s])/g)].map(([name]) => name),
      ),
    );
    expect(classes).toContain('overflow-x-auto');
    expect([...classes].filter((name) => !matches(`rounded-md ${name} border`))).toEqual([]);
  });

  // The rule reads class names: a frame that scrolls by any other means gets no position from it.
  it('no scroll frame is written in a spelling that the rule does not see', () => {
    const other = /\[overflow(?:-[xy])?:(?:auto|scroll)\]|\boverflow[XY]?:\s*['"`](?:auto|scroll)\b|\boverflow(?:-[xy])?:\s*(?:auto|scroll)\b/;
    for (const spelling of ['[overflow-x:auto]', "overflowY: 'scroll'", 'overflow: auto']) expect(spelling).toMatch(other);
    const found = listSourceFiles(['.tsx', '.ts', '.astro', '.css'])
      .filter((rel) => !/(?:^|\/)__tests__\/|\.test\./.test(rel))
      .filter((rel) => other.test(stripComments(readFileSync(join(WEB_SRC, rel), 'utf8'))));
    expect(found, 'Use a Tailwind overflow class, or give the frame a position').toEqual([]);
  });

  it('it leaves boxes that do not scroll alone', () => {
    expect(matches('overflow-hidden truncate')).toBe(false);
    expect(matches('overflow-x-clip')).toBe(false);
    expect(matches('overscroll-contain')).toBe(false);
  });
});
