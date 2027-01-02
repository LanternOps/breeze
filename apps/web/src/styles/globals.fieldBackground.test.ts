import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compile } from '@tailwindcss/node';
import { beforeAll, describe, expect, it } from 'vitest';

/*
 * The forms plugin paints every text field, select and textarea white. In the
 * dark theme that left nearly white text on white in each field without a
 * background class. Tailwind puts the plugin's rule last in the base layer, so
 * the theme's own rule needs the greater weight of `html`; it stays below the
 * utilities, so a `bg-*` class still wins. One rule covers every field, so no
 * field needs a guard of its own.
 */
type Rule = { layer: string; selectors: string[]; background: string };
let rules: Rule[] = [];

const KINDS = ['input:where([type="text"])', 'input:where(:not([type]))', 'input:where([type="number"])', 'input:where([type="date"])', 'select', 'textarea'];
const plain = (selector: string) => selector.trim().replaceAll("'", '"');

beforeAll(async () => {
  const css = readFileSync(join(import.meta.dirname, 'globals.css'), 'utf8');
  const built = (await compile(css, { base: import.meta.dirname, onDependency: () => {} })).build(['bg-muted']);
  let layer = '';
  let selector = '';
  for (const line of built.split('\n')) {
    layer = /^@layer (\w+) \{/.exec(line)?.[1] ?? (line === '}' ? '' : layer);
    if (/\{\s*$/.test(line)) selector = line.replace(/\{\s*$/, '');
    const background = /^\s+background-color: (.+);/.exec(line)?.[1];
    if (background) rules.push({ layer, selectors: selector.split(/,\s*(?![^(]*\))/).map(plain), background });
  }
}, 60_000);

describe('the background of a field without a background class', () => {
  it.each(KINDS)('%s takes the background of the theme', (kind) => {
    const base = rules.filter((rule) => rule.layer === 'base');
    expect(base.filter((rule) => rule.selectors.includes(kind)).map((rule) => rule.background)).toContain('#fff');
    expect(base.find((rule) => rule.selectors.includes(`html ${kind}`))?.background).toBe('hsl(var(--background))');
  });

  it('a background class still wins', () => {
    expect(rules.find((rule) => rule.selectors.includes('.bg-muted'))?.layer).toBe('utilities');
  });

  it.each(['checkbox', 'radio', 'color', 'range', 'file'])('does not take a %s input for a text field', (type) => {
    // Tick boxes and radio buttons have a rule of their own, for the dark theme: globals.darkFields.test.ts.
    const themed = rules.filter((rule) => rule.background === 'hsl(var(--background))').flatMap((rule) => rule.selectors)
      .filter((selector) => !selector.startsWith('html:where(.dark) '));
    expect(themed.filter((selector) => selector === 'html input' || selector.includes(type))).toEqual([]);
  });
});
