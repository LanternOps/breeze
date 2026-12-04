import { describe, expect, it } from 'vitest';
import { formatStorageBytes } from '@breeze/shared';
import { formatBytes } from '@/lib/utils';

// The Storage card and the runway list used the web's generic formatter before
// #13090 W11. Below 1 TB the shared formatter must print what they printed.
describe('formatStorageBytes vs the web formatBytes(x, 1) below 1 TB', () => {
  const GB = 2 ** 30;
  it.each([
    ['0', 0],
    ['1 KB', 1024],
    ['999 MB', 999 * 2 ** 20],
    ['1 GB', GB],
    ['238 GB', 238 * GB],
    ['408.5 GB', 408.5 * GB],
    ['1023.9 GB', 1023.9 * GB],
  ])('%s', (_label, bytes) => {
    expect(formatStorageBytes(bytes)).toBe(formatBytes(bytes, 1));
  });
});
