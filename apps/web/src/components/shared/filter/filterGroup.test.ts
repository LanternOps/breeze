import { describe, expect, it } from 'vitest';
import type { FilterCondition } from '@breeze/shared';
import { dropOrphans, holds, mergeChoices, toggleQuickFilter, withCondition } from './filterGroup';
import { CLOSED, OPEN, PRINTER, and } from './testHost';
import type { QuickFilter } from './types';

// A condition without a value holds the list. Only a click that chooses a value for its field may take it away.

const BLANK = { ...OPEN, value: '' };
const open: QuickFilter = { id: 'open', label: 'Open', condition: OPEN };
const printer: QuickFilter = { id: 'printer', label: 'Printer', condition: PRINTER, requires: [OPEN] };
const anyChoice = () => true;
const NOTHING = null;

describe('a choice without a value', () => {
  it.each(['', ' '])('keeps the choices on its field as they are (%j)', (value) => {
    const held = and(OPEN, CLOSED, { ...OPEN, value });
    expect(mergeChoices(NOTHING, held, anyChoice)).toEqual(held);
  });

  it('leaves another field to be merged', () => {
    const blank = { field: 'requester', operator: 'equals', value: '' } as const;
    expect(mergeChoices(NOTHING, and(OPEN, CLOSED, blank), anyChoice)).toEqual(
      and({ field: 'stage', operator: 'in', value: ['open', 'closed'] }, blank),
    );
  });

  it('a click on a quick filter of the same field replaces it', () => {
    expect(toggleQuickFilter(and(PRINTER, BLANK), open, [open], anyChoice)).toEqual(and(PRINTER, OPEN));
  });

  it('stays when a quick filter of the same field is switched off', () => {
    expect(toggleQuickFilter(and(OPEN, BLANK), open, [open], anyChoice)).toEqual(and(BLANK));
  });

  it('stays when a quick filter that requires its field is switched on', () => {
    const on = toggleQuickFilter(and(BLANK), printer, [printer], anyChoice);
    expect(on?.conditions).toEqual(expect.arrayContaining([BLANK, PRINTER, OPEN]));
    expect(on?.conditions).toHaveLength(3);
    expect(toggleQuickFilter(on, printer, [printer], anyChoice)).toEqual(and(BLANK));
  });

  it('stays when a quick filter that only requires its field is switched off', () => {
    expect(toggleQuickFilter(and(PRINTER, OPEN, BLANK), printer, [printer], anyChoice)).toEqual(and(BLANK));
  });

  it('stays when a quick filter gives way to one on another field', () => {
    const imported: QuickFilter = { id: 'imported', label: 'Imported', condition: { field: 'imported', operator: 'equals', value: true }, excludes: ['open'] };
    expect(toggleQuickFilter(and(OPEN, BLANK), imported, [open, imported], anyChoice)).toEqual(and(BLANK, imported.condition));
  });
});

describe('a field on which a row can hold several values', () => {
  const severalOf = (field: string) => field !== 'team';
  const A = { field: 'team', operator: 'equals', value: 'a' } as const;
  const B: FilterCondition = { field: 'team', operator: 'in', value: ['b'] };
  const C = { field: 'team', operator: 'equals', value: 'c' } as const;
  const inC: QuickFilter = { id: 'c', label: 'C', condition: C };
  const inA: QuickFilter = { id: 'a', label: 'A', condition: A };

  it('two choices under "and" stay two', () => {
    expect(mergeChoices(NOTHING, and(A, OPEN, B), severalOf)).toEqual(and(A, OPEN, B));
  });

  it('a further choice stands beside the others, once', () => {
    expect(withCondition(and(A, OPEN, B), C, severalOf)).toEqual(and(A, OPEN, B, C));
    expect(withCondition(and(A, OPEN, B), A, severalOf)).toEqual(and(A, OPEN, B));
  });

  it('a chip adds and removes its own choice only', () => {
    const on = toggleQuickFilter(and(A, OPEN, B), inC, [inA, inC], severalOf);
    expect(on).toEqual(and(A, OPEN, B, C));
    expect(toggleQuickFilter(on, inA, [inA, inC], severalOf)).toEqual(and(OPEN, B, C));
  });

  it('"any of" with one value is that value: a chip is on beside it, and a click takes it out', () => {
    const inB: QuickFilter = { id: 'b', label: 'B', condition: { field: 'team', operator: 'equals', value: 'b' } };
    expect(holds(and(B), inB.condition, severalOf)).toBe(true);
    expect(holds(and(inB.condition), B, severalOf)).toBe(true);
    expect(withCondition(and(A, B), inB.condition, severalOf)).toEqual(and(A, B));
    expect(toggleQuickFilter(and(A, B), inB, [inA, inB], severalOf)).toEqual(and(A));
    expect(holds(and({ ...B, value: ['b', 'c'] }), inB.condition, severalOf)).toBe(false);
  });

  it('a required condition stays while a chip that is on holds it in the other form', () => {
    const listed: QuickFilter = { id: 'listed', label: 'Listed', condition: OPEN, requires: [B] };
    const single: QuickFilter = { id: 'single', label: 'Single', condition: PRINTER, requires: [{ field: 'team', operator: 'equals', value: 'b' }] };
    const before = and(OPEN, PRINTER, B);
    expect(dropOrphans(before, and(PRINTER, B), [listed, single], severalOf)).toEqual(and(PRINTER, B));
  });

  it('a second choice of the same value on a field with one value still joins the first', () => {
    const one = { field: 'stage', operator: 'in', value: ['open'] } as FilterCondition;
    expect(mergeChoices(and(one), and(one, OPEN), anyChoice)).toEqual(and(OPEN));
  });

  it('is on for exactly its own condition', () => {
    expect(holds(and(B, C), C, severalOf)).toBe(true);
    expect(holds(and(B, C), A, severalOf)).toBe(false);
  });
});

describe('a change leaves the choices on other fields as they are', () => {
  const RED = { field: 'colour', operator: 'equals', value: 'red' } as const;

  it('two choices that were there before are not merged by a change elsewhere', () => {
    const before = and(OPEN, PRINTER, CLOSED);
    expect(mergeChoices(before, and(OPEN, PRINTER, CLOSED, RED), anyChoice)).toEqual(and(OPEN, PRINTER, CLOSED, RED));
  });

  it('nor by taking a third one away', () => {
    const third = { ...OPEN, value: 'waiting' };
    expect(mergeChoices(and(OPEN, CLOSED, third), and(OPEN, CLOSED), anyChoice)).toEqual(and(OPEN, CLOSED));
  });

  it('a new choice on the field joins the one before', () => {
    expect(mergeChoices(and(OPEN), and(OPEN, CLOSED), anyChoice)).toEqual(and({ field: 'stage', operator: 'in', value: ['open', 'closed'] }));
  });
});
