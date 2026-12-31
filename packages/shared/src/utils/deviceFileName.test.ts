import { describe, expect, it } from 'vitest';
import { foldDeviceFileName, trimWindowsNames } from './deviceFileName';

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

describe('trimWindowsNames', () => {
  it.each([
    ['C:\\Data. \\sub .\\a.txt. .', 'C:\\Data\\sub\\a.txt'],
    ['report.txt.', 'report.txt'],
    ['C:\\', 'C:\\'],
    ['C:\\a.b\\c d', 'C:\\a.b\\c d'],
    ['\\\\server\\share', '\\\\server\\share'],
    // Not names: they lead somewhere else.
    ['C:\\a\\..\\b', 'C:\\a\\..\\b'],
  ])('%j is %j', (path, expected) => {
    expect(trimWindowsNames(path)).toBe(expected);
  });
});
