import { describe, expect, it } from 'vitest';

import { parseGroupFilterShape } from './deviceGroupFilterShape';

describe('parseGroupFilterShape', () => {
  it('accepts conditions with no value for the valueless operators', () => {
    const filter = {
      operator: 'AND',
      conditions: [
        { field: 'hostname', operator: 'isNull' },
        { field: 'hostname', operator: 'isNotNull' },
        { operator: 'OR', conditions: [{ field: 'tags', operator: 'isEmpty' }, { field: 'tags', operator: 'isNotEmpty' }] },
      ],
    };
    const parsed = parseGroupFilterShape(filter);
    expect(parsed.ok).toBe(true);
    expect(parsed.ok && parsed.filter).toEqual(filter);
  });

  it('refuses a value that is not a group of conditions', () => {
    expect(parseGroupFilterShape({ field: 'hostname', operator: 'equals', value: 'a' }).ok).toBe(false);
    expect(parseGroupFilterShape({ operator: 'XOR', conditions: [] }).ok).toBe(false);
    expect(parseGroupFilterShape({ operator: 'AND', conditions: [{ operator: 'equals' }] }).ok).toBe(false);
  });
});
