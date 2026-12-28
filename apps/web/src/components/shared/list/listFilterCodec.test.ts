import { describe, expect, it } from 'vitest';
import type { FilterConditionGroup } from '@breeze/shared';
import { encodeListFilter, readDamagedFilter } from './listFilterCodec';

const A = { field: 'a', operator: 'equals', value: 'x' } as const;
const B = { field: 'b', operator: 'contains', value: 'y' } as const;
const raw = (group: unknown) => encodeListFilter(group as FilterConditionGroup);

describe('readDamagedFilter', () => {
  it('keeps a device custom field, which can be read, beside a part that cannot', () => {
    const rack = { field: 'device.custom.rack_no', operator: 'equals', value: '4' };
    expect(readDamagedFilter(raw({ operator: 'AND', conditions: [rack, { field: 'a b', operator: 'equals', value: 'x' }] }))).toEqual({
      rest: { operator: 'AND', conditions: [rack] },
      parts: [{ kind: 'condition', field: 'a b', operator: 'equals' }],
    });
  });

  it('splits a filter into what reads and what does not', () => {
    const filter = { operator: 'AND', conditions: [A, { field: 'c', operator: 'resembles', value: 1 }, { operator: 'OR', conditions: [B, { field: 'd', operator: 'equals', value: null }] }] };
    expect(readDamagedFilter(raw(filter))).toEqual({
      rest: { operator: 'AND', conditions: [A, { operator: 'OR', conditions: [B] }] },
      parts: [{ kind: 'condition', field: 'c', operator: 'resembles' }, { kind: 'condition', field: 'd', operator: 'equals' }],
    });
  });

  it('names a condition without a field, an empty group and a group joined by an unknown word', () => {
    const filter = { operator: 'AND', conditions: [A, 'text', null, { value: 'x' }, { operator: 'OR', conditions: [] }, { operator: 'XOR', conditions: [B] }] };
    expect(readDamagedFilter(raw(filter))).toEqual({
      rest: { operator: 'AND', conditions: [A] },
      parts: [{ kind: 'condition' }, { kind: 'condition' }, { kind: 'condition' }, { kind: 'group' }, { kind: 'group' }],
    });
  });

  it('takes no entry that is half a condition and half a group', () => {
    const filter = { operator: 'AND', conditions: [B, { ...A, conditions: null }, { ...A, conditions: 'x' }] };
    expect(readDamagedFilter(raw(filter))).toEqual({
      rest: { operator: 'AND', conditions: [B] },
      parts: [{ kind: 'condition', field: 'a', operator: 'equals' }, { kind: 'condition', field: 'a', operator: 'equals' }],
    });
  });

  it('keeps no condition of a filter whose own joining word is unknown', () => {
    expect(readDamagedFilter(raw({ operator: 'XOR', conditions: [A] }))).toEqual({ rest: null, parts: [{ kind: 'group' }] });
  });

  it('a value that is no filter at all has no parts to name', () => {
    for (const value of ['old:status=x', '!!', encodeListFilter(null), raw({ operator: 'AND', conditions: [] })]) {
      expect(readDamagedFilter(value)).toEqual({ rest: null, parts: [] });
    }
  });
});
