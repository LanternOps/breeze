import { describe, expect, it } from 'vitest';
import { coveredBackupPath } from './coveredBackupPath';

describe('coveredBackupPath (#13809)', () => {
  it.each([
    ['C:\\Users', ['C:\\', 'C:\\Users'], 'C:\\'],
    ['c:/users/Ann', ['C:\\Users\\', 'c:/users/Ann'], 'C:\\Users\\'],
    ['\\\\nas\\share\\a', ['\\\\NAS\\share', '\\\\nas\\share\\a'], '\\\\NAS\\share'],
    ['/home/ann', ['/home/ann', '/home'], '/home'],
    ['/etc', ['/', '/etc'], '/'],
    ['c:\\users\\', ['C:\\Users', 'c:\\users\\'], 'C:\\Users'],
  ])('%s in %j is covered by %s', (path, all, by) => {
    expect(coveredBackupPath(path, all)).toBe(by);
  });

  it.each([
    ['/home/alice', ['/home/al', '/home/alice']],
    ['/Home/ann', ['/home', '/Home/ann']],
    ['D:\\Data', ['C:\\', 'D:\\Data']],
    ['/etc', ['C:\\', '/etc']],
    ['C:\\Users', ['C:\\Users', 'c:\\users\\']],
    ['/home/../etc', ['/home', '/home/../etc']],
    ['%USERPROFILE%\\Docs', ['C:\\', '%USERPROFILE%\\Docs']],
    ['/home/ann', ['/ho*', '/home/ann']],
    ['/home', ['/home']],
  ])('%s in %j is not', (path, all) => {
    expect(coveredBackupPath(path, all)).toBeNull();
  });
});
