import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { FixtureError, loadCases } from './fixtures';

const schema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  expect: z.object({ answer: z.string() }),
});

describe('loadCases', () => {
  it('returns valid cases unchanged and in order', () => {
    const cases = loadCases('demo', schema, [
      { id: 'd01', title: 'one', expect: { answer: 'a' } },
      { id: 'd02', title: 'two', expect: { answer: 'b' } },
    ]);
    expect(cases.map((c) => c.id)).toEqual(['d01', 'd02']);
  });

  it('refuses a case that is missing its expectation, naming the case', () => {
    expect(() => loadCases('demo', schema, [
      { id: 'd01', title: 'one', expect: { answer: 'a' } },
      { id: 'd02', title: 'two' },
    ])).toThrow(FixtureError);
    expect(() => loadCases('demo', schema, [{ id: 'd02', title: 'two' }])).toThrow(/demo case d02: .*expect/);
  });

  it('refuses a case whose expectation is malformed', () => {
    expect(() => loadCases('demo', schema, [{ id: 'd01', title: 'one', expect: { answer: 7 } }]))
      .toThrow(/demo case d01: expect\.answer/);
  });

  it('refuses duplicate ids', () => {
    expect(() => loadCases('demo', schema, [
      { id: 'd01', title: 'one', expect: { answer: 'a' } },
      { id: 'd01', title: 'again', expect: { answer: 'b' } },
    ])).toThrow(/duplicate case id d01/);
  });

  it('refuses an empty set', () => {
    expect(() => loadCases('demo', schema, [])).toThrow(/demo has no cases/);
  });
});
