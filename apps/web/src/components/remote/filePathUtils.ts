import { foldDeviceFileName, trimWindowsNames } from '@breeze/shared';

export type PathBreadcrumb = {
  readonly label: string;
  readonly path: string;
};

export type PathBreadcrumbModel = {
  readonly rootLabel: string;
  readonly rootPath: string;
  readonly segments: readonly PathBreadcrumb[];
};

export type DeviceOs = 'windows' | 'macos' | 'linux';

const WINDOWS_DRIVE_REGEX = /^[A-Za-z]:([\\/]|$)/;
const WINDOWS_DRIVE_ONLY_REGEX = /^[A-Za-z]:$/;
const WINDOWS_UNC_REGEX = /^\\\\/;

export function isWindowsPath(path: string): boolean {
  return WINDOWS_DRIVE_REGEX.test(path) || WINDOWS_DRIVE_ONLY_REGEX.test(path) || WINDOWS_UNC_REGEX.test(path);
}

function normalizeWindowsPath(path: string): string {
  let result = path.replace(/\//g, '\\');
  // Collapse duplicate backslashes, but preserve UNC prefix
  if (result.startsWith('\\\\')) {
    result = '\\\\' + result.slice(2).replace(/\\{2,}/g, '\\');
  } else {
    result = result.replace(/\\{2,}/g, '\\');
  }
  if (WINDOWS_DRIVE_ONLY_REGEX.test(result)) {
    return `${result}\\`;
  }
  return result;
}

function normalizePosixPath(path: string): string {
  if (!path) return '/';
  return path.replace(/\/+/g, '/');
}

function stripTrailingSeparators(path: string, separator: string): string {
  if (!path) return path;
  let result = path;
  while (result.length > 1 && result.endsWith(separator)) {
    result = result.slice(0, -1);
  }
  return result;
}

export function getPathRoot(path: string): string {
  if (isWindowsPath(path)) {
    const normalized = normalizeWindowsPath(path);
    const driveMatch = normalized.match(/^([A-Za-z]:)(?:\\|$)/);
    if (driveMatch) {
      return `${driveMatch[1]}\\`;
    }
    if (normalized.startsWith('\\\\')) {
      return '\\\\';
    }
    return '\\';
  }
  return '/';
}

export function isPathRoot(path: string): boolean {
  if (!path) return true;
  if (isWindowsPath(path)) {
    const normalized = stripTrailingSeparators(normalizeWindowsPath(path), '\\');
    const root = stripTrailingSeparators(getPathRoot(path), '\\');
    return normalized.toLowerCase() === root.toLowerCase();
  }
  return stripTrailingSeparators(normalizePosixPath(path), '/') === '/';
}

export function getParentPath(path: string): string {
  if (!path) return '/';

  if (isWindowsPath(path)) {
    const normalized = normalizeWindowsPath(path);
    const root = getPathRoot(normalized);
    const normalizedLower = normalized.toLowerCase();
    const rootLower = root.toLowerCase();
    if (normalizedLower === rootLower || normalizedLower === rootLower.slice(0, -1)) {
      return root;
    }

    const trimmed = stripTrailingSeparators(normalized, '\\');
    const lastSep = trimmed.lastIndexOf('\\');
    if (lastSep < 0) return root;

    const parent = trimmed.slice(0, lastSep);
    if (!parent) return root;
    if (WINDOWS_DRIVE_ONLY_REGEX.test(parent)) return `${parent}\\`;
    return parent;
  }

  const normalized = normalizePosixPath(path);
  if (normalized === '/') return '/';
  const trimmed = stripTrailingSeparators(normalized, '/');
  const lastSep = trimmed.lastIndexOf('/');
  if (lastSep <= 0) return '/';
  return trimmed.slice(0, lastSep);
}

/**
 * The last part of a path the device sent: the name of the file or folder.
 * Empty for a root, which has none. In a Windows path both separators count; in
 * any other path a backslash is a character like the rest.
 */
export function getPathBaseName(path: string): string {
  if (isPathRoot(path)) return '';
  const windows = isWindowsPath(path);
  const separator = windows ? '\\' : '/';
  const normalized = windows ? normalizeWindowsPath(path) : normalizePosixPath(path);
  const trimmed = stripTrailingSeparators(normalized, separator);
  return trimmed.slice(trimmed.lastIndexOf(separator) + 1);
}

export function joinRemotePath(basePath: string, name: string): string {
  // In a POSIX name a backslash is a character like the rest.
  const separators = isWindowsPath(basePath) ? /[/\\]/ : /\//;
  if (!name || name === '.' || name === '..' || separators.test(name) || name.includes('\0')) {
    throw new Error(`Invalid path segment: ${JSON.stringify(name)}`);
  }

  if (isWindowsPath(basePath)) {
    const normalized = normalizeWindowsPath(basePath);
    if (normalized.endsWith('\\')) return `${normalized}${name}`;
    return `${normalized}\\${name}`;
  }
  const normalized = normalizePosixPath(basePath);
  if (normalized.endsWith('/')) return `${normalized}${name}`;
  return `${normalized}/${name}`;
}

/**
 * Windows DOS device names (CON, PRN, AUX, NUL, COM0-9, LPT0-9 incl. the
 * superscript forms, CONIN$/CONOUT$), with or without an extension, in any case.
 * Mirrors isReservedWindowsName in
 * agent/internal/remote/tools/software_install_archive.go; keep the two in step.
 */
function isReservedWindowsName(name: string): boolean {
  const dot = name.indexOf('.');
  const base = (dot >= 0 ? name.slice(0, dot) : name).replace(/ +$/, '').toUpperCase();
  if (['CON', 'PRN', 'AUX', 'NUL', 'CONIN$', 'CONOUT$'].includes(base)) return true;
  return /^(COM|LPT)[0-9¹²³]$/.test(base);
}

/**
 * Why a new folder name cannot be used in `parentPath`, or null when it can.
 *
 * The clash check is not cosmetic: the agent runs MkdirAll, so creating a folder
 * that already exists reports success and creates nothing. Windows refuses its
 * reserved characters and silently drops a trailing dot, so those rules apply
 * only under a Windows path. Windows and macOS volumes ignore case by default,
 * so a case-only difference counts as a clash there (a rare case-sensitive macOS
 * volume is refused a legal name, which is the cheaper mistake).
 */
export function validateFolderName(
  name: string,
  parentPath: string,
  existingNames: readonly string[],
  osType?: string,
): 'invalid' | 'exists' | null {
  const windows = isWindowsPath(parentPath);
  if (name === '.' || name === '..' || /[\u0000-\u001f/\\]/.test(name)) return 'invalid';
  if (windows && (/[<>:"|?*]|[. ]$/.test(name) || isReservedWindowsName(name))) return 'invalid';

  // Windows tells `Straße` and `strasse` apart, so only the case counts there.
  const comparable = windows ? (value: string) => value.toLowerCase() : nameComparer(parentPath, osType);
  const taken = existingNames.some((existing) => comparable(existing) === comparable(name));
  return taken ? 'exists' : null;
}

export function buildBreadcrumbs(path: string): PathBreadcrumbModel {
  if (isWindowsPath(path)) {
    const normalized = normalizeWindowsPath(path);
    const root = getPathRoot(normalized);
    const withoutRoot = normalized.startsWith(root)
      ? normalized.slice(root.length)
      : normalized;
    const parts = withoutRoot.split('\\').filter(Boolean);

    let accumulated = root;
    const segments = parts.map((part) => {
      accumulated = joinRemotePath(accumulated, part);
      return { label: part, path: accumulated };
    });

    return {
      rootLabel: root,
      rootPath: root,
      segments
    };
  }

  const normalized = normalizePosixPath(path);
  const parts = normalized.split('/').filter(Boolean);
  let accumulated = '';
  const segments = parts.map((part) => {
    accumulated += `/${part}`;
    return { label: part, path: accumulated };
  });

  return {
    rootLabel: '/',
    rootPath: '/',
    segments
  };
}

export function getInitialFilePath(os: DeviceOs): string {
  switch (os) {
    case 'windows':
      return 'C:\\';
    case 'macos':
      return '/Users';
    case 'linux':
      return '/home';
    default: {
      const _exhaustive: never = os;
      return '/';
    }
  }
}

/** The form in which two names, or two paths, are equal when the device may find one item under both. */
export function nameComparer(path: string, osType?: string): (value: string) => string {
  // Windows drops dots and spaces at the end of a name when it opens the file.
  if (isWindowsPath(path)) return (value) => foldDeviceFileName(trimWindowsNames(value));
  return osType === 'macos' || osType === 'darwin' ? foldDeviceFileName : (value) => value;
}

/**
 * The form in which two names are equal only when they surely are one: for what
 * is left out without a question. A macOS volume can tell the case apart.
 */
export function surelyOneName(path: string, osType?: string): (value: string) => string {
  if (isWindowsPath(path)) return (value) => value.toLowerCase();
  return osType === 'macos' || osType === 'darwin' ? (value) => value.normalize('NFC') : (value) => value;
}

/** A path in the form of `nameComparer`, without a separator at its end but for a POSIX root. */
function comparablePath(path: string, osType?: string): string {
  const plain = isWindowsPath(path)
    ? stripTrailingSeparators(normalizeWindowsPath(path), '\\')
    : stripTrailingSeparators(normalizePosixPath(path), '/');
  return nameComparer(path, osType)(plain);
}

export function isSameRemoteFolder(a: string, b: string, osType?: string): boolean {
  return comparablePath(a, osType) === comparablePath(b, osType);
}

/** Whether `path` is `folder` or lies inside it. */
export function isInsideRemoteFolder(path: string, folder: string, osType?: string): boolean {
  const inner = comparablePath(path, osType);
  const outer = comparablePath(folder, osType);
  const separator = isWindowsPath(folder) ? '\\' : '/';
  return inner === outer || inner.startsWith(outer.endsWith(separator) ? outer : `${outer}${separator}`);
}

/**
 * Whether `path`, sent into `folder`, would replace a folder that it lies in:
 * `/x/foo/foo` into `/x`. The copy would write over what it still has to read.
 */
export function wouldReplaceParent(path: string, folder: string, osType?: string): boolean {
  const target = `${folder}${isWindowsPath(folder) ? '\\' : '/'}${getPathBaseName(path)}`;
  return !isSameRemoteFolder(path, target, osType) && isInsideRemoteFolder(path, target, osType);
}
