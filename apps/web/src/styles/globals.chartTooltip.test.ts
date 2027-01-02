import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compile } from '@tailwindcss/node';
import { expect, it } from 'vitest';

/**
 * recharts puts `wrapperClassName` on the box itself, beside its own class and
 * its inline white. The rule has to match an element that has both classes.
 */
it('the box of a chart takes the colours of the theme, with both classes on one element', async () => {
  const css = readFileSync(join(import.meta.dirname, 'globals.css'), 'utf8');
  const compiler = await compile(css, { base: import.meta.dirname, onDependency: () => {} });
  const built = compiler.build(['chart-tooltip']);
  const rule = /([^{}]*\.chart-tooltip[^{}]*)\{([^}]*background-color[^}]*)\}/.exec(built)!;
  expect(rule[1]!.split(',').map((selector) => selector.trim())).toContain('.chart-tooltip.recharts-default-tooltip');
  expect(rule[2]).toContain('background-color: hsl(var(--card)) !important');
}, 60_000);
