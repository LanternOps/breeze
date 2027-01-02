import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compile } from '@tailwindcss/node';
import { expect, it } from 'vitest';

const build = async () => {
  const css = readFileSync(join(import.meta.dirname, 'globals.css'), 'utf8');
  const compiler = await compile(css, { base: import.meta.dirname, onDependency: () => {} });
  return compiler.build(['chart-tooltip']);
};

/**
 * recharts puts `wrapperClassName` on the box itself, beside its own class and
 * its inline white. The rule has to match an element that has both classes.
 */
it('the box of a chart takes the colours of the theme, with both classes on one element', async () => {
  const built = await build();
  const rule = /([^{}]*\.chart-tooltip[^{}]*)\{([^}]*background-color[^}]*)\}/.exec(built)!;
  expect(rule[1]!.split(',').map((selector) => selector.trim())).toContain('.chart-tooltip.recharts-default-tooltip');
  expect(rule[2]).toContain('background-color: hsl(var(--card)) !important');
}, 60_000);

/** A dark blue series (antivirus) is readable on white, and is not on the dark card. */
it('writes the words of a series in the colour of the text, and shows its colour as a mark', async () => {
  const built = await build();
  const words = /([^{}]*\.recharts-tooltip-item > span[^{}]*)\{([^}]*)\}/.exec(built);
  expect(words?.[2]).toContain('color: hsl(var(--card-foreground))');
  const mark = /([^{}]*\.recharts-tooltip-item::?before[^{}]*)\{([^}]*)\}/.exec(built);
  expect(mark?.[2]).toContain('background-color: currentcolor');
}, 60_000);
