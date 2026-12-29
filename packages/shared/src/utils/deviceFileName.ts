/**
 * The form in which two file names, or two paths, are equal when a file system
 * of Windows or macOS may find one entry under both. `toLowerCase` alone is not
 * enough: macOS folds `ß` to `ss` and takes the two forms of a small sigma for
 * one, and it finds a composed letter under its decomposed form.
 *
 * It says "the same" in some cases in which Windows tells two names apart. Use
 * it where a question or a refusal too many does no harm, never to decide that
 * something may be replaced.
 */
export function foldDeviceFileName(name: string): string {
  return name.normalize('NFC').toLowerCase().toUpperCase().normalize('NFC');
}

/**
 * A Windows path, or one name, without the dots and spaces at the end of each
 * part. Windows drops them when it opens a file, so `Data. ` and `Data` are one
 * entry. The parts `.` and `..` are not names and stay.
 */
export function trimWindowsNames(path: string): string {
  return path.replace(/([^. \\])[. ]+(?=\\|$)/g, '$1');
}
