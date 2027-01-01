import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { expectReadable, PANE_BASES } from '../../testUtils/themeContrast';

/*
 * The status marks and notices of the deployments, as the guard of the tickets
 * (ticketChipContrast.test.tsx): colours from the tokens, readable in both themes.
 */
const FILES = ['DeploymentList.tsx', 'DeploymentProgress.tsx'];
const source = (file: string) => readFileSync(join(import.meta.dirname, file), 'utf8');
const strings = (file: string) => [...source(file).matchAll(/(["'`])((?:(?!\1).)*)\1/g)].map((match) => match[2]!);
const RAW_PALETTE = /(^|\s)([a-z-]+:)*(text|bg|border|ring)-(red|orange|amber|yellow|green|emerald|sky|blue|violet|purple|slate|gray|zinc)-\d{2,3}/;

describe.each(FILES)('%s', (file) => {
  it('paints with no raw palette colour', () => {
    expect(strings(file).filter((classes) => RAW_PALETTE.test(classes))).toEqual([]);
  });

  it('has no text in a bright fill colour', () => {
    expect(strings(file).filter((classes) => /(^|\s)text-(warning|success)(\s|$)/.test(classes))).toEqual([]);
  });

  it('has readable text on every tint of its own', () => {
    const onTint = strings(file).filter((classes) => /(^|\s)bg-[a-z]+\/\d+/.test(classes) && /(^|\s)text-(primary|success|warning|destructive)/.test(classes));
    for (const classes of onTint) expectReadable(file, classes, [], PANE_BASES);
  });
});
