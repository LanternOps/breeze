/**
 * On a phone the name in a record link is cut by a clamp. A place that wants the
 * whole name has to undo the clamp too: a name that may wrap was still cut.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { WHOLE_ENTITY_NAME } from './EntityLink';

const ROOT = join(__dirname, '..');
const files = (readdirSync(ROOT, { recursive: true }) as string[]).filter((file) => file.endsWith('.tsx') && !file.includes('.test.'));

/** Class lists that let the name of a link wrap. */
const wraps = (text: string) => [...text.matchAll(/['"`]([^'"`\n]*\[&(?:(?:_a)?>span|_\.truncate)\]:whitespace-normal[^'"`\n]*)['"`]/g)].map((match) => match[1]!);

it('every name that may wrap is shown whole on a phone', () => {
  const cut = files.flatMap((file) => wraps(readFileSync(join(ROOT, file), 'utf8'))
    .filter((classes) => !/:line-clamp-(none|\d)/.test(classes) || !classes.includes(':[word-break:normal]'))
    .map((classes) => `${file}: ${classes}`));
  expect(cut).toEqual([]);
});

it('the shared classes undo all of it', () => {
  expect(WHOLE_ENTITY_NAME.split(' ')).toEqual(expect.arrayContaining(['[&>span]:line-clamp-none', '[&>span]:whitespace-normal', '[&>span]:[word-break:normal]']));
});
