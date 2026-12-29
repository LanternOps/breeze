import { getConfig } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

// Testing Library waits one second by default. On a slow CI machine a lazy import
// or a chain of mocked requests takes longer, so correct tests failed at random.
describe('waits in web tests', () => {
  it('findBy and waitFor wait five seconds', () => {
    expect(getConfig().asyncUtilTimeout).toBe(5_000);
  });

  it('a test outlasts a wait that fails, so the report names the missing element', ({ task }) => {
    expect(task.timeout).toBeGreaterThan(getConfig().asyncUtilTimeout * 2);
  });
});
