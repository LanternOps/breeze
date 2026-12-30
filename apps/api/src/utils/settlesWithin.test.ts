import { describe, expect, it } from 'vitest';
import { settlesWithin } from './settlesWithin';

describe('settlesWithin', () => {
  it('is true for work that ends in time and false for work that does not', async () => {
    expect(await settlesWithin(Promise.resolve('x'), 1000)).toBe(true);
    expect(await settlesWithin(new Promise(() => undefined), 5)).toBe(false);
  });
  it('passes on a failure that comes in time', async () => {
    await expect(settlesWithin(Promise.reject(new Error('no')), 1000)).rejects.toThrow('no');
  });
});
