import { describe, expect, it } from 'vitest';
import { mergeChoices, toggleQuickFilter } from './filterGroup';
import { CLOSED, OPEN, PRINTER, and } from './testHost';
import type { QuickFilter } from './types';

// A condition without a value holds the list. Only a click that chooses a value for its field may take it away.

const BLANK = { ...OPEN, value: '' };
const open: QuickFilter = { id: 'open', label: 'Open', condition: OPEN };
const printer: QuickFilter = { id: 'printer', label: 'Printer', condition: PRINTER, requires: [OPEN] };
const anyChoice = () => true;

describe('a choice without a value', () => {
  it.each(['', ' '])('keeps the choices on its field as they are (%j)', (value) => {
    const held = and(OPEN, CLOSED, { ...OPEN, value });
    expect(mergeChoices(held, anyChoice)).toEqual(held);
  });

  it('leaves another field to be merged', () => {
    const blank = { field: 'requester', operator: 'equals', value: '' } as const;
    expect(mergeChoices(and(OPEN, CLOSED, blank), anyChoice)).toEqual(
      and({ field: 'stage', operator: 'in', value: ['open', 'closed'] }, blank),
    );
  });

  it('a click on a quick filter of the same field replaces it', () => {
    expect(toggleQuickFilter(and(PRINTER, BLANK), open, [open])).toEqual(and(PRINTER, OPEN));
  });

  it('stays when a quick filter of the same field is switched off', () => {
    expect(toggleQuickFilter(and(OPEN, BLANK), open, [open])).toEqual(and(BLANK));
  });

  it('stays when a quick filter that requires its field is switched on', () => {
    const on = toggleQuickFilter(and(BLANK), printer, [printer]);
    expect(on?.conditions).toEqual(expect.arrayContaining([BLANK, PRINTER, OPEN]));
    expect(on?.conditions).toHaveLength(3);
    expect(toggleQuickFilter(on, printer, [printer])).toEqual(and(BLANK));
  });

  it('stays when a quick filter that only requires its field is switched off', () => {
    expect(toggleQuickFilter(and(PRINTER, OPEN, BLANK), printer, [printer])).toEqual(and(BLANK));
  });

  it('stays when a quick filter gives way to one on another field', () => {
    const imported: QuickFilter = { id: 'imported', label: 'Imported', condition: { field: 'imported', operator: 'equals', value: true }, excludes: ['open'] };
    expect(toggleQuickFilter(and(OPEN, BLANK), imported, [open, imported])).toEqual(and(BLANK, imported.condition));
  });
});
