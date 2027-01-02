import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { expectReadable } from '../../testUtils/themeContrast';

/* Warning words of the contract pages, measured against the real theme (DESIGN.md, "Ink Rule"). */
const FILES = ['AllowanceCell.tsx', 'ContractEditor.tsx', 'HourBlockPanel.tsx'];
const WARNING_TEXT = /(?:^|\s)text-(?:amber-\d{2,3}|warning(?:-[a-z]+)?)(?:\s|$)/;

describe.each(FILES)('warnings in %s', (file) => {
  const classes = [...readFileSync(join(import.meta.dirname, file), 'utf8').matchAll(/(["'])([^"'\n]*)\1/g)]
    .map((match) => match[2]!)
    .filter((text) => WARNING_TEXT.test(text));

  it('are found', () => expect(classes.length).toBeGreaterThan(0));
  it.each([...new Set(classes)])('"%s" is readable in light and dark mode', (text) => expectReadable(file, text, [], ['card']));
});
