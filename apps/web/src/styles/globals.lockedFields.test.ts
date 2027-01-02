import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compile } from '@tailwindcss/node';
import { beforeAll, describe, expect, it } from 'vitest';

/*
 * A field of a form that a person may read but not change. Browsers and the
 * forms plugin draw a disabled text field almost as an open one, so the shared
 * fieldset marks it: `locked-fields` around it, the muted background behind it.
 */
const css = readFileSync(join(import.meta.dirname, 'globals.css'), 'utf8');
let rule = '';
beforeAll(async () => {
  const built = (await compile(css, { base: import.meta.dirname, onDependency: () => {} })).build(['locked-fields', 'bg-background', 'disabled:opacity-50']);
  rule = /\.locked-fields [^{]*\{[^}]*\}/.exec(built)?.[0] ?? '';
}, 60_000);

const token = (theme: string, name: string) => {
  const block = new RegExp(`^\\s*${theme}\\s*\\{\\s*$([\\s\\S]*?)^\\s*\\}`, 'm').exec(css)?.[1] ?? '';
  const [, h, s, l] = new RegExp(`--${name}:\\s*([\\d.]+)\\s+([\\d.]+)%\\s+([\\d.]+)%`).exec(block)!.map(Number);
  return [h!, s! / 100, l! / 100] as const;
};
const luminance = ([h, s, l]: readonly [number, number, number]) => {
  const channel = (n: number) => {
    const k = (n + h / 30) % 12;
    const v = l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(0) + 0.7152 * channel(8) + 0.0722 * channel(4);
};
const contrast = (a: readonly [number, number, number], b: readonly [number, number, number]) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
};

describe('a locked field', () => {
  it('has the muted background and the full text color, whatever opacity it has of its own', () => {
    expect(rule).toContain('background-color: hsl(var(--muted))');
    expect(rule).toContain('color: hsl(var(--foreground))');
    expect(rule).toMatch(/opacity: 1;/);
    expect(rule).toContain(':disabled');
  });

  it.each(['checkbox', 'radio', 'range', 'color', 'file'])('leaves a %s as it is', (type) => {
    expect(rule.replaceAll("'", '"')).toMatch(new RegExp(`:not\\([^{]*\\[type="?${type}"?\\]`));
  });

  it.each([':root', '\\.dark'])('%s: can be read, and told from an open one', (theme) => {
    expect(contrast(token(theme, 'foreground'), token(theme, 'muted'))).toBeGreaterThanOrEqual(4.5);
    expect(token(theme, 'muted')).not.toEqual(token(theme, 'background'));
  });
});
