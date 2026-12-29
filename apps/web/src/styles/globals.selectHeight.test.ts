import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(import.meta.dirname, '..');
const css = readFileSync(join(import.meta.dirname, 'globals.css'), 'utf8');

function* components(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* components(path);
    else if (name.endsWith('.tsx') && !name.includes('.test.')) yield path;
  }
}

describe('select fields', () => {
  // The forms plugin's 0.5rem above and below leaves 14px of an h-8 select for
  // a 20px line, so the text was cut at the lower edge.
  it.each(['h-7', 'h-8', 'h-9'])('a select of height %s has no padding above and below its text', (height) => {
    const rule = css.match(/select:where\(([^)]*)\)\s*\{\s*padding-block: 0;\s*\}/);
    expect(rule?.[1]).toContain(`.${height}`);
  });

  // The forms plugin paints the arrow as a background image, which
  // `appearance-none` does not take away.
  it('a select with an arrow of its own switches the painted one off', () => {
    const twice: string[] = [];
    for (const file of components(join(SRC, 'components'))) {
      const source = readFileSync(file, 'utf8');
      for (const m of source.matchAll(/<select\b[\s\S]*?<\/select>\s*(?:<ChevronDown\b)/g)) {
        if (!m[0].includes('bg-none')) twice.push(file.slice(SRC.length + 1));
      }
    }
    expect(twice).toEqual([]);
  });
});
