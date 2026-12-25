import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'vitest';
import { expectReadable, QUEUE_BASES } from '../../testUtils/themeContrast';
import { PATCH_CHIP, PATCH_SEVERITY_CHIP } from './patchChips';

const sources = readdirSync(import.meta.dirname).filter((f) => /\.tsx?$/.test(f) && !f.includes('.test.'));

/** Every class string of these pages that puts coloured text on a tint of the same page. */
const tinted = sources.flatMap((file) =>
  [...readFileSync(join(import.meta.dirname, file), 'utf8').matchAll(/(["'`])((?:(?!\1)[^\n])*)\1/g)]
    .map((m) => m[2]!)
    .filter((classes) => /(?:^|\s)bg-(?:success|warning|destructive|primary|[a-z]+-\d00)\/\d+/.test(classes) && /(?:^|\s)text-[a-z]+-(?:ink|foreground|\d00)|(?:^|\s)text-(?:success|warning|destructive|primary)(?:\s|$)/.test(classes))
    .map((classes): [string, string] => [file, classes]),
);

describe('patches chips and notices clear 4.5:1 in light and dark mode', () => {
  it.each(Object.entries(PATCH_CHIP))('chip: %s', (name, classes) => expectReadable(name, classes, [], QUEUE_BASES));
  it.each(Object.entries(PATCH_SEVERITY_CHIP))('severity: %s', (name, classes) => expectReadable(name, classes, [], QUEUE_BASES));
  it.each(tinted)('%s: %s', (file, classes) => expectReadable(file, classes, [], QUEUE_BASES));
});
