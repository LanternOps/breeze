import { expect, it } from 'vitest';
import { tooLargeFiles } from './backupSeedResultSchema';

// The agent names at most 2,000 of the files it left out, but counts all.
it.each([
  ['some take too long', { tooLargeFiles: 2, listedFiles: 3 }, 3, 2],
  ['all are named, none takes too long', { tooLargeFiles: 0, listedFiles: 3 }, 3, undefined],
  ['nothing was left out', { tooLargeFiles: 0, listedFiles: 0 }, 0, undefined],
  ['the list is full and names none that takes too long', { tooLargeFiles: 0, listedFiles: 2000 }, 2001, 2001],
  ['the list is full and names one', { tooLargeFiles: 1, listedFiles: 2000 }, 2001, 1],
  ['the reasons did not arrive', undefined, 4, 4],
  ['an older agent sends no count', { tooLargeFiles: 0, listedFiles: 1 }, undefined, undefined],
])('counts the files too large for one run: %s', (_name, coverage, left, expected) => {
  const result = { seedCoverageKind: 'selection_complete' as const, seedOutstandingFiles: left, snapshot: { coverage } };
  expect(tooLargeFiles(result).seedTooLargeFiles).toBe(expected);
  expect(tooLargeFiles({ ...result, seedCoverageKind: 'seed_checkpoint' })).toEqual({});
});
