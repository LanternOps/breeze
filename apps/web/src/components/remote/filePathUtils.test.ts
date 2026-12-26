import { describe, expect, it } from 'vitest';
import {
  buildBreadcrumbs,
  getInitialFilePath,
  getPathBaseName,
  getParentPath,
  getPathRoot,
  isPathRoot,
  isWindowsPath,
  isInsideRemoteFolder,
  joinRemotePath,
  nameComparer,
  validateFolderName,
  wouldReplaceParent
} from './filePathUtils';

describe('isWindowsPath', () => {
  it('detects drive letter paths', () => {
    expect(isWindowsPath('C:\\')).toBe(true);
    expect(isWindowsPath('C:/Users')).toBe(true);
    expect(isWindowsPath('D:')).toBe(true);
  });

  it('detects UNC paths', () => {
    expect(isWindowsPath('\\\\server\\share')).toBe(true);
  });

  it('rejects POSIX paths', () => {
    expect(isWindowsPath('/usr/local')).toBe(false);
    expect(isWindowsPath('/')).toBe(false);
  });

  it('rejects empty string', () => {
    expect(isWindowsPath('')).toBe(false);
  });
});

describe('getPathRoot', () => {
  it('returns drive root for Windows paths', () => {
    expect(getPathRoot('C:\\Users\\Todd')).toBe('C:\\');
    expect(getPathRoot('D:')).toBe('D:\\');
  });

  it('returns \\\\ for UNC paths', () => {
    expect(getPathRoot('\\\\server\\share')).toBe('\\\\');
  });

  it('returns / for POSIX paths', () => {
    expect(getPathRoot('/var/log')).toBe('/');
  });
});

describe('isPathRoot', () => {
  it('identifies Windows root paths', () => {
    expect(isPathRoot('C:\\')).toBe(true);
    expect(isPathRoot('C:')).toBe(true);
  });

  it('identifies POSIX root', () => {
    expect(isPathRoot('/')).toBe(true);
  });

  it('returns false for non-root paths', () => {
    expect(isPathRoot('/tmp')).toBe(false);
    expect(isPathRoot('C:\\Users')).toBe(false);
  });

  it('treats empty string as root', () => {
    expect(isPathRoot('')).toBe(true);
  });

  it('handles UNC root', () => {
    expect(isPathRoot('\\\\')).toBe(true);
  });
});

describe('getParentPath', () => {
  it('computes parent paths for Windows paths', () => {
    expect(getParentPath('C:\\Users\\Todd\\Documents')).toBe('C:\\Users\\Todd');
    expect(getParentPath('C:\\Users\\Todd')).toBe('C:\\Users');
    expect(getParentPath('C:\\Users')).toBe('C:\\');
    expect(getParentPath('C:\\')).toBe('C:\\');
    expect(getParentPath('C:')).toBe('C:\\');
  });

  it('computes parent paths for POSIX paths', () => {
    expect(getParentPath('/Users/todd/Documents')).toBe('/Users/todd');
    expect(getParentPath('/Users/todd')).toBe('/Users');
    expect(getParentPath('/Users')).toBe('/');
    expect(getParentPath('/')).toBe('/');
  });

  it('returns / for empty string', () => {
    expect(getParentPath('')).toBe('/');
  });

  it('handles trailing separators', () => {
    expect(getParentPath('/Users/todd/')).toBe('/Users');
    expect(getParentPath('C:\\Users\\Todd\\')).toBe('C:\\Users');
  });

  it('handles UNC paths', () => {
    expect(getParentPath('\\\\server\\share\\folder')).toBe('\\\\server\\share');
    expect(getParentPath('\\\\server\\share')).toBe('\\\\server');
  });

  it('handles mixed-separator Windows paths', () => {
    expect(getParentPath('C:/Users/Todd')).toBe('C:\\Users');
  });

  it('handles paths with duplicate separators', () => {
    expect(getParentPath('//Users//todd')).toBe('/Users');
  });
});

describe('joinRemotePath', () => {
  it('joins using correct separator', () => {
    expect(joinRemotePath('C:\\Users', 'Todd')).toBe('C:\\Users\\Todd');
    expect(joinRemotePath('C:\\', 'Windows')).toBe('C:\\Windows');
    expect(joinRemotePath('/Users', 'todd')).toBe('/Users/todd');
    expect(joinRemotePath('/', 'tmp')).toBe('/tmp');
  });

  it('handles base with trailing separator', () => {
    expect(joinRemotePath('/Users/', 'todd')).toBe('/Users/todd');
    expect(joinRemotePath('C:\\Users\\', 'Todd')).toBe('C:\\Users\\Todd');
  });

  it('rejects path traversal segments', () => {
    expect(() => joinRemotePath('/Users', '..')).toThrow('Invalid path segment');
    expect(() => joinRemotePath('/Users', '.')).toThrow('Invalid path segment');
  });

  it('rejects names containing separators', () => {
    expect(() => joinRemotePath('/Users', 'sub/dir')).toThrow('Invalid path segment');
    expect(() => joinRemotePath('C:\\Users', 'sub\\dir')).toThrow('Invalid path segment');
  });

  it('knows that Windows drops dots and spaces at the end of a name', () => {
    const windows = nameComparer('C:\\Work');
    for (const name of ['report.txt.', 'report.txt ', 'Report.txt. .']) expect(windows(name)).toBe(windows('report.txt'));
    expect(windows('report')).not.toBe(windows('report.txt'));
    expect(nameComparer('/srv', 'linux')('a.')).not.toBe('a');
    expect(nameComparer('/srv', 'macos')('a.')).not.toBe('a');
  });

  it('takes a backslash in a POSIX name as a character like the rest', () => {
    expect(joinRemotePath('/srv', 'logs\\old.txt')).toBe('/srv/logs\\old.txt');
    expect(() => joinRemotePath('/srv', 'logs\\../old.txt')).toThrow('Invalid path segment');
  });

  it('rejects empty name', () => {
    expect(() => joinRemotePath('/Users', '')).toThrow('Invalid path segment');
  });

  it('rejects null bytes', () => {
    expect(() => joinRemotePath('/Users', 'file\0.txt')).toThrow('Invalid path segment');
  });
});

describe('buildBreadcrumbs', () => {
  it('builds Windows breadcrumbs with full navigation paths', () => {
    const breadcrumbs = buildBreadcrumbs('C:\\Users\\Todd\\Documents');

    expect(breadcrumbs.rootLabel).toBe('C:\\');
    expect(breadcrumbs.rootPath).toBe('C:\\');
    expect(breadcrumbs.segments).toEqual([
      { label: 'Users', path: 'C:\\Users' },
      { label: 'Todd', path: 'C:\\Users\\Todd' },
      { label: 'Documents', path: 'C:\\Users\\Todd\\Documents' }
    ]);
  });

  it('builds POSIX breadcrumbs with full navigation paths', () => {
    const breadcrumbs = buildBreadcrumbs('/Users/todd/Documents');

    expect(breadcrumbs.rootLabel).toBe('/');
    expect(breadcrumbs.rootPath).toBe('/');
    expect(breadcrumbs.segments).toEqual([
      { label: 'Users', path: '/Users' },
      { label: 'todd', path: '/Users/todd' },
      { label: 'Documents', path: '/Users/todd/Documents' }
    ]);
  });

  it('preserves backslashes inside POSIX folder names', () => {
    expect(buildBreadcrumbs('/srv/daily\\reports').segments).toEqual([
      { label: 'srv', path: '/srv' },
      { label: 'daily\\reports', path: '/srv/daily\\reports' },
    ]);
  });

  it('handles root-only POSIX path', () => {
    const breadcrumbs = buildBreadcrumbs('/');

    expect(breadcrumbs.rootLabel).toBe('/');
    expect(breadcrumbs.rootPath).toBe('/');
    expect(breadcrumbs.segments).toEqual([]);
  });

  it('handles root-only Windows path', () => {
    const breadcrumbs = buildBreadcrumbs('C:\\');

    expect(breadcrumbs.rootLabel).toBe('C:\\');
    expect(breadcrumbs.rootPath).toBe('C:\\');
    expect(breadcrumbs.segments).toEqual([]);
  });

  it('handles mixed-separator Windows path', () => {
    const breadcrumbs = buildBreadcrumbs('C:/Users/Todd');

    expect(breadcrumbs.rootLabel).toBe('C:\\');
    expect(breadcrumbs.rootPath).toBe('C:\\');
    expect(breadcrumbs.segments).toEqual([
      { label: 'Users', path: 'C:\\Users' },
      { label: 'Todd', path: 'C:\\Users\\Todd' }
    ]);
  });

  it('handles UNC paths', () => {
    const breadcrumbs = buildBreadcrumbs('\\\\server\\share\\folder');

    expect(breadcrumbs.rootLabel).toBe('\\\\');
    expect(breadcrumbs.rootPath).toBe('\\\\');
    expect(breadcrumbs.segments).toEqual([
      { label: 'server', path: '\\\\server' },
      { label: 'share', path: '\\\\server\\share' },
      { label: 'folder', path: '\\\\server\\share\\folder' }
    ]);
  });

  it('handles empty string as POSIX root', () => {
    const breadcrumbs = buildBreadcrumbs('');

    expect(breadcrumbs.rootLabel).toBe('/');
    expect(breadcrumbs.rootPath).toBe('/');
    expect(breadcrumbs.segments).toEqual([]);
  });

  it('collapses duplicate POSIX separators', () => {
    const breadcrumbs = buildBreadcrumbs('//Users//todd');

    expect(breadcrumbs.rootLabel).toBe('/');
    expect(breadcrumbs.segments).toEqual([
      { label: 'Users', path: '/Users' },
      { label: 'todd', path: '/Users/todd' }
    ]);
  });
});

describe('getInitialFilePath', () => {
  it('returns C:\\ for windows', () => {
    expect(getInitialFilePath('windows')).toBe('C:\\');
  });

  it('returns /Users for macos', () => {
    expect(getInitialFilePath('macos')).toBe('/Users');
  });

  it('returns /home for linux', () => {
    expect(getInitialFilePath('linux')).toBe('/home');
  });
});

describe('validateFolderName', () => {
  const POSIX = '/data';
  const WINDOWS = 'C:\\Users';

  it('accepts an ordinary name on either platform', () => {
    expect(validateFolderName('Reports 2026', POSIX, [])).toBeNull();
    expect(validateFolderName('Reports 2026', WINDOWS, [])).toBeNull();
  });

  it.each(['a/b', 'a\\b', '/', '\\', '.', '..', 'a\u0000b', 'a\nb'])('refuses %j on either platform', (name) => {
    expect(validateFolderName(name, POSIX, [])).toBe('invalid');
    expect(validateFolderName(name, WINDOWS, [])).toBe('invalid');
  });

  it.each(['a<b', 'a>b', 'a:b', 'a"b', 'a|b', 'a?b', 'a*b', 'trailing.'])(
    'refuses %j on Windows, where the file system does, and allows it elsewhere',
    (name) => {
      expect(validateFolderName(name, WINDOWS, [])).toBe('invalid');
      expect(validateFolderName(name, POSIX, [])).toBeNull();
    },
  );

  // Mirrors isReservedWindowsName in agent/internal/remote/tools/software_install_archive.go.
  it.each([
    'con', 'CON', 'Prn', 'aux', 'nul', 'com1', 'COM9', 'lpt1', 'LPT9', 'com0', 'lpt0',
    'con.txt', 'nul.tar.gz', 'conin$', 'CONOUT$', 'com\u00b9', 'lpt\u00b3', 'con ',
    'trailing ',
  ])('refuses the Windows reserved/trailing-space name %j on Windows, allows it on POSIX', (name) => {
    expect(validateFolderName(name, WINDOWS, [])).toBe('invalid');
    expect(validateFolderName(name, POSIX, [])).toBeNull();
  });

  it.each(['console', 'com10', 'lpt', 'com', 'auxiliary', 'nulled', 'my con'])(
    'allows the look-alike %j on Windows',
    (name) => {
      expect(validateFolderName(name, WINDOWS, [])).toBeNull();
    },
  );

  it('treats a name that differs only by case as taken on Windows, not on POSIX', () => {
    expect(validateFolderName('reports', WINDOWS, ['Reports'])).toBe('exists');
    expect(validateFolderName('reports', POSIX, ['Reports'])).toBeNull();
    expect(validateFolderName('Reports', POSIX, ['Reports'])).toBe('exists');
  });

  it.each(['macos', 'darwin'])('treats a case-only difference as taken on %s, whose default volume ignores case', (osType) => {
    expect(validateFolderName('reports', '/Users/tech', ['Reports'], osType)).toBe('exists');
  });

  it('keeps Windows rules off a macOS path', () => {
    expect(validateFolderName('a:b', '/Users/tech', [], 'macos')).toBeNull();
  });

  it('reports an invalid name ahead of a clash', () => {
    expect(validateFolderName('..', POSIX, ['..'])).toBe('invalid');
  });
});

describe('nameComparer', () => {
  const same = (path: string, osType: string, a: string, b: string) => {
    const comparable = nameComparer(path, osType);
    return comparable(a) === comparable(b);
  };
  it.each([
    ['Straße.txt', 'strasse.txt'],
    ['ΟΔΟΣ.txt', 'οδος.txt'],
    ['caf\u00e9.txt', 'cafe\u0301.txt'],
    ['Report.TXT', 'report.txt'],
  ])('%s and %s are one name on macOS and Windows, two on Linux', (a, b) => {
    expect(same('/Users', 'macos', a, b)).toBe(true);
    expect(same('/Users', 'darwin', a, b)).toBe(true);
    expect(same('C:\\', 'windows', a, b)).toBe(true);
    expect(same('/home', 'linux', a, b)).toBe(false);
  });

  it('still lets a folder be created on Windows beside one that only folds to the same name', () => {
    expect(validateFolderName('strasse', 'C:\\', ['Straße'], 'windows')).toBeNull();
    expect(validateFolderName('strasse', '/Users', ['Straße'], 'macos')).toBe('exists');
  });
});

describe('wouldReplaceParent', () => {
  it.each([
    ['/x/foo/foo', '/x', 'linux', true],
    ['/x/foo/sub/foo', '/x/', 'linux', true],
    ['/x/foo/a.txt', '/x', 'linux', false],
    ['/x/foo2/foo', '/x', 'linux', false],
    ['/x/foo/foo', '/y', 'linux', false],
    ['/x/Foo/foo', '/x', 'linux', false],
    ['/x/Foo/foo', '/x', 'macos', true],
    ['C:\\Data. \\sub\\data', 'c:/', 'windows', true],
    ['/srv/a..b/a..b', '/srv', 'linux', true],
  ])('%s into %s on %s: %s', (path, folder, osType, expected) => {
    expect(wouldReplaceParent(path, folder, osType)).toBe(expected);
  });
});

describe('isInsideRemoteFolder', () => {
  it.each([
    ['/srv/data/copy', '/srv/data', 'linux', true],
    ['/srv/data', '/srv/data/', 'linux', true],
    ['/srv/data2', '/srv/data', 'linux', false],
    ['/srv/DATA/copy', '/srv/data', 'linux', false],
    ['/srv', '/', 'linux', true],
    ['/Users/ann/strasse/x', '/Users/ann/Straße', 'macos', true],
    ['c:/DATA/x', 'C:\\Data', 'windows', true],
    ['C:\\Data. \\x', 'C:\\Data', 'windows', true],
    ['C:\\Data', 'C:\\Data .', 'windows', true],
    ['/srv/data./x', '/srv/data', 'linux', false],
    ['C:\\Data', 'C:\\', 'windows', true],
    ['C:\\', 'C:\\Data', 'windows', false],
  ])('%s in %s on %s: %s', (path, folder, osType, inside) => {
    expect(isInsideRemoteFolder(path, folder, osType)).toBe(inside);
  });
});

describe('getPathBaseName', () => {
  it.each([
    ['C:\\Users\\Public\\report.txt', 'report.txt'],
    ['C:/Users/Public/report.txt', 'report.txt'],
    ['C:\\report.txt', 'report.txt'],
    ['D:\\My Files\\year end 2026.xlsx', 'year end 2026.xlsx'],
    ['D:\\My Files\\Folder\\', 'Folder'],
    ['\\\\server\\share\\docs\\report.txt', 'report.txt'],
    ['\\\\server\\share\\docs\\', 'docs'],
    ['/home/user/my report.txt', 'my report.txt'],
    ['/home/user/docs/', 'docs'],
    // A backslash is an ordinary character in a Linux or macOS name.
    ['/home/user/odd\\name', 'odd\\name'],
    // A root has no name: nothing may be copied under a made-up one.
    ['C:\\', ''],
    ['C:', ''],
    ['/', ''],
  ])('%s → "%s"', (path, name) => {
    expect(getPathBaseName(path)).toBe(name);
  });

  it.each([
    ['C:\\Users\\Public\\report.txt', 'D:\\', 'D:\\report.txt'],
    ['C:\\My Files\\year end.xlsx', 'C:\\Old Files\\', 'C:\\Old Files\\year end.xlsx'],
    ['C:\\a\\Folder\\', 'C:\\b', 'C:\\b\\Folder'],
    ['\\\\server\\share\\report.txt', '\\\\server\\share\\old', '\\\\server\\share\\old\\report.txt'],
    ['/srv/a/report.txt', '/srv/b', '/srv/b/report.txt'],
  ])('puts %s into %s', (source, folder, destination) => {
    expect(joinRemotePath(folder, getPathBaseName(source))).toBe(destination);
  });
});
