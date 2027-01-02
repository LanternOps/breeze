import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compile } from '@tailwindcss/node';
import { expect, it } from 'vitest';

/**
 * A variant that Tailwind does not know gives no rule and no error: `group-not-hover/row:` left the cell of the row
 * buttons white in a ticked row, while the test of its class names was green. So each class with a variant that
 * only these files use is compiled here.
 */
const SRC = join(import.meta.dirname, '../../..');
const FILES = ['components/shared/list/ListTable.tsx', 'components/shared/list/ListCards.tsx', 'components/shared/list/ObjectList.tsx', 'components/alerts/AlertList.tsx'];

it('the classes of a ticked row and of whole names are in the stylesheet', async () => {
  const styles = join(SRC, 'styles');
  const compiler = await compile(readFileSync(join(styles, 'globals.css'), 'utf8'), { base: styles, onDependency: () => {} });
  const classes = [...new Set(FILES.flatMap((file) =>
    [...readFileSync(join(SRC, file), 'utf8').matchAll(/(?<=['" ])[^\s'"`]*(?:data-tick|\[&|\[:where)[^\s'"`]*:[^\s'"`]+/g)].map(([name]) => name)))];
  expect(classes.filter((name) => name.includes('data-ticked'))).toHaveLength(6);
  const without = classes.filter((name) => {
    const before = compiler.build([]).length;
    return compiler.build([name]).length === before;
  });
  expect(without).toEqual([]);
}, 120_000);
