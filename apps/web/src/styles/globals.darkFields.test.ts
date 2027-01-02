import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compile } from '@tailwindcss/node';
import { beforeAll, describe, expect, it } from 'vitest';
import { colorRgb } from '../testUtils/themeContrast';

/*
 * The browser draws its own parts (the calendar button of a date field, scroll
 * bars, the list of a select) for a light page unless the page says it is dark,
 * and the forms plugin paints every tick box and radio button white.
 *
 * This reads the built stylesheet the way a browser does: which rules meet an
 * element in a state, and which of them wins.
 */
type Rule = { layer: string; selector: string; declarations: Map<string, string> };
let rules: Rule[] = [];

beforeAll(async () => {
  const css = readFileSync(join(import.meta.dirname, 'globals.css'), 'utf8');
  const built = (await compile(css, { base: import.meta.dirname, onDependency: () => {} })).build(['border-border', 'border-muted']);
  let layer = '';
  let rule: Rule | null = null;
  for (const line of built.split('\n')) {
    layer = /^@layer (\w+) \{/.exec(line)?.[1] ?? (line === '}' ? '' : layer);
    const opens = /^\s*([^@\s].*)\{\s*$/.exec(line);
    if (opens) {
      rule = { layer, selector: opens[1]!.trim(), declarations: new Map() };
      rules.push(rule);
    }
    const declaration = /^\s+([\w-]+): (.+);$/.exec(line);
    if (declaration && rule) rule.declarations.set(declaration[1]!, declaration[2]!);
    if (/^\s*\}$/.test(line)) rule = null;
  }
  rules = rules.filter((entry) => entry.declarations.size > 0);
}, 60_000);

type State = { dark?: boolean; type?: 'checkbox' | 'radio'; checked?: boolean; mixed?: boolean; disabled?: boolean; focus?: boolean; className?: string };

/** The states are written into the selector as attributes, which jsdom can hold on an element. */
const asAttributes = (selector: string) =>
  selector.replaceAll(/:(checked|indeterminate|disabled|focus)(?![\w-])/g, '[data-$1]');

/** Ids, classes and the like, and elements, of a selector. `:where()` counts nothing. */
function weight(selector: string): number {
  let bare = selector;
  for (let at = bare.indexOf(':where('); at >= 0; at = bare.indexOf(':where(')) {
    let depth = 0;
    let end = at + 6;
    do { if (bare[end] === '(') depth++; if (bare[end] === ')') depth--; end++; } while (depth > 0);
    bare = bare.slice(0, at) + bare.slice(end);
  }
  bare = bare.replaceAll(/:(?:is|not)\(/g, '(');
  const attributes = bare.match(/\.[\w-]+|\[[^\]]+\]|(?<!:):(?!:)[\w-]+/g)?.length ?? 0;
  const elements = bare.replaceAll(/\[[^\]]+\]/g, '').match(/(?:^|[\s>+~(,])[a-z][\w-]*/g)?.length ?? 0;
  return attributes * 100 + elements;
}

const LAYERS = ['theme', 'base', 'components', 'utilities', ''];

/** What the stylesheet says in the end about one property of a tick box in a state. */
function wins(property: string, { dark = true, type = 'checkbox', checked, mixed, disabled, focus, className = '' }: State = {}): string | undefined {
  document.documentElement.className = dark ? 'dark' : '';
  document.body.innerHTML = `<input type="${type}" class="${className}">`;
  const input = document.querySelector('input')!;
  for (const [on, name] of [[checked, 'checked'], [mixed, 'indeterminate'], [disabled, 'disabled'], [focus, 'focus']] as const) {
    if (on) input.setAttribute(`data-${name}`, '');
  }
  let best: { important: boolean; layer: number; weight: number; value: string } | undefined;
  for (const { layer, selector, declarations } of rules) {
    const value = declarations.get(property);
    if (value === undefined) continue;
    for (const part of selector.split(/,(?![^(]*\))/)) {
      const own = asAttributes(part.trim());
      try { if (!input.matches(own)) continue; } catch { continue; }
      const important = value.endsWith('!important');
      // Among important declarations the earlier layer wins.
      const entry = { important, layer: LAYERS.indexOf(layer) * (important ? -1 : 1), weight: weight(part.trim()), value: value.replace(/\s*!important$/, '') };
      if (!best || Number(entry.important) - Number(best.important) > 0
        || (entry.important === best.important && (entry.layer > best.layer || (entry.layer === best.layer && entry.weight >= best.weight)))) best = entry;
    }
  }
  return best?.value;
}

const KINDS = ['checkbox', 'radio'] as const;
const token = (value: string | undefined) => /^hsl\(var\(--([a-z-]+)\)(?: \/ var\(--tick-edge, 1\))?\)$/.exec(value ?? '')?.[1] ?? `not a token: ${value}`;
const luminance = (rgb: readonly number[]) => {
  const [r, g, b] = rgb.map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const contrast = (theme: 'light' | 'dark', a: string, b: string) => {
  const [hi, lo] = [a, b].map((name) => luminance(colorRgb(theme, name)!)).sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
};

describe('the dark theme', () => {
  it('tells the browser that the page is dark, and the light one does not', () => {
    const says = (selector: string) => rules.filter((rule) => rule.selector === selector).map((rule) => rule.declarations.get('color-scheme')).filter(Boolean);
    expect(says('.dark')).toEqual(['dark']);
    expect(says(':root')).toEqual([]);
  });

  it('leaves the paper of a document light', () => {
    const paper = rules.filter((rule) => rule.selector === '[data-document-root]');
    expect(paper.some((rule) => rule.declarations.get('color-scheme') === 'light')).toBe(true);
  });
});

describe.each(KINDS)('a %s in the dark theme', (type) => {
  it('takes the background of a field in place of white', () => {
    expect(token(wins('background-color', { type }))).toBe('background');
  });

  it('keeps the fill of its text colour when it is ticked', () => {
    expect(wins('background-color', { type, checked: true })?.toLowerCase()).toBe('currentcolor');
    expect(wins('border-color', { type, checked: true })).toBe('transparent');
  });

  it('has no white ring around it when it is focused', () => {
    expect(token(wins('--tw-ring-offset-color', { type, focus: true }))).toBe('background');
  });
});

describe.each(['light', 'dark'] as const)('an empty one in the %s theme', (theme) => {
  const dark = theme === 'dark';
  describe.each(KINDS)('a %s', (type) => {
    it.each(['', 'border-border', 'border-muted'])('has an edge that is seen on a card and on the page, with the class "%s"', (className) => {
      const edge = token(wins('border-color', { dark, type, className }));
      for (const under of ['card', 'background', 'muted']) expect(contrast(theme, edge, under)).toBeGreaterThanOrEqual(3);
    });

    it('leaves the one that is ticked or focused its own edge', () => {
      expect(wins('border-color', { dark, type, checked: true })).toBe('transparent');
      expect(wins('border-color', { dark, type, focus: true })).not.toContain('muted-foreground');
    });
  });

  it('a half ticked box keeps its fill', () => {
    expect(wins('background-color', { dark, mixed: true })?.toLowerCase()).toBe('currentcolor');
    expect(wins('border-color', { dark, mixed: true })).toBe('transparent');
  });
});

describe.each(KINDS)('a %s in the light theme', (type) => {
  it('stays white', () => {
    expect(wins('background-color', { dark: false, type })).toBe('#fff');
    expect(wins('--tw-ring-offset-color', { dark: false, type, focus: true })).toBe('#fff');
  });

  it('leaves the one that cannot be changed the edge of its class', () => {
    expect(wins('border-color', { dark: false, type, disabled: true, className: 'border-border' }))
      .toBe(wins('border-color', { dark: false, type, disabled: true, checked: true, className: 'border-border' }));
  });
});

describe.each(['light', 'dark'] as const)('one that cannot be changed, in the %s theme', (theme) => {
  const dark = theme === 'dark';
  it.each(KINDS)('a %s can be told from one that can, ticked or not', (type) => {
    for (const checked of [false, true]) {
      expect(wins('background-color', { dark, type, checked, disabled: true })).not.toBe(wins('background-color', { dark, type, checked }));
    }
    expect(wins('--tick-edge', { dark, type, disabled: true })).toBe('0.5');
    expect(wins('--tick-edge', { dark, type })).toBeUndefined();
    // It waits while a quick change is saved, and a ticked one gets no edge.
    expect(wins('transition', { dark, type, disabled: true })).toContain('300ms');
    expect(wins('border-color', { dark, type, checked: true, disabled: true })).toBe('transparent');
    // White tick on the fill: still seen.
    const fill = luminance(colorRgb(theme, token(wins('background-color', { dark, type, checked: true, disabled: true })))!);
    expect(1.05 / (fill + 0.05)).toBeGreaterThanOrEqual(2.9);
  });
});
