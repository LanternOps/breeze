import { describe, expect, it } from 'vitest';
import { foldDeviceFileName } from './deviceFileName';

describe('foldDeviceFileName', () => {
  it.each([
    ['Straße.txt', 'strasse.txt'],
    ['ΟΔΟΣ.txt', 'οδος.txt'],
    ['caf\u00e9.txt', 'cafe\u0301.txt'],
    ['CAF\u00c9.txt', 'cafe\u0301.txt'],
    ['Report.TXT', 'report.txt'],
  ])('%s and %s can be one file', (a, b) => {
    expect(foldDeviceFileName(a)).toBe(foldDeviceFileName(b));
  });

  it.each([['report.txt', 'report1.txt'], ['café.txt', 'cafe.txt'], ['a b', 'ab']])('%s and %s are two', (a, b) => {
    expect(foldDeviceFileName(a)).not.toBe(foldDeviceFileName(b));
  });
});
