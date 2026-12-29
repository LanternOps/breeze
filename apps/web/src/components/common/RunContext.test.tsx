import { describe, expect, it } from 'vitest';

import { launchRunContextFor } from './RunContext';

// #13076 — the one mapping from a script's SAVED run context to where a
// "run it now" control starts. The Scripts page Run dialog and the device/bulk
// script picker both use it, so the same script cannot start as the user on
// one page and as SYSTEM on the other.
describe('launchRunContextFor', () => {
  it.each([
    ['user', 'user'],
    ['system', 'system'],
    // `elevated` is save-time only; the launch enum cannot express it.
    ['elevated', 'system'],
    // No saved value (or a malformed one) falls back to system.
    [undefined, 'system'],
    [null, 'system'],
    ['USER', 'system'],
  ])('maps a saved %s to %s', (saved, expected) => {
    expect(launchRunContextFor(saved)).toBe(expected);
  });
});
