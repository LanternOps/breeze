import { posix, win32 } from 'node:path';
import { foldDeviceFileName, trimWindowsNames } from '@breeze/shared';

/**
 * Why a copy or a move cannot be sent, as far as the text of the two paths says:
 * they name the same entry, the target lies inside the source, or the source
 * lies inside the target, so that replacing the target writes over the source.
 * The agent
 * compares the files themselves (links, junctions, short names), but agents in
 * use do not yet: some empty a file that is copied onto itself, and a folder
 * copied into itself under another spelling is copied until its path is too
 * long. So this runs before any command is sent.
 */
export function targetRefusal(
  osType: string,
  source: string,
  target: string,
  outcome: 'copied' | 'moved',
): { error: string; code: 'same_path' | 'target_inside_source' | 'source_inside_target' } | null {
  const windows = osType === 'windows';
  const { normalize, sep } = windows ? win32 : posix;
  const key = (path: string) => {
    const clean = normalize(path).replace(windows ? /(?<=.)\\+$/ : /(?<=.)\/+$/, '');
    // The file systems of Windows and macOS find one entry under several spellings.
    return osType === 'linux' ? clean : foldDeviceFileName(windows ? trimWindowsNames(clean) : clean);
  };
  const isIn = (inner: string, outer: string) => inner.startsWith(outer.endsWith(sep) ? outer : `${outer}${sep}`);
  const from = key(source);
  const to = key(target);
  if (from === to) {
    return { error: `The source and the destination are the same. Nothing was ${outcome}.`, code: 'same_path' };
  }
  if (isIn(to, from)) {
    return { error: `The destination lies inside the source. Nothing was ${outcome}.`, code: 'target_inside_source' };
  }
  if (isIn(from, to)) {
    return { error: `The source lies in the destination it would replace. Nothing was ${outcome}.`, code: 'source_inside_target' };
  }
  return null;
}
